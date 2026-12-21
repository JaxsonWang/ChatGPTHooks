# ChatGPTHooks 开发与安装约定

为避免新增功能、重打包或重新安装 `ChatGPTHooks.app` 后触发 macOS 反复弹出读写与隐私授权框，修改本仓库时必须遵守以下规则：

1. **必须通过 LaunchServices 启动原版 `ChatGPT.app`**
   - [launcher.mjs](./launcher.mjs) 必须使用 `/usr/bin/open -W -a /Applications/ChatGPT.app --args ...` 启动原版，禁止改回直接 `spawn(EXECUTABLE, ...)`。
   - 直接 `spawn` 会让 `ChatGPT.app`（及内部的 Codex / 子进程）继承 `ChatGPTHooks.app` 的 macOS TCC 责任进程身份，导致启动器一重打包所有权限全部失效。

2. **打包必须执行 `codesign`，优先使用固定证书**
   - [build-app.command](./build-app.command) 每次构建都必须对 `ChatGPTHooks.app` 签名并绑定 `Info.plist`（`Identifier=local.jaxson.ChatGPTHooks`），不能保留无绑定的 `linker-signed` 状态。
   - 默认自动查找本机钥匙串中的 `"ChatGPTHooks Local"` 代码签名证书，也支持通过 `CHATGPT_HOOK_SIGN_IDENTITY="证书名" ./build-app.command` 指定；未传环境变量且缺少该证书时才退回临时签名（`codesign --force --sign -`）。
   - 若需新增其他原生可执行文件或包装应用，同样必须绑定固定 Bundle ID 并支持固定证书签名，避免依赖随编译变化的 `cdhash`。

3. **重新安装时不要覆盖正在运行的副本**
   - 本机实际运行的副本可能位于 `/Applications/ChatGPTHooks.app`。替换前必须先保存工作并按 `⌘Q` 完全退出 `ChatGPT.app`（确认无 `ChatGPTHooks` / `ChatGPT` 进程运行），再将仓库新构建的 `ChatGPTHooks.app` 覆盖过去。

4. **修改测试副本后必须重新签名**
   - [native.test.mjs](./native.test.mjs) 或新增的集成测试如果改动了临时 `.app` 副本内的 `Info.plist` 或 `Contents/Resources/`，启动前需对临时副本执行 `codesign --force --sign -`。

5. **变更后最小校验**
   ```bash
   ./build-app.command
   node launcher.mjs --check
   node --test test.mjs native.test.mjs resampling.test.mjs
   ```
