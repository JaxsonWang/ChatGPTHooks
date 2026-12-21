import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile, rm, stat, readdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('.', import.meta.url));
const app = join(root, 'ChatGPTHooks.app');
const log = join(homedir(), 'Library/Logs/ChatGPTHooks/launcher.log');

test('原生包装包含当前钩子，检查模式可通过日志文件运行且不启动 ChatGPT', async () => {
  const { stdout: plistJson } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(app, 'Contents/Info.plist')]);
  const plist = JSON.parse(plistJson);
  assert.equal(plist.CFBundleExecutable, 'ChatGPTHooks');
  assert.equal(plist.CFBundleName, 'ChatGPTHooks');
  assert.equal(plist.CFBundleDisplayName, 'ChatGPTHooks');
  assert.equal(plist.CFBundleIdentifier, 'local.jaxson.ChatGPTHooks');
  assert.equal(plist.CFBundleIconFile, 'ChatGPTHooks.icns');
  assert.deepEqual(await readdir(join(app, 'Contents/MacOS')), ['ChatGPTHooks']);
  assert.ok((await stat(join(app, 'Contents/Resources', plist.CFBundleIconFile))).isFile());
  for (const file of ['launcher.mjs', 'hook.mjs', 'predictions.mjs', 'resampling.mjs', 'session-changes.mjs', 'composer.mjs', 'audit.mjs', 'browser-runtime.mjs', 'browser-controller.mjs']) {
    assert.equal(await readFile(join(app, 'Contents/Resources/core', file), 'utf8'),
      await readFile(join(root, file), 'utf8'));
  }
  const { stderr: signInfo } = await exec('/usr/bin/codesign', ['-dv', '--verbose=2', app]);
  assert.match(signInfo, /^Identifier=local\.jaxson\.ChatGPTHooks$/m);
  await exec('/usr/bin/codesign', ['--verify', '--strict', app]);
  await exec(join(app, 'Contents/MacOS/ChatGPTHooks'), ['--check']);
  assert.match(await readFile(log, 'utf8'), /原生包装检查结束，状态 0/);
});

test('实际原生后台包装：关闭调试伪终端后，后台任务仍能完成', { timeout: 30_000 }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'ChatGPTHooks-smoke-'));
  const fixtureApp = join(temporary, 'ChatGPTHooks.app');
  const release = join(temporary, 'release');
  const marker = `native-smoke-${Date.now()}`;
  const offset = (await stat(log)).size;
  const sessionLog = async () => (await readFile(log)).subarray(offset).toString('utf8');
  try {
    await cp(app, fixtureApp, { recursive: true });
    await cp(join(root, 'ChatGPTHooks.command'), join(temporary, 'ChatGPTHooks.command'));
    await exec('/usr/libexec/PlistBuddy', ['-c', `Set :CFBundleIdentifier local.jaxson.ChatGPTHooks.smoke${process.pid}`,
      join(fixtureApp, 'Contents/Info.plist')]);
    // 仅在测试副本中替换后台任务；测试不会启动、连接或控制原版 ChatGPT。
    await writeFile(join(fixtureApp, 'Contents/Resources/core/launcher.mjs'), `
      import { existsSync } from 'node:fs';
      console.log(${JSON.stringify(`${marker}:ready`)});
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(release)})) return;
        clearInterval(timer);
        console.log(${JSON.stringify(`${marker}:finished`)});
      }, 50);
    `);
    await exec('/usr/bin/codesign', ['--force', '--sign', '-', fixtureApp]);
    const python = `
import os, pty, select, time, sys
pid, master = pty.fork()
if pid == 0:
    os.execv('/bin/zsh', ['/bin/zsh', sys.argv[1]])
data = b''
deadline = time.monotonic() + 15
try:
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]:
            data += os.read(master, 65536)
            if sys.argv[2].encode() in data:
                print('debug-ready', flush=True)
                break
    else:
        raise RuntimeError('调试窗口未观察到测试后台任务就绪')
finally:
    os.close(master)
    os.waitpid(pid, 0)
print('debug-pty-closed', flush=True)
`;
    const { stdout } = await exec('/usr/bin/python3', ['-c', python,
      join(temporary, 'ChatGPTHooks.command'), `${marker}:ready`], { timeout: 20_000 });
    assert.match(stdout, /debug-pty-closed/);
    assert.doesNotMatch(await sessionLog(), new RegExp(`${marker}:finished`));
    await writeFile(release, 'finish');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await sessionLog()).includes(`${marker}:finished`)) await delay(50);
    assert.ok((await sessionLog()).includes(`${marker}:finished`), '关闭伪终端后，后台任务必须仍能运行');
    while (Date.now() < deadline && !(await sessionLog()).includes('后台启动器已结束，状态 0')) await delay(50);
    assert.match(await sessionLog(), /后台启动器已结束，状态 0/);
  } finally {
    await writeFile(release, 'finish');
    // 失败断言也必须先释放并等待测试任务，不能提前删掉它等待的文件。
    const deadline = Date.now() + 5000;
    while ((await sessionLog()).includes(`${marker}:ready`)
      && !(await sessionLog()).includes('后台启动器已结束，状态 0') && Date.now() < deadline) await delay(50);
    if ((await sessionLog()).includes(`${marker}:ready`)
      && !(await sessionLog()).includes('后台启动器已结束，状态 0')) {
      throw new Error(`测试包装尚未退出，保留释放标记和测试目录：${temporary}`);
    }
    await rm(temporary, { recursive: true });
  }
});
