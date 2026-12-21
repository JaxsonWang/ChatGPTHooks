// 只保留变更，不缓存聊天文本或命令输出，游标和条目都由原版主机管理
export async function readSessionHistory(manager, threadId, previous = [], signal) {
  async function read(future) {
    try {
      const result = await future;
      signal?.throwIfAborted();
      return result;
    } finally { future?.[Symbol.dispose]?.(); }
  }
  async function pages(request, visit) {
    const seen = new Set();
    let cursor = null;
    do {
      signal?.throwIfAborted();
      if (seen.has(cursor)) throw new Error('会话历史游标重复');
      seen.add(cursor);
      const page = await request(cursor);
      if (await visit(page)) return;
      cursor = page.nextCursor;
    } while (cursor != null);
  }
  const known = new Map(previous.map((turn, index) => [turn.id, index]));
  const recent = [];
  const ids = new Set();
  let prefix = [];
  await pages(async cursor => {
    const page = await read(manager.listThreadTurns(threadId, {
      cursor, limit: previous.length ? 5 : 20, sortDirection: 'desc', itemsView: 'full',
      itemLimit: null, itemSnapshot: 'latest', deferOutput: true,
    }));
    return { ...page.response, pagination: page.itemsPaginationByTurnId };
  }, async page => {
    for (const turn of page.data) {
      if (!turn.id) throw new Error('会话历史缺少轮次标识');
      if (ids.has(turn.id)) continue;
      ids.add(turn.id);
      const index = known.get(turn.id);
      if (index != null && previous[index].status !== 'inProgress' && previous[index].status === turn.status) {
        prefix = previous.slice(0, index + 1);
        return true;
      }
      const patches = [];
      let cwd;
      function collect(items) {
        for (const item of items) {
          if (item.type === 'commandExecution' && item.cwd) cwd = item.cwd;
          if (item.type === 'fileChange' && item.status === 'completed') {
            patches.push({ cwd, changes: item.changes });
          }
        }
      }
      if (turn.itemsView === 'full' && page.pagination?.[turn.id]?.hasLoadedOldest !== false) {
        collect(turn.items);
      } else {
        await pages(cursor => read(manager.listThreadItems(threadId, turn.id, {
          cursor, limit: 100, sortDirection: 'asc',
        })), part => collect(part.items));
      }
      recent.push({ id: turn.id, status: turn.status, patches });
    }
  });
  return prefix.concat(recent.reverse());
}

export function summarizeSession(turns, cwd, native, cache = new WeakMap()) {
  const files = new Map();
  const rounds = [];
  let additions = 0;
  let deletions = 0;
  function project(turn) {
    if (cache.has(turn)) return cache.get(turn);
    const groups = new Map();
    for (const patch of turn.patches) {
      const base = patch.cwd ?? cwd;
      const absolute = name => !base || /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(name)
        ? name : base.replace(/[\\/]$/, '') + '/' + name;
      for (const [path, change] of Object.entries(native.convert(patch.changes))) {
        const from = absolute(path);
        const to = change.move_path ? absolute(change.move_path) : from;
        const batches = groups.get(to) ?? [];
        batches.push({ cwd: base, changes: { [from]: change.move_path ? { ...change, move_path: to } : change } });
        groups.set(to, batches);
      }
    }
    const entries = [];
    for (const [path, batches] of groups) {
      const diff = native.merge(batches);
      if (diff === '') continue;
      const parts = diff == null ? [] : native.parse(diff);
      const entry = { path, parts, additions: 0, deletions: 0 };
      for (const part of parts) {
        entry.additions += part.additions;
        entry.deletions += part.deletions;
      }
      entries.push(entry);
    }
    cache.set(turn, entries);
    return entries;
  }
  let unavailable = 0;
  for (const [index, turn] of turns.entries()) {
    if (!turn.patches.length) continue;
    const number = index + 1;
    for (const entry of project(turn)) {
      const { path } = entry;
      if (!entry.parts.length) unavailable++;
      let file = files.get(path);
      if (!file) {
        file = { path, entries: [], additions: 0, deletions: 0 };
        files.set(path, file);
      }
      file.entries.push({ ...entry, number });
      file.additions += entry.additions;
      file.deletions += entry.deletions;
      additions += entry.additions;
      deletions += entry.deletions;
      if (rounds.at(-1) !== number) rounds.push(number);
    }
  }
  return { files: [...files.values()], rounds, additions, deletions, unavailable, total: turns.length };
}

