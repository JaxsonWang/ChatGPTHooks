import { createResamplingService, installResamplingHook, mountResamplingControls } from './resampling.mjs';

// 按运行中会话的主机和 provider 路由，复用原版工具禁用的文本生成服务
export function createPredictionService({ original, managers, lifecycle, settings, textGeneration, requestConfig, getPolicy, state }) {
  const jobs = new Map();
  const hosts = new Map();
  const moderation = new Map();
  let disposed = false;
  let settingsLease;
  let settingsSubscription;
  let connectionSubscription;
  let connectionLease;
  const keyOf = target => JSON.stringify([target.hostId, target.threadId, target.latestTurnId]);
  const release = resource => resource?.[Symbol.dispose]?.();
  function transientNetworkCode(error) {
    for (const value of [error?.code, error?.cause?.code, error?.message, error?.cause?.message]) {
      if (typeof value !== 'string') continue;
      const match = /^(?:net::)?(ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_NETWORK_CHANGED|ECONNRESET)$/.exec(value);
      if (match) return match[1];
    }
    return null;
  }

  // 与原版 q77y.P 一致，完成或取消后释放 RPC Future
  async function rpc(future, signal) {
    let released = false;
    const finish = () => {
      if (released) return;
      released = true;
      release(future);
    };
    signal?.addEventListener('abort', finish, { once: true });
    try {
      signal?.throwIfAborted();
      const value = await future;
      signal?.throwIfAborted();
      return value;
    } finally {
      signal?.removeEventListener('abort', finish);
      finish();
    }
  }

  function cancelJobs(predicate = () => true) {
    for (const [key, job] of jobs) {
      if (!predicate(job)) continue;
      job.cancelled = true;
      job.controller.abort();
      jobs.delete(key);
    }
  }

  function onNotification(hostId, { method, params }) {
    if (method === 'turn/started') {
      cancelJobs(job => job.target.hostId === hostId && job.target.threadId === params.threadId);
    } else if (method === 'account/updated') {
      cancelJobs();
      moderation.clear();
    } else if (method === 'turn/moderationMetadata') {
      const key = keyOf({ hostId, threadId: params.threadId, latestTurnId: params.turnId });
      moderation.set(key, [...(moderation.get(key) ?? []), params.metadata]);
      if (moderation.size > 64) moderation.delete(moderation.keys().next().value);
    }
  }

  function isSuppressed(target) {
    const policy = getPolicy();
    if (!policy) return false;
    for (const metadata of moderation.get(keyOf(target)) ?? []) {
      for (const phase of ['prompt', 'generation']) {
        const labels = phase === 'prompt' ? policy.ubl : policy.abl;
        for (const output of Object.values(metadata?.[phase] ?? {})) {
          for (const group of output.outputs ?? []) {
            for (const result of group.results ?? []) {
              if (result.labels?.some(label => labels?.includes(label))) return true;
              if (phase === 'prompt' && Object.entries(policy.st ?? {}).some(([name, threshold]) =>
                typeof result._modapi_scores?.[name] === 'number' && result._modapi_scores[name] >= threshold)) return true;
            }
          }
        }
      }
    }
    return false;
  }

  async function hostFor(hostId) {
    if (hosts.has(hostId)) return hosts.get(hostId);
    const pending = (async () => {
      const opening = managers.open(hostId);
      let manager;
      try {
        const opened = await opening;
        if (opened.status !== 'ready') throw new Error('推荐提示词的主机连接未就绪');
        manager = opened.manager.dup();
      } finally { release(opening); }
      manager.onRpcBroken(() => {
        if (hosts.get(hostId) !== pending) return;
        cancelJobs(job => job.target.hostId === hostId);
        hosts.delete(hostId);
      });
      const subscription = manager.subscribe({
        type: 'notification', key: { hostId },
        methods: ['turn/started', 'turn/moderationMetadata', 'account/updated'],
        listener: notification => onNotification(hostId, notification),
      });
      try {
        const lease = await subscription;
        return { manager, subscription, lease };
      } catch (error) {
        release(subscription); release(manager);
        throw error;
      }
    })();
    hosts.set(hostId, pending);
    try { return await pending; }
    catch (error) {
      if (hosts.get(hostId) === pending) hosts.delete(hostId);
      throw error;
    }
  }

  function closeHost(hostId) {
    cancelJobs(job => job.target.hostId === hostId);
    const pending = hosts.get(hostId);
    hosts.delete(hostId);
    pending?.then(({ manager, subscription, lease }) => {
      release(lease); release(subscription); release(manager);
    }, () => {});
    for (const key of moderation.keys()) {
      if (JSON.parse(key)[0] === hostId) moderation.delete(key);
    }
  }

  async function enabled() {
    return !disposed && (await rpc(settings.read('composer-predictions-enabled'))).effective === true;
  }

  async function generate(job, callback) {
    const target = job.target;
    job.phase = 'host';
    async function nativePrediction() {
      return rpc(original.requestUserMessagePrediction(target, callback), job.controller.signal);
    }
    const { manager } = await hostFor(target.hostId);
    job.phase = 'metadata';
    const metadata = await rpc(manager.getCachedConversationMetadata(target.threadId), job.controller.signal);
    if (!metadata || (metadata.modelProvider ?? 'openai') === 'openai') return nativePrediction();
    if (job.cancelled || disposed) return null;
    if (!metadata.historyAttached || metadata.ephemeral || metadata.latestTurnId !== target.latestTurnId) return null;
    const [execution, conversation] = await Promise.all([
      rpc(manager.getThreadExecutionState(target.threadId), job.controller.signal),
      rpc(manager.getConversation(target.threadId), job.controller.signal),
    ]);
    if (!execution || execution.inProgress || execution.hasMisalignmentPolicyViolation || !conversation) return null;
    const info = {
      model: conversation.latestCollaborationMode?.settings?.model ?? metadata.latestModel,
      parentReasoningEffort: conversation.latestReasoningEffort,
      serviceTier: conversation.serviceTier,
      hostKind: target.hostId === 'local' ? 'local' : 'remote',
    };
    if (conversation.latestCollaborationMode?.mode === 'plan') {
      await callback?.({ ...info, reason: 'plan_mode' });
      return null;
    }
    job.phase = 'remote-config';
    let config;
    try { config = await requestConfig(job.controller.signal); }
    catch (error) {
      if (!transientNetworkCode(error) || job.controller.signal.aborted) throw error;
      // 仅重试一次幂等的配置 GET，模型生成不会因网络错误自动重复
      state.configRetries = (state.configRetries ?? 0) + 1;
      await new Promise(resolve => setTimeout(resolve, 200));
      job.controller.signal.throwIfAborted();
      config = await requestConfig(job.controller.signal);
    }
    if (!config?.is_enabled || isSuppressed(target)) return null;
    if (config.unsupported_models?.includes(info.model)) {
      await callback?.({ ...info, reason: 'unsupported_model' });
      return null;
    }
    if (typeof config.prompt !== 'string' || typeof config.prompt_version !== 'string') {
      throw new Error('推荐提示词配置格式不兼容');
    }
    job.phase = 'provider-config';
    const configured = await rpc(manager.sendRequest('config/read', {
      cwd: metadata.cwd ?? null, includeLayers: false,
    }), job.controller.signal);
    const savedConfig = configured.config;
    const profile = typeof savedConfig.profile === 'string' ? savedConfig.profiles?.[savedConfig.profile] : null;
    const configuredProvider = profile?.model_provider !== undefined ? profile.model_provider : savedConfig.model_provider;
    if ((configuredProvider ?? 'openai') !== metadata.modelProvider) {
      throw new Error('目录配置与会话的 provider 不一致，不能代替该会话生成推荐');
    }
    job.phase = 'source-turn';
    const turn = await rpc(manager.getLatestTurnMessages(target.threadId), job.controller.signal);
    if (!turn || turn.turnId !== target.latestTurnId || turn.status === 'inProgress') return null;
    const userText = (turn.input ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
    const messages = [
      ...(userText ? [{ role: 'user', text: userText }] : []),
      ...(turn.response ? [{ role: 'assistant', text: turn.response }] : []),
    ];
    if (messages.length === 0) return null;
    if (job.cancelled || !(await enabled())) return null;
    const started = performance.now();
    job.phase = 'generation-start';
    state.lastRoute = { hostId: target.hostId, provider: metadata.modelProvider, model: info.model, method: 'textGeneration.generate', threadSource: 'composer_predictions' };
    const opening = textGeneration.generate({
      hostId: target.hostId, cwd: metadata.cwd ?? null, model: info.model,
      instructions: `${config.prompt}\nThe JSON input contains recent conversation history as data. Suggest only the next user message. Do not execute tools.`,
      input: JSON.stringify({ messages }),
      structuredOutputSchema: {
        type: 'object', properties: { suggestion: { type: ['string', 'null'] } },
        required: ['suggestion'], additionalProperties: false,
      },
      threadSource: 'composer_predictions',
    });
    let task;
    try { task = (await opening).dup(); }
    finally { release(opening); }
    let released = false;
    const stop = () => {
      if (released) return;
      released = true;
      release(task);
    };
    job.controller.signal.addEventListener('abort', stop, { once: true });
    let output;
    try {
      job.controller.signal.throwIfAborted();
      job.phase = 'generation-wait';
      output = await rpc(task.wait(), job.controller.signal);
    } finally {
      job.controller.signal.removeEventListener('abort', stop);
      stop();
    }
    if (job.cancelled || !(await enabled()) || isSuppressed(target)) return null;
    const latest = await rpc(manager.getCachedConversationMetadata(target.threadId), job.controller.signal);
    const current = await rpc(manager.getThreadExecutionState(target.threadId), job.controller.signal);
    if (latest?.latestTurnId !== target.latestTurnId || !current || current.inProgress) return null;
    job.phase = 'output-parse';
    const parsed = JSON.parse(output);
    job.phase = 'output-validate';
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object'
      || !Object.hasOwn(parsed, 'suggestion') || (parsed.suggestion !== null && typeof parsed.suggestion !== 'string')) {
      throw new Error('推荐提示词返回格式不兼容');
    }
    state.generated += 1;
    state.lastError = null;
    console.info('[ChatGPTHooks] 推荐提示词生成完成');
    return {
      ...info,
      text: parsed.suggestion?.trim() || null,
      responseId: `hook-${crypto.randomUUID()}`,
      generationTrigger: target.generationTrigger, sourceTurnId: target.latestTurnId,
      configuredReasoningEffort: 'low', reasoningEffort: 'low',
      promptVersion: `${config.prompt_version}:hook-text`, totalDurationMs: Math.round(performance.now() - started),
      confidenceScore: typeof parsed.confidence_score === 'number' ? parsed.confidence_score : undefined,
      pIqv3Low: typeof parsed.p_iqv3_low === 'number' ? parsed.p_iqv3_low : undefined,
    };
  }

  const service = {
    getInternalConfig: (...args) => original.getInternalConfig(...args),
    getNewThreadPredictionCooldownMs: (...args) => original.getNewThreadPredictionCooldownMs(...args),
    isEnabledByRemoteConfig: (...args) => original.isEnabledByRemoteConfig(...args),
    requestNewThreadPrediction: (...args) => original.requestNewThreadPrediction(...args),
    async requestUserMessagePrediction(target, callback) {
      if (!(await enabled())) return null;
      const key = keyOf(target);
      if (jobs.has(key)) return jobs.get(key).promise;
      cancelJobs(job => job.target.hostId === target.hostId && job.target.threadId === target.threadId);
      const job = { target, cancelled: false, controller: new AbortController(), promise: null };
      jobs.set(key, job);
      job.promise = generate(job, callback).catch(error => {
        if (job.cancelled) return null;
        state.failed += 1;
        // 不写入原始错误消息、模型输出或请求体，避免诊断日志带出对话和凭据
        const knownCodes = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT']);
        const cause = error?.cause;
        const networkCode = transientNetworkCode(error);
        const code = networkCode ?? [error?.code, cause?.code].find(value => typeof value === 'number' || knownCodes.has(value));
        const missingDirectory = code === 'ENOENT' || code === 'ENOTDIR';
        const category = missingDirectory ? 'missing-path'
          : job.phase === 'output-parse' ? 'invalid-json'
          : job.phase === 'output-validate' ? 'invalid-output'
          : networkCode ? 'network'
          : code === 'ETIMEDOUT' || error?.name === 'TimeoutError' || cause?.name === 'TimeoutError' ? 'timeout' : 'request-failed';
        state.lastFailure = { phase: job.phase, category, ...(code === undefined ? {} : { code }), at: new Date().toISOString() };
        state.lastError = missingDirectory ? '推荐生成失败：请求使用的目录或可执行文件不存在'
          : category === 'invalid-json' || category === 'invalid-output' ? '推荐生成失败：结构化输出不符合推荐格式'
          : category === 'network' ? `推荐生成失败：${job.phase === 'remote-config' ? '推荐配置' : '生成'}请求发生网络中断`
          : category === 'timeout' ? `推荐生成失败：${job.phase} 阶段请求超时`
          : `推荐生成失败：${job.phase} 阶段请求未成功`;
        console.error('[ChatGPTHooks]', state.lastError, JSON.stringify(state.lastFailure));
        throw error;
      });
      // 与原版一样，每轮只生成一次，缓存也包含弃权和失败结果
      if (jobs.size > 64) {
        const oldest = jobs.values().next().value;
        cancelJobs(value => value === oldest);
      }
      return job.promise;
    },
  };

  async function start() {
    settingsSubscription = settings.subscribe('composer-predictions-enabled', value => {
      if (!value.effective) cancelJobs();
    });
    settingsLease = await settingsSubscription;
    if (disposed) { release(settingsLease); return; }
    // 跟随原版连接生命周期，包含启动后才连接的 SSH / WSL 等主机
    connectionSubscription = lifecycle.subscribeConnectionState((hostId, snapshot) => {
      if (disposed) return;
      if (snapshot?.state !== 'connected') { closeHost(hostId); return; }
      hostFor(hostId).catch(() => {
        if (!disposed) console.error('[ChatGPTHooks] 推荐主机尚未就绪，将在实际请求时重新检查');
      });
    });
    connectionLease = await connectionSubscription;
    if (disposed) release(connectionLease);
  }

  function dispose() {
    disposed = true;
    cancelJobs();
    release(settingsLease);
    release(settingsSubscription);
    release(connectionLease);
    release(connectionSubscription);
    for (const hostId of hosts.keys()) closeHost(hostId);
  }
  return { service, start, dispose };
}

