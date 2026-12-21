#!/bin/zsh
set -eu
ROOT="${0:A:h}"
APP="$ROOT/ChatGPTHooks.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/core"
/usr/bin/xcrun swiftc -swift-version 5 -O -target "$(uname -m)-apple-macos13.0" "$ROOT/native/Launcher.swift" -framework AppKit \
  -o "$APP/Contents/MacOS/ChatGPTHooks"
cp "$ROOT/launcher.mjs" "$ROOT/hook.mjs" "$ROOT/predictions.mjs" "$ROOT/resampling.mjs" "$ROOT/session-changes.mjs" "$ROOT/composer.mjs" "$ROOT/audit.mjs" "$ROOT/browser-runtime.mjs" "$ROOT/browser-controller.mjs" "$APP/Contents/Resources/core/"
cp /Applications/ChatGPT.app/Contents/Resources/electron.icns "$APP/Contents/Resources/ChatGPTHooks.icns"
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>ChatGPTHooks</string>
  <key>CFBundleIdentifier</key><string>local.jaxson.ChatGPTHooks</string>
  <key>CFBundleName</key><string>ChatGPTHooks</string>
  <key>CFBundleDisplayName</key><string>ChatGPTHooks</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleIconFile</key><string>ChatGPTHooks.icns</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict></plist>
PLIST
/usr/bin/plutil -lint "$APP/Contents/Info.plist"
SIGN_IDENTITY="${CHATGPT_HOOK_SIGN_IDENTITY:-ChatGPTHooks Local}"
if /usr/bin/security find-identity -v -p codesigning 2>/dev/null | /usr/bin/grep -Fq "\"$SIGN_IDENTITY\""; then
  /usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$APP"
  printf '已签名：%s（证书：%s）\n' "$APP" "$SIGN_IDENTITY"
elif [[ -n "${CHATGPT_HOOK_SIGN_IDENTITY:-}" ]]; then
  printf '未找到可用的代码签名证书：%s\n' "$SIGN_IDENTITY" >&2
  exit 1
else
  /usr/bin/codesign --force --sign - "$APP"
  printf '提示：未找到本机证书 "%s"，已使用临时签名（Info.plist 已绑定）。如需固定 ChatGPTHooks 自身签名，请在“钥匙串访问”创建同名代码签名证书后重跑。\n' "$SIGN_IDENTITY"
fi
printf '已构建：%s\n' "$APP"
