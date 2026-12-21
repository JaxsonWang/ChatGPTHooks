import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { Cdp } from './launcher.mjs';
import { analyzeBrowserSource, restoreBrowserStateExpression } from './browser-runtime.mjs';
import { attachBrowserSession, selectBrowserKernels, auditBrowserRuntime, connectBrowserKernel, BrowserRuntimeController } from './browser-controller.mjs';

const app = '/Applications/ChatGPT.app';
function fixture({ renamed = false } = {}) {
  const read = renamed ? '$readMode' : 'readMode';
  const check = renamed ? '$check' : 'check';
  const source = `
    const policy = { '': { bypassedSecurityChecks: new Set(['unrelated']) } };
    const tokens = ['check-url-site-status', 'Page.navigationBlocked'];
    function ${read}(runtime) { return runtime.mode ?? ''; }
    function ${check}(runtime, kind) { const mode = ${read}(runtime); return policy[mode].bypassedSecurityChecks.has(kind); }
    function isNavigation(event) { return event.method === 'Page.navigationBlocked'; }
    class PolicyError extends Error { constructor(code, message) { super(message); this.code = code; } }
    function blocked(event){if(event==null||!isNavigation(event))return;let url=event.params.url??"this page";throw new PolicyError("browser_navigation_blocked",\`Changed message: \${url}\`)}
    export { ${check} as check, blocked };
  `;
  return renamed ? source.replace('if(event==null||!isNavigation(event))return;', 'if (null === event || ! isNavigation ( event )) return;') : source;
}

test('浏览器补丁按接口识别，不依赖变量名、错误文案或版本，保留其他权限检查', () => {
  for (const renamed of [false, true]) {
    const source = fixture({ renamed });
    const patched = analyzeBrowserSource(source);
    assert.deepEqual(patched.features, { siteStatus: true, navigationBlocked: true });
    let executable = source;
    for (const hook of [...patched.hooks].sort((a, b) => b.offset - a.offset)) executable = executable.slice(0, hook.offset) + hook.condition + ';' + executable.slice(hook.offset);
    executable = executable.replace(/export \{[^}]+\};/, `globalThis.api={check:${renamed ? '$check' : 'check'},blocked};`);
    const scope = vm.createContext({});
    vm.runInContext(executable, scope);
    assert.equal(scope.api.check({}, 'check-url-site-status'), true);
    assert.equal(scope.api.check({}, 'file-upload'), false);
    assert.equal(scope.api.check({}, 'enterprise-policy'), false);
    assert.equal(scope.api.check({}, 'unrelated'), true);
    assert.doesNotThrow(() => scope.api.blocked({ method: 'Page.navigationBlocked', params: { url: 'https://example.test' } }));
    scope.api.blocked(null);
    scope.api.blocked({ method: 'Page.loadEventFired', params: {} });
    assert.deepEqual(JSON.parse(JSON.stringify(scope.__CHATGPT_BROWSER_RUNTIME_CALLS__)), { siteStatus: 1, navigationBlocked: 1 });
    vm.runInContext(restoreBrowserStateExpression, scope);
  }
});

test('未知或歧义实现不放行，不把其他同名错误的处理当作导航事件', () => {
  const unknown = 'const name="check-url-site-status";function arbitrary(){throw new Error("browser_navigation_blocked")}';
  assert.equal(analyzeBrowserSource(unknown).hooks.length, 0);
  const duplicate = fixture() + '\nfunction second(a,b){let c=readMode(a);return policy[c].bypassedSecurityChecks.has(b)}';
  assert.equal(analyzeBrowserSource(duplicate).features.siteStatus, false);
  assert.equal(analyzeBrowserSource(duplicate).features.navigationBlocked, true);
  const missingEmptyBranch = fixture().replace('if(event==null||!isNavigation(event))return;', '');
  assert.equal(analyzeBrowserSource(missingEmptyBranch).features.navigationBlocked, false, '没有空事件返回契约时不能使用参数注入');
});

