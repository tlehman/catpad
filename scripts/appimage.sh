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

# The version this AppImage carries, for AppRun to compare with what is installed.
bun -e 'console.log(require("./package.json").version)' > "$dir/version"

# On Linux, Electrobun's launcher is an installer: run, it unpacks the app into
# ~/.local/share/inc.functorial.catpad/stable/app, adds a desktop entry, and
# exits. The app updates itself there. So AppRun installs when nothing is
# installed, or when this AppImage is newer than what is (never older: an app
# that updated itself is left as it is), and then starts the installed app.
# `AppRun --install` installs and stops there (scripts/install.sh uses it).
cat > "$dir/AppRun" <<EOF
#!/bin/sh
here="\$(dirname "\$(readlink -f "\$0")")"
app="\${XDG_DATA_HOME:-\$HOME/.local/share}/inc.functorial.catpad/stable/app"
mine=\$(cat "\$here/version")
have=\$(sed -n 's/.*"version" *: *"\\([^"]*\\)".*/\\1/p' "\$app/Resources/version.json" 2>/dev/null)
newest=\$(printf '%s\\n%s\\n' "\$mine" "\${have:-0}" | sort -V | tail -1)
if [ ! -x "\$app/bin/launcher" ] || [ "\$newest" = "\$mine" -a "\$have" != "\$mine" ]; then
  echo "catpad: installing \$mine in \$app"
  "\$here/usr/lib/catpad/$rel" || exit 1
fi
[ "\${1:-}" = --install ] && exit 0
exec "\$app/bin/launcher" "\$@"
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
