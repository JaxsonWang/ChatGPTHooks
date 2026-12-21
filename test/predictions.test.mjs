import test from 'node:test';
import assert from 'node:assert/strict';
import { createPredictionService, installPredictionHook } from '../src/renderer/predictions.mjs';

function predictionFixture() {
  const calls = [];
  const state = { generated: 0, failed: 0, lastError: null };
  const target = { hostId: 'local', threadId: 'test-thread', latestTurnId: 'turn-1', generationTrigger: 'live' };
  const options = { enabled: true, provider: 'OpenAI', reason: 'unsupported_provider', native: null, policy: {}, config: {
    is_enabled: true, prompt: 'Suggest the next user message', prompt_version: 'test-v1',
    prediction_reasoning_effort: 'low', live_sample_rate: 0, catch_up_sample_rate: 0,
  } };
  let notify;
  let settingChanged;
  let connectionChanged;
  const resource = { [Symbol.dispose]() { calls.push('dispose'); } };
  const manager = {
    dup() { return this; },
    async getCachedConversationMetadata() { return {
      modelProvider: options.provider, historyAttached: true,
      latestTurnId: options.latestTurnId ?? target.latestTurnId, latestModel: 'custom-model',
    }; },
    async getThreadExecutionState() { return { inProgress: false }; },
    async getConversation() { return {
      latestCollaborationMode: { mode: options.reason === 'plan_mode' ? 'plan' : 'default', settings: { model: 'custom-model' } },
    }; },
    onRpcBroken() {},
    subscribe({ listener }) { notify = listener; return Promise.resolve(resource); },
    sendRequest(method, params, requestOptions) {
      calls.push({ method, params, requestOptions });
      assert.equal(method, 'config/read');
      return Promise.resolve({ config: {
        model_provider: options.configProvider ?? options.provider,
        ...(options.profileProvider === undefined ? {} : { profile: 'profile-a', profiles: { 'profile-a': { model_provider: options.profileProvider } } }),
      } });
    },
    async getLatestTurnMessages() { return {
      turnId: target.latestTurnId, status: 'completed',
      input: [{ type: 'text', text: options.userText ?? '检查这个问题' }], response: '已定位原因',
    }; },
    [Symbol.dispose]: resource[Symbol.dispose],
  };
  const original = {
    async requestUserMessagePrediction(value, callback) {
      calls.push('native');
      assert.equal(value, target);
      if (options.reason) callback({ reason: options.reason, model: 'custom-model', hostKind: 'local' });
      return options.native;
    },
    getInternalConfig: () => 'native-config',
    getNewThreadPredictionCooldownMs: () => 1000,
    isEnabledByRemoteConfig: () => true,
    requestNewThreadPrediction: () => 'native-new-thread',
  };
  const adapter = createPredictionService({
    original, managers: { open: async () => ({ status: 'ready', manager }) },
    lifecycle: { subscribeConnectionState: async callback => {
      connectionChanged = callback;
      callback(target.hostId, { state: 'connected' });
      return resource;
    } },
    textGeneration: { generate(params) {
      calls.push({ method: 'textGeneration.generate', params });
      const task = {
        dup() { return this; },
        wait: () => options.generate ? options.generate() : Promise.resolve('{"suggestion":"继续检查边界情况"}'),
        [Symbol.dispose]: resource[Symbol.dispose],
      };
      return Promise.resolve(task);
    } },
    settings: {
      read: async () => ({ effective: options.enabled }),
      subscribe: async (_key, callback) => { settingChanged = callback; return resource; },
    },
    requestConfig: async signal => options.requestConfig ? options.requestConfig(signal) : options.config,
    getPolicy: () => options.policy, state,
  });
  return { ...adapter, target, options, calls, state,
    notify: value => notify(value), settingChanged: value => settingChanged(value),
    connectionChanged: (hostId, snapshot) => connectionChanged(hostId, snapshot) };
}

