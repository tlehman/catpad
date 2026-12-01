// What catpad needs on the machine, and getting it there. The app cannot
// carry these (Lean's toolchain and Mathlib are gigabytes), so on its first
// start it looks, and fetches what is missing into its own folders. Nothing
// here needs sudo, Homebrew, a terminal or a compiler, so it works the same
// on macOS, Linux and Windows.
//
//   lean   elan, Lean's installer, from its GitHub release, run with -y. It
//          puts `lake` and `lean` in ~/.elan/bin (elan's usual place, so a Lean
//          that is already there is used as it is). The Lean project and
//          Mathlib then come on their own (server.ts, setupLean).
//   draw   tectonic (TeX, which draws the diagrams) and poppler's pdftocairo
//          (which turns them into SVG), from conda-forge, by micromamba: one
//          static binary that installs prebuilt packages for every platform
//          into DATA/tools. Its bin directory goes at the end of PATH, so it
//          never hides a program the system already has.
//   bwrap  Linux only, and only recommended: bubblewrap keeps Lean's #eval
//          away from your files. It needs sudo, so the page shows the command,
//          and catpad works without it.
//
// The app installs what is missing by itself on its first start (server.ts,
// autoSetup); run from source, the page offers an Install button.
import { spawn } from "bun";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { delimiter, join } from "path";
import { DATA } from "./paths";

const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const EXE = WIN ? ".exe" : "";
const BIN = join(DATA, "bin"); // what older catpads put there (tectonic)
const TOOLS = join(DATA, "tools"); // the conda-forge prefix
const MAMBA = join(DATA, "micromamba", `micromamba${EXE}`);
const TOOLS_BIN = WIN ? join(TOOLS, "Library", "bin") : join(TOOLS, "bin");
const ELAN_BIN = join(process.env.ELAN_HOME || join(homedir(), ".elan"), "bin");

// elan's bin goes first (an elan installed while catpad runs is found
// without a restart), DATA/tools last (see above).
export function extendPath() {
  const now = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const first = [ELAN_BIN, BIN].filter((d) => !now.includes(d));
  const last = now.includes(TOOLS_BIN) ? [] : [TOOLS_BIN];
  process.env.PATH = [...first, ...now, ...last].join(delimiter);
}
extendPath();

export interface Requirement {
  id: "lean" | "draw" | "bwrap";
  name: string;
  why: string;
  ok: boolean;
  // Not having it is fine: catpad works, with less.
  optional?: boolean;
  // catpad can install it by itself; otherwise `manual` is a command for the user's terminal.
  auto?: boolean;
  manual?: string;
}

const has = (cmd: string) => !!Bun.which(cmd, { PATH: process.env.PATH });

function linuxInstall(pkg: string): string {
  if (has("apt-get")) return `sudo apt-get install -y ${pkg}`;
  if (has("dnf")) return `sudo dnf install -y ${pkg}`;
  if (has("pacman")) return `sudo pacman -S --needed ${pkg}`;
  if (has("zypper")) return `sudo zypper install -y ${pkg}`;
  return `install ${pkg} with your distribution's package manager`;
}

export function requirements(): Requirement[] {
  const linux = process.platform === "linux";
  return [
    { id: "lean", name: "Lean 4", why: "checks the Lean in the pad", ok: has("lake") && has("elan"), auto: true },
    { id: "draw", name: "Diagram tools (tectonic, poppler)", why: "draw the diagrams", ok: has("tectonic") && has("pdftocairo"), auto: true },
    ...(linux ? [{
      id: "bwrap" as const, name: "bubblewrap", why: "recommended: keeps Lean's #eval away from your files and the network",
      ok: ["/usr/bin/bwrap", "/bin/bwrap"].some((p) => existsSync(p)),
      optional: true, manual: linuxInstall("bubblewrap"),
    }] : []),
  ];
}

// What can be installed and is missing, in the order to install it.
export const missing = () => requirements().filter((r) => !r.ok && r.auto && !r.optional).map((r) => r.id);

// ---------- installing ----------

type Log = (line: string) => void;

// Runs a program, its output line by line to `log`. Returns its exit code.
async function run(cmd: string[], log: Log, opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): Promise<number> {
  log(`$ ${cmd.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`);
  const p = spawn(cmd, { cwd: opts.cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, ...opts.env } });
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
  return p.exited;
}

// Downloads `url` to `file`, saying how far along it is every 10%.
async function download(url: string, file: string, log: Log) {
  log(`downloading ${url}`);
  const r = await fetch(url, { redirect: "follow" });
  if (!r.ok || !r.body) throw new Error(`could not download ${url} (HTTP ${r.status})`);
  const total = Number(r.headers.get("content-length") ?? 0);
  const parts: Uint8Array[] = [];
  let got = 0, said = 0;
  for await (const chunk of r.body) {
    parts.push(chunk);
    got += chunk.length;
    if (total && got / total >= said + 0.1) { said = Math.floor((got / total) * 10) / 10; log(`  ${Math.round(said * 100)}% of ${(total / 1e6).toFixed(0)} MB`); }
  }
  writeFileSync(file, Buffer.concat(parts));
}

