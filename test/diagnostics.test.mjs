import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerGate, reviewGate } from './sdk.mjs';
import { matchProviderGate, matchReviewGate, readInstalledAsset } from '../src/diagnostics/gates.mjs';
import { classifyProviderRestrictions } from '../src/diagnostics/audit.mjs';

test('共享 provider 门槛与 diff 相关开关匹配不依赖构建生成的变量名', () => {
  for (const [capability, get, gateAtom, quote] of [
    ['r', 't', 'd.JW', '"'],
    ['n', 't', 'e_', '`'],
    ['$policy', '$read', '_gate2.JW', "'"],
  ]) {
    const source = `,${capability}.requiresFirstPartyInference&&${get}(${gateAtom},${quote}${providerGate}${quote}))`;
    const match = matchProviderGate(source);
    assert.ok(match);
    assert.equal(match.groups.capability, capability);
    assert.equal(match.groups.get, get);
    assert.equal(match.groups.gateAtom, gateAtom);
  }
  const diffSource = `e(s.JW,"${reviewGate}")`;
  assert.ok(matchReviewGate(diffSource));
});

test('开关名、条件或调用关系变化时，静态诊断不误报匹配', () => {
  for (const source of [
    '',
    'const name = "3683713372";',
    'if(r.requiresFirstPartyInference&&t(d.JW,"other-gate")){}',
    'if(r.requiresFirstPartyInference||t(d.JW,"3683713372")){}',
    'if(r.requiresFirstPartyInference&&!t(d.JW,"3683713372")){}',
    'if(r.otherRequirement&&t(d.JW,"3683713372")){}',
    'if(!r.requiresFirstPartyInference&&t(d.JW,"3683713372")){}',
    'if(r.requiresFirstPartyInference&&t(d.JW,3683713372)){}',
  ]) assert.equal(matchProviderGate(source), null, source);

  assert.equal(matchReviewGate('e(s.JW,"other-gate")'), null);
});

function buildAsar(files) {
  const chunks = [];
  let offset = 0;
  function pack(tree) {
    const packed = {};
    for (const [name, value] of Object.entries(tree)) {
      if (typeof value === 'string') {
        const buffer = Buffer.from(value, 'utf8');
        packed[name] = { size: buffer.length, offset: String(offset) };
        chunks.push(buffer);
        offset += buffer.length;
      } else {
        packed[name] = { files: pack(value) };
      }
    }
    return packed;
  }
  const headerJson = Buffer.from(JSON.stringify({ files: pack(files) }), 'utf8');
  const paddedSize = Math.ceil(headerJson.length / 4) * 4;
  const headerPadding = Buffer.alloc(paddedSize - headerJson.length);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + paddedSize, 4);
  prefix.writeUInt32LE(4 + paddedSize, 8);
  prefix.writeUInt32LE(headerJson.length, 12);
  return Buffer.concat([prefix, headerJson, headerPadding, ...chunks]);
}

test('新版从 webview.asar 的不同分包识别 provider 与 Git Review 开关', async () => {
  const provider = `r.requiresFirstPartyInference&&t(d.JW,"${providerGate}")`;
  const review = `e(s.JW,"${reviewGate}")`;
  const dir = await mkdtemp(join(tmpdir(), 'ChatGPTHooks-layout-'));
  try {
    const archive = join(dir, 'webview.asar');
    await writeFile(archive, buildAsar({ 'entry.js': provider }));
    await assert.rejects(readInstalledAsset(dir), /Git Review/);
    await writeFile(archive, buildAsar({ 'entry.js': provider, chunks: { 'review.js': review } }));
    const asset = await readInstalledAsset(dir);
    assert.ok(matchProviderGate(asset.source));
    assert.ok(matchReviewGate(asset.source));
    assert.equal(asset.name, 'webview.asar:entry.js, webview.asar:chunks/review.js');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('provider 审计区分推理拒绝、专用搜索、地区限制及未知原因', () => {
  const samples = [
    ['f.collaborationMode;f.modelProvider;"unsupported_provider"', 'adapter'],
    ['codex_search_model_provider;"custom_model_provider"', 'backend-specific'],
    ['"unsupported_provider_region"', 'region'],
    ['"unsupported_new_provider_kind"', 'unclassified'],
  ];
  for (const [source, status] of samples) {
    const findings = classifyProviderRestrictions(source);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].status, status);
  }
});

test('归档头或脚本内容被截断时，静态检查报告读取失败', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ChatGPTHooks-truncated-'));
  try {
    const archive = join(dir, 'webview.asar');
    const contents = buildAsar({ 'entry.js': 'const example = 1;' });
    for (const length of [8, 24, contents.length - 1]) {
      await writeFile(archive, contents.subarray(0, length));
      await assert.rejects(readInstalledAsset(dir), /ASAR 文件不完整/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