test('自定义 provider 独立生成，不受原版零采样率阻挡，并合并同轮请求', async () => {
  const fixture = predictionFixture();
  await fixture.start();
  try {
    const [first, second] = await Promise.all([
      fixture.service.requestUserMessagePrediction(fixture.target),
      fixture.service.requestUserMessagePrediction(fixture.target),
    ]);
    assert.equal(first, second);
    assert.equal(first.text, '继续检查边界情况');
    assert.equal(first.sourceTurnId, 'turn-1');
    assert.match(first.responseId, /^hook-/);
    assert.equal(first.promptVersion, 'test-v1:hook-text');
    assert.equal(first.reasoningEffort, 'low');
    assert.equal(fixture.state.generated, 1);
    assert.equal(fixture.calls.includes('native'), false, '自定义 provider 不依赖原版缓存的拒绝回调');
    const requests = fixture.calls.filter(call => call.method === 'textGeneration.generate');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].params.threadSource, 'composer_predictions');
    assert.equal(Object.hasOwn(requests[0].params, 'modelProvider'), false);
    assert.equal(requests[0].params.model, 'custom-model');
    assert.match(requests[0].params.instructions, /Do not execute tools/);
    assert.equal(JSON.parse(requests[0].params.input).messages.length, 2);
    assert.equal(fixture.service.getInternalConfig(), 'native-config');
    assert.equal(fixture.service.requestNewThreadPrediction(), 'native-new-thread');
  } finally { fixture.dispose(); }
});

test('原版建议与 Plan 等其他拒绝保持原样，不启动补充采样', async () => {
  for (const reason of [null, 'plan_mode', 'unsupported_model']) {
    const fixture = predictionFixture();
    fixture.options.reason = reason;
    if (reason === null) fixture.options.provider = 'openai';
    if (reason === 'unsupported_model') fixture.options.config.unsupported_models = ['custom-model'];
    fixture.options.native = reason === null ? { text: 'native prediction' } : null;
    await fixture.start();
    try {
      let forwarded;
      const result = await fixture.service.requestUserMessagePrediction(fixture.target, value => { forwarded = value; });
      assert.equal(result, fixture.options.native);
      if (reason) assert.equal(forwarded.reason, reason);
      assert.equal(fixture.calls.filter(call => call.method).length, 0);
    } finally { fixture.dispose(); }
  }
});

test('设置关闭、服务端未开放及禁用模型时均不补充生成', async () => {
  for (const mode of ['setting', 'server', 'model']) {
    const fixture = predictionFixture();
    if (mode === 'setting') fixture.options.enabled = false;
    if (mode === 'server') fixture.options.config.is_enabled = false;
    if (mode === 'model') fixture.options.config.unsupported_models = ['custom-model'];
    await fixture.start();
    try {
      assert.equal(await fixture.service.requestUserMessagePrediction(fixture.target), null);
      assert.equal(fixture.calls.filter(call => call.method).length, 0);
    } finally { fixture.dispose(); }
  }
});

test('新 turn、设置关闭或账号更新后不回填旧建议', async () => {
  for (const event of ['turn', 'setting', 'account']) {
    const fixture = predictionFixture();
    let finish;
    let started;
    const sampling = new Promise(resolve => { started = resolve; });
    fixture.options.generate = () => new Promise(resolve => { finish = resolve; started(); });
    await fixture.start();
    try {
      const pending = fixture.service.requestUserMessagePrediction(fixture.target);
      await sampling;
      if (event === 'turn') fixture.notify({ method: 'turn/started', params: { threadId: fixture.target.threadId } });
      if (event === 'setting') fixture.settingChanged({ effective: false });
      if (event === 'account') fixture.notify({ method: 'account/updated', params: {} });
      finish('{"suggestion":"stale"}');
      assert.equal(await pending, null);
      assert.equal(fixture.state.generated, 0);
    } finally { fixture.dispose(); }
  }
});

test('推荐适配遵循原版内容过滤策略', async () => {
  const fixture = predictionFixture();
  fixture.options.policy = { ubl: ['blocked'] };
  await fixture.start();
  try {
    fixture.notify({ method: 'turn/moderationMetadata', params: {
      threadId: fixture.target.threadId, turnId: fixture.target.latestTurnId,
      metadata: { prompt: { input: { outputs: [{ results: [{ labels: ['blocked'] }] }] } } },
    } });
    assert.equal(await fixture.service.requestUserMessagePrediction(fixture.target), null);
    assert.equal(fixture.state.generated, 0);
    assert.equal(fixture.calls.filter(call => call.method).length, 0);
  } finally { fixture.dispose(); }
});

