export async function prepareResamplingBreakpoint(cdp) {
  const scripts = new Map();
  const onScript = script => scripts.set(script.scriptId, script.url);
  cdp.on('Debugger.scriptParsed', onScript);
  let breakpointId;
  let onPaused;
  let settle;
  let settled = false;
  const installed = new Promise((resolve, reject) => {
    settle = error => {
      if (settled) return;
      settled = true;
      if (error) reject(error); else resolve();
    };
  });
  installed.catch(() => {});
  async function dispose() {
    if (onPaused) cdp.off('Debugger.paused', onPaused);
    cdp.off('Debugger.scriptParsed', onScript);
    try { if (breakpointId) await cdp.send('Debugger.removeBreakpoint', { breakpointId }); }
    finally {
      await cdp.send('Debugger.disable');
      settle(new Error('页面重载未完成回答重采样的提前挂接'));
    }
  }
  try {
    await cdp.send('Debugger.enable');
    const result = await cdp.send('Runtime.evaluate', { awaitPromise: true, expression: `(async () => {
      const modules = await Promise.all([...document.querySelectorAll('script[type="module"][src]')].map(script => import(script.src)));
      const loaders = [...new Set(modules.flatMap(Object.values).filter(value => typeof value === 'function' && value.c && typeof value.c === 'object'))];
      if (loaders.length !== 1) throw new Error('无法唯一识别模块加载器');
      const setters = [...new Set(Object.values(loaders[0].c).map(module => module.exports)
        .filter(value => value && Object.hasOwn(value, 'appServices') && Object.hasOwn(value, 'setAppServices'))
        .map(value => value.setAppServices))];
      if (setters.length !== 1) throw new Error('无法唯一识别服务初始化入口');
      return setters[0];
    })()` });
    if (result.exceptionDetails || !result.result?.objectId) throw new Error('无法定位原版服务初始化函数');
    let location;
    try {
      const properties = await cdp.send('Runtime.getProperties', { objectId: result.result.objectId, ownProperties: true });
      location = properties.internalProperties?.find(property => property.name === '[[FunctionLocation]]')?.value?.value;
    } finally { await cdp.send('Runtime.releaseObject', { objectId: result.result.objectId }); }
    const url = scripts.get(location?.scriptId);
    if (!location || !url) throw new Error('原版服务初始化函数没有可用的脚本位置');
    const breakpoint = await cdp.send('Debugger.setBreakpointByUrl', {
      url, lineNumber: location.lineNumber, columnNumber: location.columnNumber,
    });
    if (!breakpoint.breakpointId) throw new Error('原版未确认服务初始化断点');
    breakpointId = breakpoint.breakpointId;
    onPaused = async event => {
      if (!event.hitBreakpoints?.includes(breakpointId)) return;
      let error;
      let ignored = false;
      try {
        const prepared = await cdp.send('Debugger.evaluateOnCallFrame', {
          callFrameId: event.callFrames[0].callFrameId,
          expression: 'window.top !== window ? "subframe" : globalThis.__CHATGPT_PREPARE_RESAMPLING__(arguments[0])', returnByValue: true,
        });
        ignored = prepared.result?.value === 'subframe';
        if (prepared.exceptionDetails || (!ignored && prepared.result?.value !== true)) throw new Error('未在原版服务发布前挂接回答重采样');
      } catch (failure) { error = failure; }
      finally {
        try { await cdp.send('Debugger.resume'); } catch (failure) { error ??= failure; }
        if (!ignored || error) settle(error);
      }
    };
    cdp.on('Debugger.paused', onPaused);
    return { installed, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
