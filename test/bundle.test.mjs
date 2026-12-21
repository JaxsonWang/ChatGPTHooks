import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const app = join(root, 'ChatGPTHooks.app');

test('原生包装的标识、图标、签名及全部运行时代码与源码一致', async () => {
  const { stdout: plistJson } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(app, 'Contents/Info.plist')]);
  const plist = JSON.parse(plistJson);
  assert.equal(plist.CFBundleExecutable, 'ChatGPTHooks');
  assert.equal(plist.CFBundleName, 'ChatGPTHooks');
  assert.equal(plist.CFBundleDisplayName, 'ChatGPTHooks');
  assert.equal(plist.CFBundleIdentifier, 'local.jaxson.ChatGPTHooks');
  const originalIcon = '/Applications/ChatGPT.app/Contents/Resources/electron.icns';
  const icon = join(app, 'Contents/Resources/ChatGPTHooks.icns');
  if (existsSync(originalIcon) && process.env.GITHUB_ACTIONS !== 'true') {
    assert.equal(plist.CFBundleIconFile, 'ChatGPTHooks.icns');
    assert.deepEqual(await readFile(icon), await readFile(originalIcon));
  } else {
    assert.equal(plist.CFBundleIconFile, undefined);
    assert.equal(existsSync(icon), false);
  }
  assert.deepEqual(await readdir(join(app, 'Contents/MacOS')), ['ChatGPTHooks']);
  const core = join(app, 'Contents/Resources/core');
  const sources = await readdir(join(root, 'src'), { recursive: true });
  const expected = ['launcher.mjs', ...sources.filter(file => file.endsWith('.mjs')).map(file => join('src', file))];
  const packaged = await readdir(core, { recursive: true, withFileTypes: true });
  const files = packaged.filter(entry => !entry.isDirectory())
    .map(entry => join(entry.parentPath, entry.name).slice(core.length + 1));
  assert.deepEqual(files.sort(), expected.sort());
  for (const file of expected) {
    assert.deepEqual(await readFile(join(core, file)), await readFile(join(root, file)), file);
  }
  const { stderr: signInfo } = await exec('/usr/bin/codesign', ['-dv', '--verbose=2', app]);
  assert.match(signInfo, /^Identifier=local\.jaxson\.ChatGPTHooks$/m);
  await exec('/usr/bin/codesign', ['--verify', '--strict', app]);
});