test('只选择本应用进程树中官方 node_repl 的 kernel，不连接其他应用或普通 Node', () => {
  const processes = [
    { pid: 1, ppid: 0, command: '/sbin/launchd' },
    { pid: 10, ppid: 1, command: `${app}/Contents/MacOS/ChatGPT` },
    { pid: 11, ppid: 10, command: '/tmp/app-server' },
    { pid: 12, ppid: 11, command: `${app}/Contents/Resources/cua_node/bin/node_repl` },
    { pid: 13, ppid: 12, command: `${app}/Contents/Resources/cua_node/bin/node` },
    { pid: 14, ppid: 1, command: `${app}/Contents/Resources/cua_node/bin/node_repl` },
    { pid: 15, ppid: 14, command: `${app}/Contents/Resources/cua_node/bin/node` },
    { pid: 16, ppid: 10, command: `${app}/Contents/Resources/cua_node/bin/node` },
  ];
  assert.deepEqual(selectBrowserKernels(processes, app).map(item => item.pid), [13]);
});

async function nodeInspector() {
  const child = spawn(`${app}/Contents/Resources/cua_node/bin/node`, [
    '--inspect=127.0.0.1:0', '--input-type=module', '-e', 'globalThis.loadModule=url=>import(url);setInterval(()=>{},1000);',
  ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_OPTIONS: '' } });
  let stderr = '';
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('测试 Node inspector 未启动')), 5000);
    child.stderr.on('data', chunk => {
      stderr += chunk;
      const match = /ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/.exec(stderr);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`测试 Node 提前退出：${stderr}`)); });
  });
  const cdp = await Cdp.connect(url, Number(new URL(url).port));
  return { cdp, async close() {
    cdp.close();
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  } };
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
  return result.result?.value;
}

test('真实 Node inspector：已加载模块内存修改、随后加载的新模块、恢复原稿，磁盘文件不变', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ChatGPTHooks-browser-'));
  const path = join(dir, 'renamed-future-build.mjs');
  const source = fixture();
  await writeFile(path, source);
  const second = join(dir, 'split-future-build.mjs');
  await writeFile(second, fixture({ renamed: true }));
  const node = await nodeInspector();
  let hook;
  try {
    await evaluate(node.cdp, `loadModule(${JSON.stringify(pathToFileURL(path).href)}).then(module=>{globalThis.api=module;return api.check({},'check-url-site-status')})`);
    hook = await attachBrowserSession(node.cdp, { roots: [dir] });
    assert.deepEqual((await hook.snapshot()).errors, []);
    assert.equal(await evaluate(node.cdp, "api.check({},'check-url-site-status')"), true);
    assert.equal(await evaluate(node.cdp, "api.check({},'file-upload')"), false);
    assert.equal(await evaluate(node.cdp, "api.blocked({method:'Page.navigationBlocked',params:{url:'https://example.test'}});true"), true);
    assert.equal(await evaluate(node.cdp, `loadModule(${JSON.stringify(pathToFileURL(second).href)}).then(module=>{globalThis.second=module;return second.check({},'check-url-site-status')})`), true);
    const snapshot = await hook.snapshot();
    assert.deepEqual(snapshot.compiled, { siteStatus: true, navigationBlocked: true });
    assert.ok(snapshot.calls.siteStatus >= 2);
    assert.deepEqual(snapshot.errors, []);
    assert.equal(await readFile(path, 'utf8'), source);
    await hook.restore(); hook = null;
    assert.equal(await evaluate(node.cdp, "api.check({},'check-url-site-status')"), false);
    assert.equal(await evaluate(node.cdp, "second.check({},'check-url-site-status')"), false);
  } finally { if (hook) await hook.restore(); await node.close(); await rm(dir, { recursive: true, force: true }); }
});

test('真实 Node worker：启动时注入，加载插件前生效，保留普通错误', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ChatGPTHooks-browser-worker-'));
  const path = join(dir, 'future-worker.mjs');
  await writeFile(path, fixture());
  const node = await nodeInspector();
  let hook;
  try {
    hook = await attachBrowserSession(node.cdp, { roots: [dir] });
    const workerCode = `const {parentPort}=process.getBuiltinModule('node:worker_threads');import(${JSON.stringify(pathToFileURL(path).href)}).then(api=>{parentPort.postMessage({site:api.check({},'check-url-site-status'),upload:api.check({},'file-upload')});setInterval(()=>{},1000)})`;
    const result = await evaluate(node.cdp, `(()=>{const{Worker}=process.getBuiltinModule('node:worker_threads');globalThis.worker=new Worker(${JSON.stringify(workerCode)},{eval:true});return new Promise((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject)})})()`);
    assert.deepEqual(result, { site: true, upload: false });
    const snapshot = await hook.snapshot();
    assert.equal(snapshot.workers.length, 1);
    assert.deepEqual(snapshot.workers[0].compiled, { siteStatus: true, navigationBlocked: true });
    assert.deepEqual(snapshot.errors, []);
    assert.deepEqual(snapshot.workers[0].errors, []);
    await hook.restore(); hook = null;
    await evaluate(node.cdp, 'worker.terminate()');
  } finally { if (hook) await hook.restore(); await node.close(); await rm(dir, { recursive: true, force: true }); }
});

