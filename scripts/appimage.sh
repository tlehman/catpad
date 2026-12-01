#!/usr/bin/env bash
# Wraps the Linux build Electrobun made (build/stable-linux-x64) into one file
# that runs on any current distribution: artifacts/catpad-x86_64.AppImage.
# Chromium comes inside the app (electrobun.config.ts: linux.bundleCEF), so
# the AppImage needs nothing from the system but the usual desktop libraries.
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

cat > "$dir/AppRun" <<EOF
#!/bin/sh
# The AppImage is mounted read-only; Electrobun's launcher unpacks and updates
# the app in the user's data directory, so nothing is written here.
here="\$(dirname "\$(readlink -f "\$0")")"
exec "\$here/usr/lib/catpad/$rel" "\$@"
EOF
chmod +x "$dir/AppRun"

tool="${RUNNER_TEMP:-/tmp}/appimagetool"
if [ ! -x "$tool" ]; then
  curl -fsSL -o "$tool" https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
  chmod +x "$tool"
fi
mkdir -p artifacts
APPIMAGE_EXTRACT_AND_RUN=1 ARCH=x86_64 "$tool" --no-appstream "$dir" artifacts/catpad-x86_64.AppImage
ls -l artifacts/catpad-x86_64.AppImage
