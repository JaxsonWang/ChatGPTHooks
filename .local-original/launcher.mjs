import { access, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { HOOK_GATES, hookSource } from './hook.mjs';
import { auditInstalledHooks, verifyRenderer } from './audit.mjs';
import { BrowserRuntimeController, auditBrowserRuntime, readBrowserRuntimeStatus } from './browser-controller.mjs';

export const APP = '/Applications/ChatGPT.app';
export const EXECUTABLE = `${APP}/Contents/MacOS/ChatGPT`;
const execFileAsync = promisify(execFile);
const AUXILIARY_ROUTES = [
  '/avatar-overlay',
  '/chatgpt/quick-chat',
  '/spotlight',
  '/dictation',
  '/global-dictation',
];

function isMainDocument(address) {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  const route = url.searchParams.get('initialRoute') ?? '';
  return url.protocol === 'app:' && url.hostname === '-' && url.pathname === '/index.html'
    && !AUXILIARY_ROUTES.some(prefix => route.startsWith(prefix));
}

export function selectTarget(targets) {
  const pages = targets.filter(target => {
    if (target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
    return isMainDocument(target.url);
  });
  return pages.find(target => target.url === 'app://-/index.html') ?? pages[0];
}

export class Cdp extends EventEmitter {
  constructor(socket, timeout = 10_000) {
    super();
    this.socket = socket;
    this.timeout = timeout;
    this.sequence = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(event.data); } catch (error) { this.fail(error); return; }
      if (!message.id) { this.emit(message.method, message.params); return; }
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
      else request.resolve(message.result);
    });
    socket.addEventListener('close', () => this.fail(new Error('本机调试连接已关闭')));
    socket.addEventListener('error', () => this.fail(new Error('本机调试连接出错')));
  }

  static async connect(url, port) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1' || parsed.port !== String(port)) {
      throw new Error('拒绝连接非本次启动的本机调试端点');
    }
    const socket = new WebSocket(url);
    const cdp = new Cdp(socket);
    try { await once(socket, 'open', { signal: AbortSignal.timeout(10_000) }); }
    catch (error) { socket.close(); throw error; }
    return cdp;
  }

  send(method, params = {}) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.socket.send(JSON.stringify({ id, method, params })); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  fail(error) {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  close() { this.socket.close(); }
}

export function matchProviderGate(source) {
  // 匹配 Rspack 压缩后的第一方 provider 门槛，支持 d.JW 这类成员表达式且不绑定变量名。
  return /(?<![!.])(?<capability>[$\w]+)\.requiresFirstPartyInference&&(?<get>[$\w]+)\((?<gateAtom>[$\w]+(?:\.[$\w]+)?),(?<quote>[`"'])3683713372\k<quote>\)/.exec(source);
}

export function matchReviewGate(source) {
  return /[$\w]+\([$\w]+(?:\.[$\w]+)?,([`"'])3902577560\1\)/.exec(source);
}

export async function readInstalledAsset(resourcesDir = `${APP}/Contents/Resources`) {
  const archivePath = `${resourcesDir}/webview.asar`;
  const archive = await open(archivePath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    await archive.read(prefix, 0, 16, 0);
    const dataOffset = 8 + prefix.readUInt32LE(4);
    const headerBuffer = Buffer.alloc(prefix.readUInt32LE(12));
    await archive.read(headerBuffer, 0, headerBuffer.length, 16);
    const assets = [];
    async function walk(node, prefix = '') {
      for (const [name, entry] of Object.entries(node.files ?? {})) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (entry.files) { await walk(entry, path); continue; }
        if (!name.endsWith('.js') || entry.offset == null) continue;
        const buffer = Buffer.alloc(entry.size);
        await archive.read(buffer, 0, buffer.length, dataOffset + Number(entry.offset));
        const source = buffer.toString('utf8');
        if (HOOK_GATES.some(gate => source.includes(gate))) {
          assets.push({ name: `webview.asar:${path}`, source });
        }
      }
    }
    await walk(JSON.parse(headerBuffer));
    const source = assets.map(asset => asset.source).join('\n');
    if (!matchProviderGate(source) || !matchReviewGate(source)) {
      throw new Error('未在 webview.asar 中识别 provider 和 Git Review 开关');
    }
    return { name: assets.map(asset => asset.name).join(', '), source };
  } finally { await archive.close(); }
}

export async function verifyInstalledGate() { return (await readInstalledAsset()).name; }

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForTarget(port, child) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('原版进程已退出，无法注入');
    let response;
    try { response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) }); }
    catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
      await delay(150);
      continue;
    }
    if (!response.ok) throw new Error(`本机调试端点返回 HTTP ${response.status}`);
    const target = selectTarget(await response.json());
    if (target) return target;
    await delay(150);
  }
  throw new Error('45 秒内未发现原版主窗口的调试端点');
}

