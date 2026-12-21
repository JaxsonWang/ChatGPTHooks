import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
// 部分测试直接读取本机安装的 ChatGPT.app asar 源码；CI 无客户端时跳过
const installedClient = { skip: existsSync('/Applications/ChatGPT.app') ? false : '需要本机安装 ChatGPT.app' };
import { HOOK_GATES, hookSource } from './hook.mjs';
import { adaptSlider, adaptTitle, resolveComposerAdapters, sliderContract, titleContract } from './composer.mjs';
import { readSessionHistory, summarizeSession } from './session-changes.mjs';
import { createPredictionService, installPredictionHook } from './predictions.mjs';
import { classifyProviderRestrictions, inspectRenderer, verifyRenderer } from './audit.mjs';
import {
  Cdp,
  install,
  matchReviewGate,
  matchProviderGate,
  pageStatusExpression,
  readInstalledAsset,
  selectTarget,
  waitForPredictionHook,
  waitForResamplingHook,
  prepareResamplingBreakpoint,
} from './launcher.mjs';

const [providerGate, reviewGate] = HOOK_GATES;
const sdkSource = `({
  getFeatureGate(name, options) { return {name, value:true, options, details:{reason:'Recognized'}}; },
  checkGate(name) { return true; }
})`;

function context() { return vm.createContext({ console }); }
function sdk(scope) { return vm.runInContext(sdkSource, scope); }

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

test('会话汇总读取所有历史页和轮内分页，过滤失败补丁，增量更新覆盖进行中的轮次', async () => {
  const patch = (path, status = 'completed') => ({ type: 'fileChange', status, changes: [{ path }] });
  const current = { id: 'new', status: 'inProgress', itemsView: 'full', items: [patch('live')] };
  const earlier = { id: 'old', status: 'completed', itemsView: 'partial', items: [patch('partial')] };
  let pageReads = 0;
  const manager = {
    async listThreadTurns(id, { cursor, sortDirection }) {
      assert.equal(id, 'thread');
      assert.equal(sortDirection, 'desc');
      pageReads++;
      return { response: cursor == null
        ? { data: [current, earlier], nextCursor: 'older' }
        : { data: [earlier, { id: 'first', status: 'completed', itemsView: 'full', items: [patch('first')] }] } };
    },
    async listThreadItems(id, turnId, { cursor, sortDirection }) {
      assert.equal(turnId, 'old');
      assert.equal(sortDirection, 'asc');
      return cursor == null
        ? { items: [{ type: 'commandExecution', cwd: '/work' }, patch('failed', 'failed')], nextCursor: 'more' }
        : { items: [patch('second'), patch('declined', 'declined')] };
    },
  };
  const original = await readSessionHistory(manager, 'thread');
  assert.deepEqual(original.map(turn => turn.id), ['first', 'old', 'new']);
  assert.deepEqual(original[1].patches, [{ cwd: '/work', changes: [{ path: 'second' }] }]);
  current.status = 'completed';
  current.items = [patch('final')];
  const updated = await readSessionHistory(manager, 'thread', original);
  assert.equal(pageReads, 3);
  assert.deepEqual(updated.flatMap(turn => turn.patches.map(p => p.changes[0].path)), ['first', 'second', 'final']);
});

test('重复的历史游标不能把不完整的结果作为全会话汇总发布', async () => {
  const manager = { async listThreadTurns() { return { response: { data: [], nextCursor: 'again' } }; } };
  await assert.rejects(readSessionHistory(manager, 'thread'), /游标重复/);
});

test('会话按路径跨轮去重、按轮合并补丁，保留实际轮号和无法预览的文件', () => {
  const patch = (path, change) => ({ changes: { [path]: change } });
  const native = {
    convert: changes => changes,
    merge: batches => batches.map(batch => Object.values(batch.changes)[0].value).join(''),
    parse: text => text === 'large' ? [] : [{ additions: Number(text), deletions: 1 }],
  };
  const summary = summarizeSession([
    { patches: [patch('a', { value: '1' }), patch('/work/a', { value: '2' })] },
    { patches: [] },
    { patches: [patch('a', { value: '3' }), patch('/other/a', { value: '5' }), patch('b', { value: 'large' })] },
  ], '/work', native);
  assert.deepEqual(summary.rounds, [1, 3]);
  assert.deepEqual(summary.files.map(file => file.path), ['/work/a', '/other/a', '/work/b']);
  assert.deepEqual(summary.files[0].entries.map(entry => entry.additions), [12, 3]);
  assert.equal(summary.additions, 20);
  assert.equal(summary.deletions, 3);
  assert.equal(summary.files[2].entries[0].parts.length, 0);
});

async function preparedBootstrap() { return { installed: Promise.resolve(), dispose: async () => {} }; }

const installedArchives = new Map();
function installedSources(archiveName) {
  if (!installedArchives.has(archiveName)) installedArchives.set(archiveName, (async () => {
    const buffer = await readFile(`/Applications/ChatGPT.app/Contents/Resources/${archiveName}`);
    const header = JSON.parse(buffer.subarray(16, 16 + buffer.readUInt32LE(12)));
    const offset = 8 + buffer.readUInt32LE(4);
    const values = [];
    function walk(node) {
      for (const [name, entry] of Object.entries(node.files ?? {})) {
        if (entry.files) walk(entry);
        else if (name.endsWith('.js') && entry.offset != null) {
          values.push(buffer.toString('utf8', offset + Number(entry.offset), offset + Number(entry.offset) + entry.size));
        }
      }
    }
    walk(header);
    return values;
  })());
  return installedArchives.get(archiveName);
}