// 静态检查与渲染进程使用相同的补丁处理特征
export function reviewHelperKind(body) {
  if (body.includes('Saved patches are not sequential')) return 'merge';
  if (body.includes('GIT binary patch') && body.includes('rawPatchRange:') &&
      body.includes('firstAdditionLine:') && body.includes('firstDeletionLine:')) return 'parse';
  if (body.includes('unified_diff:') && body.includes('previewTooLarge') && body.includes('move_path')) return 'convert';
}

export function resolveSessionReview(loader) {
  const modules = Object.values(loader.c).map(module => module.exports).filter(Boolean);
  const review = modules.find(value => typeof value.openThreadLastTurnReviewSidePanelTab === 'function');
  const route = modules.find(value => value.threadHostId$ && value.threadCwd$);
  const react = modules.find(value => value.createElement && value.useSyncExternalStore && value.useState);
  const tabs = modules.flatMap(value => Object.values(Object.getOwnPropertyDescriptors(value)).map(d => d.value))
    .find(value => value?.panelId === 'right' && typeof value.openTab === 'function' && value.activeTab$);
  // 从已加载的原版导出中定位补丁转换、顺序合并和解析函数，构建编号和压缩变量名会变化
  const helpers = {};
  for (const [id, module] of Object.entries(loader.c)) {
    const source = String(loader.m[id]);
    if (!reviewHelperKind(source)) continue;
    for (const fn of Object.values(module.exports ?? {})) {
      if (typeof fn !== 'function') continue;
      const kind = reviewHelperKind(String(fn));
      if (kind) helpers[kind] = fn;
    }
  }
  if (!review?.reviewTabType || !route || !react || !tabs || !helpers.merge || !helpers.parse || !helpers.convert) return null;
  return { ...helpers, route, react, review, tabs };
}

