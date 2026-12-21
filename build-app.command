#!/bin/zsh
set -eu
ROOT="${0:A:h}"
OUT="$ROOT/ChatGPTHooks.app"
if /usr/bin/pgrep -fx "$OUT/Contents/MacOS/ChatGPTHooks" >/dev/null; then
  echo "请先退出仓库内正在运行的 ChatGPTHooks.app" >&2
  exit 1
fi
STAGE="$(mktemp -d "$ROOT/.build.XXXXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/ChatGPTHooks.app"
CORE="$APP/Contents/Resources/core"
mkdir -p "$APP/Contents/MacOS" "$CORE"
/usr/bin/xcrun swiftc -swift-version 5 -O -target "$(uname -m)-apple-macos13.0" "$ROOT/native/Launcher.swift" -framework AppKit \
  -o "$APP/Contents/MacOS/ChatGPTHooks"
cp "$ROOT/launcher.mjs" "$CORE/"
for file in hook predictions resampling session-changes composer audit browser-runtime browser-controller; do
  cp "$ROOT/$file.mjs" "$CORE/"
done
cp "$ROOT/native/Info.plist" "$APP/Contents/Info.plist"
ICON="/Applications/ChatGPT.app/Contents/Resources/electron.icns"
if [[ -f "$ICON" && "${GITHUB_ACTIONS:-}" != true ]]; then
  cp "$ICON" "$APP/Contents/Resources/ChatGPTHooks.icns"
  /usr/bin/plutil -insert CFBundleIconFile -string ChatGPTHooks.icns "$APP/Contents/Info.plist"
fi
if [[ -n "${APP_VERSION:-}" ]]; then
  if [[ ! "$APP_VERSION" =~ '^[0-9]+[.][0-9]+[.][0-9]+$' ]]; then
    echo "APP_VERSION 必须是数字版本号，例如 1.2.3" >&2
    exit 1
  fi
  /usr/bin/plutil -replace CFBundleShortVersionString -string "$APP_VERSION" "$APP/Contents/Info.plist"
  /usr/bin/plutil -replace CFBundleVersion -string "$APP_VERSION" "$APP/Contents/Info.plist"
fi
/usr/bin/plutil -lint "$APP/Contents/Info.plist"
SIGN_IDENTITY="${CHATGPT_HOOK_SIGN_IDENTITY:-ChatGPTHooks Local}"
if /usr/bin/security find-identity -v -p codesigning 2>/dev/null | /usr/bin/grep -Fq "\"$SIGN_IDENTITY\""; then
  /usr/bin/codesign --force --sign "$SIGN_IDENTITY" "$APP"
  printf '已签名：%s（证书：%s）\n' "$OUT" "$SIGN_IDENTITY"
elif [[ -n "${CHATGPT_HOOK_SIGN_IDENTITY:-}" ]]; then
  printf '未找到可用的代码签名证书：%s\n' "$SIGN_IDENTITY" >&2
  exit 1
else
  /usr/bin/codesign --force --sign - "$APP"
  printf '提示：未找到本机证书 "%s"，已使用临时签名（Info.plist 已绑定）。如需固定 ChatGPTHooks 自身签名，请在“钥匙串访问”创建同名代码签名证书后重跑。\n' "$SIGN_IDENTITY"
fi
/usr/bin/codesign --verify --strict "$APP"
if [[ -e "$OUT" ]]; then
  mv "$OUT" "$STAGE/previous.app"
fi
if ! mv "$APP" "$OUT"; then
  if [[ -d "$STAGE/previous.app" ]]; then
    trap - EXIT
    mv "$STAGE/previous.app" "$OUT"
  fi
  exit 1
fi
printf '已构建：%s\n' "$OUT"
