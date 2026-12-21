// 复用原版 thread/sample 和 Response A / B 数据结构，不切换 provider 或重建会话上下文
export function createResamplingService({ original, lifecycle, getModels, state }) {
  const hosts = new Map();
  const jobs = new Map();
  const subscribers = new Set();
  const changeListeners = new Set();
  let disposed = false;
  let connectionFuture;
  let connectionLease;
  const release = value => value?.[Symbol.dispose]?.();
  const keyOf = target => JSON.stringify([target.hostId, target.threadId, target.turnId]);
  const notifyChange = () => { for (const listener of changeListeners) listener(); };

  // 与原版 RPC Future 一样，await 得到的资源归 Future 所有，调用者需要 dup 后再释放 Future
  function future(source, transform, disposeValue) {
    let value;
    let closed = false;
    const promise = Promise.resolve(source).then(result => {
      value = transform(result);
      if (closed) disposeValue(value);
      return value;
    });
    promise.catch(() => {});
    const handle = {
      then: promise.then.bind(promise),
      [Symbol.dispose]() {
        if (closed) return;
        closed = true;
        release(source);
        if (value !== undefined) disposeValue(value);
      },
    };
    // 新版在 await 前就通过 RPC Future 订阅断线、展开轮次和读取条目详情
    return new Proxy(handle, {
      get(target, property) {
        if (Object.hasOwn(target, property)) return target[property];
        return Reflect.get(source, property, source);
      },
    });
  }

  async function rpc(resource) {
    try { return await resource; } finally { release(resource); }
  }

  function cancel(predicate, includeCompleted = true) {
    for (const [key, job] of jobs) {
      if (!predicate(job.target) || (!includeCompleted && job.finished)) continue;
      job.cancelled = true;
      release(job.request);
      if (job.sample) { job.sample = null; publish(job); }
      jobs.delete(key);
    }
  }

  function project(message, target) {
    function details(turn) {
      const sample = jobs.get(keyOf({ ...target, turnId: turn.turnId }))?.sample;
      return sample && turn.finalAnswerSample == null ? { ...turn, finalAnswerSample: sample } : turn;
    }
    if (message.type === 'reset' && message.value) {
      return { ...message, value: project(message.value, target) };
    }
    if (message.turnsByKey) {
      return { ...message, turnsByKey: Object.fromEntries(Object.entries(message.turnsByKey)
        .map(([key, turn]) => [key, { ...turn, details: details(turn.details) }])) };
    }
    if (message.changes) {
      return { ...message, changes: message.changes.map(change => {
        if (change.type === 'turn') return { ...change, value: details(change.value) };
        if (change.type === 'replace-transcript-turn') {
          return { ...change, turn: { ...change.turn, details: details(change.turn.details) } };
        }
        return change;
      }) };
    }
    return message;
  }

  function publish(job, only) {
    for (const subscriber of subscribers) {
      if (only && subscriber !== only) continue;
      if (!subscriber.cursor || subscriber.target.hostId !== job.target.hostId
        || subscriber.target.threadId !== job.target.threadId) continue;
      // changes 不增加服务端游标，后续原版 resume 仍以原版 revision 校验
      const sample = job.sample;
      Promise.resolve().then(() => {
        if (!subscribers.has(subscriber) || !subscriber.cursor || (job.cancelled && sample !== null)) return;
        return subscriber.listener({
          type: 'changes', cursor: subscriber.cursor,
          changes: [{ type: 'turn-patch', key: { ...subscriber.target, entityKey: job.entityKey },
            patches: [{ op: 'add', path: ['finalAnswerSample'], value: sample }] }],
        });
      }).catch(() => {});
    }
  }

  // 新版只给折叠中的文件修改发送统计，向原订阅请求正文，由原版重新投递 item
  function readLiveDiff(message, subscription) {
    function open(entityKey, item) {
      if (item?.type !== 'fileChange' || !item.liveDiffStats) return;
      if (!Object.values(item.liveDiffStats).some(stats => !stats.previewTooLarge)) return;
      rpc(subscription.setItemDetailsOpen(entityKey, item.id, true)).catch(() => {
        console.error('[ChatGPTHooks] 实时差异详情读取失败');
      });
    }
    function readItems(items) {
      for (const [key, item] of Object.entries(items)) {
        if (item.type === 'fileChange' && item.liveDiffStats) open(JSON.parse(key)[0], item);
      }
    }
    if (message.type === 'reset' && message.value) readItems(message.value.itemsByKey);
    if (message.type === 'reset-part') readItems(message.itemsByKey);
    if (message.type === 'changes') {
      for (const change of message.changes) {
        if (change.type === 'item') open(change.key.entityKey, change.value);
        if (change.type === 'replace-transcript-turn') readItems(change.items);
      }
    }
  }

  function wrapManager(manager) {
    const owned = new Set();
    let closed = false;
    return new Proxy(manager, {
      get(target, property) {
        if (property === 'dup') return () => wrapManager(manager.dup());
        if (property === Symbol.dispose) return () => {
          if (closed) return;
          closed = true;
          for (const record of owned) subscribers.delete(record);
          release(manager);
        };
        if (property !== 'subscribe') return Reflect.get(target, property, target);
        return request => {
          if (request.type !== 'conversation') return manager.subscribe(request);
          const record = { target: request.key, listener: request.listener, cursor: null, leases: new Set() };
          const pendingDetails = [];
          owned.add(record);
          function lease(value) {
            record.leases.add(value);
            for (const message of pendingDetails) readLiveDiff(message, value);
            pendingDetails.length = 0;
            let released = false;
            return new Proxy(value, {
              get(target, property) {
                if (property === 'dup') return () => lease(value.dup());
                if (property === Symbol.dispose) {
                  return () => {
                    if (released) return;
                    released = true;
                    release(value);
                    record.leases.delete(value);
                    if (!record.leases.size) { subscribers.delete(record); owned.delete(record); }
                  };
                }
                return Reflect.get(target, property, target);
              },
            });
          }
          const subscribing = manager.subscribe({ ...request, listener(message) {
            if (message.type === 'reset-start' || (message.type === 'reset' && !message.value)) record.cursor = null;
            if (message.cursor) record.cursor = message.cursor;
            subscribers.add(record);
            const result = request.listener(project(message, request.key));
            if (request.deferCompletedActivity && !request.deferTurnDiff) {
              const [active] = record.leases;
              if (active) readLiveDiff(message, active);
              else pendingDetails.push(message);
            }
            if (message.type === 'reset-commit' || message.type === 'reset' || message.type === 'resume') {
              Promise.resolve(result).then(() => {
                if (!subscribers.has(record)) return;
                for (const job of jobs.values()) if (job.sample) publish(job, record);
              }).catch(() => {});
            }
            return result;
          } });
          return future(subscribing, value => lease(value.dup()), release);
        };
      },
    });
  }

  function wrapOpened(opened) {
    if (opened.status !== 'ready') return opened;
    // 原版直连端口绕过 RPC manager；该适配使用可附加回答投影的原版 RPC 订阅通道
    const { directPortGeneration, ...connection } = opened;
    return { ...connection, manager: wrapManager(opened.manager.dup()) };
  }

  function releaseOpened(opened) {
    if (opened.status === 'ready') release(opened.manager);
  }

  function wrapFactory(factory) {
    return new Proxy(factory, {
      get(target, property) {
        if (property === 'dup') return () => wrapFactory(factory.dup());
        if (property === 'open') return (...args) => future(factory.open(...args), wrapOpened, releaseOpened);
        if (property === 'subscribe') return (hostId, listener) => factory.subscribe(hostId, async opened => {
          const wrapped = wrapOpened(opened);
          try { return await listener(wrapped); } finally { releaseOpened(wrapped); }
        });
        return Reflect.get(target, property, target);
      },
    });
  }
  const service = wrapFactory(original);

  async function requestSample(target, alternateModel) {
    if (disposed) return null;
    const key = keyOf(target);
    if (jobs.has(key)) {
      const job = jobs.get(key);
      if (job.sample) publish(job);
      return job.promise;
    }
    const job = { target, cancelled: false, finished: false, request: null, sample: null, entityKey: null };
    jobs.set(key, job);
    if (jobs.size > 64) cancel(value => keyOf(value) === jobs.keys().next().value);
    job.promise = (async () => {
      const host = await hostFor(target.hostId);
      const manager = host.manager;
      const [metadata, conversation, execution] = await Promise.all([
        rpc(manager.getCachedConversationMetadata(target.threadId)),
        rpc(manager.getConversation(target.threadId)),
        rpc(manager.getThreadExecutionState(target.threadId)),
      ]);
      if (disposed || job.cancelled || !metadata || !conversation || !execution || execution.inProgress
        || execution.hasMisalignmentPolicyViolation || !metadata.historyAttached || metadata.ephemeral
        || conversation.parentThreadId || (conversation.source && typeof conversation.source === 'object' && conversation.source.subAgent != null)
        || metadata.latestTurnId !== target.turnId
        || (metadata.modelProvider ?? 'openai') === 'openai') return null;
      const entry = Object.entries(conversation.turnHistory?.entitiesByKey ?? {})
        .find(([, turn]) => turn.turnId === target.turnId);
      const turn = entry?.[1];
      const final = turn?.items?.findLast(item => item.type === 'agentMessage' && item.phase === 'final_answer');
      if (!turn || turn.status !== 'completed' || turn.automationKind || turn.finalAnswerSample
        || turn.items.some(item => item.type === 'modelRerouted') || !final?.text?.trim()) return null;
      const primaryModel = turn.params?.collaborationMode?.settings?.model ?? turn.params?.model ?? metadata.latestModel;
      alternateModel ??= primaryModel;
      const models = await rpc(manager.sendRequest('model/list', {
        modelProvider: metadata.modelProvider, includeHidden: true, cursor: null, limit: 100,
      }));
      const available = [...models.data];
      for (let cursor = models.nextCursor; cursor != null;) {
        const page = await rpc(manager.sendRequest('model/list', {
          modelProvider: metadata.modelProvider, includeHidden: true, cursor, limit: 100,
        }));
        available.push(...page.data);
        cursor = page.nextCursor;
      }
      if (!available.some(model => model.model === primaryModel || model.id === primaryModel)
        || !available.some(model => model.model === alternateModel || model.id === alternateModel)) {
        state.skipped += 1;
        state.lastError = '重采样模型未在当前 provider 的模型目录中声明，未发送生成请求';
        return null;
      }
      const [before, activity] = await Promise.all([
        rpc(manager.getCachedConversationMetadata(target.threadId)),
        rpc(manager.getThreadExecutionState(target.threadId)),
      ]);
      if (disposed || job.cancelled || before?.latestTurnId !== target.turnId
        || before.modelProvider !== metadata.modelProvider || !activity || activity.inProgress) return null;
      job.entityKey = entry[0];
      job.sample = { itemId: final.id, status: 'sampling', text: '', primaryModel, alternateModel };
      publish(job);
      state.requested += 1;
      state.lastRoute = { hostId: target.hostId, provider: metadata.modelProvider, primaryModel, alternateModel, method: 'thread/sample' };
      console.info('[ChatGPTHooks] 回答重采样请求', JSON.stringify(state.lastRoute));
      job.request = manager.sendRequest('thread/sample', {
        threadId: target.threadId, expectedTurnId: target.turnId, model: alternateModel,
        prompt: 'Write a fresh final answer to the latest user request using the conversation and any work already completed. Return only the final answer. Do not mention the previous answer or use any tools.',
        turnTrigger: 'final_answer_resampling', disableMcp: true,
      }, { timeoutMs: 30_000 });
      const result = await rpc(job.request);
      job.request = null;
      if (disposed || job.cancelled) return null;
      const [latest, running] = await Promise.all([
        rpc(manager.getCachedConversationMetadata(target.threadId)),
        rpc(manager.getThreadExecutionState(target.threadId)),
      ]);
      if (latest?.latestTurnId !== target.turnId || latest.modelProvider !== metadata.modelProvider || !running || running.inProgress) {
        job.sample = null;
        publish(job);
        return null;
      }
      if (result.sourceTurnId !== target.turnId || !result.text?.trim()) throw new Error('重采样返回的轮次或文本不匹配');
      job.sample = { ...job.sample, status: 'ready', text: result.text };
      state.completed += 1;
      state.lastError = null;
      publish(job);
      console.info('[ChatGPTHooks] 当前 provider 的回答重采样完成');
      return job.sample;
    })().catch(error => {
      if (job.cancelled || disposed) return null;
      state.failed += 1;
      state.lastError = '当前 provider 的回答重采样未完成';
      if (job.sample) { job.sample = { ...job.sample, status: 'unavailable' }; publish(job); }
      throw error;
    }).finally(() => { job.finished = true; });
    return job.promise;
  }

  async function hostFor(hostId) {
    if (hosts.has(hostId)) return hosts.get(hostId);
    const pending = (async () => {
      const opening = original.open(hostId);
      let manager;
      try {
        const opened = await opening;
        if (opened.status !== 'ready') throw new Error('重采样主机连接未就绪');
        manager = opened.manager.dup();
      } finally { release(opening); }
      const notification = manager.subscribe({ type: 'notification', key: { hostId },
        methods: ['turn/started', 'account/updated'], listener(event) {
          if (event.method === 'account/updated') cancel(() => true);
          else cancel(target => target.hostId === hostId && target.threadId === event.params.threadId, false);
          notifyChange();
        } });
      const completed = manager.subscribe({ type: 'event', key: { hostId }, event: 'turn-completed', includeCompletedTurn: true,
        listener(event) {
          if (event.status !== 'completed' || event.hasPendingContinuation) return;
          Promise.resolve().then(async () => {
            const metadata = await rpc(manager.getCachedConversationMetadata(event.conversationId));
            const model = metadata?.latestModel;
            const alternate = getModels()?.[model];
            if (typeof alternate === 'string') await requestSample({ hostId, threadId: event.conversationId, turnId: event.turnId }, alternate);
          }).catch(() => {});
        } });
      const leases = await Promise.allSettled([notification, completed]);
      if (leases.some(result => result.status === 'rejected')) {
        for (const result of leases) if (result.status === 'fulfilled') release(result.value);
        release(notification); release(completed); release(manager);
        throw leases.find(result => result.status === 'rejected').reason;
      }
      return { manager, notification, completed, leases: leases.map(result => result.value) };
    })();
    hosts.set(hostId, pending);
    try { return await pending; }
    catch (error) { if (hosts.get(hostId) === pending) hosts.delete(hostId); throw error; }
  }

  function closeHost(hostId) {
    cancel(target => target.hostId === hostId);
    for (const record of subscribers) if (record.target.hostId === hostId) subscribers.delete(record);
    notifyChange();
    const host = hosts.get(hostId);
    hosts.delete(hostId);
    host?.then(value => {
      for (const lease of value.leases) release(lease);
      release(value.notification); release(value.completed); release(value.manager);
    }, () => {});
  }

  async function start() {
    connectionFuture = lifecycle.subscribeConnectionState((hostId, snapshot) => {
      if (disposed) return;
      if (snapshot?.state !== 'connected') closeHost(hostId);
      else hostFor(hostId).catch(() => {});
    });
    connectionLease = await connectionFuture;
    if (disposed) release(connectionLease);
  }

  function dispose() {
    disposed = true;
    cancel(() => true);
    release(connectionLease); release(connectionFuture);
    for (const hostId of hosts.keys()) closeHost(hostId);
    subscribers.clear();
    changeListeners.clear();
  }
  async function inspectTarget(target) {
    const { manager } = await hostFor(target.hostId);
    const [metadata, execution] = await Promise.all([
      rpc(manager.getCachedConversationMetadata(target.threadId)),
      rpc(manager.getThreadExecutionState(target.threadId)),
    ]);
    return !!metadata && metadata.historyAttached && !metadata.ephemeral
      && !!execution && !execution.inProgress && metadata.latestTurnId === target.turnId
      && (metadata.modelProvider ?? 'openai') !== 'openai';
  }
  function canDisplay(target) {
    return [...subscribers].some(record => record.cursor && record.target.hostId === target.hostId
      && record.target.threadId === target.threadId);
  }
  function subscribeChanges(listener) {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  }
  return { service, start, dispose, requestSample, inspectTarget, canDisplay, subscribeChanges };
}

