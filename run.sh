#!/usr/bin/env bash
# Starts catpad on http://127.0.0.1:8792/ (PORT to change it).
# Needs: bun, tectonic, pdftocairo (poppler), elan/lake, bubblewrap on Linux,
# and a Lake project with built Mathlib (CATPAD_LEAN_DIR, default ./lean).
# CATPAD_DRY_RUN=1 runs every check, prints what it would exec, and exits.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$PWD"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

case "$(uname -s)" in
  Darwin) OS=macos ;;
  Linux) OS=linux ;;
  *) OS=other ;;
esac

hint() { # hint <tool>: how to install it on this OS
  case "$OS:$1" in
    macos:bun) echo "brew install oven-sh/bun/bun   (or: brew install bun)" ;;
    macos:tectonic) echo "brew install tectonic" ;;
    macos:pdftocairo) echo "brew install poppler" ;;
    macos:lake) echo "brew install elan-init   (then: elan default leanprover/lean4:v4.35.0)" ;;
    linux:bun) echo "curl -fsSL https://bun.sh/install | bash" ;;
    linux:tectonic) echo "curl --proto '=https' --tlsv1.2 -fsSL https://drop-sh.fullyjustified.net | sh   (or your distro's tectonic package)" ;;
    linux:pdftocairo) echo "sudo apt install poppler-utils" ;;
    linux:lake) echo "curl https://elan.lean-lang.org/elan-init.sh -sSf | sh" ;;
    linux:bwrap) echo "sudo apt install bubblewrap   (or run with CATPAD_SANDBOX=0, not recommended)" ;;
    *) echo "see the Install section of README.md" ;;
  esac
}

missing=0
need() { # need <command>
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "missing: $1" >&2
    echo "  install: $(hint "$1")" >&2
    missing=1
  fi
}
for t in bun tectonic pdftocairo lake; do need "$t"; done
if [ "$OS" = linux ] && [ "${CATPAD_SANDBOX:-1}" != "0" ]; then need bwrap; fi
if [ "$OS" = macos ] && [ "${CATPAD_SANDBOX:-1}" != "0" ] && [ ! -x /usr/bin/sandbox-exec ]; then
  echo "missing: /usr/bin/sandbox-exec (set CATPAD_SANDBOX=0 to run Lean unsandboxed)" >&2
  missing=1
fi
if [ "$missing" = 1 ]; then
  echo "Or use the Nix dev shell: nix develop" >&2
  exit 1
fi

export CATPAD_LEAN_DIR="${CATPAD_LEAN_DIR:-$ROOT/lean}"
if [ ! -f "$CATPAD_LEAN_DIR/lakefile.toml" ] && [ ! -f "$CATPAD_LEAN_DIR/lakefile.lean" ]; then
  echo "CATPAD_LEAN_DIR=$CATPAD_LEAN_DIR has no lakefile." >&2
  exit 1
fi

if [ ! -d "$CATPAD_LEAN_DIR/.lake/packages/mathlib" ]; then
  echo "catpad: Mathlib is not set up in $CATPAD_LEAN_DIR" >&2
  echo "catpad: running 'lake update' there. This fetches Mathlib and then downloads its" >&2
  echo "catpad: prebuilt cache (several GB). It happens once." >&2
  echo "catpad: To reuse a Mathlib project you already built (same Lean version), set" >&2
  echo "catpad: CATPAD_LEAN_DIR to it and skip this." >&2
  if [ "${CATPAD_DRY_RUN:-0}" = 1 ]; then
    echo "catpad: dry run, would run: (cd $CATPAD_LEAN_DIR && lake update)"
  else
    (cd "$CATPAD_LEAN_DIR" && lake update)
  fi
fi

if [ "${CATPAD_DRY_RUN:-0}" = 1 ]; then
  echo "catpad: dry run, checks passed. Would exec: bun server.ts (CATPAD_LEAN_DIR=$CATPAD_LEAN_DIR)"
  exit 0
fi
echo "catpad: visit http://127.0.0.1:${PORT:-8792}/"
# The server exits with 75 when it has updated itself (update.ts) and wants
# to be started again on the new code. Anything else ends catpad.
export CATPAD_SUPERVISED=1
while :; do
  status=0
  bun server.ts || status=$?
  if [ "$status" != 75 ]; then exit "$status"; fi
  echo "catpad: updated, starting again"
done