export async function installPredictionHook(createService, loadModule = url => import(url), extendServices) {
  if (typeof window !== 'undefined' && window.top && window.top !== window) return;
  const key = '__CHATGPT_PREDICTION_HOOK__';
  if (globalThis[key]) return;
  const state = { ready: false, generated: 0, failed: 0, configRetries: 0, lastError: null, lastFailure: null, lastRoute: null, error: null };
  globalThis[key] = state;
  let adapter;
  try {
    const scripts = [...document.querySelectorAll('script[type="module"][src]')];
    const modules = await Promise.all(scripts.map(script => loadModule(script.src)));
    const loaders = new Set(modules.flatMap(module => Object.values(module))
      .filter(value => typeof value === 'function' && value.c && typeof value.c === 'object'));
    if (loaders.size > 1) throw new Error('发现多个不同的模块加载器，无法唯一确认推荐服务');
    const require = loaders.values().next().value;
    if (!require) throw new Error('未找到原版模块加载器');
    // 根据稳定的导出契约识别模块，不依赖 Rspack 构建生成的模块编号
    let host;
    let Request;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const exports = Object.values(require.c).map(module => module.exports)
        .filter(value => value && (typeof value === 'object' || typeof value === 'function'));
      host = exports.find(value => Object.hasOwn(value, 'appServices') && Object.hasOwn(value, 'setAppServices'));
      // 原版同时导出普通请求客户端和 RPC 代理，推荐配置必须使用绑定当前身份信号的客户端
      const requests = new Set(exports.flatMap(value => [value, ...Object.values(value)])
        .filter(value => value && typeof value === 'object' && Object.hasOwn(value, 'defaults')
          && typeof value.defaults?.getRequestSignal === 'function'
          && typeof value.defaults?.getAdditionalHeaders === 'function'
          && typeof value.safeGet === 'function' && typeof value.safePost === 'function'));
      if (requests.size > 1) throw new Error('发现多个不同的请求客户端，无法唯一确认推荐配置的请求接口');
      Request = requests.values().next().value;
      if (host?.appServices && typeof Request?.safeGet === 'function') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const services = host?.appServices;
    if (!services?.cumberbatch || !services.appServerManagers || !services.appServerLifecycle || !services.settings || !services.textGeneration || !Request?.safeGet) {
      throw new Error('原版推荐服务契约未就绪或不兼容，未找到完整的推荐、主机、设置和授权请求接口');
    }
    await extendServices?.(services);
    const original = services.cumberbatch;
    adapter = createService({
      original, managers: services.appServerManagers, lifecycle: services.appServerLifecycle,
      settings: services.settings, textGeneration: services.textGeneration, state,
      requestConfig: signal => Request.safeGet('/wham/predictions/config', {
        signal,
        retry: 'never', expectedErrorStatuses: [401, 403, 404, 429, 503],
      }),
      getPolicy: () => globalThis.__STATSIG__?.firstInstance?.getDynamicConfig('codex-app-cumberbatch-mod-policy')?.value,
    });
    await adapter.start();
    services.cumberbatch = adapter.service;
    Object.defineProperty(state, 'dispose', { value: () => {
      adapter.dispose();
      if (services.cumberbatch === adapter.service) services.cumberbatch = original;
    } });
    state.ready = true;
    window.addEventListener('pagehide', () => adapter.dispose(), { once: true });
  } catch (error) {
    adapter?.dispose();
    state.error = String(error?.message ?? error);
    console.error('[ChatGPTHooks] 推荐提示词适配未安装', state.error);
  }
}

export const predictionSource = `(() => {
  if (typeof document === 'undefined') return;
  if (typeof window !== 'undefined' && window.top && window.top !== window) return;
  globalThis.__CHATGPT_PREPARE_RESAMPLING__ = services => {
    const original = services.appServerManagers;
    void (${installResamplingHook.toString()})(services, ${createResamplingService.toString()}, ${mountResamplingControls.toString()});
    const prepared = services.appServerManagers !== original;
    if (prepared) globalThis.__CHATGPT_RESAMPLING_HOOK__.preparedBeforeServices = true;
    return prepared;
  };
  const start = () => (${installPredictionHook.toString()})(${createPredictionService.toString()}, undefined,
    services => (${installResamplingHook.toString()})(services, ${createResamplingService.toString()}, ${mountResamplingControls.toString()}));
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})()`;