export function createSessionTab(native, FileDiff) {
  const { react, review } = native;
  const h = react.createElement;
  function totals(added, removed) {
    return h('span', { className: 'flex shrink-0 gap-1 tabular-nums' },
      h('span', { className: 'text-chart-green' }, '+' + added),
      h('span', { className: 'text-chart-red' }, '-' + removed));
  }
  function FileRow({ file, cwd, round }) {
    const [expanded, setExpanded] = react.useState(false);
    const entries = round ? file.entries.filter(entry => entry.number === round) : file.entries;
    if (!entries.length) return null;
    const parent = cwd?.slice(0, cwd.lastIndexOf('/') + 1);
    const label = cwd && file.path.startsWith(cwd + '/') ? file.path.slice(cwd.length + 1)
      : parent && file.path.startsWith(parent) ? '../' + file.path.slice(parent.length) : file.path;
    const stats = round ? entries[0] : file;
    return h('div', { className: 'border-b border-subtle' },
      h('button', { type: 'button', title: file.path, 'aria-expanded': expanded,
        className: 'flex w-full min-w-0 items-center gap-2 px-3 py-2 text-start text-sm hover:bg-background-secondary-ghost-hover',
        onClick: () => setExpanded(!expanded) },
      h('span', { 'aria-hidden': true, className: 'text-secondary' }, expanded ? '▾' : '▸'),
      h('span', { className: 'min-w-0 flex-1 truncate', dir: 'rtl', style: { textAlign: 'left' } }, h('bdi', { dir: 'ltr' }, label)),
      !round && h('span', { className: 'shrink-0 text-xs text-secondary' }, entries.length + ' 轮'),
      entries.every(entry => !entry.parts.length) ? '无预览' : totals(stats.additions, stats.deletions)),
      expanded && entries.map(entry => h('div', { key: entry.number, className: 'min-w-0 pb-2' },
        h('div', { className: 'px-3 py-1 text-xs text-secondary' }, '第 ' + entry.number + ' 轮'),
        entry.parts.length ? entry.parts.map((part, index) => h(FileDiff, {
          key: index, fileDiff: part.metadata, diffStyle: 'unified', overflow: 'scroll',
          hunkSeparators: 'line-info', className: 'relative block overflow-clip',
        })) : h('div', { className: 'px-3 text-sm text-secondary' }, '原版无法预览此补丁，未计入增删行数'))));
  }
  function SessionPanel({ store, renderSlots }) {
    const snapshot = react.useSyncExternalStore(store.subscribe, store.snapshot);
    const [selection, setSelection] = react.useState(0);
    const { summary, error } = snapshot;
    const round = summary.rounds.includes(selection) ? selection : 0;
    return renderSlots({ headerRows: [], content: h('div', { className: 'flex h-full min-w-0 flex-col' },
      h('div', { className: 'flex flex-wrap items-center gap-2 border-b border-default px-3 py-2 text-sm' },
        h('select', { 'aria-label': '查看修改轮次', className: 'rounded-md bg-surface px-2 py-1 text-default',
          value: round, onChange: event => setSelection(Number(event.target.value)) },
        h('option', { value: 0 }, '全部修改（' + summary.rounds.length + ' 轮）'),
        ...summary.rounds.map(number => h('option', { key: number, value: number }, '第 ' + number + ' 轮'))),
        !round && h('span', { className: 'text-secondary' }, summary.files.length + ' 个路径 · 逐轮累计'),
        !round && totals(summary.additions, summary.deletions),
        h('button', { type: 'button', className: 'ms-auto rounded-md px-2 py-1 text-secondary hover:text-default',
          onClick: store.openLatest }, '查看上一轮')),
      error && h('div', { role: 'alert', className: 'px-3 py-2 text-sm text-danger' }, error),
      !round && summary.unavailable > 0 && h('div', { className: 'px-3 py-1 text-sm text-secondary' },
        summary.unavailable + ' 项修改无法预览，未计入增删行数'),
      h('div', { className: 'min-h-0 flex-1 overflow-y-auto', key: round },
        ...summary.files.map(file => h(FileRow, { key: file.path, file, cwd: store.cwd, round })))) });
  }
  return { kind: 'session-changes', Component: SessionPanel, getIcon: review.reviewTabType.getIcon,
    isAvailable: review.reviewTabType.isAvailable, defaultState: () => ({}) };
}

