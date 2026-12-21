import { HOOK_GATES, installProviderHook } from './provider.mjs';
import { createPredictionService, installPredictionHook } from './predictions.mjs';
import { createResamplingService, installResamplingHook, mountResamplingControls } from './resampling.mjs';
import { composerSource } from './composer.mjs';
import { sessionChangesSource } from './session-changes.mjs';

// 两种服务共享页面启动时机，提前挂接和正常挂接复用同一个重采样入口
const servicesSource = `(() => {
  if (typeof document === 'undefined') return;
  if (typeof window !== 'undefined' && window.top && window.top !== window) return;
  const installResampling = services => (${installResamplingHook.toString()})(
    services, ${createResamplingService.toString()}, ${mountResamplingControls.toString()}
  );
  globalThis.__CHATGPT_PREPARE_RESAMPLING__ = services => {
    const original = services.appServerManagers;
    void installResampling(services);
    const prepared = services.appServerManagers !== original;
    if (prepared) globalThis.__CHATGPT_RESAMPLING_HOOK__.preparedBeforeServices = true;
    return prepared;
  };
  const start = () => (${installPredictionHook.toString()})(${createPredictionService.toString()}, undefined,
    installResampling);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})()`;

export const hookSource = `(${installProviderHook.toString()})(${JSON.stringify(HOOK_GATES)});\n${servicesSource};\n${sessionChangesSource};\n${composerSource};`;
