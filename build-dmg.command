#!/bin/zsh
set -eu
ROOT="${0:A:h}"
cd "$ROOT"
./build-app.command
VERSION="$(/usr/bin/plutil -extract CFBundleShortVersionString raw ChatGPTHooks.app/Contents/Info.plist)"
NAME="ChatGPTHooks-$VERSION-$(uname -m).dmg"
mkdir -p dist
WORK="$(mktemp -d /private/tmp/ChatGPTHooks.XXXXXXXX)"
MOUNT="$WORK/mount"
mounted=false
cleanup() {
  if [[ "$mounted" == true ]]; then
    /usr/bin/hdiutil detach "$MOUNT" -quiet || return 1
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT
mkdir "$WORK/image" "$MOUNT"
/usr/bin/ditto --norsrc --noextattr ChatGPTHooks.app "$WORK/image/ChatGPTHooks.app"
ln -s /Applications "$WORK/image/Applications"
/usr/bin/hdiutil create -volname ChatGPTHooks -fs HFS+ -format UDZO \
  -srcfolder "$WORK/image" "$WORK/$NAME"
/usr/bin/hdiutil verify "$WORK/$NAME"
/usr/bin/hdiutil attach -readonly -nobrowse -mountpoint "$MOUNT" "$WORK/$NAME"
mounted=true
[[ "$(readlink "$MOUNT/Applications")" == /Applications ]]
/usr/bin/codesign --verify --strict "$MOUNT/ChatGPTHooks.app"
diff -r ChatGPTHooks.app/Contents/Resources/core "$MOUNT/ChatGPTHooks.app/Contents/Resources/core"
/usr/bin/hdiutil detach -quiet "$MOUNT"
mounted=false
cd "$WORK"
/usr/bin/shasum -a 256 "$NAME" > "$NAME.sha256"
cp "$NAME" "$NAME.sha256" "$ROOT/dist/"
cd "$ROOT/dist"
/usr/bin/shasum -a 256 -c "$NAME.sha256"
printf '已生成 %s/dist/%s\n' "$ROOT" "$NAME"
