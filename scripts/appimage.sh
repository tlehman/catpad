#!/usr/bin/env bash
# Wraps the Linux build Electrobun made (build/stable-linux-x64) into one file
# that runs on any current distribution: artifacts/catpad-x86_64.AppImage.
# Chromium comes inside the app (electrobun.config.ts: linux.bundleCEF), and so
# does the kit: Lean, Mathlib and the diagram tools, as the one archive
# scripts/kit.ts builds (kits/catpad-kit-linux-x64.tar.zst, or CATPAD_KIT_ARCHIVE).
# So the AppImage needs nothing from the system but the usual desktop
# libraries, and nothing from the network.
# Run by the release workflow after `electrobun build --env=stable`.
set -euo pipefail
cd "$(dirname "$0")/.."

build=$(ls -d build/stable-linux-* 2>/dev/null | head -1)
[ -n "$build" ] || { echo "appimage: no Linux build in build/" >&2; exit 1; }

# The app is the directory around Electrobun's launcher.
launcher=$(find "$build" -type f -name launcher -perm -u+x | head -1)
[ -n "$launcher" ] || { echo "appimage: no launcher in $build" >&2; find "$build" -maxdepth 4 >&2; exit 1; }
app=$(dirname "$(dirname "$launcher")")
rel=${launcher#"$app"/}
echo "appimage: app $app, launcher $rel"

dir=$(mktemp -d)/catpad.AppDir
mkdir -p "$dir/usr/lib" "$dir/usr/share/icons/hicolor/512x512/apps" "$dir/usr/share/applications"
cp -a "$app" "$dir/usr/lib/catpad"
cp assets/icon-512.png "$dir/catpad.png"
cp assets/icon-512.png "$dir/usr/share/icons/hicolor/512x512/apps/catpad.png"

cat > "$dir/catpad.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=catpad
GenericName=Category theory notepad
Comment=Notes, an agent, checked Lean 4 and drawn diagrams, kept in sync
Exec=catpad %F
Icon=catpad
Categories=Education;Math;
Terminal=false
StartupWMClass=catpad
EOF
cp "$dir/catpad.desktop" "$dir/usr/share/applications/"

# The version this AppImage carries, for AppRun to compare with what is installed.
bun -e 'console.log(require("./package.json").version)' > "$dir/version"

# The kit, and which kit it is. The archive is compressed already, so the
# AppImage stores it as it is.
kit="${CATPAD_KIT_ARCHIVE:-kits/catpad-kit-linux-x64.tar.zst}"
[ -f "$kit" ] || { echo "appimage: no kit at $kit. Build it first: bun scripts/kit.ts build" >&2; exit 1; }
want=$(bun scripts/kit.ts id)
have=$(bun -e 'console.log(require(process.argv[1]).id)' "$(realpath "$kit").json")
[ "$want" = "$have" ] || { echo "appimage: $kit is kit $have, and this catpad runs on kit $want" >&2; exit 1; }
mkdir -p "$dir/kit"
cp "$kit" "$dir/kit/catpad-kit.tar.zst"
echo "$want" > "$dir/kit/id"
echo "appimage: kit $want, $(du -h "$kit" | cut -f1)"

# On Linux, Electrobun's launcher is an installer: run, it unpacks the app into
# ~/.local/share/inc.functorial.catpad/stable/app, adds a desktop entry, and
# then starts the installed app itself, and waits for it. The app updates
# itself there. So AppRun hands over to that installer when nothing is
# installed, or when this AppImage is newer than what is (never older: an app
# that updated itself is left as it is), and otherwise starts the installed
# app. Either way the app starts once.
#
# `AppRun --install` (scripts/install.sh) returns as soon as the app is in
# place; the app the installer starts carries on by itself.
#
# The kit goes along: before the app starts, its archive is copied to where
# the app looks for it (kit.ts: DATA/kit/<id>.tar.zst), unless that kit is
# unpacked there already. It is one file and a few seconds; the app unpacks
# it on its first start and says how far along it is. An app that has updated
# itself past this AppImage is left alone: it knows which kit it runs on.
cat > "$dir/AppRun" <<'EOF'
#!/bin/sh
here="$(dirname "$(readlink -f "$0")")"
installer="$here/usr/lib/catpad/@REL@"
app="${XDG_DATA_HOME:-$HOME/.local/share}/inc.functorial.catpad/stable/app"
data="${CATPAD_DATA:-${XDG_DATA_HOME:-$HOME/.local/share}/catpad}"
mine=$(cat "$here/version")
installed() { sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' "$app/Resources/version.json" 2>/dev/null; }
kit() {
  id=$(cat "$here/kit/id" 2>/dev/null) || return 0
  [ -f "$here/kit/catpad-kit.tar.zst" ] || return 0
  [ -e "$data/kit/$id/.complete" ] && return 0
  [ -f "$data/kit/$id.tar.zst" ] && return 0
  echo "catpad: copying Lean, Mathlib and the diagram tools to $data/kit"
  mkdir -p "$data/kit" || return 0
  if cp "$here/kit/catpad-kit.tar.zst" "$data/kit/$id.tar.zst.part"; then mv "$data/kit/$id.tar.zst.part" "$data/kit/$id.tar.zst"
  else rm -f "$data/kit/$id.tar.zst.part"; echo "catpad: could not copy them (is the disk full?). catpad will try to download them instead." >&2; fi
}
have=$(installed)
newest=$(printf '%s\n%s\n' "$mine" "${have:-0}" | sort -V | tail -1)
if [ "$newest" = "$mine" ]; then kit; fi
if [ ! -x "$app/bin/launcher" ] || [ "$newest" = "$mine" -a "$have" != "$mine" ]; then
  echo "catpad: installing $mine in $app"
  if [ "${1:-}" = --install ]; then
    log="${TMPDIR:-/tmp}/catpad-install.log"
    nohup setsid "$installer" >"$log" 2>&1 </dev/null &
    for i in $(seq 1 300); do
      if [ -x "$app/bin/launcher" ] && [ "$(installed)" = "$mine" ]; then exit 0; fi
      sleep 1
    done
    echo "catpad: the installer did not finish. What it said is in $log" >&2
    exit 1
  fi
  exec "$installer" "$@"
fi
[ "${1:-}" = --install ] && exit 0
exec "$app/bin/launcher" "$@"
EOF
sed -i "s|@REL@|$rel|" "$dir/AppRun"
chmod +x "$dir/AppRun"

tool="${RUNNER_TEMP:-/tmp}/appimagetool"
if [ ! -x "$tool" ]; then
  curl -fsSL -o "$tool" https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
  chmod +x "$tool"
fi
mkdir -p artifacts
APPIMAGE_EXTRACT_AND_RUN=1 ARCH=x86_64 "$tool" --no-appstream "$dir" artifacts/catpad-x86_64.AppImage
ls -l artifacts/catpad-x86_64.AppImage
