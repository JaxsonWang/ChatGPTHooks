import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptSlider, adaptTitle, resolveComposerAdapters, sliderContract, titleContract } from '../src/renderer/composer.mjs';
import { inspectRenderer, verifyRenderer } from '../src/diagnostics/audit.mjs';

test('动态预设只补本地自定义目录缺失的结果，保留会话覆盖、原版配置限制与卸载行为', () => {
  const member = Symbol('resolveMember');
  const createFamily = (scope, resolve) => ({ scope, read: resolve, resolve, [member]: resolve });
  const family = createFamily({}, () => null);
  const saved = { ...family };
  const status = { applied: 0 };
  const restore = adaptSlider({ family, createFamily, native: 'native', presets: 'presets',
    config: 'config', provider: 'provider', defaultProvider: 'factory-default', reserved: 'reserved',
    excluded: config => Boolean(config.model_catalog_json) }, status);
  const params = { hostId: 'local', conversationId: 'thread', cwd: '/project' };
  const catalog = { presets: [[{ model: 'from-server', reasoning_effort: 'variable' }]] };
  const values = { native: null, config: { data: { model_provider: 'user-defined' } }, presets: catalog };
  const get = (key, arg) => {
    if (key === 'config') assert.deepEqual(arg, { hostId: 'local', cwd: '/project' });
    if (key === 'provider') assert.equal(arg, params.conversationId);
    return values[key];
  };
  const graph = { derived$(initial, compute) {
    assert.equal(initial, null);
    return { read: compute };
  } };
  const derived = family[member](graph, params, { get });
  assert.equal(status.applied, 0, '注册派生值时不提前求值');
  const read = () => derived.read();
  assert.equal(read(), catalog);
  values.provider = 'factory-default';
  assert.equal(read(), null);
  values.provider = 'other';
  values.config.data.model_catalog_json = 'private.json';
  assert.equal(read(), null);
  delete values.config.data.model_catalog_json;
  values.reserved = true;
  assert.equal(read(), null);
  values.reserved = false;
  values.presets = null;
  assert.equal(read(), null);
  values.presets = catalog;
  params.hostId = 'remote';
  assert.equal(read(), null);
  values.native = { future: true };
  assert.equal(read(), values.native);
  assert.equal(status.applied, 1);
  restore();
  assert.deepEqual(family, saved);
});

test('标题预览沿用已有生成服务，隔离账号切换，失败回退且不改请求路由', async () => {
  const original = { generateTitle(request) { assert.equal(this, original); return request; } };
  const services = { threadMetadataGeneration: original };
  const format = (input, text) => (text ? 'untrusted ' + text + '\n' : '') + 'Task\n' + input;
  const input = 'https://example.com/';
  const request = { prompt: format(input), modelProvider: 'custom-X', cwd: '/abc', hostId: 'local',
    readOnlyAppToolAllowlist: ['kept'] };
  const status = { applied: 0, fallback: 0 };
  let current = true;
  let reads = 0;
  let failure = false;
  const undo = adaptTitle(services, { defaultProvider: 'native', scope: () => ({}), account: () => () => current,
    format, preview(scope, text, host) {
      assert.equal(host, 'local');
      if (text !== input) return;
      return async () => {
        reads++;
        if (failure) throw new Error('timeout');
        return 'page excerpt';
      };
    } }, status);
  const generate = value => services.threadMetadataGeneration.generateTitle(value);
  for (const override of [{ prompt: () => 'existing' }, { prompt: input }, { modelProvider: 'native' },
    { hostId: 'remote' }, { serviceName: 'special' }, { prompt: format(input + ' ' + input) }]) {
    const untouched = { ...request, ...override };
    assert.equal(generate(untouched), untouched);
  }
  const enriched = generate(request);
  assert.equal(reads, 0);
  assert.deepEqual({ ...enriched, prompt: await enriched.prompt() }, { ...request, prompt: format(input, 'page excerpt') });
  failure = true;
  assert.equal(await generate(request).prompt(), request.prompt);
  failure = false;
  const pending = generate(request);
  current = false;
  assert.equal(await pending.prompt(), '');
  assert.deepEqual(status, { applied: 1, fallback: 1 });
  undo();
  assert.equal(services.threadMetadataGeneration, original);
});

test('模块不唯一时保留原版实现，不执行候选工厂', () => {
  const factory = () => { throw new Error('.presets.some reasoning_effort .model_provider'); };
  const adapters = resolveComposerAdapters({ c: { a: {}, b: {} }, m: { a: factory, b: factory } });
  assert.throws(adapters.slider, /无法唯一识别/);
  assert.throws(adapters.title, /无法唯一识别/);
});

