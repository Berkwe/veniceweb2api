#!/bin/sh
# Venice Web - LAN (0.0.0.0) launcher.
#
# Works in Termux and in a plain Linux shell: no termux-* command is required.
# Profile: $VENICE_WEB_CONFIG_DIR, else the shared default from src/lib/config.mjs.
cd "$(dirname "$0")" || exit 1
export VENICE_WEB_PORT="${VENICE_WEB_PORT:-3463}"
export VENICE_WEB_HOST=0.0.0.0
if [ -z "${VENICE_WEB_LOG_FILE+x}" ]; then
  if [ -d "$HOME/Desktop" ]; then
    VENICE_WEB_LOG_FILE="$HOME/Desktop/agora-test.log"
  else
    VENICE_WEB_LOG_FILE="$HOME/agora-test.log"
  fi
fi
export VENICE_WEB_LOG_FILE
if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock 2>/dev/null; fi
exec node src/proxy.mjs
