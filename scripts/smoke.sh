#!/usr/bin/env bash
# Starts the packaged app the way a user would get it, and checks that the
# catpad inside answers: the server is up, it is this version, and it serves
# the page. Run by the release workflow after packaging, so a release that
# does not start is never published.
#
#   scripts/smoke.sh linux   the AppImage, under a virtual display
#   scripts/smoke.sh macos   the built app bundle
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

# Its own process group, so the app and everything it starts stop together, and nothing else.
set -m
case "$os" in
  linux)
    # FUSE is not there on CI, so the AppImage unpacks itself and runs.
    APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a artifacts/catpad-x86_64.AppImage >"$log" 2>&1 &
    ;;
  macos)
    app=$(ls -d build/stable-macos-*/*.app | head -1)
    "$app/Contents/MacOS/launcher" >"$log" 2>&1 &
    ;;
  *) echo "smoke: linux or macos" >&2; exit 2 ;;
esac
pid=$!

ok=""
for i in $(seq 1 120); do
  if s=$(curl -fsS "http://127.0.0.1:$port/api/status" 2>/dev/null); then ok="$s"; break; fi
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep 1
done

page=$(curl -fsS "http://127.0.0.1:$port/" 2>/dev/null | grep -c "<title>catpad</title>" || true)
kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true

echo "--- the app's output"
tail -40 "$log"
echo "---"
if [ -z "$ok" ]; then echo "smoke: the app did not answer on port $port" >&2; exit 1; fi
echo "smoke: /api/status → $ok"
echo "$ok" | grep -q "\"version\":\"$version\"" || { echo "smoke: expected version $version" >&2; exit 1; }
[ "$page" = 1 ] || { echo "smoke: the page did not load" >&2; exit 1; }
echo "smoke: catpad $version starts and serves its page ($os)"