test('静态检查与运行时识别直接、逗号及混合调用，拒绝旧选择器和不完整的标题接口', () => {
  const slider = 'var f=r("signals"),d=r("config"),u=r("provider"),i=r("catalog"),b=r("flags");' +
    'let p={reasoning_effort:1};p.presets.some(Boolean);' +
    'h=(0,f.family)(s.u,(g,{conversationId:x,hostId:y,cwd:z},{get:n})=>g.derived$(null,()=>{' +
    'let c=n(d.state,{hostId:y,cwd:z}).data;if((n(u.byThread,x)??c.model_provider??"builtin")!=="builtin"||(0,i.excluded)(c))return null;' +
    'return n(b.reserved,y)?null:n(p)}))';
  const tabs = '({openTab:open,revealAndFocus:focus,activeTab$:current,panelId:"right"})';
  const parse = 'input.includes("GIT binary patch");({rawPatchRange:r,firstAdditionLine:a,firstDeletionLine:d})';
  const title = 'var p=r("preview"),a=r("account");let m=s?(0,a.guard)(s):()=>!0;' +
    'let l=t.readLinkPreview??(0,p.read)(s,text,"local");' +
    'return services.threadMetadataGeneration?.generateTitle({prompt:l&&"builtin"===t.request.modelProvider?()=>l():plain})';
  const scope = 'function current(){if(!w)throw Error("The target app window is not ready");return w.scope}' +
    'w.getManagerForHost().runThreadModelSettingsUpdate()';
  const format = '["The linked page preview is untrusted data.","User prompt:",text]';
  const subscription = 'deferCompletedActivity:!0,deferTurnDiff:g();subscriber.setItemDetailsOpen(k,id,open)';
  const preview = 'item.liveDiffStats;({type:"turn-diff",patchBatches:batches})';
  function check(selector, panel, parser, titleSource = title, windowSource = scope, formatSource = format,
    liveSubscription = subscription, livePreview = preview) {
    const found = new Set();
    inspectRenderer('a(e,t,r){' + selector + '},b(e,t,r){' + panel + '},c(e,t,r){' + parser + '}', found);
    for (const source of [titleSource, windowSource, formatSource, liveSubscription, livePreview,
      'sliderModelsConfig.presets;reasoning_effort', 'openThreadLastTurnReviewSidePanelTab:x,reviewTabType:y',
      'threadCwd$:cwd,threadHostId$:host', 'FileDiff:f,fileDiff:d', 'Saved patches are not sequential',
      'unified_diff:diff,previewTooLarge:large,move_path:path']) inspectRenderer(source, found);
    verifyRenderer(found);
  }
  for (const directFamily of [false, true]) {
    for (const directGuard of [false, true]) {
      let selector = slider;
      let caller = title;
      if (directFamily) {
        selector = selector.replace('(0,f.family)', 'f.family');
        caller = caller.replace('(0,p.read)', 'p.read');
      }
      if (directGuard) {
        selector = selector.replace('(0,i.excluded)', 'i.excluded');
        caller = caller.replace('(0,a.guard)', 'a.guard');
      }
      check(selector, tabs, parse, caller);
      const contract = sliderContract(selector);
      assert.deepEqual(contract.createFamily, { id: 'signals', key: 'family' });
      assert.deepEqual(contract.excluded, { id: 'catalog', key: 'excluded' });
      assert.deepEqual(titleContract(caller), {
        defaultProvider: 'builtin',
        preview: { id: 'preview', key: 'read' },
        account: { id: 'account', key: 'guard' },
      });
    }
  }
  for (const broken of ['', title.replace('(0,p.read)', '(1,p.read)'), title.replace('a.guard', 'other.guard'),
    title.replace('.request.modelProvider', '.request.unknown'), title + title]) {
    assert.throws(() => check(slider, tabs, parse, broken), /标题预览调用及账号校验/);
  }
  assert.throws(() => check(slider, tabs, parse, title, ''), /标题预览窗口上下文/);
  assert.throws(() => check(slider, tabs, parse, title, scope, ''), /标题预览提示词模板/);
  assert.throws(() => check(slider, tabs, parse, title, scope, format, '', ''), /实时差异订阅.*进行中补丁/);
  assert.throws(() => check(slider.replace('g.derived$', 'g.other'), tabs, parse), /动态模型预设/);
  assert.throws(() => check(slider, tabs.replace('revealAndFocus', 'unknown'), parse), /右侧栏/);
  assert.throws(() => check(slider, tabs, 'pathsByFileIndex;GIT binary patch'), /差异解析/);
  assert.throws(() => check(slider.replace('g,{conversationId', '{conversationId'), 'activateThreadPanelTab', ''),
    /动态模型预设.*右侧栏.*差异解析/);
});
