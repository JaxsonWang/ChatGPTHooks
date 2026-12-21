import { readFile } from 'node:fs/promises';
import { isSliderSource, sliderContract, isTitleSource, titleContract, isTitleWindow, isTitleFormat } from './composer.mjs';
import { reviewHelperKind } from './session-changes.mjs';

const requiredInterfaces = {
  slider: '动态模型预设选择器 derived$',
  title: '会话标题预览调用及账号校验',
  titleWindow: '标题预览窗口上下文',
  titleFormat: '标题预览提示词模板',
  filter: '模型与推理强度筛选',
  liveSubscription: '实时差异订阅及条目详情读取',
  livePreview: '进行中补丁的差异预览',
  tabs: '右侧栏 openTab / revealAndFocus / activeTab$',
  review: '原版变更标签页',
  route: '会话目录和主机',
  merge: '多轮补丁合并',
  convert: '文件变更转换',
  parse: '差异解析与行数统计',
  viewer: '文件差异组件 FileDiff',
};

// 在各自的 Rspack 工厂内识别接口，避免不同模块的零散片段拼成一次成功匹配
export function inspectRenderer(source, found) {
  if (!/\.presets\.some|sliderModelsConfig|readLinkPreview|runThreadModelSettingsUpdate|linked page preview|deferCompletedActivity|liveDiffStats|revealAndFocus|openThreadLastTurnReviewSidePanelTab|threadCwd\$|Saved patches are not sequential|unified_diff:|GIT binary patch|FileDiff:/.test(source)) return;
  const factories = source.split(/\}\)?,(?=(?:[$\w]+|["'][^"']+["'])(?::\(function)?\([$\w]+,[$\w]+,[$\w]+\)\{)/);
  for (const body of factories) {
    if (isSliderSource(body)) {
      try {
        sliderContract(body);
        found.add('slider');
      } catch {
        found.add('invalidSlider');
      }
    }
    if (isTitleSource(body)) {
      try {
        titleContract(body);
        found.add('title');
      } catch {
        found.add('invalidTitle');
      }
    }
    if (isTitleWindow(body)) found.add('titleWindow');
    if (isTitleFormat(body)) found.add('titleFormat');
    if (body.includes('deferCompletedActivity:!0') && body.includes('deferTurnDiff:') &&
        body.includes('.setItemDetailsOpen(')) found.add('liveSubscription');
    if (body.includes('liveDiffStats') && body.includes('patchBatches:') &&
        body.includes('type:"turn-diff"')) found.add('livePreview');
    if (body.includes('sliderModelsConfig') && body.includes('.presets') && body.includes('reasoning_effort')) found.add('filter');
    if (/panelId:["']right["']/.test(body) && body.includes('openTab:') &&
        body.includes('revealAndFocus:') && body.includes('activeTab$:')) found.add('tabs');
    if (body.includes('openThreadLastTurnReviewSidePanelTab:') && body.includes('reviewTabType:')) found.add('review');
    if (body.includes('threadCwd$:') && body.includes('threadHostId$:')) found.add('route');
    if (body.includes('FileDiff:') && body.includes('fileDiff:')) found.add('viewer');
    const kind = reviewHelperKind(body);
    if (kind) found.add(kind);
  }
}

export function verifyRenderer(found) {
  const missing = Object.entries(requiredInterfaces)
    .filter(([key]) => !found.has(key) || (key === 'slider' && found.has('invalidSlider')) ||
      (key === 'title' && found.has('invalidTitle')))
    .map(([, label]) => label);
  if (missing.length) throw new Error('静态检查未通过，无法确认新版接口匹配，涉及' + missing.join('、'));
}

// 未识别的拒绝原因会单独报告，不能把所有包含 provider 的错误都当成可放行门槛
export function classifyProviderRestrictions(source) {
  const findings = [];
  for (const match of source.matchAll(/(["'`])(?<reason>unsupported_[\w-]*provider[\w-]*|custom_model_provider)\1/g)) {
    const { reason } = match.groups;
    const context = source.slice(Math.max(0, match.index - 1200), match.index + 1200);
    let feature = '未分类 provider 限制';
    let status = 'unclassified';
    if (reason === 'unsupported_provider' && /modelProvider/.test(context) && /collaborationMode/.test(context)) {
      feature = '推荐提示词'; status = 'adapter';
    } else if (reason === 'custom_model_provider' && /codex_search|web_search/.test(context)) {
      feature = 'Codex Search 专用搜索路由'; status = 'backend-specific';
    } else if (reason === 'unsupported_provider_region') {
      feature = '连接器服务地区'; status = 'region';
    }
    findings.push({ feature, status, reason, offset: match.index });
  }
  if (/requiresFirstPartyInference&&[^\n]{0,100}3683713372/.test(source)) {
    findings.push({ feature: '共享第一方 provider 客户端门槛', status: 'client-hook', reason: 'requiresFirstPartyInference' });
  }
  if (/async isFirstPartyExtensionCatalog\(/.test(source)) {
    findings.push({ feature: 'Daybreak 官方模型目录', status: 'backend-specific', reason: 'isFirstPartyExtensionCatalog' });
  }
  if (/bindFinalAnswerResampling/.test(source) && /(["'`])openai\1\s*!==\s*[$\w]+\.getThreadModelProvider\(/.test(source)
    && /turnTrigger:["'`]final_answer_resampling["'`]/.test(source)) {
    findings.push({ feature: '最终回答重采样', status: 'adapter', reason: 'finalAnswerResampling' });
  }
  if (source.includes('/codex-app-server/prediction') && source.includes('cloud-composer-prediction')) {
    findings.push({ feature: '云端会话推荐服务', status: 'backend-specific', reason: 'cloudComposerPrediction' });
  }
  return findings;
}

export async function auditInstalledHooks(resourcesDir) {
  const grouped = new Map();
  const renderer = new Set();
  for (const archiveName of ['app.asar', 'webview.asar']) {
    const buffer = await readFile(`${resourcesDir}/${archiveName}`);
    const header = JSON.parse(buffer.subarray(16, 16 + buffer.readUInt32LE(12)));
    const base = 8 + buffer.readUInt32LE(4);
    function walk(node, prefix = '') {
      for (const [name, entry] of Object.entries(node.files ?? {})) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (entry.files) { walk(entry, path); continue; }
        if (!name.endsWith('.js') || entry.offset == null) continue;
        const offset = base + Number(entry.offset);
        const source = buffer.toString('utf8', offset, offset + entry.size);
        if (archiveName === 'webview.asar') inspectRenderer(source, renderer);
        for (const finding of classifyProviderRestrictions(source)) {
          const key = `${finding.feature}:${finding.reason}`;
          const group = grouped.get(key) ?? { ...finding, occurrences: 0, locations: new Set() };
          group.occurrences += 1;
          group.locations.add(`${archiveName}:${path}`);
          grouped.set(key, group);
        }
      }
    }
    walk(header);
  }
  const findings = [...grouped.values()].map(({ locations, ...group }) => ({ ...group, locations: [...locations] }));
  return { findings, renderer };
}