export function mountResamplingControls(adapter) {
  const controls = new Map();
  let timer;
  let disposed = false;
  function rootFiber() {
    for (let element = document.querySelector('[data-codex-composer="true"]'); element; element = element.parentElement) {
      const key = Object.getOwnPropertyNames(element).find(key => key.startsWith('__reactFiber$'));
      if (!key) continue;
      let fiber = element[key];
      while (fiber.return) fiber = fiber.return;
      return fiber;
    }
  }
  function hostElement(fiber) {
    if (fiber.stateNode instanceof Element) return fiber.stateNode;
    for (let child = fiber.child; child; child = child.sibling) {
      const element = hostElement(child);
      if (element) return element;
    }
  }
  async function refresh() {
    timer = undefined;
    if (disposed) return;
    const pending = [rootFiber()];
    const seen = new Set();
    const latest = new Map();
    while (pending.length) {
      const fiber = pending.pop();
      if (!fiber || seen.has(fiber)) continue;
      seen.add(fiber);
      const props = fiber.memoizedProps;
      if (props?.item?.type === 'assistant-message' && props.item.phase === 'final_answer'
        && props.item.completed && !props.item.finalAnswerSample && !props.isTurnInProgress && !props.isReadOnly
        && props.hostId && props.conversationId && props.turnId && Object.hasOwn(props, 'renderCodeBlocksAsWritingBlocks')) {
        const element = hostElement(fiber);
        if (element?.isConnected && element.getClientRects().length) {
          const key = JSON.stringify([props.hostId, props.conversationId]);
          const previous = latest.get(key);
          if (!previous || previous.element.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) {
            latest.set(key, { element, target: { hostId: props.hostId, threadId: props.conversationId, turnId: props.turnId } });
          }
        }
      }
      if (fiber.child) pending.push(fiber.child);
      if (fiber.sibling) pending.push(fiber.sibling);
    }
    const wanted = new Set([...latest.values()].map(value => JSON.stringify(value.target)));
    for (const [key, control] of controls) {
      if (!wanted.has(key) || !control.owner.isConnected) { control.element.remove(); controls.delete(key); }
    }
    for (const { element, target } of latest.values()) {
      const key = JSON.stringify(target);
      if (controls.has(key)) continue;
      const container = document.createElement('div');
      container.dataset.chatgptHooksResampling = '';
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '生成备选回答';
      button.title = '使用当前 provider 和模型生成另一份回答，会增加一次模型请求';
      button.className = 'text-secondary hover:text-default text-sm rounded-md px-2 py-1';
      button.style.cursor = 'pointer';
      const status = document.createElement('span');
      status.setAttribute('role', 'status');
      status.className = 'text-secondary text-sm';
      container.append(button, status);
      const control = { element: container, owner: element };
      controls.set(key, control);
      try {
        if (!await adapter.inspectTarget(target) || disposed || controls.get(key) !== control) continue;
        element.after(container);
        button.onclick = async () => {
          if (!adapter.canDisplay(target)) {
            status.textContent = '请从新版启动器重新打开此会话后再试';
            return;
          }
          button.disabled = true;
          status.textContent = '正在使用当前模型生成…';
          try {
            const sample = await adapter.requestSample(target);
            status.textContent = sample ? '' : '会话已变化或当前模型不满足生成条件';
          } catch {
            status.textContent = '备选回答生成失败，请检查当前 provider 的连接和 thread/sample 支持';
          } finally { button.disabled = false; }
        };
      } catch { container.remove(); controls.delete(key); }
    }
  }
  const observer = new MutationObserver(records => {
    if (records.every(record => record.target.parentElement?.closest('[data-chatgpt-hooks-resampling]'))) return;
    if (timer === undefined) timer = setTimeout(refresh, 250);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  const unsubscribe = adapter.subscribeChanges(() => {
    for (const control of controls.values()) control.element.remove();
    controls.clear();
    if (!disposed && timer === undefined) timer = setTimeout(refresh, 250);
  });
  refresh();
  return () => {
    disposed = true;
    clearTimeout(timer);
    observer.disconnect();
    unsubscribe();
    for (const control of controls.values()) control.element.remove();
    controls.clear();
  };
}

export async function installResamplingHook(services, createService, mountControls) {
  const key = '__CHATGPT_RESAMPLING_HOOK__';
  if (globalThis[key]) return;
  const state = { ready: false, preparedBeforeServices: false, requested: 0, completed: 0, failed: 0, skipped: 0, lastRoute: null, lastError: null, error: null };
  globalThis[key] = state;
  const original = services.appServerManagers;
  let adapter;
  try {
    adapter = createService({ original, lifecycle: services.appServerLifecycle, state,
      getModels: () => globalThis.__STATSIG__?.firstInstance?.getDynamicConfig('codex-app-final-answer-resampling')?.value?.models });
    services.appServerManagers = adapter.service;
    await adapter.start();
    if (document.readyState === 'loading') await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    const unmount = mountControls(adapter);
    state.ready = true;
    Object.defineProperty(state, 'dispose', { value() {
      adapter.dispose();
      unmount();
      if (services.appServerManagers === adapter.service) services.appServerManagers = original;
    } });
    window.addEventListener('pagehide', () => { adapter.dispose(); unmount(); }, { once: true });
  } catch (error) {
    adapter?.dispose();
    services.appServerManagers = original;
    state.error = String(error?.message ?? error);
  }
}
