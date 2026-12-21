import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { context, sdk, providerGate, reviewGate } from './sdk.mjs';
import { HOOK_GATES } from '../src/renderer/provider.mjs';
import { hookSource } from '../src/renderer/hook.mjs';

test('只覆盖目标 2 个开关，保留账号、工作区等其他开关及元数据', () => {
  const scope = context();
  const client = sdk(scope);
  scope.__STATSIG__ = { firstInstance: client, instances: { key: client } };
  vm.runInContext(hookSource, scope);
  const options = { disableExposureLog: true };
  for (const gate of HOOK_GATES) {
    const result = client.getFeatureGate(gate, options);
    assert.equal(result.value, false);
    assert.equal(result.options, options);
    assert.equal(result.details.reason, 'Recognized');
    assert.equal(client.checkGate(gate), false);
    assert.equal(scope.__CHATGPT_PROVIDER_HOOK__.gateCalls[gate], 2);
  }
  assert.equal(client.checkGate('account-access'), true);
  assert.equal(client.getFeatureGate('workspace-access').value, true);
  assert.equal(scope.__CHATGPT_PROVIDER_HOOK__.clients, 1);
});

test('在 SDK 和客户端稍后创建时仍然安装钩子', () => {
  const scope = context();
  vm.runInContext(hookSource, scope);
  scope.__STATSIG__ = {};
  scope.__STATSIG__.instances = {};
  const first = sdk(scope);
  scope.__STATSIG__.instances.first = first;
  const second = sdk(scope);
  scope.__STATSIG__.firstInstance = second;
  assert.equal(first.getFeatureGate(providerGate).value, false);
  assert.equal(second.getFeatureGate(reviewGate).value, false);
  assert.equal(scope.__CHATGPT_PROVIDER_HOOK__.clients, 2);
});

test('重复注入不重复包装客户端', () => {
  const scope = context();
  scope.__STATSIG__ = { firstInstance: sdk(scope) };
  vm.runInContext(hookSource, scope);
  const patched = scope.__STATSIG__.firstInstance.getFeatureGate;
  vm.runInContext(hookSource, scope);
  assert.equal(scope.__STATSIG__.firstInstance.getFeatureGate, patched);
  assert.equal(scope.__CHATGPT_PROVIDER_HOOK__.clients, 1);
});

test('保留非目标调用的 this、参数和结果对象', () => {
  const scope = context();
  const expected = {};
  let received;
  const client = { getFeatureGate(...args) { received = { self: this, args }; return expected; } };
  scope.__STATSIG__ = { firstInstance: client };
  vm.runInContext(hookSource, scope);
  assert.equal(client.getFeatureGate('other', 42), expected);
  assert.equal(received.self, client);
  assert.deepEqual(received.args, ['other', 42]);
});

test('注册客户端时的注入失败会报告，且不阻断 SDK 的原始赋值', () => {
  const scope = vm.createContext({ console: { error() {} } });
  vm.runInContext(hookSource, scope);
  scope.__STATSIG__ = {};
  const client = Object.freeze({ getFeatureGate() { return { value: true }; } });
  assert.doesNotThrow(() => { scope.__STATSIG__.firstInstance = client; });
  assert.equal(scope.__STATSIG__.firstInstance, client);
  assert.match(scope.__CHATGPT_PROVIDER_HOOK__.error, /getFeatureGate/);
});

test('安装时已经存在不可覆盖属性时，明确返回失败状态', () => {
  const scope = vm.createContext({ console: { error() {} } });
  Object.defineProperty(scope, '__STATSIG__', { value: {}, configurable: false });
  vm.runInContext(hookSource, scope);
  assert.match(scope.__CHATGPT_PROVIDER_HOOK__.error, /__STATSIG__/);
  assert.equal(scope.__CHATGPT_PROVIDER_HOOK__.clients, 0);
});

test('页面启动脚本不在子页面发布提前挂接入口', () => {
  const scope = context();
  scope.document = { readyState: 'loading', addEventListener() { throw new Error('不应安装子页面入口'); } };
  scope.window = { top: {} };
  vm.runInContext(hookSource, scope);
  assert.equal(scope.__CHATGPT_PREPARE_RESAMPLING__, undefined);
  assert.equal(scope.__CHATGPT_PREDICTION_HOOK__, undefined);
  assert.equal(scope.__CHATGPT_COMPOSER_HOOK__, undefined);
});

test('主页面的重采样入口在服务发布前同步包装管理器，重复调用保持同一个实例', () => {
  const scope = context();
  scope.document = { readyState: 'loading', addEventListener() {} };
  scope.window = scope;
  scope.top = scope;
  vm.runInContext(hookSource, scope);
  const original = {};
  const services = {
    appServerManagers: original,
    appServerLifecycle: { subscribeConnectionState: () => Promise.resolve({}) },
  };
  const prepare = scope.__CHATGPT_PREPARE_RESAMPLING__;
  assert.equal(prepare(services), true);
  const wrapped = services.appServerManagers;
  assert.notEqual(wrapped, original);
  assert.equal(scope.__CHATGPT_RESAMPLING_HOOK__.preparedBeforeServices, true);
  assert.equal(prepare(services), false);
  assert.equal(services.appServerManagers, wrapped);
});
