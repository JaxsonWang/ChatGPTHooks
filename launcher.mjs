import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { APP, EXECUTABLE, RESOURCES } from './src/paths.mjs';
import { Cdp, freePort, waitForTarget } from './src/launcher/cdp.mjs';
import {
  install, formatGateCalls, waitForRuntimeHook, waitForPredictionHook, waitForResamplingHook,
} from './src/launcher/install.mjs';

const execFileAsync = promisify(execFile);

export async function main(args = process.argv.slice(2)) {
  if (args.length > 1 || (args.length && args[0] !== '--check')) {
    throw new Error('仅支持单独使用 --check 参数');
  }
  await access(EXECUTABLE, constants.X_OK);
  if (args.includes('--check')) {
    const { checkInstallation } = await import('./src/diagnostics/check.mjs');
    return checkInstallation(RESOURCES);
  }
  // 正常启动不依赖版本或打包源码；由安装后的真实 SDK 读取确认钩子生效。
  try {
    await execFileAsync('/usr/bin/pgrep', ['-f', '^/Applications/ChatGPT[.]app/Contents/MacOS/ChatGPT([[:space:]]|$)']);
    throw new Error('请先保存工作并用 ⌘Q 完全退出 ChatGPT，再双击启动器。');
  } catch (error) { if (error.code !== 1) throw error; }
  const port = await freePort();
  console.log(`启动原版；调试端口仅供本机连接：127.0.0.1:${port}`);
  console.log('正在准备主窗口，请暂时不要输入。');
  // 通过 LaunchServices 启动，让 ChatGPT.app 使用自身 OpenAI 官方签名承担 TCC 权限，避免重打包启动器后反复弹窗。
  const child = spawn('/usr/bin/open', [
    '-W', '-a', APP, '--args',
    '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
    `--remote-allow-origins=http://127.0.0.1:${port}`,
  ], { stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let cdp;
  try {
    const target = await Promise.race([waitForTarget(port, child), exited.then(() => { throw new Error('原版启动进程提前退出'); })]);
    cdp = await Cdp.connect(target.webSocketDebuggerUrl, port);
    cdp.on('Runtime.consoleAPICalled', event => {
      const message = event.args?.map(argument => argument.value).filter(value => typeof value === 'string').join(' ');
      if (message?.startsWith('[ChatGPTHooks]')) console.log(message);
    });
    await cdp.send('Runtime.enable');
    const state = await install(cdp, message => console.log(message));
    console.log(`功能开关已覆盖，原版实际读取 ${state.calls} 次${formatGateCalls(state)}。`);
    console.log('已覆盖自定义 provider 和 Git Review 开关，实时差异通过原版会话订阅读取');
    await waitForRuntimeHook(cdp, '__CHATGPT_SESSION_CHANGES_HOOK__', '常驻修改文件入口');
    console.log('已开始监听会话输入框，打开项目会话后按原版历史分页汇总修改，点击入口可查看各轮变更');
    await waitForPredictionHook(cdp);
    console.log('推荐提示词适配已挂接；按会话主机和 provider 使用原版短文本生成服务，仍需原版设置和服务端总开关开放。');
    await waitForResamplingHook(cdp);
    console.log('回答重采样适配已挂接；自定义 provider 的最新完整回答可手动生成备选，自动生成仍遵循原版模型映射。');
    console.log('provider 配置、请求地址及模型参数均未修改。正常退出 ChatGPT 即可结束本次覆盖。');
    const ending = await exited;
    if (ending.code !== 0) throw new Error(`原版异常退出：${ending.signal ?? ending.code}`);
  } finally {
    cdp?.close();
    if (child.exitCode === null && child.signalCode === null) {
      console.error('原版仍在运行；退出原版才会关闭本次调试端口。启动器不会强制结束你的应用。');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(`启动器失败：${error.message}`); process.exitCode = 1; });
}