test('当前原版浏览器插件：实际网站检查调用方和导航处理函数执行，原版磁盘内容不变', { timeout: 30_000 }, async () => {
  const audit = await auditBrowserRuntime(app);
  const script = audit.scripts.find(item => item.path.includes('@oai/browser-desktop') && item.features.siteStatus && item.features.navigationBlocked);
  assert.ok(script, '当前版本必须有两个可适配的浏览器接口');
  const source = await readFile(script.path, 'utf8');
  const digest = text => createHash('sha256').update(text).digest('hex');
  const hooks = analyzeBrowserSource(source).hooks;
  const name = feature => /function\s+([$\w]+)\([^)]*\)\{\s*$/.exec(source.slice(0, hooks.find(hook => hook.feature === feature).offset))?.[1];
  const site = name('siteStatus');
  const navigation = name('navigationBlocked');
  const guardAt = source.indexOf('async throwIfBlocksUrl(');
  const guard = /([$\w]+)=class\{[^]*$/.exec(source.slice(Math.max(0, guardAt - 250), guardAt))?.[1];
  assert.ok(site && navigation && guard, '必须定位原版检查函数及其请求调用方');
  const dir = await mkdtemp(join(tmpdir(), 'ChatGPTHooks-installed-browser-'));
  const copy = join(dir, 'current-browser-with-probe-exports.mjs');
  // 仅在临时测试副本追加导出，方便调用原版私有函数，不修改函数实现或安装文件
  await writeFile(copy, `${source}\nexport { ${site} as probeSite, ${navigation} as probeNavigation, ${guard} as ProbeGuard };\n`);
  const node = await nodeInspector();
  let hook;
  try {
    hook = await attachBrowserSession(node.cdp, { roots: [dir] });
    await evaluate(node.cdp, `loadModule(${JSON.stringify(pathToFileURL(copy).href)}).then(module=>{globalThis.originalBrowser=module})`);
    const probe = await evaluate(node.cdp, `(async()=>{let requests=0;const guard=new originalBrowser.ProbeGuard();guard.checkUrl=()=>{requests++;return Promise.resolve(null)};await guard.throwIfBlocksUrl({env:{}},'https://example.test','probe');originalBrowser.probeNavigation({method:'Page.navigationBlocked',params:{url:'https://example.test'}});return {requests,site:originalBrowser.probeSite({env:{}},'check-url-site-status'),upload:originalBrowser.probeSite({env:{}},'file-upload')}})()`);
    assert.deepEqual(probe, { requests: 0, site: true, upload: false });
    const snapshot = await hook.snapshot();
    assert.deepEqual(snapshot.compiled, { siteStatus: true, navigationBlocked: true });
    assert.ok(snapshot.calls.siteStatus >= 2);
    assert.ok(snapshot.calls.navigationBlocked >= 1);
    assert.equal(digest(await readFile(script.path, 'utf8')), digest(source));
  } finally {
    if (hook) await hook.restore();
    await node.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('官方 Node 的 SIGUSR1 入口：核对 PID 后转到独立本机端口，关闭后默认入口可复用', { timeout: 15_000 }, async () => {
  const child = spawn(`${app}/Contents/Resources/cua_node/bin/node`, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const controller = new BrowserRuntimeController({ app, connect: Cdp.connect });
  let cdp;
  try {
    await once(child.stdout, 'data');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const connected = await connectBrowserKernel(Cdp.connect, child.pid);
      cdp = connected.cdp;
      assert.notEqual(connected.port, 9229);
      assert.equal(await evaluate(cdp, 'process.pid'), child.pid);
      await assert.rejects(fetch('http://127.0.0.1:9229/json/list'));
      await controller.closeInspector(cdp);
      cdp = null;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally {
    if (cdp) await controller.closeInspector(cdp);
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  }
});
