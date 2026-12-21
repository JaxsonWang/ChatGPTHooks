import test from 'node:test';
import assert from 'node:assert/strict';
import { createResamplingService, installResamplingHook } from './src/renderer/resampling.mjs';

function fixture() {
  const target = { hostId: 'ssh-test', threadId: 'source-thread', turnId: 'turn-1' };
  const calls = [];
  const state = { requested: 0, completed: 0, failed: 0, skipped: 0 };
  const options = { provider: 'Custom Provider', latestTurnId: target.turnId, models: ['primary', 'alternate'], config: {}, pending: null };
  const subscriptions = [];
  const disposed = [];
  function lease(label, shared = { refs: 0 }) {
    shared.refs += 1;
    let closed = false;
    return {
      dup: () => lease(label, shared),
      setItemDetailsOpen(entityKey, itemId, open) {
        assert.equal(closed, false);
        calls.push({ method: 'setItemDetailsOpen', entityKey, itemId, open });
        return future(undefined, 'details');
      },
      [Symbol.dispose]() {
        if (closed) return;
        closed = true;
        shared.refs -= 1;
        disposed.push(label);
      },
    };
  }
  function future(value, label) {
    let closed = false;
    return Object.assign(Promise.resolve(value), {
      [Symbol.dispose]() {
        if (closed) return;
        closed = true;
        disposed.push(label);
        if (value?.manager) value.manager[Symbol.dispose]();
        else value?.[Symbol.dispose]?.();
      },
    });
  }
  const turn = { turnId: target.turnId, status: 'completed', params: { model: 'primary' },
    items: [{ type: 'agentMessage', id: 'final-item', phase: 'final_answer', text: 'Original response' }] };
  function manager() {
    return {
      ...lease('manager'), dup: manager,
      getCachedConversationMetadata: () => future({ modelProvider: options.provider, latestModel: 'primary',
        historyAttached: true, latestTurnId: options.latestTurnId, ephemeral: options.ephemeral }, 'metadata'),
      getThreadExecutionState: () => future({ inProgress: !!options.inProgress }, 'execution'),
      getConversation: () => future({ turnHistory: { entitiesByKey: { 'entity-1': turn } } }, 'conversation'),
      sendRequest(method, params, requestOptions) {
        calls.push({ method, params, requestOptions });
        if (method === 'model/list') return future({ data: options.models.map(model => ({ model })), nextCursor: null }, 'models');
        assert.equal(method, 'thread/sample');
        return options.pending ?? future({ sourceTurnId: options.responseTurnId ?? target.turnId, text: 'Alternate response' }, 'sample');
      },
      subscribe(request) {
        subscriptions.push(request);
        if (request.type === 'conversation') request.listener({ type: 'reset', cursor: { epoch: 1, revision: 3 },
          value: { turnsByKey: { 'entity-1': { details: turn } }, itemsByKey: options.itemsByKey ?? {} } });
        const result = future(lease('subscription'), 'subscription-future');
        result.onRpcBroken = listener => calls.push({ method: 'onRpcBroken', listener });
        return result;
      },
    };
  }
  const original = {
    dup() { return this; },
    open: () => future({ status: 'ready', directPortGeneration: 7, manager: manager() }, 'open'),
    openAccount: () => 'account-client',
    subscribe(hostId, listener) {
      calls.push({ method: 'factory/subscribe', hostId });
      const handle = manager();
      Promise.resolve(listener({ status: 'ready', directPortGeneration: 7, manager: handle }))
        .finally(() => handle[Symbol.dispose]());
      return future(lease('factory-subscription'), 'factory-subscription-future');
    },
  };
  const adapter = createResamplingService({
    original,
    lifecycle: { subscribeConnectionState: listener => {
      listener(target.hostId, { state: 'connected' });
      return future(lease('connection'), 'connection-future');
    } },
    getModels: () => options.config, state,
  });
  return { ...adapter, target, calls, state, options, subscriptions, disposed, turn, future };
}

test('回答重采样保留源会话、provider 和指定模型，通过原版 thread/sample 生成', async () => {
  const f = fixture();
  try {
    const result = await f.requestSample(f.target, 'alternate');
    assert.equal(result.status, 'ready');
    assert.equal(result.primaryModel, 'primary');
    assert.equal(result.alternateModel, 'alternate');
    assert.deepEqual(f.calls.map(call => call.method), ['model/list', 'thread/sample']);
    assert.equal(f.calls[0].params.modelProvider, 'Custom Provider');
    assert.deepEqual(f.calls[1].params, {
      threadId: 'source-thread', expectedTurnId: 'turn-1', model: 'alternate',
      prompt: 'Write a fresh final answer to the latest user request using the conversation and any work already completed. Return only the final answer. Do not mention the previous answer or use any tools.',
      turnTrigger: 'final_answer_resampling', disableMcp: true,
    });
    assert.equal(f.state.completed, 1);
    await f.requestSample(f.target, 'alternate');
    assert.equal(f.calls.filter(call => call.method === 'thread/sample').length, 1);
  } finally { f.dispose(); }
});

