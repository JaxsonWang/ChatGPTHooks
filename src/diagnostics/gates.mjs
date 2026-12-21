import { RESOURCES } from '../paths.mjs';
import { HOOK_GATES } from '../renderer/provider.mjs';
import { readScripts } from './asar.mjs';

export function matchProviderGate(source) {
  // 匹配 Rspack 压缩后的第一方 provider 门槛，支持 d.JW 这类成员表达式且不绑定变量名。
  return /(?<![!.])(?<capability>[$\w]+)\.requiresFirstPartyInference&&(?<get>[$\w]+)\((?<gateAtom>[$\w]+(?:\.[$\w]+)?),(?<quote>[`"'])3683713372\k<quote>\)/.exec(source);
}

export function matchReviewGate(source) {
  return /[$\w]+\([$\w]+(?:\.[$\w]+)?,([`"'])3902577560\1\)/.exec(source);
}

export async function readInstalledAsset(resourcesDir = RESOURCES, inspect) {
  const assets = [];
  for await (const { path, source } of readScripts(`${resourcesDir}/webview.asar`)) {
    const name = `webview.asar:${path}`;
    inspect?.(name, source);
    if (HOOK_GATES.some(gate => source.includes(gate))) assets.push({ name, source });
  }
  const source = assets.map(asset => asset.source).join('\n');
  if (!matchProviderGate(source) || !matchReviewGate(source)) {
    throw new Error('未在 webview.asar 中识别 provider 和 Git Review 开关');
  }
  return { name: assets.map(asset => asset.name).join(', '), source };
}
