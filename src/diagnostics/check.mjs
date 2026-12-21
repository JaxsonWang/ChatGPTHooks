import { HOOK_GATES } from '../renderer/provider.mjs';
import { readScripts } from './asar.mjs';
import { readInstalledAsset } from './gates.mjs';
import { classifyProviderRestrictions, inspectRenderer, verifyRenderer } from './audit.mjs';

export async function checkInstallation(resourcesDir) {
  const renderer = new Set();
  const grouped = new Map();
  function inspect(name, source) {
    for (const finding of classifyProviderRestrictions(source)) {
      const key = `${finding.feature}:${finding.reason}`;
      const group = grouped.get(key) ?? { ...finding, locations: new Set() };
      group.locations.add(name);
      grouped.set(key, group);
    }
  }

  const asset = await readInstalledAsset(resourcesDir, (name, source) => {
    inspectRenderer(source, renderer);
    inspect(name, source);
  });
  console.log(`原版代码匹配：${asset.name}（已确认 ${HOOK_GATES.join(', ')}）`);
  for await (const { path, source } of readScripts(`${resourcesDir}/app.asar`)) {
    inspect(`app.asar:${path}`, source);
  }
  const findings = [...grouped.values()];
  const labels = {
    adapter: '已接入通用生成适配', 'client-hook': '已覆盖客户端门槛，实际功能仍取决于后端',
    'backend-specific': '原版专用后端或模型协议，未宣称通用支持', region: '账号/服务地区限制',
    unclassified: '新出现的限制，尚未分类',
  };
  verifyRenderer(renderer);
  console.log('静态匹配通过，已识别动态模型预设与筛选、标题链接预览、实时差异订阅、会话变更面板和差异解析接口');
  for (const finding of findings) {
    console.log(`provider 审计：${finding.feature} [${finding.reason}] — ${labels[finding.status]}`);
    if (finding.status === 'unclassified') console.log(`来源：${[...finding.locations].join(', ')}`);
  }
  if (findings.some(finding => finding.status === 'unclassified')) {
    throw new Error('发现未分类的 provider 限制，静态检查不能确认完整兼容，请核对上方来源');
  }
  console.log('检查通过；未启动应用、未连接调试端口、未修改文件。');
}
