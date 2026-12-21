import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { HOOK_GATES } from '../renderer/provider.mjs';
import { hookSource } from '../renderer/hook.mjs';
import { isMainDocument } from './cdp.mjs';
import { prepareResamplingBreakpoint } from './bootstrap.mjs';

export const pageStatusExpression = `(() => {
  const root = globalThis.__STATSIG__;
  const clients = [root?.firstInstance, ...Object.values(root?.instances ?? {})];
  return {
    url: location.href,
    readyState: document.readyState,
    sdkReady: clients.some(client => typeof client?.getFeatureGate === 'function'),
  };
})()`;

async function waitForInitialLoad(cdp) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const result = await cdp.send('Runtime.evaluate', {
      expression: pageStatusExpression, returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error('读取原版首次加载状态时出现页面脚本异常');
    const status = result.result?.value;
    if (!status || !isMainDocument(status.url)) {
      throw new Error('原版主窗口已离开应用页面或进入错误页；停止注入，不再重载');
    }
    if (status.readyState === 'complete' && status.sdkReady) return;
    await delay(150);
  }
  throw new Error('45 秒内原版首次页面加载和功能开关 SDK 未就绪；未发送重载');
}

export async function install(cdp, progress = () => {}, prepareBootstrap = prepareResamplingBreakpoint) {
  await cdp.send('Page.enable');
  const registration = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: hookSource });
  if (!registration.identifier) throw new Error('原版未确认页面启动脚本注册');
  // 调试端点出现不代表 loadURL 已完成；此时重载会取消原版启动并触发错误页。
  progress('页面启动脚本已注册；等待原版首次加载完成和功能开关 SDK 就绪。');
  await waitForInitialLoad(cdp);
  const bootstrap = await prepareBootstrap(cdp);
  progress('已定位当前服务初始化入口，重载时将在会话管理器缓存前挂接回答重采样。');
  progress('原版首次加载完成；现在重载一次主窗口，使钩子先于功能开关缓存安装。');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const loaded = once(cdp, 'Page.loadEventFired', { signal: controller.signal });
    await Promise.all([loaded, cdp.send('Page.reload'), bootstrap.installed]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    await bootstrap.dispose();
  }
  const deadline = Date.now() + 30_000;
  let lastState;
  while (Date.now() < deadline) {
    const result = await cdp.send('Runtime.evaluate', {
      expression: 'globalThis.__CHATGPT_PROVIDER_HOOK__', returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error('读取钩子状态时出现页面脚本异常');
    const state = result.result?.value;
    lastState = state;
    if (state?.error) throw new Error(state.error);
    if (state?.clients > 0 && state.calls > 0) return state;
    await delay(150);
  }
  throw new Error(`钩子未观察到目标开关的真实读取，不能确认生效（已挂接客户端：${lastState?.clients ?? 0}，开关读取：${lastState?.calls ?? 0}）`);
}

export function formatGateCalls(state) {
  const counts = state.gateCalls ?? {};
  const parts = HOOK_GATES.filter(gate => counts[gate] > 0).map(gate => `${gate}=${counts[gate]}`);
  return parts.length > 0 ? `（${parts.join(', ')}）` : '';
}

export async function waitForRuntimeHook(cdp, key, label) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await cdp.send('Runtime.evaluate', {
      expression: `globalThis.${key}`, returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(`读取${label}适配状态失败`);
    const state = result.result?.value;
    if (state?.error) throw new Error(`${label}适配失败：${state.error}`);
    if (state?.ready) return state;
    await delay(150);
  }
  throw new Error(`15 秒内${label}适配未就绪；其他开关覆盖不代表该功能已生效`);
}

export function waitForPredictionHook(cdp) {
  return waitForRuntimeHook(cdp, '__CHATGPT_PREDICTION_HOOK__', '推荐提示词');
}

export async function waitForResamplingHook(cdp) {
  const state = await waitForRuntimeHook(cdp, '__CHATGPT_RESAMPLING_HOOK__', '回答重采样');
  if (state.preparedBeforeServices !== true) throw new Error('回答重采样挂接晚于原版服务初始化，不能确认 A / B 展示通道');
  return state;
}