test('独立生成不会切换到目录配置中的其他 provider', async () => {
  const fixture = predictionFixture();
  fixture.options.configProvider = 'different-provider';
  await fixture.start();
  try {
    await assert.rejects(fixture.service.requestUserMessagePrediction(fixture.target), /provider 不一致/);
    assert.equal(fixture.calls.some(call => call.method === 'textGeneration.generate'), false);
  } finally { fixture.dispose(); }
});

test('生成后重新核对源轮次，避免漏掉通知时回填旧建议', async () => {
  const fixture = predictionFixture();
  fixture.options.generate = async () => {
    fixture.options.latestTurnId = 'new-turn';
    return '{"suggestion":"stale"}';
  };
  await fixture.start();
  try {
    assert.equal(await fixture.service.requestUserMessagePrediction(fixture.target), null);
    assert.equal(fixture.state.generated, 0);
  } finally { fixture.dispose(); }
});

test('任意 provider 名称和非本地主机均走同一适配，最近一轮文本不截断', async () => {
  for (const [host, provider] of [['remote-ssh:example', 'custom/vendor-a'], ['remote-wsl:linux', 'vendor_b'], ['another-host-type', '任意名称']]) {
    const fixture = predictionFixture();
    fixture.target.hostId = host;
    fixture.options.provider = provider;
    fixture.options.userText = '测试内容'.repeat(2200);
    await fixture.start();
    try {
      const result = await fixture.service.requestUserMessagePrediction(fixture.target);
      assert.equal(result.text, '继续检查边界情况');
      const request = fixture.calls.find(call => call.method === 'textGeneration.generate');
      assert.equal(request.params.hostId, host);
      assert.equal(JSON.parse(request.params.input).messages[0].text, fixture.options.userText);
      assert.equal(fixture.calls.includes('native'), false);
    } finally { fixture.dispose(); }
  }
});

test('provider 检查遵循活动 profile，不误拒绝通过 profile 配置的 provider', async () => {
  const fixture = predictionFixture();
  fixture.options.provider = 'profile-provider';
  fixture.options.configProvider = 'openai';
  fixture.options.profileProvider = 'profile-provider';
  await fixture.start();
  try {
    assert.equal((await fixture.service.requestUserMessagePrediction(fixture.target)).text, '继续检查边界情况');
  } finally { fixture.dispose(); }
});

test('主机断开会取消该主机的生成，其他连接保持可用', async () => {
  const fixture = predictionFixture();
  const finishes = [];
  let started;
  const generating = new Promise(resolve => { started = resolve; });
  fixture.options.generate = () => new Promise(resolve => {
    finishes.push(resolve);
    if (finishes.length === 2) started();
  });
  await fixture.start();
  try {
    const pending = fixture.service.requestUserMessagePrediction(fixture.target);
    const other = fixture.service.requestUserMessagePrediction({ ...fixture.target, hostId: 'another-host' });
    await generating;
    fixture.connectionChanged(fixture.target.hostId, { state: 'disconnected' });
    for (const finish of finishes) finish('{"suggestion":"result"}');
    assert.equal(await pending, null);
    assert.equal((await other).text, 'result');
    assert.equal(fixture.state.failed, 0);
  } finally { fixture.dispose(); }
});

test('取消采样会释放原生 RPC Future，取消不记为生成失败', async () => {
  const fixture = predictionFixture();
  let sampled;
  let releases = 0;
  const started = new Promise(resolve => { sampled = resolve; });
  fixture.options.generate = () => {
    let reject;
    const future = new Promise((_resolve, fail) => { reject = fail; });
    future[Symbol.dispose] = () => { releases += 1; reject(new Error('RPC cancelled')); };
    sampled();
    return future;
  };
  await fixture.start();
  try {
    const pending = fixture.service.requestUserMessagePrediction(fixture.target);
    await started;
    fixture.settingChanged({ effective: false });
    assert.equal(await pending, null);
    assert.equal(releases, 1);
    assert.equal(fixture.state.failed, 0);
  } finally { fixture.dispose(); }
});

