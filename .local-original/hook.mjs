import { predictionSource } from './predictions.mjs';
import { composerSource } from './composer.mjs';
import { sessionChangesSource } from './session-changes.mjs';

// - 3683713372: 共享第一方 provider 门槛（requiresFirstPartyInference）
// - 3902577560: 新版 Git Review 模式（恢复运行中 diff 摘要与单轮卡片，常驻入口另行挂接）
export const HOOK_GATES = Object.freeze([
  '3683713372',
  '3902577560',
]);

export function installProviderHook(names) {
  const stateKey = '__CHATGPT_PROVIDER_HOOK__';
  if (globalThis[stateKey]) return globalThis[stateKey];
  const gates = new Set(names);
  const state = { gates: [...gates], clients: 0, calls: 0, gateCalls: {}, error: null };
  globalThis[stateKey] = state;
  const clients = new WeakSet();
  const roots = new WeakSet();
  const maps = new WeakMap();

  function recordError(error) {
    state.error = String(error?.message ?? error);
    console.error('[ChatGPTHooks]', state.error);
  }

  function recordCall(name) {
    state.calls += 1;
    state.gateCalls[name] = (state.gateCalls[name] ?? 0) + 1;
  }

  function patchClient(client) {
    if (!client || typeof client !== 'object' || clients.has(client)) return client;
    let counted = false;
    // 原版 SDK 在基类构造时注册客户端，子类稍后才给此方法赋值，不能提前跳过。
    observe(client, 'getFeatureGate', originalGet => {
      if (typeof originalGet !== 'function') return originalGet;
      if (!counted) { state.clients += 1; counted = true; }
      return function (name, ...args) {
        const result = Reflect.apply(originalGet, this, [name, ...args]);
        if (!gates.has(name)) return result;
        recordCall(name);
        return { ...result, value: false };
      };
    });
    if (typeof client.checkGate === 'function') {
      const originalCheck = client.checkGate;
      Object.defineProperty(client, 'checkGate', {
        configurable: true,
        writable: true,
        value(name, ...args) {
          if (!gates.has(name)) return Reflect.apply(originalCheck, this, [name, ...args]);
          recordCall(name);
          return false;
        },
      });
    }
    clients.add(client);
    return client;
  }

  function observe(object, key, transform) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor && (!descriptor.configurable || descriptor.get || descriptor.set)) {
      throw new Error(`无法覆盖属性 ${key}，钩子未完成`);
    }
    let current = transform(object[key]);
    Object.defineProperty(object, key, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get: () => current,
      set(next) {
        current = next;
        // 注入失败必须报告，但不能阻断原程序给 SDK 注册客户端。
        try { current = transform(next); } catch (error) { recordError(error); }
      },
    });
  }

  function patchInstances(instances) {
    if (!instances || typeof instances !== 'object') return instances;
    if (maps.has(instances)) return maps.get(instances);
    for (const client of Object.values(instances)) patchClient(client);
    const proxy = new Proxy(instances, {
      set(target, key, value) {
        const result = Reflect.set(target, key, value);
        if (result) {
          try { patchClient(value); } catch (error) { recordError(error); }
        }
        return result;
      },
    });
    maps.set(instances, proxy);
    maps.set(proxy, proxy);
    return proxy;
  }

  function patchRoot(root) {
    if (!root || typeof root !== 'object' || roots.has(root)) return root;
    observe(root, 'firstInstance', patchClient);
    observe(root, 'instances', patchInstances);
    roots.add(root);
    return root;
  }

  try { observe(globalThis, '__STATSIG__', patchRoot); }
  catch (error) { recordError(error); }
  return state;
}

export const hookSource = `(${installProviderHook.toString()})(${JSON.stringify(HOOK_GATES)});\n${predictionSource};\n${sessionChangesSource};\n${composerSource};`;
