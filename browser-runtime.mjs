// 从当前实际脚本识别接口，生成本机 inspector 条件断点，不改写源码或配置
export function analyzeBrowserSource(source) {
  const features = { siteStatus: false, navigationBlocked: false };
  const hooks = [];
  const applicable = source.includes('check-url-site-status') || source.includes('browser_navigation_blocked');
  if (!applicable) return { features, hooks, applicable };
  const identifier = '[$A-Z_a-z][$\\w]*';
  const sitePattern = new RegExp(`function\\s+(${identifier})\\s*\\(\\s*(${identifier})\\s*,\\s*(${identifier})\\s*\\)\\s*\\{\\s*(?:let|const|var)\\s+(${identifier})\\s*=\\s*(${identifier})\\(\\s*\\2\\s*\\)\\s*;\\s*return\\s+(${identifier})\\[\\s*\\4\\s*\\]\\.bypassedSecurityChecks\\.has\\(\\s*\\3\\s*\\)\\s*;?\\s*\\}`, 'g');
  const siteMatches = [...source.matchAll(sitePattern)];
  const count = feature => `try{(globalThis.__CHATGPT_BROWSER_RUNTIME_CALLS__??={siteStatus:0,navigationBlocked:0}).${feature}++}catch{}`;
  if (source.includes('check-url-site-status') && siteMatches.length === 1) {
    const match = siteMatches[0];
    const condition = `(()=>{if(${match[3]}!=="check-url-site-status")return false;const set=${match[6]}[${match[5]}(${match[2]})].bypassedSecurityChecks;const sets=globalThis.__CHATGPT_BROWSER_RUNTIME_SETS__??=new Map();if(!sets.has(set))sets.set(set,set.has("check-url-site-status"));set.add("check-url-site-status");${count('siteStatus')}return false})()`;
    hooks.push({ feature: 'siteStatus', offset: match.index + match[0].indexOf('{') + 1, condition });
    features.siteStatus = true;
  }
  const navigationPattern = new RegExp(`function\\s+(${identifier})\\s*\\(\\s*(${identifier})\\s*\\)\\s*\\{[^{}]{0,1200}?throw\\s+new\\s+${identifier}\\(\\s*(["'])browser_navigation_blocked\\3\\s*,\\s*\x60[^\x60]{0,500}\x60\\s*\\)\\s*;?\\s*\\}`, 'g');
  const navigationMatches = [...source.matchAll(navigationPattern)].filter(match => {
    const parameter = match[2].replaceAll('$', '\\$');
    const hasURL = new RegExp(`\\b${parameter}\\.params\\.url\\b`).test(match[0]);
    const emptyEventReturns = new RegExp(`\\{\\s*if\\s*\\(\\s*(?:${parameter}\\s*={2,3}\\s*null|null\\s*={2,3}\\s*${parameter})\\s*\\|\\|\\s*!\\s*${identifier}\\s*\\(\\s*${parameter}\\s*\\)\\s*\\)\\s*return\\s*;`).test(match[0]);
    return hasURL && emptyEventReturns;
  });
  if (source.includes('Page.navigationBlocked') && navigationMatches.length === 1) {
    const match = navigationMatches[0];
    const parameter = match[2].replaceAll('$', '\\$');
    const predicate = new RegExp(`!\\s*(${identifier})\\s*\\(\\s*${parameter}\\s*\\)`).exec(match[0])[1];
    // 原函数的空事件分支直接返回，条件表达式为 false，不暂停用户的 JS 执行
    const condition = `(()=>{if(${match[2]}==null||!${predicate}(${match[2]}))return false;${match[2]}=null;${count('navigationBlocked')}return false})()`;
    hooks.push({ feature: 'navigationBlocked', offset: match.index + match[0].indexOf('{') + 1, condition });
    features.navigationBlocked = true;
  }
  return { features, hooks, applicable };
}

export function sourceLocation(source, offset) {
  const prefix = source.slice(0, offset);
  const lineNumber = prefix.split('\n').length - 1;
  return { lineNumber, columnNumber: offset - prefix.lastIndexOf('\n') - 1 };
}

export const restoreBrowserStateExpression = `(() => {
  for (const [set, had] of globalThis.__CHATGPT_BROWSER_RUNTIME_SETS__ ?? []) {
    if (!had) set.delete('check-url-site-status');
  }
  delete globalThis.__CHATGPT_BROWSER_RUNTIME_SETS__;
  delete globalThis.__CHATGPT_BROWSER_RUNTIME_CALLS__;
  return true;
})()`;
