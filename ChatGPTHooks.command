#!/bin/zsh
set -eu
ROOT="${0:A:h}"
LOG="$HOME/Library/Logs/ChatGPTHooks/launcher.log"
umask 077
mkdir -p "${LOG:h}"
touch "$LOG"
printf 'ChatGPTHooks 调试日志：%s\n关闭此窗口或按 Ctrl+C 只会停止查看日志，不会结束后台钩子或 ChatGPT。\n\n' "$LOG"
if ! /usr/bin/open "$ROOT/ChatGPTHooks.app"; then
  printf '\n无法打开 ChatGPTHooks.app。按回车关闭窗口。\n'
  read -r
  exit 1
fi
exec /usr/bin/tail -n 80 -F "$LOG"