test('原版实际使用的 dup/subscribe/openAccount 接口完整保留，并把订阅接入可投影的 RPC manager', async () => {
  const f = fixture();
  const factory = f.service.dup();
  let manager;
  let generation;
  const subscription = factory.subscribe(f.target.hostId, opened => {
    manager = opened.manager.dup();
    generation = opened.directPortGeneration;
  });
  try {
    await subscription;
    assert.equal(factory.openAccount(f.target.hostId), 'account-client');
    assert.equal(generation, undefined);
    assert.ok(manager);
    const conversation = manager.subscribe({ type: 'conversation', key: { hostId: f.target.hostId, threadId: f.target.threadId }, listener() {} });
    const lease = (await conversation).dup();
    conversation[Symbol.dispose]();
    assert.equal(f.canDisplay(f.target), true);
    lease[Symbol.dispose]();
    assert.equal(f.canDisplay(f.target), false);
  } finally { subscription[Symbol.dispose](); manager?.[Symbol.dispose](); f.dispose(); }
});

test('实时差异从首次快照、分段和增量读取折叠文件，不重复读取正文或超大补丁', async () => {
  const f = fixture();
  const item = id => ({ type: 'fileChange', id, status: 'completed', changes: [{ path: 'a', diff: '' }],
    liveDiffStats: { a: { added: 1, deleted: 0 } } });
  const items = id => ({ [JSON.stringify(['entity-1', id])]: item(id) });
  f.options.itemsByKey = items('initial');
  const opening = f.service.open(f.target.hostId);
  const manager = (await opening).manager;
  const received = [];
  const sub = manager.subscribe({ type: 'conversation', key: f.target, deferCompletedActivity: true,
    deferTurnDiff: false, listener: message => received.push(message) });
  const onDisconnect = () => {};
  sub.onRpcBroken(onDisconnect);
  const retained = (await sub).dup();
  sub[Symbol.dispose]();
  try {
    assert.ok(f.calls.some(call => call.listener === onDisconnect));
    const { listener } = f.subscriptions[0];
    listener({ type: 'reset-part', itemsByKey: items('part') });
    const key = { entityKey: 'entity-1' };
    const body = { type: 'fileChange', id: 'initial', changes: [{ path: 'a', diff: '+ok' }] };
    listener({ type: 'changes', changes: [
      { type: 'item', key, value: body },
      { type: 'item', key, value: { type: 'commandExecution', id: 'cmd' } },
      { type: 'item', key, value: { ...item('large'), liveDiffStats: { a: { previewTooLarge: true } } } },
      { type: 'item', key, value: item('delta') },
      { type: 'replace-transcript-turn', key, turn: { details: f.turn }, items: items('replacement') },
    ] });
    assert.equal(received.at(-1).changes[0].value, body);
    assert.deepEqual(f.calls.filter(c => c.method === 'setItemDetailsOpen'),
      ['initial', 'part', 'delta', 'replacement'].map(itemId =>
        ({ method: 'setItemDetailsOpen', entityKey: 'entity-1', itemId, open: true })));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.disposed.filter(label => label === 'details').length, 4);
  } finally { retained[Symbol.dispose](); opening[Symbol.dispose](); f.dispose(); }
});

test('手动重采样默认使用当前模型，目标模型不属于当前 provider 时不发生成请求', async () => {
  const f = fixture();
  try {
    await f.requestSample(f.target);
    assert.equal(f.calls.find(call => call.method === 'thread/sample').params.model, 'primary');
  } finally { f.dispose(); }
  const other = fixture();
  try {
    assert.equal(await other.requestSample(other.target, 'official-model-not-in-provider'), null);
    assert.equal(other.state.skipped, 1);
    assert.ok(!other.calls.some(call => call.method === 'thread/sample'));
  } finally { other.dispose(); }
});

test('原版 provider、临时会话、运行中和自动化轮次保持原流程', async () => {
  for (const setup of [f => { f.options.provider = 'openai'; }, f => { f.options.ephemeral = true; },
    f => { f.options.inProgress = true; }, f => { f.turn.automationKind = 'scheduled'; }]) {
    const f = fixture();
    try {
      setup(f);
      assert.equal(await f.requestSample(f.target), null);
      assert.ok(!f.calls.some(call => call.method === 'thread/sample'));
    } finally { f.dispose(); }
  }
});

