#!/bin/sh
# opencode-venice-web installer
#
#   ./install.sh                 install, wire OpenCode, start the background service
#   ./install.sh --default       ... and make the web model OpenCode's default
#   ./install.sh --base-url URL  configure OpenCode for a remote endpoint
#   ./install.sh --no-service    ... without launchd/systemd
#   ./install.sh --no-sync       ... without touching opencode.json
#   ./install.sh --login         ... and sign in from this terminal
#   ./install.sh --with-nul-plugin   ... also install the OpenCode NUL byte plugin
#                                      (only needed for OTHER providers; the proxy
#                                       already scrubs NUL bytes itself)
#   ./install.sh --uninstall     remove code, service and the provider entry
#   ./install.sh --uninstall --purge   ... and delete the stored session
#
#   curl -fsSL https://raw.githubusercontent.com/Berkwe/opencode-venice-web/main/install.sh | sh -s -- --default
#
# Environment:
#   VENICE_WEB_INSTALL_DIR  where the code is copied   (default ~/.local/share/opencode-venice-web)
#   VENICE_WEB_CONFIG_DIR   where the session lives    (default ~/.config/opencode/venice-web)
#   VENICE_WEB_PORT         proxy port                 (default 3456)
#   OPENCODE_CONFIG         opencode.json to patch     (default ~/.config/opencode/opencode.json)
set -eu

REPO_URL="https://github.com/Berkwe/opencode-venice-web.git"
LABEL="ai.opencode.venice-web"

XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_DIR="${VENICE_WEB_INSTALL_DIR:-$HOME/.local/share/opencode-venice-web}"
CONFIG_DIR="${VENICE_WEB_CONFIG_DIR:-$XDG_CONFIG/opencode/venice-web}"
PLUGIN_DIR="$XDG_CONFIG/opencode/plugins"

SERVICE=1
SYNC=1
NUL_PLUGIN=0
DO_LOGIN=0
DEFAULT=0
UNINSTALL=0
PURGE=0

BASE_URL=
while [ "$#" -gt 0 ]; do
  arg=$1
  shift
  case "$arg" in
    --no-service) SERVICE=0 ;;
    --no-sync) SYNC=0 ;;
    --default) DEFAULT=1 ;;
    --base-url|--base-url=*)
      if [ "$arg" = "--base-url" ]; then
        BASE_URL=${1:-}
        if [ "$#" -gt 0 ]; then shift; fi
      else
        BASE_URL=${arg#*=}
      fi
      case "$BASE_URL" in ''|--*) echo '--base-url requires an HTTP(S) endpoint' >&2; exit 2 ;; esac ;;
    --login) DO_LOGIN=1 ;;
    --with-nul-plugin) NUL_PLUGIN=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    -h|--help) sed -n '2,/^set -eu/{ /^#/p; }' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT="$XDG_CONFIG/systemd/user/$LABEL.service"

stop_service() {
  if [ "$(uname -s)" = "Darwin" ] && have launchctl; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    # launchd unloads asynchronously; bootstrapping too early fails with EIO.
    i=0
    while launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; do
      i=$((i + 1))
      [ "$i" -gt 20 ] && break
      sleep 0.25
    done
  elif have systemctl; then
    systemctl --user disable --now "$LABEL.service" 2>/dev/null || true
  fi
}

start_service() {
  if [ "$(uname -s)" = "Darwin" ] && have launchctl; then
    launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null && return 0
    sleep 1
    launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null && return 0
    launchctl load -w "$PLIST" 2>/dev/null && return 0
    return 1
  fi
  systemctl --user enable --now "$LABEL.service"
}

# ------------------------------------------------------------------- uninstall

if [ "$UNINSTALL" = "1" ]; then
  stop_service
  rm -f "$PLIST" "$UNIT"
  rm -f "$PLUGIN_DIR/venice-web-nul-sanitizer.ts"
  if [ "$SYNC" = "1" ] && [ -f "$INSTALL_DIR/src/sync.mjs" ]; then
    node "$INSTALL_DIR/src/sync.mjs" --remove || true
  fi
  rm -rf "$INSTALL_DIR"
  if [ "$PURGE" = "1" ]; then
    rm -rf "$CONFIG_DIR"
    say "removed $INSTALL_DIR and $CONFIG_DIR"
  else
    say "removed $INSTALL_DIR (session kept in $CONFIG_DIR)"
  fi
  exit 0
fi

# ------------------------------------------------------------------- checks

have node || die "node 22+ is required (https://nodejs.org)"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 22 ] || die "node 22+ is required (found $(node -v))"
NODE_BIN=$(command -v node)

# ------------------------------------------------------------------- copy code

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SOURCE_DIR="$SCRIPT_DIR"
if [ ! -f "$SOURCE_DIR/src/proxy.mjs" ]; then
  have git || die "git is required when installing from a pipe"
  CLONE_DIR=$(mktemp -d)
  say "cloning $REPO_URL"
  git clone --depth 1 "$REPO_URL" "$CLONE_DIR" >/dev/null 2>&1 || die "clone failed"
  SOURCE_DIR="$CLONE_DIR"
fi

mkdir -p "$INSTALL_DIR" "$CONFIG_DIR"
if [ "$(cd "$SOURCE_DIR" && pwd -P)" = "$(cd "$INSTALL_DIR" && pwd -P)" ]; then
  die "Choose an install directory outside the source checkout."
