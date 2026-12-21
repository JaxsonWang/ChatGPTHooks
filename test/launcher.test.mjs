import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { context, sdk, providerGate, reviewGate } from './sdk.mjs';
import { Cdp, selectTarget } from '../src/launcher/cdp.mjs';
import { install, pageStatusExpression, waitForPredictionHook, waitForResamplingHook } from '../src/launcher/install.mjs';
import { prepareResamplingBreakpoint } from '../src/launcher/bootstrap.mjs';

async function preparedBootstrap() { return { installed: Promise.resolve(), dispose: async () => {} }; }

class Socket extends EventTarget {
  constructor(reply) { super(); this.reply = reply; }
  send(text) { this.reply(JSON.parse(text), this); }
  message(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
  close() { this.dispatchEvent(new Event('close')); }
}

test('未来客户端源码无法读取时仍启动应用，仅显式 --check 读取源码', async () => {
  // 在独立进程中模拟系统边界，不启动、退出或连接用户正在使用的客户端。
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    let sourceReads = 0;
    let launches = 0;
    fs.access = async path => assert.equal(path, '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT');
    fs.open = async () => {
      sourceReads += 1;
      throw new Error('模拟未来客户端资源结构变化');
    };
    childProcess.execFile = (path, args, callback) => {
      assert.equal(path, '/usr/bin/pgrep');
      callback(Object.assign(new Error('没有运行中的客户端'), { code: 1 }));
    };
    childProcess.spawn = (path, args) => {
      assert.equal(path, '/usr/bin/open');
      assert.deepEqual(args.slice(0, 4), ['-W', '-a', '/Applications/ChatGPT.app', '--args']);
      assert.equal(args[4], '--remote-debugging-address=127.0.0.1');
      assert.match(args[5], /^--remote-debugging-port=\\d+$/);
      assert.match(args[6], /^--remote-allow-origins=http:\\/\\/127\\.0\\.0\\.1:\\d+$/);
      launches += 1;
      const child = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null });
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    };
    syncBuiltinESMExports();
    const { main } = await import(${JSON.stringify(new URL('../launcher.mjs', import.meta.url).href)});
    await assert.rejects(main([]), /原版.*退出/);
    assert.equal(launches, 1, '源码结构变化不得阻止启动应用');
    assert.equal(sourceReads, 0, '正常启动不得读取安装包源码');
    await assert.rejects(main(['--check']), /模拟未来客户端资源结构变化/);
    assert.equal(sourceReads, 1, '只有显式静态诊断才读取源码');
    assert.equal(launches, 1, '静态诊断不得启动应用');
  `]);
});

test('启动器区分推荐适配挂接成功与失败', async () => {
  for (const value of [{ ready: true }, { ready: false, error: '接口变更' }]) {
    const cdp = { send: async () => ({ result: { value } }) };
    if (value.ready) assert.equal(await waitForPredictionHook(cdp), value);
    else await assert.rejects(waitForPredictionHook(cdp), /接口变更/);
  }
});

test('启动器单独确认重采样状态，不把推荐已就绪当作重采样成功', async () => {
  for (const state of [{ ready: true, preparedBeforeServices: true }, { ready: false, error: '重采样服务接口变化' }, { ready: true, preparedBeforeServices: false }]) {
    const cdp = { send: async (_method, params) => {
      assert.equal(params.expression, 'globalThis.__CHATGPT_RESAMPLING_HOOK__');
      return { result: { value: state } };
    } };
    if (state.ready && state.preparedBeforeServices) assert.equal(await waitForResamplingHook(cdp), state);
    else await assert.rejects(waitForResamplingHook(cdp), /重采样服务接口变化|挂接晚于原版服务初始化/);
  }
});

test('CDP 正确区分响应、协议错误、超时及连接断开', async () => {
  const socket = new Socket((message, self) => {
    if (message.method === 'ok') queueMicrotask(() => self.message({ id: message.id, result: { value: 1 } }));
    if (message.method === 'bad') queueMicrotask(() => self.message({ id: message.id, error: { message: '拒绝请求' } }));
  });
  const cdp = new Cdp(socket, 20);
  assert.deepEqual(await cdp.send('ok'), { value: 1 });
  await assert.rejects(cdp.send('bad'), /拒绝请求/);
  await assert.rejects(cdp.send('timeout'), /超时/);
  const waiting = cdp.send('wait');
  socket.close();
  await assert.rejects(waiting, /连接已关闭/);
  assert.equal(cdp.pending.size, 0);
});

test('拒绝连接非本机的 WebSocket 地址', async () => {
  await assert.rejects(Cdp.connect('ws://example.com:9222/devtools/page/1', 9222), /非本次启动/);
  await assert.rejects(Cdp.connect('ws://127.0.0.1:9223/devtools/page/1', 9222), /非本次启动/);
});

test('只选择原版主窗口，不选择网页、桌宠、Spotlight、听写或快捷聊天', () => {
  const target = url => ({ type: 'page', url, webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/1' });
  const main = target('app://-/index.html');
  assert.equal(selectTarget([
    target(''),
    target('https://chatgpt.com'),
    target('app://-/detached-window.html'),
    target('app://-/index.html?initialRoute=/avatar-overlay'),
    target('app://-/index.html?initialRoute=/chatgpt/quick-chat'),
    target('app://-/index.html?initialRoute=/spotlight'),
    target('app://-/index.html?initialRoute=/dictation'),
    target('app://-/index.html?initialRoute=/global-dictation'),
    main,
  ]), main);
});

test('首次加载和 SDK 均就绪后才重载，防止取消原版 loadURL', async () => {
  let scope = context();
  let registered;
  let statusReads = 0;
  let initialLoadFinished = false;
  const methods = [];
  const socket = new Socket((message, self) => {
    methods.push(message.method);
    let result = {};
    if (message.method === 'Page.addScriptToEvaluateOnNewDocument') {
      registered = message.params.source;
      result = { identifier: 'local-test' };
    }
    if (message.method === 'Page.reload') {
      assert.equal(initialLoadFinished, true, '不得打断首次加载');
      assert.equal(statusReads, 3, '页面加载和 SDK 任一未就绪时均不得重载');
      scope = context();
      vm.runInContext(registered, scope);
      scope.__STATSIG__ = { firstInstance: sdk(scope) };
      assert.equal(scope.__STATSIG__.firstInstance.getFeatureGate(providerGate).value, false);
      assert.equal(scope.__STATSIG__.firstInstance.getFeatureGate(reviewGate).value, false);
    }
    if (message.method === 'Runtime.evaluate') {
      if (message.params.expression === pageStatusExpression) {
        statusReads += 1;
        scope.location = { href: 'app://-/index.html' };
        scope.document = { readyState: statusReads === 1 ? 'loading' : 'complete' };
        scope.__STATSIG__ = statusReads === 2 ? {} : { firstInstance: sdk(scope) };
        initialLoadFinished = statusReads >= 2;
      }
      const value = vm.runInContext(message.params.expression, scope);
      result = { result: { value: JSON.parse(JSON.stringify(value)) } };
    }
    queueMicrotask(() => {
      self.message({ id: message.id, result });
      if (message.method === 'Page.reload') self.message({ method: 'Page.loadEventFired', params: {} });
    });
  });
  const state = await install(new Cdp(socket), undefined, preparedBootstrap);
  assert.deepEqual(state.gateCalls, { [providerGate]: 1, [reviewGate]: 1 });
  assert.deepEqual(methods, [
    'Page.enable', 'Page.addScriptToEvaluateOnNewDocument',
    'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.evaluate',
    'Page.reload', 'Runtime.evaluate',
  ]);
});

test('首次加载已经完成时不等待新的 load 事件，仍能安装钩子', async () => {
  const methods = [];
  const socket = new Socket((message, self) => {
    methods.push(message.method);
    let result = {};
    if (message.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'test' };
    if (message.method === 'Runtime.evaluate') {
      result = { result: { value: message.params.expression === pageStatusExpression
        ? { url: 'app://-/index.html', readyState: 'complete', sdkReady: true }
        : { clients: 1, calls: 1, gateCalls: { [providerGate]: 1 }, error: null } } };
    }
    queueMicrotask(() => {
      self.message({ id: message.id, result });
      if (message.method === 'Page.reload') self.message({ method: 'Page.loadEventFired', params: {} });
    });
  });
  await install(new Cdp(socket), undefined, preparedBootstrap);
  assert.equal(methods.filter(method => method === 'Page.reload').length, 1);
});

test('已经进入错误页时明确停止，不再重载或误报覆盖成功', async () => {
  const methods = [];
  const socket = new Socket((message, self) => {
    methods.push(message.method);
    const result = message.method === 'Page.addScriptToEvaluateOnNewDocument'
      ? { identifier: 'test' }
      : message.method === 'Runtime.evaluate'
        ? { result: { value: { url: 'data:text/html,Something went wrong', readyState: 'complete', sdkReady: false } } }
        : {};
    queueMicrotask(() => self.message({ id: message.id, result }));
  });
  await assert.rejects(install(new Cdp(socket), undefined, preparedBootstrap), /进入错误页/);
  assert.equal(methods.includes('Page.reload'), false);
});

test('重载被协议拒绝时移除加载监听器并保留原始错误', async () => {
  const socket = new Socket((message, self) => {
    queueMicrotask(() => {
      if (message.method === 'Page.reload') {
        self.message({ id: message.id, error: { message: '重载被拒绝' } });
        return;
      }
      const result = message.method === 'Page.addScriptToEvaluateOnNewDocument'
        ? { identifier: 'test' }
        : message.method === 'Runtime.evaluate'
          ? { result: { value: { url: 'app://-/index.html', readyState: 'complete', sdkReady: true } } }
          : {};
      self.message({ id: message.id, result });
    });
  });
  const cdp = new Cdp(socket);
  await assert.rejects(install(cdp, undefined, preparedBootstrap), /重载被拒绝/);
  assert.equal(cdp.listenerCount('Page.loadEventFired'), 0);
});

test('按真实初始化函数位置提前挂接，成功与失败都恢复执行并移除调试断点', async () => {
  for (const success of [true, false]) {
    const methods = [];
    const socket = new Socket((message, self) => {
      methods.push(message.method);
      let result = {};
      if (message.method === 'Runtime.evaluate') result = { result: { objectId: 'setter-function' } };
      if (message.method === 'Runtime.getProperties') result = { internalProperties: [
        { name: '[[FunctionLocation]]', value: { value: { scriptId: 'current-script', lineNumber: 2, columnNumber: 33 } } },
      ] };
      if (message.method === 'Debugger.setBreakpointByUrl') {
        assert.equal(message.params.url, 'app://-/renamed-chunk.js');
        assert.equal(message.params.columnNumber, 33);
        result = { breakpointId: 'bootstrap-breakpoint' };
      }
      if (message.method === 'Debugger.evaluateOnCallFrame') {
        assert.equal(message.params.expression, 'window.top !== window ? "subframe" : globalThis.__CHATGPT_PREPARE_RESAMPLING__(arguments[0])');
        result = { result: { value: message.params.callFrameId === 'subframe-frame' ? 'subframe' : success } };
      }
      queueMicrotask(() => {
        if (message.method === 'Debugger.enable') self.message({ method: 'Debugger.scriptParsed', params: { scriptId: 'current-script', url: 'app://-/renamed-chunk.js' } });
        self.message({ id: message.id, result });
      });
    });
    const cdp = new Cdp(socket);
    const bootstrap = await prepareResamplingBreakpoint(cdp);
    let completed = false;
    bootstrap.installed.then(() => { completed = true; }, () => { completed = true; });
    cdp.emit('Debugger.paused', { hitBreakpoints: ['bootstrap-breakpoint'], callFrames: [{ callFrameId: 'subframe-frame' }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, false, '子页面不得被误认为主窗口已提前挂接');
    cdp.emit('Debugger.paused', { hitBreakpoints: ['bootstrap-breakpoint'], callFrames: [{ callFrameId: 'init-frame' }] });
    if (success) await bootstrap.installed;
    else await assert.rejects(bootstrap.installed, /服务发布前/);
    await bootstrap.dispose();
    assert.equal(methods.filter(method => method === 'Debugger.resume').length, 2);
    assert.ok(methods.includes('Debugger.removeBreakpoint'));
    assert.equal(methods.at(-1), 'Debugger.disable');
    assert.equal(cdp.listenerCount('Debugger.paused'), 0);
  }
});
