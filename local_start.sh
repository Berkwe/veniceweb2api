#!/bin/sh
# Venice Web - local (127.0.0.1) launcher.
#
# Works in Termux and in a plain Linux shell: no termux-* command is required.
# Profile: $VENICE_WEB_CONFIG_DIR, else the shared default from src/lib/config.mjs.
cd "$(dirname "$0")" || exit 1
export VENICE_WEB_PORT="${VENICE_WEB_PORT:-3462}"
export VENICE_WEB_HOST=127.0.0.1
if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock 2>/dev/null; fi
exec node src/proxy.mjs