fi
for item in src packaging docs scripts lan_start.sh local_start.sh lan_start.fish local_start.fish package.json README.md CLAUDE.md LICENSE; do
  [ -e "$SOURCE_DIR/$item" ] || continue
  rm -rf "$INSTALL_DIR/$item"
  cp -R "$SOURCE_DIR/$item" "$INSTALL_DIR/$item"
done
if [ -f "$SOURCE_DIR/test/smoke.mjs" ]; then
  mkdir -p "$INSTALL_DIR/test"
  cp "$SOURCE_DIR/test/smoke.mjs" "$INSTALL_DIR/test/smoke.mjs"
fi
say "installed code in $INSTALL_DIR"

# ------------------------------------------------------------------- opencode

if [ "$SYNC" = "1" ]; then
  set --
  if [ "$DEFAULT" = "1" ]; then set -- "$@" --default; fi
  if [ -n "$BASE_URL" ]; then set -- "$@" --base-url "$BASE_URL"; fi
  node "$INSTALL_DIR/src/sync.mjs" "$@"
else
  say "skipped opencode.json (--no-sync)"
fi

# ------------------------------------------------------------------- nul plugin

if [ "$NUL_PLUGIN" = "1" ]; then
  mkdir -p "$PLUGIN_DIR"
  cp "$INSTALL_DIR/packaging/opencode-nul-sanitizer.ts" "$PLUGIN_DIR/venice-web-nul-sanitizer.ts"
  say "installed $PLUGIN_DIR/venice-web-nul-sanitizer.ts"
  for existing in "$PLUGIN_DIR"/*.ts; do
    [ -f "$existing" ] || continue
    case "$existing" in *venice-web-nul-sanitizer.ts) continue ;; esac
    grep -q 'u0000' "$existing" 2>/dev/null && say "note: $existing also scrubs NUL bytes (harmless overlap)"
  done
fi

# ------------------------------------------------------------------- service

if [ "$SERVICE" = "1" ]; then
  if [ "$(uname -s)" = "Darwin" ] && have launchctl; then
    mkdir -p "$HOME/Library/LaunchAgents"
    sed -e "s|__NODE__|$NODE_BIN|g" \
        -e "s|__PROXY__|$INSTALL_DIR/src/proxy.mjs|g" \
        -e "s|__LOG__|$CONFIG_DIR/proxy.log|g" \
        "$INSTALL_DIR/packaging/$LABEL.plist" > "$PLIST"
    stop_service
    start_service || die "could not start the launchd service ($LABEL); start it manually: launchctl load -w $PLIST"
    say "background service installed ($LABEL)"
  elif have systemctl; then
    mkdir -p "$(dirname "$UNIT")"
    sed -e "s|__NODE__|$NODE_BIN|g" \
        -e "s|__PROXY__|$INSTALL_DIR/src/proxy.mjs|g" \
        -e "s|__LOG__|$CONFIG_DIR/proxy.log|g" \
        "$INSTALL_DIR/packaging/ai.opencode.venice-web.service" > "$UNIT"
    systemctl --user daemon-reload
    start_service || say "start it with: systemctl --user start $LABEL"
    say "background service installed ($LABEL)"
  else
    say "no launchd/systemd found; run it manually: node $INSTALL_DIR/src/proxy.mjs"
  fi
else
  say "skipped background service (--no-service)"
fi

# ------------------------------------------------------------------- sign in

if [ "$DO_LOGIN" = "1" ]; then
  say ""
  say "signing in - a browser window opens; sign in to venice.ai and close it"
  if node "$INSTALL_DIR/src/login.mjs" --no-sync; then
    :
  elif [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    say "no display here, so the sign-in could not open a browser."
    say "run it from a desktop session, or pass the cookie yourself:"
    say "  node $INSTALL_DIR/src/login.mjs --cookie "__client=..." --ua "...""
  else
    die "sign-in failed: sign in to venice.ai in the browser window, or pass --cookie/--ua"
  fi
elif [ ! -f "$CONFIG_DIR/session.json" ]; then
  # Not signed in yet. Never leave the user guessing - print the exact steps.
  say ""
  say "NOT SIGNED IN YET - the proxy cannot reach Venice without a session."
  say "do the sign-in now, then verify:   (it takes one browser window)"
  say ""
  say "  1) node $INSTALL_DIR/src/login.mjs"
  say "     (opens venice.ai; sign in, then close the window)"
  say ""
  say "  2) node $INSTALL_DIR/src/doctor.mjs"
  say ""
  if [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    say "no display in this shell, so step 1 needs a desktop session or a cookie:"
    say "  node $INSTALL_DIR/src/login.mjs --cookie "__client=..." --ua "...""
    say ""
  fi
  say "or re-run this installer with --login to do the sign-in right away:"
  say "  ./install.sh --login"
else
  say ""
  say "already signed in ($CONFIG_DIR/session.json) - skipping the sign-in"
  say "to sign in again:  node $INSTALL_DIR/src/login.mjs"
fi

say ""
say "finished. verify with:  node $INSTALL_DIR/src/doctor.mjs"
if [ -f "$CONFIG_DIR/session.json" ]; then
  say "then restart OpenCode and choose a model such as venice-web/deepseek-v4-1-flash-1214"
else
  say "after the sign-in, restart OpenCode and choose a model such as venice-web/deepseek-v4-1-flash-1214"
fi