test('生成失败和非 JSON 输出明确记录失败，不伪造建议', async () => {
  for (const generate of [async () => { throw new Error('unsupported method'); }, async () => 'not JSON']) {
    const fixture = predictionFixture();
    fixture.options.generate = generate;
    await fixture.start();
    try {
      await assert.rejects(fixture.service.requestUserMessagePrediction(fixture.target));
      assert.equal(fixture.state.generated, 0);
      assert.equal(fixture.state.failed, 1);
      assert.match(fixture.state.lastError, /生成失败/);
      assert.ok(['generation-wait', 'output-parse'].includes(fixture.state.lastFailure.phase));
    } finally { fixture.dispose(); }
  }
});

test('推荐诊断区分缺失路径和输出格式，不记录原始错误、模型输出或凭据', async () => {
  for (const [generate, category, phase] of [
    [async () => { throw Object.assign(new Error('secret-token and private prompt'), { cause: { code: 'ENOENT' } }); }, 'missing-path', 'generation-wait'],
    [async () => '{"private":"secret-token"', 'invalid-json', 'output-parse'],
    [async () => 'null', 'invalid-output', 'output-validate'],
    [async () => '[]', 'invalid-output', 'output-validate'],
    [async () => '{}', 'invalid-output', 'output-validate'],
  ]) {
    const fixture = predictionFixture();
    fixture.options.generate = generate;
    await fixture.start();
    try {
      await assert.rejects(fixture.service.requestUserMessagePrediction(fixture.target));
      assert.equal(fixture.state.lastFailure.category, category);
      assert.equal(fixture.state.lastFailure.phase, phase);
      assert.doesNotMatch(JSON.stringify(fixture.state), /secret-token|private prompt/);
      assert.equal(fixture.state.lastRoute.provider, fixture.options.provider);
      assert.equal(fixture.state.lastRoute.method, 'textGeneration.generate');
    } finally { fixture.dispose(); }
  }
});

test('推荐配置连接中断只重试一次，恢复后仅发送一次模型请求', async () => {
  const fixture = predictionFixture();
  let attempts = 0;
  fixture.options.requestConfig = async () => {
    if (++attempts === 1) throw new Error('net::ERR_CONNECTION_CLOSED');
    return fixture.options.config;
  };
  await fixture.start();
  try {
    assert.equal((await fixture.service.requestUserMessagePrediction(fixture.target)).text, '继续检查边界情况');
    assert.equal(attempts, 2);
    assert.equal(fixture.state.configRetries, 1);
    assert.equal(fixture.state.failed, 0);
    assert.equal(fixture.calls.filter(call => call.method === 'textGeneration.generate').length, 1);
  } finally { fixture.dispose(); }
});

test('配置持续网络失败保留阶段，认证拒绝和取消不会继续重试', async () => {
  for (const [error, expectedAttempts, cancel] of [
    [new Error('net::ERR_CONNECTION_CLOSED'), 2, false],
    [Object.assign(new Error('forbidden'), { code: 403 }), 1, false],
    [Object.assign(new Error('timeout'), { name: 'TimeoutError' }), 1, false],
    [new Error('net::ERR_CONNECTION_CLOSED'), 1, true],
  ]) {
    const fixture = predictionFixture();
    let attempts = 0;
    fixture.options.requestConfig = async () => {
      attempts += 1;
      if (cancel) fixture.settingChanged({ effective: false });
      throw error;
    };
    await fixture.start();
    try {
      if (cancel) assert.equal(await fixture.service.requestUserMessagePrediction(fixture.target), null);
      else await assert.rejects(fixture.service.requestUserMessagePrediction(fixture.target));
      assert.equal(attempts, expectedAttempts);
      assert.equal(fixture.calls.some(call => call.method === 'textGeneration.generate'), false);
      if (!cancel) assert.equal(fixture.state.lastFailure.phase, 'remote-config');
      if (expectedAttempts === 2) assert.equal(fixture.state.lastFailure.code, 'ERR_CONNECTION_CLOSED');
      if (error.name === 'TimeoutError') assert.equal(fixture.state.lastFailure.category, 'timeout');
    } finally { fixture.dispose(); }
  }
});

