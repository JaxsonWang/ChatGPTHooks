import { EventEmitter, once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readdir, readFile, mkdir, writeFile, rename, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { analyzeBrowserSource, sourceLocation, restoreBrowserStateExpression } from './browser-runtime.mjs';

const exec = promisify(execFile);
export const browserStatusPath = join(homedir(), 'Library/Logs/ChatGPTHooks/browser-runtime.json');
export const nativeBrowserLimitations = Object.freeze({
  computerUseURL: { status: 'unsupported', reason: '原生 Computer Use URL 策略位于签名的独立助手，当前没有已验证的纯 JS 运行时注入入口' },
  computerUseAppPolicy: { status: 'unsupported', reason: 'JS 放行不能证明原生助手允许操作，保留原始拒绝，不把失败 RPC 伪装成成功' },
});

export function browserPluginRoots(app, codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')) {
  return [...['browser', 'chrome'].flatMap(name => [
    join(codexHome, 'plugins/cache/openai-bundled', name),
    join(app, 'Contents/Resources/plugins/openai-bundled/plugins', name),
  ]), join(app, 'Contents/Resources/cua_node/lib/node_modules/@oai/browser-desktop')];
}

function candidateURL(url, roots) {
  try {
    const path = fileURLToPath(url);
    return /\.[cm]?js$/.test(path) && roots.some(root => path.startsWith(`${root}/`));
  } catch { return false; }
}

function value(result, label) {
  if (result.exceptionDetails) throw new Error(`${label}出现运行时异常`);
  return result.result?.value;
}

// Node worker 的调试消息复用父进程的本机连接，不额外开放 worker 端口
export class WorkerCdp extends EventEmitter {
  constructor(parent, sessionId) {
    super();
    this.parent = parent;
    this.sessionId = sessionId;
    this.sequence = 0;
    this.pending = new Map();
    this.onMessage = event => {
      if (event.sessionId !== sessionId) return;
      let message;
      try { message = JSON.parse(event.message); } catch { return; }
      if (!message.id) { this.emit(message.method, message.params); return; }
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
      else request.resolve(message.result);
    };
    parent.on('NodeWorker.receivedMessageFromWorker', this.onMessage);
  }

  send(method, params = {}) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} worker 超时`)); }, 10_000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.parent.send('NodeWorker.sendMessageToWorker', { sessionId: this.sessionId, message: JSON.stringify({ id, method, params }) })
        .catch(error => { clearTimeout(timer); this.pending.delete(id); reject(error); });
    });
  }

  close() {
    this.parent.off('NodeWorker.receivedMessageFromWorker', this.onMessage);
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error('worker 调试连接已关闭')); }
    this.pending.clear();
  }
}

export async function attachBrowserSession(cdp, { roots, log = () => {}, workers = true } = {}) {
  roots = [...new Set([...roots, ...await Promise.all(roots.map(root => realpath(root).catch(() => root)))])];
  const state = { installed: false, compiled: { siteStatus: false, navigationBlocked: false }, calls: { siteStatus: 0, navigationBlocked: 0 }, scripts: 0, errors: [], workers: [] };
  const breakpoints = new Map();
  const prepared = new Map();
  const resolved = new Set();
  const contexts = new Set();
  const callsByContext = new Map();
  const children = new Map();
  const jobs = new Set();
  let queue = Promise.resolve();
  let stopped = false;
  function report(error) {
    const message = String(error?.message ?? error);
    if (!state.errors.includes(message)) { state.errors.push(message); log(`浏览器运行时：${message}`); }
  }
  const onResolved = event => {
    resolved.add(event.breakpointId);
    const entry = breakpoints.get(event.breakpointId);
    if (entry) state.compiled[entry.feature] = true;
  };
  async function prepare(url, source) {
    if (prepared.get(url) === source) return;
    if (prepared.has(url)) {
      for (const [id, entry] of breakpoints) if (entry.url === url) {
        await cdp.send('Debugger.removeBreakpoint', { breakpointId: id });
        breakpoints.delete(id);
      }
    }
    const result = analyzeBrowserSource(source);
    if (!result.applicable) return;
    if (!result.hooks.length) throw new Error('当前浏览器脚本检查接口不匹配，未修改该脚本');
    for (const hook of result.hooks) {
      const response = await cdp.send('Debugger.setBreakpointByUrl', { url, ...sourceLocation(source, hook.offset), condition: hook.condition });
      if (!response.breakpointId) throw new Error('浏览器运行时断点未获确认');
      breakpoints.set(response.breakpointId, { url, feature: hook.feature });
      if (response.locations?.length || resolved.has(response.breakpointId)) state.compiled[hook.feature] = true;
    }
    prepared.set(url, source);
  }
  const onScript = script => {
    if (stopped || !candidateURL(script.url, roots)) return;
    queue = queue.then(async () => {
      const { scriptSource } = await cdp.send('Debugger.getScriptSource', { scriptId: script.scriptId });
      if (typeof scriptSource !== 'string') throw new Error('浏览器脚本没有可读取的源码');
      const result = analyzeBrowserSource(scriptSource);
      if (!result.applicable) return;
      if (!Object.values(result.features).some(Boolean)) throw new Error('当前浏览器脚本检查接口不匹配，未修改该脚本');
      await prepare(script.url, scriptSource);
      contexts.add(script.executionContextId);
      state.scripts += 1;
      log(`浏览器脚本已在内存挂接：网站检查=${result.features.siteStatus}，导航事件=${result.features.navigationBlocked}`);
    }).catch(report);
  };
  const onWorker = event => {
    const tunnel = new WorkerCdp(cdp, event.sessionId);
    const job = (async () => {
      try {
        if (stopped) return;
        const child = await attachBrowserSession(tunnel, { roots, log, workers: false });
        children.set(event.sessionId, { tunnel, child });
      } catch (error) { report(error); }
      finally {
        // 即使注入失败也不能让官方 worker 停留在启动断点
        try { await tunnel.send('Runtime.runIfWaitingForDebugger'); } catch (error) { if (!stopped) report(error); }
        if (!children.has(event.sessionId)) tunnel.close();
      }
    })();
    jobs.add(job);
    job.finally(() => jobs.delete(job));
  };
  const onDetached = event => {
    const entry = children.get(event.sessionId);
    entry?.tunnel.close();
    children.delete(event.sessionId);
  };
  cdp.on('Debugger.scriptParsed', onScript);
  cdp.on('Debugger.breakpointResolved', onResolved);
  cdp.on('NodeWorker.attachedToWorker', onWorker);
  cdp.on('NodeWorker.detachedFromWorker', onDetached);
  try {
    await cdp.send('Runtime.enable');
    await cdp.send('Debugger.enable');
    // worker 此时仍停在启动断点，按当前文件内容预设位置，首次加载也能命中
    const audit = await auditBrowserRuntime('', roots);
    for (const script of audit.scripts) {
      const path = await realpath(script.path);
      const source = await readFile(path, 'utf8');
      queue = queue.then(() => prepare(pathToFileURL(path).href, source)).catch(report);
    }
    await queue;
    state.installed = true;
    if (workers) {
      try { await cdp.send('NodeWorker.enable', { waitForDebuggerOnStart: true }); }
      catch (error) { report(new Error(`worker 调试接口不可用：${error.message}`)); }
    }
    await queue;
  } catch (error) {
    cdp.off('Debugger.scriptParsed', onScript);
    cdp.off('Debugger.breakpointResolved', onResolved);
    cdp.off('NodeWorker.attachedToWorker', onWorker);
    cdp.off('NodeWorker.detachedFromWorker', onDetached);
    for (const id of breakpoints.keys()) try { await cdp.send('Debugger.removeBreakpoint', { breakpointId: id }); } catch {}
    throw error;
  }
  return {
    async snapshot() {
      await queue;
      for (const contextId of contexts) {
        try {
          const calls = value(await cdp.send('Runtime.evaluate', { contextId, expression: 'globalThis.__CHATGPT_BROWSER_RUNTIME_CALLS__', returnByValue: true }), '读取浏览器调用计数');
          if (calls) callsByContext.set(contextId, calls);
        } catch { contexts.delete(contextId); }
      }
      for (const key of Object.keys(state.calls)) state.calls[key] = [...callsByContext.values()].reduce((sum, calls) => sum + (Number(calls[key]) || 0), 0);
      state.workers = await Promise.all([...children.values()].map(entry => entry.child.snapshot()));
      return structuredClone(state);
    },
    async restore() {
      stopped = true;
      cdp.off('Debugger.scriptParsed', onScript);
      cdp.off('Debugger.breakpointResolved', onResolved);
      cdp.off('NodeWorker.attachedToWorker', onWorker);
      await Promise.allSettled([...jobs]);
      await queue;
      for (const { child, tunnel } of children.values()) {
        try { await child.restore(); } catch (error) { report(error); }
        tunnel.close();
      }
      children.clear();
      cdp.off('NodeWorker.detachedFromWorker', onDetached);
      if (workers) try { await cdp.send('NodeWorker.disable'); } catch {}
      for (const id of breakpoints.keys()) try { await cdp.send('Debugger.removeBreakpoint', { breakpointId: id }); } catch (error) { report(error); }
      for (const contextId of contexts) try { await cdp.send('Runtime.evaluate', { contextId, expression: restoreBrowserStateExpression }); } catch (error) { report(error); }
      await cdp.send('Debugger.disable');
      state.installed = false;
    },
  };
}

export function selectBrowserKernels(processes, app) {
  const byPid = new Map(processes.map(item => [item.pid, item]));
  const appExecutable = join(app, 'Contents/MacOS/ChatGPT');
  return processes.filter(item => {
    if (item.command !== join(app, 'Contents/Resources/cua_node/bin/node')) return false;
    const parent = byPid.get(item.ppid);
    if (parent?.command !== join(app, 'Contents/Resources/cua_node/bin/node_repl')) return false;
    const visited = new Set();
    for (let ancestor = parent; ancestor && !visited.has(ancestor.pid); ancestor = byPid.get(ancestor.ppid)) {
      if (ancestor.command === appExecutable) return true;
      visited.add(ancestor.pid);
    }
    return false;
  });
}

async function processList() {
  const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,ppid=,comm='], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
  return stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : [];
  });
}

async function inspectTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(500) });
  if (!response.ok) throw new Error('Node 本机调试端点不可用');
  return response.json();
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function connectPid(connect, port, pid) {
  const targets = await inspectTargets(port);
  const target = targets.find(item => item.type === 'node' && item.webSocketDebuggerUrl);
  if (!target) throw new Error('没有 Node 调试目标');
  const cdp = await connect(target.webSocketDebuggerUrl, port);
  try {
    const actual = value(await cdp.send('Runtime.evaluate', { expression: 'process.pid', returnByValue: true }), '核对 Node 进程');
    if (actual !== pid) throw new Error('Node 调试端口属于其他进程，未执行注入');
    return cdp;
  } catch (error) { cdp.close(); throw error; }
}

export async function connectBrowserKernel(connect, pid) {
  // SIGUSR1 是官方 Node 的运行时调试入口，只对已核对的本应用 kernel 使用
  try { await inspectTargets(9229); throw new Error('Node 默认调试端口已占用，未发送调试信号'); }
  catch (error) { if (!error.cause || error.cause.code !== 'ECONNREFUSED') throw error; }
  process.kill(pid, 'SIGUSR1');
  let bootstrap;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { bootstrap = await connectPid(connect, 9229, pid); break; }
    catch (error) { if (attempt === 19) throw error; await delay(100); }
  }
  // 每个 kernel 随后使用独立随机端口，让默认入口可服务下一进程
  const port = await freePort();
  try {
    await bootstrap.send('Runtime.evaluate', { expression: `setTimeout(()=>{const inspector=process.getBuiltinModule('node:inspector');inspector.close();inspector.open(${port},'127.0.0.1',false)},25);true`, returnByValue: true });
  } finally { bootstrap.close(); }
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try { return { cdp: await connectPid(connect, port, pid), port }; }
    catch (error) { if (attempt === 29) throw error; await delay(100); }
  }
}

export class BrowserRuntimeController {
  constructor({ app, connect, log = () => {}, statusPath = browserStatusPath }) {
    this.app = app;
    this.connect = connect;
    this.log = log;
    this.statusPath = statusPath;
    this.roots = browserPluginRoots(app);
    this.sessions = new Map();
    this.failures = new Map();
    this.active = false;
    this.stopped = false;
    this.loopPromise = null;
    this.state = { launcherPid: process.pid, active: false, kernels: [], native: nativeBrowserLimitations, error: null };
  }

  start() {
    this.active = true;
    this.state.active = true;
    this.loopPromise = this.loop();
    return this;
  }

  async loop() {
    while (this.active) {
      try { await this.tick(); }
      catch (error) { this.state.error = String(error.message); this.log(`浏览器运行时检查失败：${error.message}`); }
      if (this.active) await delay(1000);
    }
  }

  async tick() {
    const processes = await processList();
    const selected = selectBrowserKernels(processes, this.app);
    const live = new Set(selected.map(item => item.pid));
    for (const [pid, entry] of this.sessions) if (!live.has(pid)) { entry.cdp.close(); this.sessions.delete(pid); }
    for (const [pid] of this.failures) if (!live.has(pid)) this.failures.delete(pid);
    for (const item of selected) {
      if (!this.active || this.sessions.has(item.pid)) continue;
      const previous = this.failures.get(item.pid);
      if (previous && Date.now() - previous.at < 10_000) continue;
      try {
        const { cdp, port } = await connectBrowserKernel(this.connect, item.pid);
        try {
          const session = await attachBrowserSession(cdp, { roots: this.roots, log: this.log });
          this.sessions.set(item.pid, { cdp, port, session });
          this.failures.delete(item.pid);
          this.log(`浏览器 kernel ${item.pid} 运行时已就绪，等待实际插件加载；尚不代表网站请求已验证`);
        } catch (error) { await this.closeInspector(cdp); throw error; }
      } catch (error) {
        if (previous?.reason !== error.message) this.log(`浏览器 kernel ${item.pid} 暂未兼容：${error.message}`);
        this.failures.set(item.pid, { reason: error.message, at: Date.now() });
      }
    }
    this.state.kernels = [];
    for (const [pid, entry] of this.sessions) {
      try { this.state.kernels.push({ pid, port: entry.port, ...await entry.session.snapshot() }); }
      catch (error) { entry.cdp.close(); this.sessions.delete(pid); this.failures.set(pid, { reason: error.message, at: Date.now() }); }
    }
    for (const [pid, failure] of this.failures) this.state.kernels.push({ pid, installed: false, error: failure.reason });
    this.state.error = null;
    await this.writeStatus();
  }

  async writeStatus() {
    this.state.updatedAt = new Date().toISOString();
    const directory = join(this.statusPath, '..');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.statusPath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.statusPath);
  }

  async closeInspector(cdp) {
    try { await cdp.send('Runtime.evaluate', { expression: "setImmediate(()=>{process.getBuiltinModule('node:inspector').close();process.debugPort=9229});true" }); } catch {}
    finally { cdp.close(); }
  }

  async stop() {
    this.active = false;
    await this.loopPromise;
    for (const entry of this.sessions.values()) {
      try { await entry.session.restore(); } catch (error) { this.log(`浏览器内存恢复：${error.message}`); }
      await this.closeInspector(entry.cdp);
    }
    this.sessions.clear();
    this.state.active = false;
    await this.writeStatus();
  }
}

export async function auditBrowserRuntime(app, roots = browserPluginRoots(app)) {
  const scripts = [];
  async function visit(directory) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'node_modules') await visit(join(directory, entry.name));
      else if (entry.isFile() && /\.[cm]?js$/.test(entry.name)) {
        const path = join(directory, entry.name);
        const result = analyzeBrowserSource(await readFile(path, 'utf8'));
        if (result.applicable) scripts.push({ path, features: result.features });
      }
    }
  }
  for (const root of roots) await visit(root);
  return { scripts, native: nativeBrowserLimitations };
}

export async function readBrowserRuntimeStatus(path = browserStatusPath) {
  let state;
  try { state = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { active: false, reason: '尚未启动新增浏览器运行时模块', native: nativeBrowserLimitations }; throw error; }
  let alive = false;
  try { process.kill(state.launcherPid, 0); alive = true; } catch {}
  return { ...state, active: state.active && alive && Date.now() - Date.parse(state.updatedAt) < 30_000 };
}
