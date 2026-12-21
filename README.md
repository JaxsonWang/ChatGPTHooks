# ChatGPTHooks

ChatGPTHooks 是适用于 macOS 的非官方 ChatGPT 桌面启动器，为自定义 provider 提供模型预设、推荐提示词和备选回答，并在项目会话中汇总文件修改、预览多轮差异

[下载最新 DMG](https://github.com/JaxsonWang/ChatGPTHooks/releases/latest) · [功能与兼容性](docs/features.md) · [自动构建](https://github.com/JaxsonWang/ChatGPTHooks/actions/workflows/dmg.yml)

## 安装与使用

发布包适用于 Apple Silicon Mac，启动器要求 macOS 13 或更高版本，实际系统要求还取决于所安装的 ChatGPT 客户端

1. 确认原版应用位于 `/Applications/ChatGPT.app`，并使用带有 `webview.asar` 的兼容桌面客户端
2. 在 Releases 下载同一版本的 `.dmg` 和 `.dmg.sha256`，在下载目录运行 `shasum -a 256 -c ChatGPTHooks-1.0.0-arm64.dmg.sha256`，按实际版本替换文件名
3. 保存工作，按 `⌘Q` 完全退出 ChatGPT，确认旧启动器已退出，再打开 DMG，将 `ChatGPTHooks.app` 拖入 Applications
4. 双击 ChatGPTHooks，等待主窗口自动重载一次后再输入。需要恢复原版行为时，退出 ChatGPT 后直接打开原版应用

启动器优先使用 ChatGPT 自带的 Node.js，缺少时查找 `/usr/local/bin/node` 和 `/opt/homebrew/bin/node`，建议使用 Node.js 24

**签名与图标**　GitHub 构建使用临时签名，未经 Apple 公证，macOS 可能阻止直接打开。公开包不内置 OpenAI 图标，Finder 显示系统默认图标，运行时从本机 ChatGPT 读取图标。本地构建会在签名前复制已安装客户端的原图标

## 使用前须知

- 启动器通过 LaunchServices 打开原版应用，在主窗口加载运行时脚本，不修改原版安装文件、签名或 provider 配置。它会开启仅监听本机回环地址的调试端口，其他本机进程可能访问该端口，请在可信环境使用，退出原版应用后端口关闭
- 推荐提示词和备选回答会将相关会话内容交给所选 provider，可能产生额外用量。标题预览可能读取消息中的链接并将预览片段交给 provider。账号权限、服务端配置和模型协议仍会限制实际可用功能
- 客户端更新可能改变内部接口。遇到问题时查看 `~/Library/Logs/ChatGPTHooks/launcher.log`，或在源码目录运行 `node launcher.mjs --check` 检查本机兼容性。静态检查不会启动或连接 ChatGPT

## 本地构建

需要 macOS、Xcode Command Line Tools 和 Node.js 24，无需安装 npm 依赖

```bash
./build-app.command
node launcher.mjs --check
node --test test.mjs native.test.mjs resampling.test.mjs
```

运行 `./build-dmg.command` 会重新构建应用，生成并挂载验证压缩镜像，将 DMG 和 SHA-256 校验文件写到 `dist/`。只需要构建与离线测试时，无需安装 ChatGPT，打包后执行 `node --test test/*.test.mjs resampling.test.mjs`

本地签名优先使用钥匙串中的 `ChatGPTHooks Local`，找不到时使用临时签名。通过 `CHATGPT_HOOK_SIGN_IDENTITY` 显式指定证书后，证书不可用会中止构建。构建只更新本仓库的应用副本，双击同目录的 `ChatGPTHooks.command` 可启动它并查看日志

## 自动打包与发布

[GitHub Actions 工作流](.github/workflows/dmg.yml) 在合入或推送到 `main`、向 `main` 提交 PR 以及手动运行时构建 arm64 DMG、验证签名与内容并运行离线测试。通过后可以在该次运行的 Artifacts 下载镜像和校验文件

推送形如 `v1.2.3` 的版本标签会把标签版本写入应用，构建和测试成功后自动创建 GitHub Release，发布同一份 DMG 与校验文件。依赖已安装客户端或桌面交互的集成测试需在本机运行

## 代码结构

| 路径 | 职责 |
| --- | --- |
| `native/` | Swift 启动器、系统日志与应用元数据 |
| `launcher.mjs` | 命令行入口、LaunchServices 启动和退出清理 |
| `src/launcher/` | 本机调试连接、主窗口识别、服务初始化与就绪检查 |
| `src/renderer/` | 各项页面功能及脚本组装 |
| `src/diagnostics/` | ASAR 读取、接口识别与兼容性报告 |
| `test/` | 分功能测试，依赖已安装客户端的用例位于 `integration/` |

本项目由社区独立维护，与 OpenAI 无隶属关系，未获其背书。ChatGPT 名称及图标归 OpenAI 所有
