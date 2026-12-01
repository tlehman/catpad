#!/bin/sh
# Installs the newest catpad release, for macOS (Apple silicon) and Linux (x86-64):
#
#   curl -fsSL https://raw.githubusercontent.com/tlehman/catpad/main/scripts/install.sh | sh
#
# macOS   the app goes to /Applications (or ~/Applications), and opens.
# Linux   the AppImage is unpacked into ~/.local/share/catpad, so it needs no
#         FUSE; `catpad` goes on ~/.local/bin and into the applications menu.
#
# Run it again to reinstall. The installed app updates itself after that.
set -eu

repo=tlehman/catpad
base="https://github.com/$repo/releases/latest/download"
say() { printf 'catpad: %s\n' "$*"; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    say "downloading the newest release"
    curl -fL --progress-bar -o "$tmp/catpad.dmg" "$base/catpad-macos-arm64.dmg"
    mkdir "$tmp/mnt"
    hdiutil attach -nobrowse -readonly -quiet -mountpoint "$tmp/mnt" "$tmp/catpad.dmg"
    dest=/Applications
    [ -w "$dest" ] || { dest="$HOME/Applications"; mkdir -p "$dest"; }
    rm -rf "$dest/catpad.app"
    cp -R "$tmp/mnt/catpad.app" "$dest/"
    hdiutil detach -quiet "$tmp/mnt"
    say "installed in $dest/catpad.app"
    open "$dest/catpad.app"
    ;;
  Darwin-*)
    say "catpad is built for Apple silicon. On an Intel Mac, run it from source: see the README."
    exit 1
    ;;
  Linux-x86_64)
    # The app's launcher is built against glibc 2.36 (Debian 12, Ubuntu 23.04, Fedora 37 and newer).
    glibc=$(ldd --version 2>/dev/null | head -1 | grep -o '[0-9]*\.[0-9]*$' || echo 0.0)
    if [ "$(printf '%s\n2.36\n' "$glibc" | sort -V | head -1)" != 2.36 ]; then
      say "this system has glibc $glibc, and the app needs 2.36 or newer (Debian 12, Ubuntu 23.04, Fedora 37 and later)."
      say "On an older system, run catpad from source: see the README."
      exit 1
    fi
    home="${XDG_DATA_HOME:-$HOME/.local/share}"
    dir="$home/catpad"
    bin="$HOME/.local/bin"
    say "downloading the newest release (about 230 MB: Chromium comes with it)"
    curl -fL --progress-bar -o "$tmp/catpad.AppImage" "$base/catpad-x86_64.AppImage"
    chmod +x "$tmp/catpad.AppImage"
    # Unpacked once, so it runs without FUSE and starts faster than the AppImage would.
    (cd "$tmp" && ./catpad.AppImage --appimage-extract >/dev/null)
    rm -rf "$dir"
    mkdir -p "$(dirname "$dir")" "$bin" "$home/applications" "$home/icons/hicolor/512x512/apps"
    mv "$tmp/squashfs-root" "$dir"
    ln -sf "$dir/AppRun" "$bin/catpad"
    cp "$dir/catpad.png" "$home/icons/hicolor/512x512/apps/catpad.png"
    sed "s|^Exec=.*|Exec=$dir/AppRun %F|" "$dir/catpad.desktop" > "$home/applications/catpad.desktop"
    command -v update-desktop-database >/dev/null && update-desktop-database "$home/applications" 2>/dev/null || true
    say "installed in $dir"
    case ":$PATH:" in *":$bin:"*) ;; *) say "add $bin to your PATH to start it as \`catpad\`" ;; esac
    say "start it from your applications menu, or run: $bin/catpad"
    ;;
  *)
    say "there is no build for $(uname -s) $(uname -m). Run it from source: see the README."
    exit 1
    ;;
esac
