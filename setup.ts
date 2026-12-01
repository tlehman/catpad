// What catpad needs on the machine, and getting it there. The app cannot
// carry these (Lean's toolchain and Mathlib are gigabytes, and tectonic and
// poppler are separate programs), so on its first start it looks, and the page
// offers to install what is missing (web/app.js, "Set up catpad").
//
//   lean        elan, Lean's installer, which puts `lake` and `lean` on PATH.
//               Installed into ~/.elan by elan's own script. The Lean project
//               and Mathlib then come on their own (server.ts, setupLean).
//   tectonic    the TeX engine that draws the diagrams. Homebrew where there is
//               one, else its own installer, into DATA/bin.
//   pdftocairo  poppler's PDF to SVG converter. Homebrew on macOS. On Linux it
//               is the distribution's package, which needs sudo, so the page
//               shows the command.
//
// What can be installed without sudo is installed by catpad when the user
// presses Install; nothing is installed without that.
import { spawn } from "bun";
import { existsSync, mkdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { DATA } from "./paths";

const BIN = join(DATA, "bin");

// DATA/bin and elan's bin go on PATH, so what catpad installs is found
// without a restart, and so is an elan installed before catpad was started.
export function extendPath() {
  const dirs = [BIN, join(homedir(), ".elan", "bin")];
  const now = (process.env.PATH ?? "").split(":");
  process.env.PATH = [...dirs.filter((d) => !now.includes(d)), ...now].join(":");
}
extendPath();

export interface Requirement {
  id: "lean" | "tectonic" | "pdftocairo" | "bwrap";
  name: string;
  why: string;
  ok: boolean;
  // How to get it: catpad runs `auto` itself; `manual` is a command for the user's terminal.
  auto?: string;
  manual?: string;
}

const has = (cmd: string) => !!Bun.which(cmd, { PATH: process.env.PATH });
const brew = () => Bun.which("brew", { PATH: `${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin` });

// The Linux package manager there is, for poppler's command.
function linuxInstall(pkg: { apt: string; dnf: string; pacman: string; zypper: string }): string {
  if (has("apt-get")) return `sudo apt-get install -y ${pkg.apt}`;
  if (has("dnf")) return `sudo dnf install -y ${pkg.dnf}`;
  if (has("pacman")) return `sudo pacman -S --needed ${pkg.pacman}`;
  if (has("zypper")) return `sudo zypper install -y ${pkg.zypper}`;
  return `install ${pkg.apt} with your distribution's package manager`;
}

export function requirements(): Requirement[] {
  const mac = process.platform === "darwin";
  const b = brew();
  return [
    {
      id: "lean", name: "Lean 4 (elan)", why: "checks the Lean in the pad",
      ok: has("lake") && has("elan"),
      auto: "curl -sSf https://elan.lean-lang.org/elan-init.sh | sh -s -- -y --default-toolchain none",
    },
    {
      id: "tectonic", name: "tectonic", why: "draws the diagrams (TeX)",
      ok: has("tectonic"),
      auto: mac && b ? `${b} install tectonic` : `mkdir -p '${BIN}' && cd '${BIN}' && curl --proto '=https' --tlsv1.2 -fsSL https://drop-sh.fullyjustified.net | sh`,
    },
    {
      id: "pdftocairo", name: "poppler (pdftocairo)", why: "turns the drawn diagrams into pictures",
      ok: has("pdftocairo"),
      ...(mac
        ? b ? { auto: `${b} install poppler` } : { manual: `/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" && brew install poppler` }
        : { manual: linuxInstall({ apt: "poppler-utils", dnf: "poppler-utils", pacman: "poppler", zypper: "poppler-tools" }) }),
    },
    // On Linux, Lean runs inside bubblewrap, so `#eval` in a pad cannot reach your files or the network (server.ts).
    ...(mac ? [] : [{
      id: "bwrap" as const, name: "bubblewrap", why: "keeps Lean's #eval away from your files and the network",
      ok: ["/usr/bin/bwrap", "/bin/bwrap"].some((p) => existsSync(p)),
      manual: linuxInstall({ apt: "bubblewrap", dnf: "bubblewrap", pacman: "bubblewrap", zypper: "bubblewrap" }),
    }]),
  ];
}

const running = new Set<string>();

// Installs one requirement with its `auto` command, line by line to `log`.
// Returns why it failed, or null.
export async function install(id: string, log: (line: string) => void): Promise<string | null> {
  const r = requirements().find((x) => x.id === id);
  if (!r) return "catpad does not know that tool.";
  if (r.ok) return null;
  if (!r.auto) return `catpad cannot install ${r.name} by itself. In a terminal: ${r.manual}`;
  if (running.has(id)) return `${r.name} is already being installed.`;
  running.add(id);
  try {
    mkdirSync(BIN, { recursive: true });
    log(`$ ${r.auto}`);
    const p = spawn(["/bin/sh", "-c", r.auto], { cwd: BIN, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, NONINTERACTIVE: "1", HOMEBREW_NO_AUTO_UPDATE: "1" } });
    const pump = async (s: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of s) {
        buf += dec.decode(chunk, { stream: true });
        const lines = buf.split(/\r|\n/);
        buf = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) log(l);
      }
      if (buf.trim()) log(buf);
    };
    await Promise.all([pump(p.stdout), pump(p.stderr)]);
    const code = await p.exited;
    extendPath();
    if (code !== 0) return `Installing ${r.name} failed (exit ${code}). The lines above say why.`;
    if (!requirements().find((x) => x.id === id)!.ok) return `The installer finished, and ${r.name} is still not found.`;
    return null;
  } catch (e: any) {
    return `Could not run the installer: ${e?.message ?? e}`;
  } finally {
    running.delete(id);
  }
}
