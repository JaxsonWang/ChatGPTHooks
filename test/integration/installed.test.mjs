import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { context, sdk, providerGate } from '../sdk.mjs';
import { HOOK_GATES } from '../../src/renderer/provider.mjs';
import { hookSource } from '../../src/renderer/hook.mjs';
import { RESOURCES } from '../../src/paths.mjs';
import { readScripts } from '../../src/diagnostics/asar.mjs';
import { matchProviderGate, readInstalledAsset } from '../../src/diagnostics/gates.mjs';

async function installedSources(archiveName) {
  const sources = [];
  for await (const { source } of readScripts(`${RESOURCES}/${archiveName}`)) {
    sources.push(source);
  }
  return sources;
}

test('按原版 SDK 的基类注册、子类方法赋值顺序安装钩子', async () => {
  // SDK 和能力判断不一定在同一个分包中
  const source = (await installedSources('webview.asar')).find(source => source.includes('this.getFeatureGate=this._memoize('));
  const match = source?.match(/this\.getFeatureGate=this\._memoize\((?<memoObj>[$\w]+)\.MemoPrefix\._gate,this\._getFeatureGateImpl\.bind\(this\)\)/);
  const assignment = match?.[0];
  assert.ok(assignment, '必须匹配本机原版的子类 getFeatureGate 赋值代码');
  const scope = context();
  vm.runInContext(hookSource, scope);
  scope.__STATSIG__ = {};
  const client = vm.runInContext(`(() => {
    const ${match.groups.memoObj} = { MemoPrefix: { _gate: 'gate' } };
    class Base {
      constructor() {
        globalThis.__STATSIG__.firstInstance = this;
        globalThis.__STATSIG__.instances = { 'local-test': this };
      }
      _memoize(_prefix, evaluate) { return evaluate; }
    }
    class Client extends Base {
      constructor() { super(); ${assignment}; }
      _getFeatureGateImpl(name, options) { return { name, value: true, options, details: { reason: 'Recognized' } }; }
      checkGate(name, options) { return this.getFeatureGate(name, options).value; }
    }
    return new Client();
  })()`, scope);
  for (const gate of HOOK_GATES) {
    assert.equal(client.getFeatureGate(gate).value, false, `getFeatureGate(${gate}) 必须返回 false`);
    assert.equal(client.checkGate(gate), false, `checkGate(${gate}) 必须返回 false`);
  }
  assert.equal(client.getFeatureGate('account-access').value, true);
  assert.equal(scope.__CHATGPT_PROVIDER_HOOK__.clients, 1);
  assert.equal(scope.__CHATGPT_PROVIDER_HOOK__.calls, HOOK_GATES.length * 2);
});

