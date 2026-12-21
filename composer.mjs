// 静态检查和运行时都只在单个模块里解析引用，不绑定分包、模块编号或导出名
export function moduleBinding(source, pattern) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw new Error('无法唯一识别原版接口');
  const [, name, key] = matches[0];
  const imports = [...source.matchAll(/([$\w]+)\s*=\s*[$\w]+\(["']?([^"'()]+)["']?\)/g)]
    .filter(match => match[1] === name);
  if (imports.length !== 1) throw new Error('无法唯一识别原版模块引用');
  return { id: imports[0][2], key };
}

// 只统一识别时的文本，原版模块仍按打包时的调用方式执行
function normalizeModuleCalls(source) {
  return source.replace(/\(0,\s*([$\w]+\.[$\w]+)\)(?=\()/g, '$1');
}

export function isSliderSource(source) {
  return source.includes('.presets.some') && source.includes('reasoning_effort') && source.includes('.model_provider');
}

export function sliderContract(source) {
  source = normalizeModuleCalls(source);
  const binding = pattern => moduleBinding(source, pattern);
  const createFamily = binding(/([$\w]+)\.([$\w]+)\([$\w]+\.[$\w]+,\(([$\w]+),\{conversationId:[$\w]+,hostId:[$\w]+,cwd:[$\w]+\},\{get:[$\w]+\}\)=>\3\.derived\$\(null,\(\)=>\{/g);
  const config = binding(/\(([$\w]+)\.([$\w]+),\{hostId:[$\w]+,cwd:[$\w]+\}\)\.data/g);
  const provider = binding(/\(([$\w]+)\.([$\w]+),[$\w]+\)\?\?[$\w]+\.model_provider/g);
  const defaults = [...source.matchAll(/\.model_provider\?\?["']([^"']+)["']\)!==["']\1["']/g)];
  if (defaults.length !== 1) throw new Error('无法唯一识别预设的默认来源');
  const defaultProvider = defaults[0][1];
  const excluded = binding(/\|\|([$\w]+)\.([$\w]+)\([$\w]+\)\)return null/g);
  const reserved = binding(/return [$\w]+\(([$\w]+)\.([$\w]+),[$\w]+\)\?null:[$\w]+\([$\w]+\)/g);
  return { createFamily, config, provider, defaultProvider, excluded, reserved };
}

export function isTitleSource(source) {
  return source.includes('readLinkPreview') && source.includes('threadMetadataGeneration') && source.includes('.generateTitle(');
}

export function isTitleWindow(source) {
  return source.includes('getManagerForHost') && source.includes('runThreadModelSettingsUpdate') &&
    /target app window is not ready["']\);return [$\w]+\.scope\}/.test(source);
}

export function isTitleFormat(source) {
  return source.includes('linked page preview') && source.includes('User prompt:');
}

export function titleContract(source) {
  source = normalizeModuleCalls(source);
  const defaults = [...source.matchAll(/prompt:[$\w]+&&["']([^"']+)["']===[$\w]+\.request\.modelProvider\?/g)];
  if (defaults.length !== 1) throw new Error('无法唯一识别标题预览的默认来源');
  const preview = moduleBinding(source, /\.readLinkPreview\?\?([$\w]+)\.([$\w]+)\([$\w]+,[$\w]+,["']local["']\)/g);
  const account = moduleBinding(source, /\?([$\w]+)\.([$\w]+)\([$\w]+\):\(\)=>!0/g);
  return { defaultProvider: defaults[0][1], preview, account };
}

export function resolveComposerAdapters(loader) {
  const candidates = { slider: [], title: [], window: [], format: [] };
  for (const id of Object.keys(loader.c)) {
    const source = String(loader.m[id]);
    if (isSliderSource(source)) {
      candidates.slider.push({ id, source });
    }
    if (isTitleSource(source)) {
      candidates.title.push({ id, source });
    }
    if (isTitleWindow(source)) candidates.window.push(id);
    if (isTitleFormat(source)) candidates.format.push(id);
  }

  function unique(values) {
    if (values.length !== 1) throw new Error('无法唯一识别原版接口');
    return values[0];
  }

  function resolveBindings({ defaultProvider, ...bindings }) {
    const resolved = { defaultProvider };
    for (const [name, { id, key }] of Object.entries(bindings)) {
      const value = loader.c[id]?.exports?.[key];
      if (value == null) throw new Error('缺少原版依赖 ' + name);
      resolved[name] = value;
    }
    return resolved;
  }

  function slider() {
    const { id, source } = unique(candidates.slider);
    const values = Object.values(loader.c[id].exports);
    const family = unique(values.filter(v => v?.kind === 'readable-family'));
    const presets = unique(values.filter(v => v !== family && v?.scope === family.scope && typeof v.resolve === 'function'));
    const resolved = resolveBindings(sliderContract(source));
    // 原版 family 的方法闭包指向自身，浅拷贝后再委托会递归，单独实例化这个纯选择器模块保留原有分支
    const original = { exports: {} };
    loader.m[id](original, original.exports, loader);
    const native = unique(Object.values(original.exports).filter(v => v?.kind === family.kind));
    return { family, native, presets, ...resolved };
  }

  function title() {
    const { source } = unique(candidates.title);
    const { defaultProvider, preview, account } = resolveBindings(titleContract(source));
    if (typeof preview !== 'function' || typeof account !== 'function') throw new Error('标题预览依赖不可调用');
    const format = unique(Object.values(loader.c[unique(candidates.format)].exports).filter(value =>
      typeof value === 'function' && isTitleFormat(String(value))));
    const scope = unique(Object.values(loader.c[unique(candidates.window)].exports).filter(value =>
      typeof value === 'function' && String(value).includes('target app window') && String(value).endsWith('.scope}')));
    return { defaultProvider, preview, format, account, scope };
  }
  return { slider, title };
}

export function adaptSlider({ family, native, presets, createFamily, config, provider, defaultProvider, excluded, reserved }, status) {
  const adapted = createFamily(family.scope, (graph, params, { get }) => graph.derived$(null, () => {
    const result = get(native, params);
    if (result != null || params.hostId !== 'local') return result;
    const { hostId, cwd } = params;
    const settings = get(config, { hostId, cwd })?.data;
    if (!settings || excluded(settings) || get(reserved, hostId)) return result;
    const active = get(provider, params.conversationId) ?? settings.model_provider;
    if (!active || active === defaultProvider) return result;
    // 仍由原版选择器检查账号和动态配置，由原版滑块按实际目录过滤模型、推理档位并去重
    const value = get(presets);
    if (value) status.applied++;
    return value;
  }));
  const keys = Reflect.ownKeys(adapted).filter(key => typeof adapted[key] === 'function');
  if (!keys.includes('read') || !keys.includes('resolve') ||
      keys.some(key => !Object.getOwnPropertyDescriptor(family, key)?.writable)) throw new Error('滑块选择器不可替换');
  const saved = keys.map(key => [key, family[key]]);
  for (const key of keys) family[key] = adapted[key];
  return () => {
    for (const [key, value] of saved) if (family[key] === adapted[key]) family[key] = value;
  };
}

export function adaptTitle(services, { defaultProvider, preview, format, scope, account }, status) {
  const original = services.threadMetadataGeneration;
  const prefix = format('', null);
  if (!prefix || typeof original?.generateTitle !== 'function') throw new Error('标题服务未就绪');
  function enrich(request) {
    const { prompt, modelProvider, hostId } = request;
    if (hostId !== 'local' || !modelProvider || modelProvider === defaultProvider || request.serviceName ||
        typeof prompt !== 'string' || !prompt.startsWith(prefix)) return request;
    const input = prompt.slice(prefix.length);
    if (!/https:\/\//i.test(input) || format(input, null) !== prompt) return request;
    const currentScope = scope();
    const isCurrent = account(currentScope);
    const read = preview(currentScope, input, hostId);
    if (!read) return request;
    return { ...request, prompt: async () => {
      let text;
      try { text = await read(); } catch { /* 预览失败时继续使用原始标题提示词 */ }
      if (!isCurrent()) return '';
      if (!text) { status.fallback++; return prompt; }
      status.applied++;
      return format(input, text);
    } };
  }
  const generateTitle = (request, ...args) => {
    let next = request;
    try { next = enrich(request); } catch { status.fallback++; }
    return original.generateTitle(next, ...args);
  };
  const proxy = new Proxy(original, {
    get(target, key) { return key === 'generateTitle' ? generateTitle : Reflect.get(target, key, target); },
  });
  services.threadMetadataGeneration = proxy;
  return () => {
    if (services.threadMetadataGeneration === proxy) services.threadMetadataGeneration = original;
  };
}

async function mountComposer(resolve, slider, title) {
  const key = '__CHATGPT_COMPOSER_HOOK__';
  if (globalThis[key]) return;
  const restore = [];
  const state = globalThis[key] = {
    slider: { ready: false, applied: 0 }, title: { ready: false, applied: 0, fallback: 0 },
    dispose() {
      for (const undo of restore) undo();
      if (globalThis[key] === state) delete globalThis[key];
    },
  };
  try {
    const modules = await Promise.all([...document.querySelectorAll('script[type="module"][src]')].map(script => import(script.src)));
    const loaders = new Set(modules.flatMap(Object.values).filter(value => typeof value === 'function' && value.c && value.m));
    if (loaders.size !== 1) throw new Error('模块加载器不可用');
    const [loader] = loaders;
    const deadline = Date.now() + 15000;
    let moduleCount = -1;
    let adapters;
    while (globalThis[key] === state) {
      const cache = Object.values(loader.c);
      const services = cache.map(m => m.exports).find(value => value &&
        Object.hasOwn(value, 'appServices') && Object.hasOwn(value, 'setAppServices'))?.appServices;
      if (moduleCount !== cache.length) {
        moduleCount = cache.length;
        adapters = resolve(loader);
        if (!state.slider.ready) {
          try { restore.push(slider(adapters.slider(), state.slider)); state.slider.ready = true; }
          catch { state.slider.error = '未识别原版滑块预设选择器'; }
        }
      }
      if (!state.title.ready && services?.threadMetadataGeneration) {
        try { restore.push(title(services, adapters.title(), state.title)); state.title.ready = true; }
        catch { state.title.error = '未识别原版标题预览接口'; }
      }
      if (state.slider.ready) delete state.slider.error;
      if (state.title.ready) delete state.title.error;
      if (state.slider.ready && state.title.ready) {
        console.info('[ChatGPTHooks] 已挂接动态模型预设和会话标题链接预览');
        return;
      }
      if (Date.now() >= deadline) {
        state.error = [state.slider.error, state.title.error].filter(Boolean).join('、') || '原版标题服务未就绪';
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  } catch { state.error = '输入框适配初始化失败'; }
  if (state.error) console.warn('[ChatGPTHooks]', state.error);
}

export const composerSource = `(() => {
  if (typeof document === 'undefined' || (typeof window !== 'undefined' && window.top && window.top !== window)) return;
  const moduleBinding = ${moduleBinding.toString()};
  const normalizeModuleCalls = ${normalizeModuleCalls.toString()};
  const isSliderSource = ${isSliderSource.toString()};
  const sliderContract = ${sliderContract.toString()};
  const isTitleSource = ${isTitleSource.toString()};
  const isTitleWindow = ${isTitleWindow.toString()};
  const isTitleFormat = ${isTitleFormat.toString()};
  const titleContract = ${titleContract.toString()};
  const start = () => (${mountComposer.toString()})(${resolveComposerAdapters.toString()}, ${adaptSlider.toString()}, ${adaptTitle.toString()});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else return start();
})()`;