test('共享 provider 门槛与 diff 相关开关匹配不依赖构建生成的变量名', () => {
  for (const [capability, get, gateAtom, quote] of [
    ['r', 't', 'd.JW', '"'],
    ['n', 't', 'e_', '`'],
    ['$policy', '$read', '_gate2.JW', "'"],
  ]) {
    const source = `,${capability}.requiresFirstPartyInference&&${get}(${gateAtom},${quote}${providerGate}${quote}))`;
    const match = matchProviderGate(source);
    assert.ok(match);
    assert.equal(match.groups.capability, capability);
    assert.equal(match.groups.get, get);
    assert.equal(match.groups.gateAtom, gateAtom);
  }
  const diffSource = `e(s.JW,"${reviewGate}")`;
  assert.ok(matchReviewGate(diffSource));
});

test('开关名、条件或调用关系变化时，静态诊断不误报匹配', () => {
  for (const source of [
    '',
    'const name = "3683713372";',
    'if(r.requiresFirstPartyInference&&t(d.JW,"other-gate")){}',
    'if(r.requiresFirstPartyInference||t(d.JW,"3683713372")){}',
    'if(r.requiresFirstPartyInference&&!t(d.JW,"3683713372")){}',
    'if(r.otherRequirement&&t(d.JW,"3683713372")){}',
    'if(!r.requiresFirstPartyInference&&t(d.JW,"3683713372")){}',
    'if(r.requiresFirstPartyInference&&t(d.JW,3683713372)){}',
  ]) assert.equal(matchProviderGate(source), null, source);

  assert.equal(matchReviewGate('e(s.JW,"other-gate")'), null);
});

function buildAsar(files) {
  const chunks = [];
  let offset = 0;
  function pack(tree) {
    const packed = {};
    for (const [name, value] of Object.entries(tree)) {
      if (typeof value === 'string') {
        const buffer = Buffer.from(value, 'utf8');
        packed[name] = { size: buffer.length, offset: String(offset) };
        chunks.push(buffer);
        offset += buffer.length;
      } else {
        packed[name] = { files: pack(value) };
      }
    }
    return packed;
  }
  const headerJson = Buffer.from(JSON.stringify({ files: pack(files) }), 'utf8');
  const paddedSize = Math.ceil(headerJson.length / 4) * 4;
  const headerPadding = Buffer.alloc(paddedSize - headerJson.length);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + paddedSize, 4);
  prefix.writeUInt32LE(4 + paddedSize, 8);
  prefix.writeUInt32LE(headerJson.length, 12);
  return Buffer.concat([prefix, headerJson, headerPadding, ...chunks]);
}

test('新版从 webview.asar 的不同分包识别 provider 与 Git Review 开关', async () => {
  const provider = `r.requiresFirstPartyInference&&t(d.JW,"${providerGate}")`;
  const review = `e(s.JW,"${reviewGate}")`;
  const dir = await mkdtemp(join(tmpdir(), 'ChatGPTHooks-layout-'));
  try {
    const archive = join(dir, 'webview.asar');
    await writeFile(archive, buildAsar({ 'entry.js': provider }));
    await assert.rejects(readInstalledAsset(dir), /Git Review/);
    await writeFile(archive, buildAsar({ 'entry.js': provider, chunks: { 'review.js': review } }));
    const asset = await readInstalledAsset(dir);
    assert.ok(matchProviderGate(asset.source));
    assert.ok(matchReviewGate(asset.source));
    assert.equal(asset.name, 'webview.asar:entry.js, webview.asar:chunks/review.js');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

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
    const { main } = await import(${JSON.stringify(new URL('./launcher.mjs', import.meta.url).href)});
    await assert.rejects(main([]), /原版.*退出/);
    assert.equal(launches, 1, '源码结构变化不得阻止启动应用');
    assert.equal(sourceReads, 0, '正常启动不得读取安装包源码');
    await assert.rejects(main(['--check']), /模拟未来客户端资源结构变化/);
    assert.equal(sourceReads, 1, '只有显式静态诊断才读取源码');
    assert.equal(launches, 1, '静态诊断不得启动应用');
  `]);
});

test('按原版 SDK 的基类注册、子类方法赋值顺序安装钩子', installedClient, async () => {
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

test('用当前安装包的真实能力判断函数验证 provider 放行与其他限制', installedClient, async () => {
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

class Socket extends EventTarget {
  constructor(reply) { super(); this.reply = reply; }
  send(text) { this.reply(JSON.parse(text), this); }
  message(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
  close() { this.dispatchEvent(new Event('close')); }
}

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

test('页面启动脚本不在子页面发布提前挂接入口', () => {
  const scope = context();
  scope.document = { readyState: 'loading', addEventListener() { throw new Error('不应安装子页面入口'); } };
  scope.window = { top: {} };
  vm.runInContext(hookSource, scope);
  assert.equal(scope.__CHATGPT_PREPARE_RESAMPLING__, undefined);
  assert.equal(scope.__CHATGPT_PREDICTION_HOOK__, undefined);
  assert.equal(scope.__CHATGPT_COMPOSER_HOOK__, undefined);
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

test('本机原版确实导出模块加载器、推荐服务、设置与工具禁用的文本生成入口', installedClient, async () => {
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

test('provider 审计区分推理拒绝、专用搜索、地区限制及未知原因', () => {
  const samples = [
    ['f.collaborationMode;f.modelProvider;"unsupported_provider"', 'adapter'],
    ['codex_search_model_provider;"custom_model_provider"', 'backend-specific'],
    ['"unsupported_provider_region"', 'region'],
    ['"unsupported_new_provider_kind"', 'unclassified'],
  ];
  for (const [source, status] of samples) {
    const findings = classifyProviderRestrictions(source);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].status, status);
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
