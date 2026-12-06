// What catpad needs on the machine. It needs two things that are not catpad:
// Lean with Mathlib, which checks the Lean, and tectonic with poppler's
// pdftocairo, which draw the diagrams. run.sh checks for them before it
// starts the server, and says how to install what is missing; `nix develop`
// has them all. The page lists them too, with the command for each.
//
// Where each thing is taken from:
//
//   Lean   CATPAD_LEAN_DIR, when it is set: a Lake project with Mathlib
//          built, run by the `lake` on PATH. Otherwise the Lake project in
//          ./lean, as run.sh sets it up.
//   draw   `tectonic` and `pdftocairo` on PATH.
//
//   bwrap  Linux only, and only recommended: bubblewrap keeps Lean's #eval
//          away from your files. catpad works without it.
import { existsSync } from "fs";
import { join } from "path";
import { ROOT } from "./paths";

export interface Requirement {
  id: "lean" | "draw" | "bwrap";
  name: string;
  why: string;
  ok: boolean;
  // Not having it is fine: catpad works, with less.
  optional?: boolean;
  // The command that installs it, for the user's terminal.
  manual?: string;
}

const has = (cmd: string) => Bun.which(cmd, { PATH: process.env.PATH });
const mac = process.platform === "darwin";

// The Lake project Lean runs in. Whether Mathlib is there, server.ts finds out.
export function leanSource(): { project: string } | null {
  if (process.env.CATPAD_LEAN_DIR) return { project: process.env.CATPAD_LEAN_DIR };
  return has("lake") ? { project: join(ROOT, "lean") } : null;
}
const mathlibThere = (dir: string) => existsSync(join(dir, ".lake", "packages", "mathlib"));

// The programs that draw a diagram.
export interface DrawTools {
  tectonic: string;
  pdftocairo: string;
}
export function drawTools(): DrawTools | null {
  const tectonic = has("tectonic"), pdftocairo = has("pdftocairo");
  return tectonic && pdftocairo ? { tectonic, pdftocairo } : null;
}

function linuxInstall(pkg: string): string {
  if (has("apt-get")) return `sudo apt-get install -y ${pkg}`;
  if (has("dnf")) return `sudo dnf install -y ${pkg}`;
  if (has("pacman")) return `sudo pacman -S --needed ${pkg}`;
  if (has("zypper")) return `sudo zypper install -y ${pkg}`;
  return `install ${pkg} with your distribution's package manager`;
}

export function requirements(): Requirement[] {
  const src = leanSource();
  const leanCmd = !src
    ? mac ? "brew install elan-init" : "curl https://elan.lean-lang.org/elan-init.sh -sSf | sh"
    : `cd ${src.project} && lake update`;
  const drawCmd = mac
    ? "brew install tectonic poppler"
    : `${linuxInstall("poppler-utils")}; and tectonic from https://tectonic-typesetting.github.io/`;
  return [
    {
      id: "lean", name: "Lean and Mathlib", why: "check the Lean in the pad. ./run.sh fetches Mathlib once lake is there",
      ok: !!src && mathlibThere(src.project), manual: leanCmd,
    },
    {
      id: "draw", name: "tectonic and poppler", why: "draw the diagrams",
      ok: !!drawTools(), manual: drawCmd,
    },
    ...(process.platform === "linux" ? [{
      id: "bwrap" as const, name: "bubblewrap", why: "recommended: keeps Lean's #eval away from your files and the network",
      ok: ["/usr/bin/bwrap", "/bin/bwrap"].some((p) => existsSync(p)),
      optional: true, manual: linuxInstall("bubblewrap"),
    }] : []),
  ];
}