test('重采样结果通过原版 turn-patch 回填，保留游标，重复释放资源不关闭仍保留的订阅', async () => {
  const f = fixture();
  const opening = f.service.open(f.target.hostId);
  const manager = (await opening).manager.dup();
  opening[Symbol.dispose]();
  const messages = [];
  const subscribing = manager.subscribe({ type: 'conversation', key: { hostId: f.target.hostId, threadId: f.target.threadId },
    listener: message => { messages.push(message); } });
  const lease = (await subscribing).dup();
  subscribing[Symbol.dispose]();
  subscribing[Symbol.dispose]();
  try {
    assert.equal(f.canDisplay(f.target), true);
    await f.requestSample(f.target, 'alternate');
    await new Promise(resolve => setImmediate(resolve));
    const update = messages.findLast(message => message.changes?.[0]?.patches?.[0]?.value?.status === 'ready');
    assert.deepEqual(update.cursor, { epoch: 1, revision: 3 });
    assert.deepEqual(update.changes[0].key, { hostId: f.target.hostId, threadId: f.target.threadId, entityKey: 'entity-1' });
    assert.deepEqual(update.changes[0].patches[0].path, ['finalAnswerSample']);
    assert.equal(update.changes[0].patches[0].value.text, 'Alternate response');
    const callback = f.subscriptions.find(request => request.type === 'conversation').listener;
    callback({ type: 'reset-start', value: {} });
    assert.equal(f.canDisplay(f.target), false);
    const packet = { marker: 'native-transfer', kind: 'tokens', transferId: 'transfer-1', sequence: 2 };
    callback(packet);
    assert.equal(messages.at(-1), packet, '原版传输包保持原样，不猜测或重建序列化协议');
    callback({ type: 'reset-commit', cursor: { epoch: 2, revision: 5 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.canDisplay(f.target), true);
    assert.deepEqual(messages.at(-1).cursor, { epoch: 2, revision: 5 });
    assert.equal(messages.at(-1).changes[0].patches[0].value.status, 'ready');
    assert.equal(f.calls.filter(call => call.method === 'thread/sample').length, 1);
    const count = f.disposed.length;
    lease[Symbol.dispose]();
    lease[Symbol.dispose]();
    assert.equal(f.disposed.length, count + 1);
    assert.equal(f.canDisplay(f.target), false);
  } finally { lease[Symbol.dispose](); manager[Symbol.dispose](); f.dispose(); }
});

test('源轮次改变或主机通知取消后，不回填旧结果，取消不计为失败', async () => {
  for (const notify of [false, true]) {
    const f = fixture();
    let resolve;
    f.options.pending = Object.assign(new Promise(value => { resolve = value; }), { [Symbol.dispose]() { f.disposed.push('pending-sample'); } });
    try {
      const waiting = f.requestSample(f.target, 'alternate');
      while (!f.calls.some(call => call.method === 'thread/sample')) await new Promise(resolve => setImmediate(resolve));
      f.options.latestTurnId = 'turn-2';
      if (notify) f.subscriptions.find(request => request.type === 'notification').listener({ method: 'turn/started', params: { threadId: f.target.threadId } });
      resolve({ sourceTurnId: 'turn-1', text: 'stale result' });
      assert.equal(await waiting, null);
      assert.equal(f.state.completed, 0);
      assert.equal(f.state.failed, 0);
      assert.ok(f.disposed.includes('pending-sample'));
    } finally { f.dispose(); }
  }
});

test('返回轮次不匹配明确失败，不把文本当作当前回答', async () => {
  const f = fixture();
  try {
    f.options.responseTurnId = 'wrong-turn';
    await assert.rejects(f.requestSample(f.target), /轮次或文本不匹配/);
    assert.equal(f.state.failed, 1);
    assert.equal(f.state.completed, 0);
  } finally { f.dispose(); }
});

test('自动重采样仍遵循原版模型映射，空配置不会为每轮额外生成', async () => {
  for (const enabled of [false, true]) {
    const f = fixture();
    try {
      f.options.config = enabled ? { primary: 'alternate' } : {};
      await f.start();
      f.subscriptions.find(request => request.type === 'event').listener({ conversationId: f.target.threadId, turnId: f.target.turnId, status: 'completed' });
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.state.completed, enabled ? 1 : 0);
    } finally { f.dispose(); }
  }
});

test('重采样初始化失败会明确报告并保留原版管理器，不阻断现有推荐适配', async () => {
  const original = {};
  const services = { appServerManagers: original };
  try {
    await installResamplingHook(services, () => { throw new Error('新的服务接口不兼容'); });
    assert.equal(services.appServerManagers, original);
    assert.equal(globalThis.__CHATGPT_RESAMPLING_HOOK__.ready, false);
    assert.match(globalThis.__CHATGPT_RESAMPLING_HOOK__.error, /接口不兼容/);
  } finally { delete globalThis.__CHATGPT_RESAMPLING_HOOK__; }
});