test('推荐安装从原版 ESM 导出取加载器，等服务就绪后才报告 ready', async () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const services = { cumberbatch: {}, settings: {}, appServerManagers: {}, appServerLifecycle: {}, textGeneration: {} };
  const replacement = {};
  const loaded = [];
  let resolveStart;
  const host = { appServices: undefined, setAppServices() {} };
  const Request = {
    defaults: { getRequestSignal() {}, getAdditionalHeaders() {} },
    safeGet() {}, safePost() {},
  };
  try {
    globalThis.document = { querySelectorAll: () => [{ src: 'chunk.js' }, { src: 'runtime.js' }] };
    globalThis.window = { addEventListener() {} };
    const require = Object.assign(() => { throw new Error('不应使用固定模块编号'); }, { c: {
      'random-build-id': { exports: host },
      'different-build-id': { exports: { renamedClient: Request, renamedHelper() {} } },
      'request-alias': { exports: Request },
      'ordinary-client': { exports: { client: {
        defaults: { getAdditionalHeaders() {} }, safeGet() {}, safePost() {},
      } } },
      'native-proxy': { exports: { proxy: new Proxy(() => {}, {
        get() { throw new Error('不得通过虚构方法探测原生 RPC 代理'); },
      }) } },
    } });
    const pending = installPredictionHook(() => ({
      start: () => new Promise(resolve => { resolveStart = resolve; }),
      service: replacement, dispose() {},
    }), async src => { loaded.push(src); return src === 'runtime.js' ? { renamedLoader: require, loaderAlias: require } : {}; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(globalThis.__CHATGPT_PREDICTION_HOOK__.ready, false);
    assert.equal(resolveStart, undefined, '原生服务发布前不得安装或误报不兼容');
    host.appServices = services;
    await new Promise(resolve => setTimeout(resolve, 65));
    resolveStart();
    await pending;
    assert.deepEqual(loaded, ['chunk.js', 'runtime.js']);
    assert.equal(services.cumberbatch, replacement);
    assert.equal(globalThis.__CHATGPT_PREDICTION_HOOK__.ready, true);
  } finally {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
    delete globalThis.__CHATGPT_PREDICTION_HOOK__;
  }
});

test('存在不同模块加载器时明确停止，不任意选择模块缓存', async () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  try {
    globalThis.document = { querySelectorAll: () => [{ src: 'runtime.js' }] };
    globalThis.window = {};
    await installPredictionHook(() => { throw new Error('不应安装'); }, async () => ({
      one: Object.assign(() => {}, { c: {} }),
      two: Object.assign(() => {}, { c: {} }),
    }));
    assert.equal(globalThis.__CHATGPT_PREDICTION_HOOK__.ready, false);
    assert.match(globalThis.__CHATGPT_PREDICTION_HOOK__.error, /多个不同的模块加载器/);
  } finally {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
    delete globalThis.__CHATGPT_PREDICTION_HOOK__;
  }
});

test('推荐安装忽略子页面，不在无模块脚本的子上下文误报失败', async () => {
  const previousWindow = globalThis.window;
  try {
    globalThis.window = { top: {} };
    let created = false;
    await installPredictionHook(() => { created = true; });
    assert.equal(created, false);
    assert.equal(globalThis.__CHATGPT_PREDICTION_HOOK__, undefined);
  } finally { globalThis.window = previousWindow; }
});

test('存在不同的请求客户端时明确停止，不任意选择可能错误的服务', async () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  try {
    globalThis.document = { querySelectorAll: () => [{ src: 'runtime.js' }] };
    globalThis.window = {};
    const require = { c: {
      one: { exports: { Request: { defaults: { getRequestSignal() {}, getAdditionalHeaders() {} }, safeGet() {}, safePost() {} } } },
      two: { exports: { Request: { defaults: { getRequestSignal() {}, getAdditionalHeaders() {} }, safeGet() {}, safePost() {} } } },
    } };
    await installPredictionHook(() => { throw new Error('不应安装'); }, async () => ({
      __webpack_require__: Object.assign(() => {}, require),
    }));
    assert.equal(globalThis.__CHATGPT_PREDICTION_HOOK__.ready, false);
    assert.match(globalThis.__CHATGPT_PREDICTION_HOOK__.error, /多个不同的请求客户端/);
  } finally {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
    delete globalThis.__CHATGPT_PREDICTION_HOOK__;
  }
});