const arm = process.arch === "arm64";

async function installLean(log: Log): Promise<void> {
  const target = WIN ? "x86_64-pc-windows-msvc"
    : MAC ? (arm ? "aarch64-apple-darwin" : "x86_64-apple-darwin")
    : arm ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
  const archive = `elan-${target}.${WIN ? "zip" : "tar.gz"}`;
  const tmp = mkdtempSync(join(tmpdir(), "catpad-elan-"));
  try {
    await download(`https://github.com/leanprover/elan/releases/latest/download/${archive}`, join(tmp, archive), log);
    // tar reads .tar.gz everywhere. Windows' own tar (bsdtar, there since Windows 10)
    // reads .zip too; a GNU tar earlier on PATH (Git's) does not, so it is named in full.
    const tar = WIN ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    if ((await run([tar, "-xf", archive], log, { cwd: tmp })) !== 0) throw new Error(`could not unpack ${archive}`);
    const init = join(tmp, `elan-init${EXE}`);
    if (!WIN) chmodSync(init, 0o755);
    // No default toolchain: the Lean project's lean-toolchain picks one, and elan fetches it on first use.
    const code = await run([init, "-y", "--default-toolchain", "none"], log);
    if (code !== 0) throw new Error(`elan's installer failed (exit ${code})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function installDraw(log: Log): Promise<void> {
  if (!existsSync(MAMBA)) {
    const platform = WIN ? "win-64" : MAC ? (arm ? "osx-arm64" : "osx-64") : arm ? "linux-aarch64" : "linux-64";
    mkdirSync(join(DATA, "micromamba"), { recursive: true });
    const part = MAMBA + ".part";
    await download(`https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-${platform}${WIN ? ".exe" : ""}`, part, log);
    if (!WIN) chmodSync(part, 0o755);
    await Bun.write(MAMBA, Bun.file(part));
    if (!WIN) chmodSync(MAMBA, 0o755);
    rmSync(part, { force: true });
  }
  // A half-made prefix from an install that was stopped is made again.
  rmSync(TOOLS, { recursive: true, force: true });
  const code = await run(
    [MAMBA, "create", "--yes", "--no-rc", "--prefix", TOOLS, "--root-prefix", join(DATA, "micromamba"), "--channel", "conda-forge", "--override-channels", "tectonic", "poppler"],
    log, { env: { MAMBA_NO_BANNER: "1", CONDA_PKGS_DIRS: join(DATA, "micromamba", "pkgs") } },
  );
  if (code !== 0) throw new Error(`micromamba could not install tectonic and poppler (exit ${code})`);
  // The packages it downloaded are not needed again.
  rmSync(join(DATA, "micromamba", "pkgs"), { recursive: true, force: true });
  extendPath();
  // tectonic fetches the TeX files a document uses the first time it needs
  // them. One small diagram now, so the first real one draws at once.
  log("tectonic: fetching the TeX files the diagrams use (once)");
  const warm = mkdtempSync(join(tmpdir(), "catpad-tex-"));
  try {
    writeFileSync(join(warm, "d.tex"), "\\documentclass[tikz,border=8pt]{standalone}\n\\usepackage{amsmath,amssymb}\n\\usetikzlibrary{cd}\n\\begin{document}\n\\begin{tikzcd} A \\arrow[r, \"f\"] & B \\end{tikzcd}\n\\end{document}\n");
    const tectonic = Bun.which("tectonic", { PATH: process.env.PATH })!;
    if ((await run([tectonic, "--chatter", "minimal", "d.tex"], log, { cwd: warm })) === 0) {
      const cairo = Bun.which("pdftocairo", { PATH: process.env.PATH })!;
      await run([cairo, "-svg", "d.pdf", "d.svg"], log, { cwd: warm });
    }
  } finally {
    rmSync(warm, { recursive: true, force: true });
  }
}

const running = new Set<string>();

// Installs one requirement, line by line to `log`. Returns why it failed, or null.
export async function install(id: string, log: Log): Promise<string | null> {
  const r = requirements().find((x) => x.id === id);
  if (!r) return "catpad does not know that tool.";
  if (r.ok) return null;
  if (!r.auto) return `catpad cannot install ${r.name} by itself. In a terminal: ${r.manual}`;
  if (running.has(id)) return `${r.name} is already being installed.`;
  running.add(id);
  try {
    mkdirSync(DATA, { recursive: true });
    if (id === "lean") await installLean(log);
    else if (id === "draw") await installDraw(log);
    extendPath();
    if (!requirements().find((x) => x.id === id)!.ok) return `The installer finished, and ${r.name} is still not found.`;
    return null;
  } catch (e: any) {
    return `Installing ${r.name} failed: ${e?.message ?? e}. The lines above say more.`;
  } finally {
    running.delete(id);
  }
}

export const installing = () => [...running][0] ?? null;
