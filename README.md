# ChatGPTHooks

ChatGPTHooks 是一款非官方的 macOS 启动器，让你在 ChatGPT 里按轮次查看代码改动，使用自定义模型服务商（provider）时也能获得提示词建议、比较备选回答

[下载最新版（Apple Silicon）](https://github.com/JaxsonWang/ChatGPTHooks/releases/latest) · [版本记录](https://github.com/JaxsonWang/ChatGPTHooks/releases) · [反馈问题](https://github.com/JaxsonWang/ChatGPTHooks/issues)

## 安装与启动

- **系统要求**　Apple Silicon Mac，macOS 13 或更高版本，同时满足原版客户端的系统要求
- **安装位置**　原版客户端需位于 `/Applications/ChatGPT.app`

> [!IMPORTANT]
> ChatGPTHooks 会在本机开启调试端口，并跳过 Browser Use 插件的部分网站安全检查和导航限制
>
> 如果需要保留这些保护，请直接使用原版 ChatGPT

1. 从 [Releases](https://github.com/JaxsonWang/ChatGPTHooks/releases/latest) 下载文件名以 `-arm64.dmg` 结尾的安装包
2. 打开磁盘映像，将 **ChatGPTHooks** 拖入「应用程序」，保留原来的 **ChatGPT**
3. 保存工作，按 ⌘Q 完全退出 ChatGPT
4. 打开 **ChatGPTHooks**，等 ChatGPT 主窗口自动重新加载一次后再开始输入

发布版使用临时签名，未经 Apple 公证，若 macOS 阻止首次打开，请先确认下载来源，再参考 [Apple 的说明](https://support.apple.com/zh-cn/guide/mac-help/mh40616/mac) 处理

## 功能

### 查看代码改动

- **查看本轮修改**　回复生成期间，点击输入框上方的文件修改统计，即可在「变更」面板中查看实时差异
- **回顾整个会话**　点击输入框上方的「当前会话修改的文件」，在右侧「会话变更」中展开文件，查看每一轮的改动，或从「全部修改」切换到指定轮次

面板显示的是各轮累计的增删行数，和工作区最后的净变化可能不同

例如，第一轮新增 10 行，第二轮又删掉这 10 行，汇总仍会显示 `+10 −10`

### 使用自定义模型服务商

ChatGPTHooks 沿用现有的 provider 配置，不会改写 `~/.codex/config.toml`

| 功能 | 用法 |
| --- | --- |
| 模型预设 | 在本地项目的模型菜单中选择「重置为默认」，即可使用跨模型的推理强度预设，手动选定模型后则显示该模型支持的档位 |
| 推荐提示词 | 在「设置 → 编辑器」中开启「推荐提示词」，回复结束后若出现建议，按 Tab 接受，再编辑或发送 |
| 备选回答 | 点击最新回答下方的「生成备选回答」，在同一会话中比较 A、B 两份回答并选择偏好，备选回答仅保留在当前窗口 |
| 会话标题 | 本地会话自动命名时，若消息中包含单个 HTTPS 链接，客户端会尝试结合网页预览生成标题 |

实际可用的功能取决于账号权限、模型和服务商支持的接口，云端执行、图片生成等功能仍需相应的后端支持

### 用量与隐私

生成推荐提示词和备选回答会额外调用模型，可能产生费用

- 推荐提示词使用最近一轮的用户消息和助手回复，接受建议不会自动发送
- 备选回答使用原会话上下文，部分模型还会根据客户端配置在后台自动生成备选回答
- 生成会话标题时，网页预览片段可能发送给当前服务商

浏览器相关改动仅针对 Browser Use 插件，原生 Computer Use 的应用和网址限制、账号认证及组织策略仍由原版处理

## 更新与卸载

- **更新**　保存工作并按 ⌘Q 退出 ChatGPT，确认 ChatGPT 和 ChatGPTHooks 都已退出，再用新版替换「应用程序」里的 `ChatGPTHooks.app`
- **停用**　按 ⌘Q 退出 ChatGPT 后，本次运行的改动随之失效，调试端口也会关闭，下次直接打开 **ChatGPT** 即可
- **卸载**　退出后将 `ChatGPTHooks.app` 移到废纸篓即可，启动器不会修改原版应用、签名或插件缓存，无需重装 ChatGPT

## 常见问题

### 更新后需要重新授予磁盘权限吗？

通常不需要重新授权 **ChatGPT**，启动器通过 macOS 的 LaunchServices 打开原版客户端，保留了它自己的签名身份

**ChatGPTHooks** 发布版的临时签名可能随构建变化，如果 macOS 再次询问权限，请核对弹窗中的应用名称和访问范围，按需授权

### 提示找不到 Node.js 怎么办？

启动器优先使用 ChatGPT 自带的 Node.js，若提示找不到，请安装 Node.js 24，并确认 `/usr/local/bin/node` 或 `/opt/homebrew/bin/node` 可执行

### ChatGPT 更新后，某个功能失效了怎么办？

ChatGPTHooks 依赖客户端内部接口，ChatGPT 更新后可能需要重新适配

先确认这次打开的是 ChatGPTHooks，然后在访达中按 ⇧⌘G，输入以下路径查看日志

```text
~/Library/Logs/ChatGPTHooks/launcher.log
```

[提交问题](https://github.com/JaxsonWang/ChatGPTHooks/issues/new) 时，请附上 macOS、ChatGPT 和 ChatGPTHooks 的版本、复现步骤及相关错误信息，分享前请移除密钥、个人路径和会话内容

## 从源码构建

在 Mac 上准备好 Xcode 命令行工具和 Node.js 24，然后运行

```bash
git clone https://github.com/JaxsonWang/ChatGPTHooks.git
cd ChatGPTHooks
./build-app.command
```

构建完成后，仓库根目录下会生成 `ChatGPTHooks.app`

如需分发，运行 `./build-dmg.command` 即可在 `dist/` 下生成磁盘映像和 SHA-256 校验文件

构建脚本优先使用钥匙串中名为 `ChatGPTHooks Local` 的代码签名证书，找不到时使用临时签名

如果已有其他代码签名证书，可以在构建时指定

```bash
CHATGPT_HOOK_SIGN_IDENTITY="你的证书名" ./build-app.command
```

### 检查与测试

在已安装原版 ChatGPT 的 Mac 上完成构建后运行

```bash
node launcher.mjs --check
node --test test.mjs native.test.mjs resampling.test.mjs browser-runtime.test.mjs
```

`--check` 只检查已安装客户端的代码结构，不会启动 ChatGPT

如需查看 Browser Use 的运行状态，运行 `node launcher.mjs --status`
