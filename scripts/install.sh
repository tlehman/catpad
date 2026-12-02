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
    app="${XDG_DATA_HOME:-$HOME/.local/share}/inc.functorial.catpad/stable/app"
    bin="$HOME/.local/bin"
    # The download is large and /tmp is often memory, so it goes on the disk.
    rm -rf "$tmp"
    cache="${XDG_CACHE_HOME:-$HOME/.cache}"
    mkdir -p "$cache"
    tmp=$(mktemp -d "$cache/catpad-install.XXXXXX")
    say "downloading the newest release (about 900 MB: Lean, Mathlib, the diagram tools and Chromium come with it)"
    curl -fL --progress-bar -o "$tmp/catpad.AppImage" "$base/catpad-x86_64.AppImage"
    chmod +x "$tmp/catpad.AppImage"
    # Unpacked here rather than mounted, so it needs no FUSE. Its AppRun installs
    # the app where it updates itself, with an entry in the applications menu,
    # and puts Lean and Mathlib where the app unpacks them on its first start.
    (cd "$tmp" && ./catpad.AppImage --appimage-extract >/dev/null && ./squashfs-root/AppRun --install)
    mkdir -p "$bin"
    ln -sf "$app/bin/launcher" "$bin/catpad"
    say "installed in $app"
    case ":$PATH:" in *":$bin:"*) ;; *) say "add $bin to your PATH to start it as \`catpad\`" ;; esac
    say "start it from your applications menu, or run: catpad"
    ;;
  *)
    say "there is no build for $(uname -s) $(uname -m). Run it from source: see the README."
    exit 1
    ;;
esac