export const pageStatusExpression = `(() => {
  const root = globalThis.__STATSIG__;
  const clients = [root?.firstInstance, ...Object.values(root?.instances ?? {})];
  return {
    url: location.href,
    readyState: document.readyState,
    sdkReady: clients.some(client => typeof client?.getFeatureGate === 'function'),
  };
})()`;

async function waitForInitialLoad(cdp) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const result = await cdp.send('Runtime.evaluate', {
      expression: pageStatusExpression, returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error('读取原版首次加载状态时出现页面脚本异常');
    const status = result.result?.value;
    if (!status || !isMainDocument(status.url)) {
      throw new Error('原版主窗口已离开应用页面或进入错误页；停止注入，不再重载');
    }
    if (status.readyState === 'complete' && status.sdkReady) return;
    await delay(150);
  }
  throw new Error('45 秒内原版首次页面加载和功能开关 SDK 未就绪；未发送重载');
}

export async function prepareResamplingBreakpoint(cdp) {
  const scripts = new Map();
  const onScript = script => scripts.set(script.scriptId, script.url);
  cdp.on('Debugger.scriptParsed', onScript);
  let breakpointId;
  let onPaused;
  let settle;
  let settled = false;
  const installed = new Promise((resolve, reject) => {
    settle = error => {
      if (settled) return;
      settled = true;
      if (error) reject(error); else resolve();
    };
  });
  installed.catch(() => {});
  async function dispose() {
    if (onPaused) cdp.off('Debugger.paused', onPaused);
    cdp.off('Debugger.scriptParsed', onScript);
    try { if (breakpointId) await cdp.send('Debugger.removeBreakpoint', { breakpointId }); }
    finally {
      await cdp.send('Debugger.disable');
      settle(new Error('页面重载未完成回答重采样的提前挂接'));
    }
  }
  try {
    await cdp.send('Debugger.enable');
    const result = await cdp.send('Runtime.evaluate', { awaitPromise: true, expression: `(async () => {
      const modules = await Promise.all([...document.querySelectorAll('script[type="module"][src]')].map(script => import(script.src)));
      const loaders = [...new Set(modules.flatMap(Object.values).filter(value => typeof value === 'function' && value.c && typeof value.c === 'object'))];
      if (loaders.length !== 1) throw new Error('无法唯一识别模块加载器');
      const setters = [...new Set(Object.values(loaders[0].c).map(module => module.exports)
        .filter(value => value && Object.hasOwn(value, 'appServices') && Object.hasOwn(value, 'setAppServices'))
        .map(value => value.setAppServices))];
      if (setters.length !== 1) throw new Error('无法唯一识别服务初始化入口');
      return setters[0];
    })()` });
    if (result.exceptionDetails || !result.result?.objectId) throw new Error('无法定位原版服务初始化函数');
    let location;
    try {
      const properties = await cdp.send('Runtime.getProperties', { objectId: result.result.objectId, ownProperties: true });
      location = properties.internalProperties?.find(property => property.name === '[[FunctionLocation]]')?.value?.value;
    } finally { await cdp.send('Runtime.releaseObject', { objectId: result.result.objectId }); }
    const url = scripts.get(location?.scriptId);
    if (!location || !url) throw new Error('原版服务初始化函数没有可用的脚本位置');
    const breakpoint = await cdp.send('Debugger.setBreakpointByUrl', {
      url, lineNumber: location.lineNumber, columnNumber: location.columnNumber,
    });
    if (!breakpoint.breakpointId) throw new Error('原版未确认服务初始化断点');
    breakpointId = breakpoint.breakpointId;
    onPaused = async event => {
      if (!event.hitBreakpoints?.includes(breakpointId)) return;
      let error;
      let ignored = false;
      try {
        const prepared = await cdp.send('Debugger.evaluateOnCallFrame', {
          callFrameId: event.callFrames[0].callFrameId,
          expression: 'window.top !== window ? "subframe" : globalThis.__CHATGPT_PREPARE_RESAMPLING__(arguments[0])', returnByValue: true,
        });
        ignored = prepared.result?.value === 'subframe';
        if (prepared.exceptionDetails || (!ignored && prepared.result?.value !== true)) throw new Error('未在原版服务发布前挂接回答重采样');
      } catch (failure) { error = failure; }
      finally {
        try { await cdp.send('Debugger.resume'); } catch (failure) { error ??= failure; }
        if (!ignored || error) settle(error);
      }
    };
    cdp.on('Debugger.paused', onPaused);
    return { installed, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function install(cdp, progress = () => {}, prepareBootstrap = prepareResamplingBreakpoint) {
  await cdp.send('Page.enable');
  const registration = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: hookSource });
  if (!registration.identifier) throw new Error('原版未确认页面启动脚本注册');
  // 调试端点出现不代表 loadURL 已完成；此时重载会取消原版启动并触发错误页。
  progress('页面启动脚本已注册；等待原版首次加载完成和功能开关 SDK 就绪。');
  await waitForInitialLoad(cdp);
  const bootstrap = await prepareBootstrap(cdp);
  progress('已定位当前服务初始化入口，重载时将在会话管理器缓存前挂接回答重采样。');
  progress('原版首次加载完成；现在重载一次主窗口，使钩子先于功能开关缓存安装。');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const loaded = once(cdp, 'Page.loadEventFired', { signal: controller.signal });
    await Promise.all([loaded, cdp.send('Page.reload'), bootstrap.installed]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    await bootstrap.dispose();
  }
  const deadline = Date.now() + 30_000;
  let lastState;
  while (Date.now() < deadline) {
    const result = await cdp.send('Runtime.evaluate', {
      expression: 'globalThis.__CHATGPT_PROVIDER_HOOK__', returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error('读取钩子状态时出现页面脚本异常');
    const state = result.result?.value;
    lastState = state;
    if (state?.error) throw new Error(state.error);
    if (state?.clients > 0 && state.calls > 0) return state;
    await delay(150);
  }
  throw new Error(`钩子未观察到目标开关的真实读取，不能确认生效（已挂接客户端：${lastState?.clients ?? 0}，开关读取：${lastState?.calls ?? 0}）`);
}

function formatGateCalls(state) {
  const counts = state.gateCalls ?? {};
  const parts = HOOK_GATES.filter(gate => counts[gate] > 0).map(gate => `${gate}=${counts[gate]}`);
  return parts.length > 0 ? `（${parts.join(', ')}）` : '';
}

async function waitForRuntimeHook(cdp, key, label) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await cdp.send('Runtime.evaluate', {
      expression: `globalThis.${key}`, returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(`读取${label}适配状态失败`);
    const state = result.result?.value;
    if (state?.error) throw new Error(`${label}适配失败：${state.error}`);
    if (state?.ready) return state;
    await delay(150);
  }
  throw new Error(`15 秒内${label}适配未就绪；其他开关覆盖不代表该功能已生效`);
}

export function waitForPredictionHook(cdp) {
  return waitForRuntimeHook(cdp, '__CHATGPT_PREDICTION_HOOK__', '推荐提示词');
}

export async function waitForResamplingHook(cdp) {
  const state = await waitForRuntimeHook(cdp, '__CHATGPT_RESAMPLING_HOOK__', '回答重采样');
  if (state.preparedBeforeServices !== true) throw new Error('回答重采样挂接晚于原版服务初始化，不能确认 A / B 展示通道');
  return state;
}

export async function main(args = process.argv.slice(2)) {
  if (args.length > 1 || args.some(arg => !['--check', '--status'].includes(arg))) throw new Error('仅支持单独使用 --check 或 --status 参数');
  if (args.includes('--status')) {
    console.log(JSON.stringify(await readBrowserRuntimeStatus(), null, 2));
    return;
  }
  await access(EXECUTABLE, constants.X_OK);
  if (args.includes('--check')) {
    const asset = await verifyInstalledGate();
    console.log(`原版代码匹配：${asset}（已确认 ${HOOK_GATES.join(', ')}）`);
    const labels = {
      adapter: '已接入通用生成适配', 'client-hook': '已覆盖客户端门槛，实际功能仍取决于后端',
      'backend-specific': '原版专用后端或模型协议，未宣称通用支持', region: '账号/服务地区限制',
      unclassified: '新出现的限制，尚未分类',
    };
    const { findings, renderer } = await auditInstalledHooks(`${APP}/Contents/Resources`);
    verifyRenderer(renderer);
    console.log('静态匹配通过，已识别动态模型预设与筛选、标题链接预览、实时差异订阅、会话变更面板和差异解析接口');
    for (const finding of findings) {
      console.log(`provider 审计：${finding.feature} [${finding.reason}] — ${labels[finding.status]}`);
      if (finding.status === 'unclassified') console.log(`来源：${finding.locations.join(', ')}`);
    }
    if (findings.some(finding => finding.status === 'unclassified')) {
      throw new Error('发现未分类的 provider 限制，静态检查不能确认完整兼容，请核对上方来源');
    }
    const browser = await auditBrowserRuntime(APP);
    if (!browser.scripts.length) console.log('浏览器静态检查：未找到可识别的插件脚本，运行时会继续检测；未宣称兼容');
    for (const script of browser.scripts) {
      console.log(`浏览器静态检查：${script.path} — 网站检查=${script.features.siteStatus}，导航阻断=${script.features.navigationBlocked}（尚未执行实际请求）`);
    }
    for (const [feature, limitation] of Object.entries(browser.native)) console.log(`浏览器兼容边界：${feature} — ${limitation.status}，${limitation.reason}`);
    console.log('检查通过；未启动应用、未连接调试端口、未修改文件。');
    return;
  }
  // 正常启动不依赖版本或打包源码；由安装后的真实 SDK 读取确认钩子生效。
  try {
    await execFileAsync('/usr/bin/pgrep', ['-f', '^/Applications/ChatGPT[.]app/Contents/MacOS/ChatGPT([[:space:]]|$)']);
    throw new Error('请先保存工作并用 ⌘Q 完全退出 ChatGPT，再双击启动器。');
  } catch (error) { if (error.code !== 1) throw error; }
  const port = await freePort();
  console.log(`启动原版；调试端口仅供本机连接：127.0.0.1:${port}`);
  console.log('正在准备主窗口，请暂时不要输入。');
  // 通过 LaunchServices 启动，让 ChatGPT.app 使用自身 OpenAI 官方签名承担 TCC 权限，避免重打包启动器后反复弹窗。
  const child = spawn('/usr/bin/open', [
    '-W', '-a', APP, '--args',
    '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
    `--remote-allow-origins=http://127.0.0.1:${port}`,
  ], { stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let cdp;
  let browserController;
  try {
    const target = await Promise.race([waitForTarget(port, child), exited.then(() => { throw new Error('原版启动进程提前退出'); })]);
    cdp = await Cdp.connect(target.webSocketDebuggerUrl, port);
    browserController = new BrowserRuntimeController({ app: APP, connect: Cdp.connect,
      log: message => console.log(`[ChatGPTHooks] ${message}`) }).start();
    cdp.on('Runtime.consoleAPICalled', event => {
      const message = event.args?.map(argument => argument.value).filter(value => typeof value === 'string').join(' ');
      if (message?.startsWith('[ChatGPTHooks]')) console.log(message);
    });
    await cdp.send('Runtime.enable');
    const state = await install(cdp, message => console.log(message));
    console.log(`功能开关已覆盖，原版实际读取 ${state.calls} 次${formatGateCalls(state)}。`);
    console.log('已覆盖自定义 provider 和 Git Review 开关，实时差异通过原版会话订阅读取');
    await waitForRuntimeHook(cdp, '__CHATGPT_SESSION_CHANGES_HOOK__', '常驻修改文件入口');
    console.log('已开始监听会话输入框，打开项目会话后按原版历史分页汇总修改，点击入口可查看各轮变更');
    await waitForPredictionHook(cdp);
    console.log('推荐提示词适配已挂接；按会话主机和 provider 使用原版短文本生成服务，仍需原版设置和服务端总开关开放。');
    await waitForResamplingHook(cdp);
    console.log('回答重采样适配已挂接；自定义 provider 的最新完整回答可手动生成备选，自动生成仍遵循原版模型映射。');
    console.log('provider 配置、请求地址及模型参数均未修改。正常退出 ChatGPT 即可结束本次覆盖。');
    console.log('浏览器运行时正在监视本应用的官方 Node kernel；插件加载后在内存适配网站检查和导航阻断，进程重建后自动重新挂接。');
    console.log('原生 Computer Use URL / 应用策略仍未覆盖；使用 node launcher.mjs --status 查看挂接、实际调用计数和不兼容原因。');
    const ending = await exited;
    if (ending.code !== 0) throw new Error(`原版异常退出：${ending.signal ?? ending.code}`);
  } finally {
    await browserController?.stop();
    cdp?.close();
    if (child.exitCode === null && child.signalCode === null) {
      console.error('原版仍在运行；退出原版才会关闭本次调试端口。启动器不会强制结束你的应用。');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(`启动器失败：${error.message}`); process.exitCode = 1; });
}
