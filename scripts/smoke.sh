#!/usr/bin/env bash
# Starts the packaged app the way a user would get it, and checks that the
# catpad inside answers: the server is up, it is this version, and it serves
# the page. Run by the release workflow after packaging, so a release that
# does not start is never published.
#
#   scripts/smoke.sh linux   the AppImage, under a virtual display
#   scripts/smoke.sh macos   the built app bundle
#   scripts/smoke.sh windows the installer in the Setup zip (in Git Bash)
#
# Lean is not set up for this (CATPAD_AUTO_SETUP=0): what is checked is the app.
set -euo pipefail
cd "$(dirname "$0")/.."
os="$1"
port=8799
version=$(bun -e 'console.log(require("./package.json").version)')
data=$(mktemp -d)
log=$(mktemp)
export PORT=$port CATPAD_DATA="$data" CATPAD_UPDATE_CHECK=0 CATPAD_AUTO_SETUP=0 CATPAD_AGENT=none

listening() { { if command -v ss >/dev/null; then ss -ltnp; elif command -v lsof >/dev/null; then lsof -nP -iTCP -sTCP:LISTEN; else netstat -ano | grep LISTEN; fi; } 2>/dev/null | head -30 || true; }
echo "--- listening before"; listening

# Its own process group, so the app and everything it starts stop together, and nothing else.
[ "$os" = windows ] || set -m
case "$os" in
  linux)
    # A display of its own that outlives the AppImage: on a first start the
    # AppImage hands over to Electrobun's installer, which starts the app
    # detached and exits (xvfb-run would take the display away with it).
    Xvfb :99 -screen 0 1600x1000x24 >/dev/null 2>&1 &
    xvfb=$!
    export DISPLAY=:99
    sleep 2
    # FUSE is not there on CI, so the AppImage unpacks itself and runs.
    APPIMAGE_EXTRACT_AND_RUN=1 artifacts/catpad-x86_64.AppImage >"$log" 2>&1 &
    ;;
  macos)
    app=$(ls -d build/stable-macos-*/*.app | head -1)
    "$app/Contents/MacOS/launcher" >"$log" 2>&1 &
    ;;
  windows)
    # What a user downloads: the zip with Electrobun's installer in it. The
    # installer puts the app in %LOCALAPPDATA% and starts it.
    zip=$(ls artifacts/*Setup.zip | head -1)
    setup_dir=$(mktemp -d)
    # As scripts/install.ps1 and Explorer unpack it (the zip's paths use backslashes, which unzip complains of).
    powershell -NoProfile -Command "Expand-Archive -Path '$(cygpath -w "$zip")' -DestinationPath '$(cygpath -w "$setup_dir")'"
    find "$setup_dir" -maxdepth 3
    installer=$(find "$setup_dir" -iname "*Setup.exe" | head -1)
    [ -n "$installer" ] || { echo "smoke: no installer in $zip" >&2; find "$setup_dir" >&2; exit 1; }
    "$installer" >"$log" 2>&1 &
    # The installer ends on a window that waits for a click. Once it has
    # installed, it is closed, and catpad is started as its Start menu
    # shortcut starts it.
    for i in $(seq 1 120); do grep -q "Installation completed successfully" "$log" && break; sleep 1; done
    taskkill //F //IM "$(basename "$installer")" >/dev/null 2>&1 || true
    installed="$LOCALAPPDATA/inc.functorial.catpad/stable/app/bin/launcher.exe"
    [ -f "$installed" ] || { echo "smoke: the installer put no launcher at $installed" >&2; cat "$log" >&2; exit 1; }
    "$installed" >>"$log" 2>&1 &
    ;;
  *) echo "smoke: linux, macos or windows" >&2; exit 2 ;;
esac
pid=$!

# The launcher may hand over and exit (on Linux it installs the app first), so
# what is waited for is the server, not the process that was started.
ok=""
for i in $(seq 1 150); do
  if s=$(curl -fsS "http://127.0.0.1:$port/api/status" 2>/dev/null); then ok="$s"; break; fi
  sleep 1
done

page=$(curl -fsS "http://127.0.0.1:$port/" 2>/dev/null | grep -c "<title>catpad</title>" || true)

echo "--- the app's output"
tail -150 "$log"
echo "--- starts of the app's code"; cat "$data/starts.log" 2>/dev/null || echo "(none)"
echo "--- listening after"; listening
echo "--- running"
{ ps -eo pid,ppid,args 2>/dev/null || tasklist; } | grep -iE "catpad|launcher|bun" | grep -v grep | cut -c1-200 || true
if [ "$os" = linux ]; then
  echo "--- installed"
  ls -la "$HOME/.local/share/inc.functorial.catpad/stable/app" "$HOME/.local/share/inc.functorial.catpad/stable/app/bin" 2>&1 | head -30
  cat "$HOME/.local/share/applications/catpad.desktop" 2>/dev/null || true
fi
echo "---"
if [ "$os" = windows ]; then
  # Windows programs are not in Git Bash's process groups: end the launcher's tree, and its bun.
  taskkill //F //T //PID "$(cat /proc/$pid/winpid 2>/dev/null || echo 0)" >/dev/null 2>&1 || true
  taskkill //F //IM launcher.exe >/dev/null 2>&1 || true
  taskkill //F //IM bun.exe >/dev/null 2>&1 || true
else
  kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  # The app the installer started may be in a group of its own.
  pkill -f "inc.functorial.catpad/stable/app/bin" 2>/dev/null || true
  [ -n "${xvfb:-}" ] && kill "$xvfb" 2>/dev/null || true
fi
if [ -z "$ok" ]; then echo "smoke: the app did not answer on port $port" >&2; exit 1; fi
echo "smoke: /api/status → $ok"
echo "$ok" | grep -q "\"version\":\"$version\"" || { echo "smoke: expected version $version" >&2; exit 1; }
[ "$page" = 1 ] || { echo "smoke: the page did not load" >&2; exit 1; }
echo "smoke: catpad $version starts and serves its page ($os)"