export async function mountSessionChangesControls(readHistory, summarize, resolveReview, createTab) {
  const key = '__CHATGPT_SESSION_CHANGES_HOOK__';
  if (globalThis[key]) return;
  const state = { ready: false, controls: 0, opened: 0, error: null };
  globalThis[key] = state;
  const stores = new Map();
  let disposed = false;
  let timer;
  let observer;
  let native;
  let inspectedModuleCount;
  let tab;
  let loader;
  let services;

  // 只从输入框向上取其原生路由上下文，不遍历聊天记录，也不读取卡片或按钮
  function routeFor(portal, threadId) {
    const key = Object.getOwnPropertyNames(portal).find(name => name.startsWith('__reactFiber$'));
    for (let fiber = portal[key]; fiber; fiber = fiber.return) {
      for (let hook = fiber.memoizedState; hook; hook = hook.next) {
        const scope = hook.memoizedState?.[0];
        if (scope?.value?.conversationId === threadId && scope.value.routeKind === 'local-thread'
          && typeof scope.get === 'function' && typeof scope.watch === 'function') return scope;
      }
    }
  }
  function createStore(scope, hostId, threadId) {
    const listeners = new Set();
    const cache = new WeakMap();
    const controller = new AbortController();
    const { signal } = controller;
    let history = [];
    let current = { summary: summarize([], null, native), error: null };
    let reading = false;
    let dirty = false;
    let subscription;
    let lease;
    let opening;
    let manager;
    let refreshTimer;
    function disconnect() {
      lease?.[Symbol.dispose]?.();
      subscription?.[Symbol.dispose]?.();
      opening?.[Symbol.dispose]?.();
      lease = subscription = opening = manager = undefined;
    }
    const store = {
      scope, hostId, threadId, cwd: scope.get(native.route.threadCwd$),
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      snapshot: () => current,
      openLatest() { native.review.openThreadLastTurnReviewSidePanelTab(store.scope, { conversationId: threadId }); },
      async open() {
        try {
          if (!tab) {
            await native.review.reviewTabType.Component.prefetch();
            const viewer = Object.values(loader.c).map(m => m.exports).find(value => typeof value?.FileDiff === 'function');
            if (!viewer) throw new Error('缺少原版文件差异组件');
            tab = createTab(native, viewer.FileDiff);
          }
          if (signal.aborted || store.scope.value.conversationId !== threadId) return;
          const id = 'session-changes:' + hostId + ':' + threadId;
          native.tabs.openTab(store.scope, tab, { id, title: '会话变更', props: { store }, revealAndFocus: true });
          if (store.scope.get(native.tabs.activeTab$)?.tabId !== id) throw new Error('变更面板不可用');
          state.opened += 1;
        } catch {
          publish(current.summary, '无法打开原版变更面板，请重试');
        }
      },
      dispose() {
        controller.abort();
        clearTimeout(refreshTimer);
        disconnect();
        store.row?.remove();
        history = [];
      },
    };
    function publish(summary, error = null) {
      if (signal.aborted) return;
      current = { summary, error };
      state.error = error;
      for (const listener of listeners) listener();
      render(store);
    }
    async function refresh() {
      if (signal.aborted) return;
      if (reading) { dirty = true; return; }
      reading = true;
      try {
        if (!manager) {
          opening = services.appServerManagers.open(hostId);
          const result = await opening;
          signal.throwIfAborted();
          if (result.status !== 'ready') throw new Error('会话连接未就绪');
          manager = result.manager;
          subscription = manager.subscribe({
            type: 'notification', key: { hostId }, methods: ['item/completed', 'turn/completed', 'account/updated'],
            listener({ method, params }) {
              if (method === 'account/updated') {
                stores.delete(scope.node);
                store.dispose();
                schedule();
                return;
              }
              if (params.threadId !== threadId || (method === 'item/completed' && params.item?.type !== 'fileChange')) return;
              clearTimeout(refreshTimer);
              refreshTimer = setTimeout(refresh, 150);
            },
          });
          const subscribed = await subscription;
          if (signal.aborted) { subscribed?.[Symbol.dispose]?.(); return; }
          lease = subscribed;
        }
        const next = await readHistory(manager, threadId, history, signal);
        signal.throwIfAborted();
        const summary = summarize(next, store.cwd, native, cache);
        history = next;
        publish(summary);
      } catch {
        if (!signal.aborted) {
          disconnect();
          publish(current.summary, '会话修改读取不完整，点击重试');
        }
      } finally {
        reading = false;
        if (dirty) { dirty = false; void refresh(); }
      }
    }
    store.refresh = refresh;
    return store;
  }

  function render(store) {
    const { summary, error } = store.snapshot();
    if (!summary.files.length && !error) {
      store.row?.remove();
      store.row = null;
    } else if (store.portal?.isConnected) {
      if (!store.row) {
        const row = document.createElement('div');
        row.dataset.chatgptHooksSessionChanges = '';
        row.className = 'flex min-h-8 items-center justify-center pb-1';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'flex min-w-0 items-center gap-2 rounded-full border border-subtle bg-surface px-3 py-1 text-sm text-secondary hover:text-default';
        button.style.cursor = 'pointer';
        button.onclick = () => {
          if (store.portal?.getAttribute('data-above-composer-conversation-id') !== store.threadId) return;
          if (store.snapshot().error) void store.refresh();
          else void store.open();
        };
        row.append(button);
        store.row = row;
      }
      const button = store.row.firstChild;
      const label = error ?? '当前会话修改的文件 · ' + summary.files.length + ' 个路径 · ' + summary.rounds.length + ' 轮';
      if (button.textContent !== label) button.textContent = label;
      if (store.row.parentElement !== store.portal) store.portal.append(store.row);
    }
    state.controls = [...stores.values()].filter(value => value.row?.isConnected).length;
  }

  function sync() {
    timer = undefined;
    if (disposed) return;
    const portals = [...document.querySelectorAll('[data-above-composer-portal][data-above-composer-conversation-id]')]
      .filter(el => el.closest('[data-codex-composer-root]') && !el.parentElement?.closest('[data-above-composer-portal]'));
    const active = new Set();
    for (const portal of portals) {
      const threadId = portal.getAttribute('data-above-composer-conversation-id');
      const scope = routeFor(portal, threadId);
      if (!scope) continue;
      if (!native) {
        const count = Object.keys(loader.c).length;
        if (inspectedModuleCount !== count) {
          inspectedModuleCount = count;
          native = resolveReview(loader);
        }
      }
      if (!native || !services?.appServerManagers) {
        state.lastError = '原版变更接口未就绪';
        continue;
      }
      const hostId = scope.get(native.route.threadHostId$);
      if (!hostId) continue;
      state.lastError = null;
      active.add(scope.node);
      let store = stores.get(scope.node);
      if (store && (store.threadId !== threadId || store.hostId !== hostId)) {
        store.dispose();
        stores.delete(scope.node);
        store = null;
      }
      if (!store) {
        store = createStore(scope, hostId, threadId);
        stores.set(scope.node, store);
        void store.refresh();
      }
      store.scope = scope;
      store.cwd ??= scope.get(native.route.threadCwd$);
      store.portal = portal;
      render(store);
    }
    for (const [node, store] of stores) {
      if (active.has(node)) continue;
      store.dispose();
      stores.delete(node);
    }
    state.controls = [...stores.values()].filter(store => store.row?.isConnected).length;
  }
  function schedule() {
    if (!disposed && timer === undefined) timer = setTimeout(sync, 200);
  }
  function dispose() {
    disposed = true;
    clearTimeout(timer);
    observer?.disconnect();
    for (const store of stores.values()) store.dispose();
    stores.clear();
    state.controls = 0;
  }
  Object.defineProperty(state, 'dispose', { value: dispose });
  window.addEventListener('pagehide', dispose, { once: true });
  try {
    const modules = await Promise.all([...document.querySelectorAll('script[type="module"][src]')].map(script => import(script.src)));
    const loaders = new Set(modules.flatMap(module => Object.values(module))
      .filter(value => typeof value === 'function' && value.c && value.m));
    if (loaders.size !== 1) throw new Error('无法识别原版模块加载器');
    loader = loaders.values().next().value;
    const deadline = Date.now() + 10000;
    while (!disposed && Date.now() < deadline) {
      services = Object.values(loader.c).map(m => m.exports).find(value => value && Object.hasOwn(value, 'setAppServices')
        && Object.hasOwn(value, 'appServices'))?.appServices;
      if (services?.appServerManagers) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (disposed) return;
    if (!services?.appServerManagers) throw new Error('原版会话服务未就绪');
    observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-above-composer-conversation-id'] });
    sync();
    state.ready = true;
  } catch {
    state.error = '会话修改入口初始化失败';
  }
}

export const sessionChangesSource = `(() => {
  if (typeof document === 'undefined' || (typeof window !== 'undefined' && window.top && window.top !== window)) return;
  const reviewHelperKind = ${reviewHelperKind.toString()};
  const start = () => (${mountSessionChangesControls.toString()})(${readSessionHistory.toString()}, ${summarizeSession.toString()}, ${resolveSessionReview.toString()}, ${createSessionTab.toString()});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})()`;