test('用当前安装包的真实能力判断函数验证 provider 放行与其他限制', async () => {
  const { source } = await readInstalledAsset();
  const gateMatch = matchProviderGate(source);
  assert.ok(gateMatch);
  // 从共享门槛向前定位所属判断函数，不写死压缩变量名。
  const prefix = [...source.slice(0, gateMatch.index).matchAll(
    /(?:\(0,)?(?<factoryObj>[$\w]+)\.(?<factoryFn>[$\w]+)\)?\((?<storeObj>[$\w]+)\.(?<storeProp>[$\w]+),\(e,\{get:t\}\)=>\{var [$\w]+;let [$\w]+=(?<definitions>[$\w]+)\[e\.name\];/g,
  )].at(-1);
  const suffix = /\},\{isEqual:function\(e,t\)\{[^}]+\}\}\)/.exec(source.slice(gateMatch.index));
  assert.ok(prefix && suffix, '必须定位本机原版的完整能力判断函数');
  const evaluator = source.slice(prefix.index, gateMatch.index + suffix.index + suffix[0].length);
  function bindings(pattern) {
    const match = pattern.exec(evaluator);
    assert.ok(match, `必须匹配原版依赖：${pattern}`);
    return match.groups;
  }
  const { policyObj, policyProp } = bindings(/accessPolicies\.map\(e=>\{let n=(?<policyObj>[$\w]+)\.(?<policyProp>[$\w]+)\[e\]/);
  const { statsigObj, loadingProp, gateProp } = bindings(/statsig\.map\(n=>\{let r=e\.disableGateExposure\?null==t\((?<statsigObj>[$\w]+)\.(?<clientProp>[$\w]+)\)&&t\(\k<statsigObj>\.(?<sdkLoadingProp>[$\w]+)\):t\(\k<statsigObj>\.(?<loadingProp>[$\w]+),n\);return\{isLoading:r,isError:!1,isCapable:!r&&\(e\.disableGateExposure\?t\((?<silentObj>[$\w]+)\.(?<silentProp>[$\w]+),n\):t\(\k<statsigObj>\.(?<gateProp>[$\w]+),n\)\)\}\}\)/);
  const { configObj, configProp } = bindings(/let e=t\((?<configObj>[$\w]+)\.(?<configProp>[$\w]+),\{hostId:"local",cwd:null,failClosed:!0\}\)/);
  const { parseObj, parseFn } = bindings(/(?:\(0,)?(?<parseObj>[$\w]+)\.(?<parseFn>[$\w]+)\)?\(e\.data\.config\)\.model_provider/);
  const { featuresObj, featuresProp } = bindings(/let i=t\((?<featuresObj>[$\w]+)\.(?<featuresProp>[$\w]+),r\),a=i\.isError/);

  const scope = context();
  const gateToken = Symbol('gate');
  const configToken = Symbol('config');
  const loadingToken = Symbol('loading');
  const featuresToken = Symbol('features');
  const account = Symbol('account');
  const definition = {
    accessPolicies: [],
    statsig: [],
    settings: [],
    configFeatures: [],
    requiredRbacPermissions: [],
    requiresFirstPartyInference: true,
  };
  const mergeBinding = (objName, prop, value) => {
    scope[objName] = { ...(scope[objName] ?? {}), [prop]: value };
  };
  mergeBinding(prefix.groups.factoryObj, prefix.groups.factoryFn, (_store, evaluate) => evaluate);
  mergeBinding(prefix.groups.storeObj, prefix.groups.storeProp, {});
  scope[prefix.groups.definitions] = { orbit: definition };
  mergeBinding(policyObj, policyProp, { account });
  mergeBinding(statsigObj, loadingProp, loadingToken);
  mergeBinding(statsigObj, gateProp, gateToken);
  mergeBinding(configObj, configProp, configToken);
  mergeBinding(parseObj, parseFn, value => value);
  mergeBinding(featuresObj, featuresProp, featuresToken);

  const evaluate = vm.runInContext(evaluator, scope);
  const client = sdk(scope);
  scope.__STATSIG__ = { firstInstance: client };
  let config = { isError: false, data: { config: { model_provider: 'OpenAI' } } };
  let statsigLoading = false;
  let features = { isError: false, isLoading: false, data: [{ name: 'voice', enabled: false }] };
  const get = (token, key) => {
    if (token === gateToken) return client.getFeatureGate(key).value;
    if (token === configToken) return config;
    if (token === loadingToken) return statsigLoading;
    if (token === featuresToken) return features;
    if (token === account) return { isLoading: false, isError: false, isCapable: false };
    throw new Error('出现未声明的配置读取');
  };
  const result = () => JSON.parse(JSON.stringify(evaluate({ name: 'orbit' }, { get })));
  const allowed = { isLoading: false, isError: false, isCapable: true };
  assert.equal(result().isCapable, false, '覆盖前，自定义 provider 被共享门槛拒绝');
  config = { isError: false, data: { config: { model_provider: 'openai' } } };
  assert.deepEqual(result(), allowed);
  config = { isError: false, data: { config: {} } };
  assert.deepEqual(result(), allowed, '原版默认 provider 仍被识别为 openai');
  config = { isError: false };
  assert.deepEqual(result(), { isLoading: true, isError: false, isCapable: false });
  config = { isError: true };
  assert.deepEqual(result(), { isLoading: false, isError: true, isCapable: false });
  config = { isError: false, data: { config: { model_provider: 'OpenAI' } } };
  vm.runInContext(hookSource, scope);
  assert.deepEqual(result(), allowed, '覆盖后只解除 provider 限制');
  definition.accessPolicies = ['account'];
  assert.equal(result().isCapable, false, '账号拒绝仍然生效');
  definition.accessPolicies = [];
  definition.statsig = ['feature-access'];
  statsigLoading = true;
  assert.deepEqual(result(), { isLoading: true, isError: false, isCapable: false });
  statsigLoading = false;
  client.getFeatureGate = name => ({ value: name !== 'feature-access' });
  assert.equal(result().isCapable, false, '其他功能开关拒绝仍然生效');
  definition.statsig = [];
  definition.configFeatures = [{ key: 'voice', host: 'default' }];
  assert.equal(result().isCapable, false, '配置禁用仍然生效');
  features = { isError: true, isLoading: false };
  assert.deepEqual(result(), { isLoading: false, isError: true, isCapable: false });
  definition.configFeatures = [];
  definition.supportedClients = ['browser'];
  assert.equal(result().isCapable, false, '不支持当前客户端时仍然拒绝');
  delete definition.supportedClients;
  assert.deepEqual(result(), allowed);
  assert.ok(scope.__CHATGPT_PROVIDER_HOOK__.gateCalls[providerGate] > 0, '真实判断函数必须读取被覆盖的开关');
});

test('本机原版确实导出模块加载器、推荐服务、设置与工具禁用的文本生成入口', async () => {
  const web = (await installedSources('webview.asar')).join('\n');
  const app = (await installedSources('app.asar')).join('\n');
  assert.ok(web.includes('setAppServices:function'));
  assert.ok(web.includes('.safeGet('));
  assert.ok(web.includes('.safePost('));
  assert.match(app, /requestUserMessagePrediction\(e,t\)/);
  assert.match(app, /open\(e\)\{let t=this\.#\w+\.getCurrent\(e\)/);
  assert.match(app, /get sendRequest\(\)/);
  assert.ok(app.includes('textGeneration:new'));
  assert.ok(app.includes('getCachedConversationMetadata(e){'));
  assert.ok(app.includes('getLatestTurnMessages(e){'));
  assert.ok(app.includes('allowProviderModelFallback:!1'));
  assert.ok(web.includes('settings.read(e.key)'));
});
