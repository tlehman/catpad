// Builds catpad's kit for this machine's platform: Lean, Mathlib and the
// diagram tools, at the versions kit.json and lean/lake-manifest.json pin, as
// one archive the app carries (kit.ts says what is in it and how the app
// unpacks it). The release workflow runs this on each platform.
//
//   bun scripts/kit.ts check     the pins agree with each other
//   bun scripts/kit.ts id        the kit's id: a hash of the pins
//   bun scripts/kit.ts build     kits/catpad-kit-<platform>.tar.zst, and its .json
//       --out DIR                where the archive goes (kits)
//       --work DIR               where it is built (kits/work)
//       --tidy                   remove what it was built from before verifying (for CI's small disks)
//       --lean-from DIR          an unpacked Lean toolchain of the pinned version, instead of downloading it
//       --project-from DIR       a Lake project with the pinned Mathlib built, instead of fetching it
//   bun scripts/kit.ts verify FILE   unpack an archive as the app does, and check Lean and a diagram with it
//
// What the build does:
//
//   1. Lean        the release archive, checked against the SHA-256 in kit.json
//   2. Mathlib     `lake exe cache get` in a copy of ./lean: Lake clones every
//                  package at the commit lake-manifest.json locks, and Mathlib's
//                  cache tool fetches them compiled
//   3. tectonic    its release binary, checked the same way
//   4. pdftocairo  poppler from conda-forge at the pinned version, by a pinned
//                  micromamba, and only the libraries pdftocairo loads
//   5. TeX         a document that uses everything a diagram can, drawn once,
//                  so tectonic's cache holds every file and font it will ask for
//   6. packing     the compiled Lean files with leantar (Lean's own packer:
//                  generic compression leaves them four times the size), the
//                  rest as it is, in one tar.zst
//   7. verifying   the archive is unpacked the way the app unpacks it, every
//                  compiled file is compared with what went in, and then that
//                  copy imports Mathlib, compiles catpad's prelude and draws a
//                  diagram, with nothing of this machine's on PATH
//
// Needs git and curl (Lake and Mathlib's cache tool call them) and the network.
import { spawn, spawnSync } from "bun";
import { createHash } from "crypto";
import { chmodSync, constants, copyFileSync, createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { cpus } from "os";
import { basename, delimiter, dirname, join, resolve } from "path";
import { constants as zc, createGunzip, createZstdCompress, createZstdDecompress } from "zlib";
import { ARCHIVE, EXE, KIT_ID, PACKAGES, PLATFORM, pins, unpackKit, type KitManifest, type KitSidecar } from "../kit";
import { TarWriter, untar } from "../tar";

const ROOT = resolve(import.meta.dir, "..");
const WIN = process.platform === "win32", MAC = process.platform === "darwin";
const [command, ...rest] = process.argv.slice(2);
const flag = (name: string, fallback?: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : fallback; };
const die = (msg: string): never => { console.error(`kit: ${msg}`); process.exit(1); };
const say = (msg: string) => console.log(`kit: ${msg}`);
const mb = (n: number) => `${(n / 1e6).toFixed(0)} MB`;

// ---------- the pins ----------

function check(): string[] {
  const bad: string[] = [];
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
  const toolchain = read("lean/lean-toolchain").trim();
  if (toolchain !== `leanprover/lean4:v${pins.lean.version}`) bad.push(`lean/lean-toolchain says ${toolchain}, and kit.json pins Lean ${pins.lean.version}`);
  const rev = read("lean/lakefile.toml").match(/name\s*=\s*"mathlib"[\s\S]*?rev\s*=\s*"([^"]+)"/)?.[1];
  if (rev !== pins.mathlib.rev) bad.push(`lean/lakefile.toml requires Mathlib ${rev}, and kit.json pins ${pins.mathlib.rev}`);
  const locked = JSON.parse(read("lean/lake-manifest.json")).packages.find((p: any) => p.name === "mathlib");
  if (locked?.rev !== pins.mathlib.commit) bad.push(`lean/lake-manifest.json locks Mathlib at ${locked?.rev}, and kit.json pins commit ${pins.mathlib.commit}`);
  if (locked?.inputRev !== pins.mathlib.rev) bad.push(`lean/lake-manifest.json locks Mathlib from ${locked?.inputRev}, and kit.json pins ${pins.mathlib.rev}`);
  for (const [name, tool] of Object.entries({ lean: pins.lean, tectonic: pins.tectonic, micromamba: pins.micromamba })) {
    if (!tool.source.includes(tool.version.replace(/-\d+$/, ""))) bad.push(`kit.json: ${name}'s source ${tool.source} is not version ${tool.version}`);
    for (const [platform, a] of Object.entries(tool.archives)) {
      if (!/^[0-9a-f]{64}$/.test(a.sha256)) bad.push(`kit.json: ${name} for ${platform} has no SHA-256`);
      if (name !== "micromamba" && !a.file.includes(tool.version)) bad.push(`kit.json: ${name} for ${platform} is ${a.file}, which is not version ${tool.version}`);
    }
  }
  return bad;
}

const pinned = <T,>(what: string, archives: Record<string, T>): T => (archives as any)[PLATFORM] ?? die(`kit.json pins no ${what} for ${PLATFORM}`);

// ---------- helpers ----------

async function sha256(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) h.update(chunk);
  return h.digest("hex");
}

// Downloads `source/file` into `dir` unless it is there, and checks it against its pin.
async function fetchPinned(source: string, a: { file: string; sha256: string }, dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, a.file);
  if (!existsSync(dest) || (await sha256(dest)) !== a.sha256) {
    const url = `${source}/${a.file}`;
    say(`downloading ${url}`);
    const r = await fetch(url, { redirect: "follow" });
    if (!r.ok || !r.body) die(`could not download ${url} (HTTP ${r.status})`);
    const out = createWriteStream(dest);
    for await (const chunk of r.body!) if (!out.write(chunk)) await new Promise((ok) => out.once("drain", ok));
    await new Promise<void>((ok, no) => out.end((e?: Error | null) => (e ? no(e) : ok())));
    const sum = await sha256(dest);
    if (sum !== a.sha256) die(`${url} has SHA-256 ${sum}, and kit.json pins ${a.sha256}`);
  }
  return dest;
}

function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; quiet?: boolean } = {}): string {
  if (!opts.quiet) say(`$ ${cmd.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`);
  const r = spawnSync(cmd, { cwd: opts.cwd, env: opts.env ?? process.env, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  if (r.exitCode !== 0) die(`${basename(cmd[0])} failed (exit ${r.exitCode}):\n${out.trim().split("\n").slice(-40).join("\n")}`);
  return out;
}

// Every file under `dir`, as paths relative to it with forward slashes, sorted.
function walk(dir: string): string[] {
  const out: string[] = [];
  const go = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) go(join(d, e.name), r);
      else out.push(r);
    }
  };
  go(dir, "");
  return out;
}

// A copy that costs nothing where the file system can share the blocks (APFS, btrfs, XFS).
function copy(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(realpathSync(from), to, constants.COPYFILE_FICLONE);
}

// The same file under a second name, for the gigabytes of compiled Lean that
// are only read and then packed: no bytes move. A copy where a link cannot be
// made (another disk), and on macOS, where a copy is free anyway.
function share(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  if (!MAC) try { linkSync(realpathSync(from), to); return; } catch {}
  copy(from, to);
}

async function pool<T>(items: T[], workers: number, work: (item: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, async () => {
    while (next < items.length) { const i = next++; await work(items[i], i); }
  }));
}

// ---------- 1. Lean ----------

// What catpad's Lean does without: the C compiler and what it links (catpad
// checks Lean; it builds no programs), Lean's own sources, and the external
// proof checkers the release carries.
const NOT_NEEDED = [
  /^src\//, /^include\//, /^share\//, /\.a$/,
  /^lib\/clang\//, /^lib\/libc\//, /^lib\/glibc\//,
  /^(lib|bin)\/(lib)?(LLVM|clang)[^/]*$/,
  /^bin\/(clang|ld\.lld|ld64\.lld|lld|llvm-ar|lean4lean|nanoda_bin|con-leche|con-ron|leanchecker-paranoid)(\.exe)?$/,
];

async function leanToolchain(work: string): Promise<string> {
  const given = flag("lean-from");
  if (given) {
    const v = run([join(given, "bin", `lean${EXE}`), "--version"], { quiet: true });
    if (!v.includes(`version ${pins.lean.version},`)) die(`--lean-from ${given} is not Lean ${pins.lean.version}: ${v.trim()}`);
    return resolve(given);
  }
  const dir = join(work, "toolchain");
  if (existsSync(join(dir, ".complete"))) return dir;
  const archive = await fetchPinned(pins.lean.source, pinned("Lean", pins.lean.archives), join(work, "downloads"));
  say(`unpacking ${basename(archive)}`);
  rmSync(dir, { recursive: true, force: true });
  await untar(createReadStream(archive, { highWaterMark: 1 << 20 }).pipe(createZstdDecompress()), dir, { strip: 1 });
  writeFileSync(join(dir, ".complete"), "");
  return dir;
}

// ---------- 2. Mathlib ----------

async function leanProject(work: string, toolchain: string): Promise<string> {
  const given = flag("project-from");
  const dir = given ? resolve(given) : join(work, "project");
  if (!given) {
    mkdirSync(dir, { recursive: true });
    for (const f of ["lakefile.toml", "lean-toolchain", "lake-manifest.json"]) copyFileSync(join(ROOT, "lean", f), join(dir, f));
    // Lake and Mathlib's cache tool find this Lean first, whatever else is on PATH.
    const env = { ...process.env, PATH: [join(toolchain, "bin"), process.env.PATH].join(delimiter), MATHLIB_CACHE_DIR: join(work, "mathlib-cache"), ELAN_TOOLCHAIN: undefined };
    say("$ lake exe cache get   (clones the packages at their locked commits, and fetches them compiled)");
    const p = spawn([join(toolchain, "bin", `lake${EXE}`), "exe", "cache", "get"], { cwd: dir, env, stdout: "inherit", stderr: "inherit" });
    if ((await p.exited) !== 0) die("lake exe cache get failed");
  }
  // What is there is what is pinned: Lake rewrites the manifest when it resolves anything anew.
  const have: { name: string; rev: string }[] = JSON.parse(readFileSync(join(dir, "lake-manifest.json"), "utf8")).packages.map((p: any) => ({ name: p.name, rev: p.rev }));
  for (const want of PACKAGES) {
    const got = have.find((p) => p.name === want.name)?.rev;
    if (got !== want.rev) die(`${dir} has ${want.name} at ${got}, and lean/lake-manifest.json locks it at ${want.rev}`);
  }
  if (!existsSync(join(dir, ".lake/packages/mathlib/.lake/build/lib/lean/Mathlib.olean"))) die(`Mathlib is not built in ${dir}`);
  return dir;
}

// ---------- 3 and 4. tectonic and pdftocairo ----------

async function drawTools(work: string, kit: string): Promise<string[]> {
  const bin = join(kit, "draw", "bin"), lib = join(kit, "draw", "lib");
  mkdirSync(bin, { recursive: true });

  const tt = await fetchPinned(pins.tectonic.source, pinned("tectonic", pins.tectonic.archives), join(work, "downloads"));
  const ttDir = join(work, "tectonic");
  rmSync(ttDir, { recursive: true, force: true });
  mkdirSync(ttDir, { recursive: true });
  if (tt.endsWith(".zip")) run([join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), "-xf", tt, "-C", ttDir]);
  else await untar(createReadStream(tt).pipe(createGunzip()), ttDir);
  copy(join(ttDir, `tectonic${EXE}`), join(bin, `tectonic${EXE}`));
  if (!WIN) chmodSync(join(bin, "tectonic"), 0o755);

  const mamba = await fetchPinned(pins.micromamba.source, pinned("micromamba", pins.micromamba.archives), join(work, "downloads"));
  if (!WIN) chmodSync(mamba, 0o755);
  const conda = join(work, "conda");
  rmSync(conda, { recursive: true, force: true });
  run([mamba, "create", "--yes", "--no-rc", "--prefix", conda, "--root-prefix", join(work, "micromamba"), "--channel", pins.poppler.channel, "--override-channels", `poppler=${pins.poppler.version}`],
    { env: { ...process.env, MAMBA_NO_BANNER: "1", CONDA_PKGS_DIRS: join(work, "micromamba", "pkgs") } });
  const packages = readdirSync(join(conda, "conda-meta")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();

  if (WIN) {
    // Windows finds a program's libraries next to it.
    const from = join(conda, "Library", "bin");
    for (const f of readdirSync(from)) if (f === "pdftocairo.exe" || f.toLowerCase().endsWith(".dll")) copy(join(from, f), join(bin, f));
  } else {
    // pdftocairo and the libraries it loads, found the way the loader finds
    // them. conda's programs look in ../lib, wherever they are put.
    copy(join(conda, "bin", "pdftocairo"), join(bin, "pdftocairo"));
    chmodSync(join(bin, "pdftocairo"), 0o755);
    const seen = new Set<string>();
    const needs = (file: string): string[] => {
      if (MAC) return run(["otool", "-L", file], { quiet: true }).split("\n").slice(1).map((l) => l.trim().split(" ")[0]).filter((n) => n.startsWith("@rpath/") || n.startsWith("@loader_path/")).map((n) => basename(n));
      return run(["ldd", file], { quiet: true }).split("\n").map((l) => l.match(/=>\s*(\S+)\s*\(/)?.[1]).filter((p): p is string => !!p && p.startsWith(conda)).map((p) => basename(p));
    };
    const queue = needs(join(conda, "bin", "pdftocairo"));
    while (queue.length) {
      const name = queue.pop()!;
      if (seen.has(name)) continue;
      seen.add(name);
      const src = join(conda, "lib", name);
      if (!existsSync(src)) die(`pdftocairo needs ${name}, and conda's poppler has no such library`);
      copy(src, join(lib, name));
      queue.push(...needs(src));
    }
    say(`pdftocairo, with the ${seen.size} libraries it loads`);
    if (!MAC) {
      // Everything it loads is the kit's, or part of the C library every Linux has.
      const SYSTEM = /^(linux-vdso|ld-linux|libc|libm|libdl|libpthread|librt|libutil|libresolv)[.-]/;
      for (const l of run(["ldd", join(bin, "pdftocairo")], { quiet: true, env: { PATH: "/usr/bin:/bin" } }).split("\n")) {
        const m = l.match(/^\s*(\S+)(?:\s*=>\s*(\S+))?/);
        if (!m || !m[1] || /not a dynamic/.test(l)) continue;
        if (/not found/.test(l)) die(`the kit's pdftocairo does not find ${m[1]}`);
        const at = m[2] ?? m[1];
        if (!at.startsWith(kit) && !SYSTEM.test(basename(m[1]))) die(`the kit's pdftocairo takes ${m[1]} from the system (${at})`);
      }
    }
  }
  // poppler asks fontconfig for fonts. The diagrams' PDFs carry their own, so it is told of none.
  writeFileSync(join(kit, "draw", "fonts.conf"), `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n  <cachedir prefix="xdg">fontconfig</cachedir>\n</fontconfig>\n`);
  return packages;
}

// ---------- 5. TeX ----------

// Everything a diagram can ask TeX for: the preamble server.ts writes (tikz),
// tikz-cd's arrows, and every alphabet and symbol font, at every size, since
// TeX fetches a font the first time a document uses it.
const SAMPLE = String.raw`a A 1 + \alpha \Gamma \mathrm{Ab} \mathbf{Ab} \mathit{Ab} \mathsf{Ab} \mathtt{Ab} \mathcal{AB} \mathbb{NZQRC} \mathfrak{Ag} \boldsymbol{\alpha x}
  \text{a \textbf{b} \textit{c} \textsf{d} \texttt{e} \textsc{f} \textbf{\textit{g}} \textsl{h}} \otimes \oplus \times \circ \cong \simeq \leq \subseteq \rightsquigarrow \twoheadrightarrow \hookrightarrow
  \circlearrowright \varnothing \sum \prod \coprod \int \bigoplus \bigotimes \varinjlim \varprojlim \operatorname{Hom} \sqrt{x} \frac{a}{b} \binom{n}{k}
  \left(\begin{smallmatrix} a & b \\ c & d \end{smallmatrix}\right) \overline{x} \widetilde{x} \widehat{x} \vec{x} \dot{x} \langle x \rangle \| \aleph \hbar \ell \partial \nabla \infty
  \forall \exists \neg \wedge \vee \vdash \models \top \bot \Rightarrow \Leftrightarrow \mapsto \dashv \lrcorner \ulcorner \square \blacksquare \bigstar \backslash \{ \} \# \% \& \_ \sim`;
const SIZES = ["tiny", "scriptsize", "footnotesize", "small", "normalsize", "large", "Large", "LARGE", "huge", "Huge"];
const WARM = [
  String.raw`\documentclass[tikz,border=8pt]{standalone}`,
  String.raw`\usepackage{amsmath,amssymb}`,
  String.raw`\usetikzlibrary{cd}`,
  String.raw`\definecolor{k0}{RGB}{1,2,3}`,
  String.raw`\newcommand\sample{${SAMPLE}}`,
  String.raw`\begin{document}`,
  String.raw`\begin{tikzpicture}[x=4.2cm,y=2.6cm]`,
  ...SIZES.map((s, i) => String.raw`\node[text=k0, draw=k0, densely dashed, rounded corners=2pt, inner sep=4pt] (n${i}) at (0,${-i}) {` + "\\" + s + String.raw` $\sample \scriptstyle \sample \scriptscriptstyle \sample \displaystyle \sample$};`),
  String.raw`\path[commutative diagrams/.cd, every arrow, every label, /tikz/color=k0] (n0) edge[/tikz/bend left=30, dashed, /tikz/densely dotted] node[swap] {$\sample$} node[/tikz/auto=false, /tikz/anchor=center, /tikz/pos=0.5, /tikz/inner sep=2pt] (m0) {} (n1);`,
  String.raw`\path[commutative diagrams/.cd, every arrow, every label, /tikz/color=k0] (n1) edge[/tikz/every loop/.style={/tikz/min distance=11mm}, /tikz/loop above] node[] {$f$} node[/tikz/auto=false, /tikz/anchor=center, /tikz/pos=0.5, /tikz/inner sep=2pt] (m1) {} (n1);`,
  String.raw`\path[commutative diagrams/.cd, every arrow, every label, /tikz/color=k0] (n1) edge[] node[] {$g$} node[/tikz/auto=false, /tikz/anchor=center, /tikz/pos=0.5, /tikz/inner sep=2pt] (m2) {} (n2);`,
  String.raw`\path[commutative diagrams/.cd, every arrow, every label, /tikz/color=k0] (m0) edge[/tikz/commutative diagrams/Rightarrow, /tikz/shorten <=2pt, /tikz/shorten >=2pt, /tikz/bend left=10] node[] {$\alpha$} (m2);`,
  String.raw`\end{tikzpicture}`,
  String.raw`\begin{tikzcd} A \arrow[r, "f", hook] \arrow[d, two heads, "g"'] \arrow[dr, "h" description] & B \arrow[d, tail, dashed] \arrow[r, mapsto] \arrow[r, bend left, Rightarrow] & C \arrow[d, equal] \arrow[loop right, dotted] \\ D \arrow[r, phantom, "\ulcorner" very near start] \arrow[r, shift left, harpoon] & E \arrow[r, leftrightarrow, no head] & F \end{tikzcd}`,
  String.raw`\end{document}`, "",
].join("\n");

const DIAGRAM = String.raw`\documentclass[tikz,border=8pt]{standalone}
\usepackage{amsmath,amssymb}
\usetikzlibrary{cd}
\begin{document}
\begin{tikzcd} A \arrow[r, "f"] \arrow[d, "\mathcal{F}"'] & \mathbb{B} \arrow[d, "g"] \\ C \arrow[r, "\text{id}"] & D \end{tikzcd}
\end{document}
`;

// Draws `tex` in `dir` with the kit at `kit`, as server.ts does, and returns the SVG.
function draw(kit: string, dir: string, tex: string, onlyCached: boolean): string {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "d.tex"), tex);
  // Nothing of this machine's own: not its PATH, not its fonts.
  const env = {
    ...(WIN ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA } : { HOME: process.env.HOME, PATH: "/usr/bin:/bin" }),
    TECTONIC_CACHE_DIR: join(kit, "tex"), FONTCONFIG_FILE: join(kit, "draw", "fonts.conf"), FONTCONFIG_PATH: join(kit, "draw"),
  };
  run([join(kit, "draw", "bin", `tectonic${EXE}`), "--reruns", "0", "--chatter", "minimal", ...(onlyCached ? ["--only-cached"] : []), "d.tex"], { cwd: dir, env });
  run([join(kit, "draw", "bin", `pdftocairo${EXE}`), "-svg", "d.pdf", "d.svg"], { cwd: dir, env });
  const svg = readFileSync(join(dir, "d.svg"), "utf8");
  if (!svg.includes("<svg")) die("pdftocairo made no SVG");
  return svg;
}

// ---------- 7. verifying ----------

const LEAN_TEST = `import Mathlib
open CategoryTheory in
example {C : Type*} [Category C] {X Y : C} (f : X ⟶ Y) : 𝟙 X ≫ f = f := by simp
example (x y : BitVec 8) : x &&& y = y &&& x := by bv_decide
theorem two : (2 : ℝ) + 2 = 4 := by norm_num
#eval (List.range 10).foldl (· + ·) 0
`;

// The kit unpacked at `kit` does what catpad asks of it: Lean imports Mathlib
// and runs its tactics, catpad's prelude compiles, and a diagram draws from
// the TeX files in the kit alone.
function works(kit: string, scratch: string) {
  const m: KitManifest = JSON.parse(readFileSync(join(kit, "kit.json"), "utf8"));
  const sysroot = join(kit, "toolchain");
  const lean = join(sysroot, "bin", `lean${EXE}`);
  const env = {
    ...(WIN ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP } : {}),
    LEAN_PATH: m.leanPath.map((p) => join(kit, p)).join(delimiter), LEAN_SYSROOT: sysroot,
    PATH: [join(sysroot, "bin"), WIN ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : "/usr/bin"].join(delimiter),
  };
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  const version = run([lean, "--version"], { env, quiet: true });
  if (!version.includes(`version ${m.lean},`)) die(`the kit's Lean is not ${m.lean}: ${version.trim()}`);
  writeFileSync(join(scratch, "Test.lean"), LEAN_TEST);
  let t = Date.now();
  const out = run([lean, "Test.lean"], { cwd: scratch, env });
  if (!/^45$/m.test(out)) die(`the kit's Lean checked the test file, and #eval did not print 45:\n${out}`);
  say(`Lean ${m.lean} imports Mathlib ${m.mathlib.rev}, proves, and evaluates (${((Date.now() - t) / 1000).toFixed(0)} s)`);
  t = Date.now();
  copyFileSync(join(ROOT, "lean", "Prelude.lean"), join(scratch, "Diagram.lean"));
  run([lean, "-o", "Diagram.olean", "-i", "Diagram.ilean", "Diagram.lean"], { cwd: scratch, env });
  say(`catpad's prelude compiles (${((Date.now() - t) / 1000).toFixed(0)} s)`);
  const svg = draw(kit, join(scratch, "tex"), DIAGRAM, true);
  say(`tectonic ${m.tectonic} and poppler ${m.poppler} draw a diagram from the kit's own TeX files (${svg.length} bytes of SVG)`);
}

async function verify(archive: string, scratch: string, expected?: Map<string, string>) {
  const dir = join(scratch, "installed");
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  let last = "";
  const m = await unpackKit(archive, dir, (line) => { if (/: (0|50|100)%$/.test(line) && line !== last) say((last = line)); }, { platform: PLATFORM });
  if (expected) {
    let n = 0;
    const files = [...expected.keys()];
    await pool(files, 8, async (f) => {
      const p = join(dir, f);
      if (!existsSync(p)) die(`${f} went into the kit and did not come out`);
      if ((await sha256(p)) !== expected.get(f)) die(`${f} came out of the kit different from what went in`);
      n++;
    });
    say(`${n} compiled Lean files came out of the archive as they went in`);
  }
  const size = walk(dir).reduce((s, f) => s + statSync(join(dir, f)).size, 0);
  say(`unpacked: ${mb(size)} (the manifest says ${mb(m.bytes)})`);
  works(dir, join(scratch, "check"));
  return m;
}

// ---------- build ----------

async function build() {
  const bad = check();
  if (bad.length) die(`the pins disagree:\n  ${bad.join("\n  ")}`);
  const out = resolve(flag("out", join(ROOT, "kits"))!);
  const work = resolve(flag("work", join(ROOT, "kits", "work"))!);
  mkdirSync(out, { recursive: true });
  mkdirSync(work, { recursive: true });
  say(`kit ${KIT_ID} for ${PLATFORM}: Lean ${pins.lean.version}, Mathlib ${pins.mathlib.rev}, tectonic ${pins.tectonic.version}, poppler ${pins.poppler.version}`);

  const toolchain = await leanToolchain(work);
  const project = await leanProject(work, toolchain);

  const kit = join(work, "kit");
  rmSync(kit, { recursive: true, force: true });
  mkdirSync(kit, { recursive: true });

  say("Lean, without what catpad does not use");
  let kept = 0, dropped = 0;
  for (const f of walk(toolchain)) {
    const size = statSync(join(toolchain, f)).size;
    if (f === ".complete" || NOT_NEEDED.some((re) => re.test(f))) { dropped += size; continue; }
    share(join(toolchain, f), join(kit, "toolchain", f));
    kept += size;
  }
  say(`  ${mb(kept)} kept, ${mb(dropped)} left out`);

  say("Mathlib and its packages, compiled");
  const COMPILED = /\.(olean|olean\.server|olean\.private|ilean|ir|ir\.sig)$/;
  const leanPath: string[] = [];
  for (const { name } of PACKAGES) {
    const lib = join(project, ".lake", "packages", name, ".lake", "build", "lib", "lean");
    if (!existsSync(lib)) continue;
    let n = 0;
    for (const f of walk(lib)) if (COMPILED.test(f)) { share(join(lib, f), join(kit, "lib", name, f)); n++; }
    if (n) leanPath.push(`lib/${name}`);
    say(`  ${name}: ${n} files`);
  }

  say("tectonic and pdftocairo");
  const conda = await drawTools(work, kit);
  say("the TeX files the diagrams use");
  draw(kit, join(work, "warm"), WARM, false);
  draw(kit, join(work, "warm"), DIAGRAM, true);
  say(`  ${walk(join(kit, "tex")).length} files, ${mb(walk(join(kit, "tex")).reduce((s, f) => s + statSync(join(kit, "tex", f)).size, 0))}`);

  const all = walk(kit);
  const bytes = all.reduce((s, f) => s + statSync(join(kit, f)).size, 0);

  // The compiled Lean files, a module at a time, as Mathlib's own cache packs
  // them: a trace first, then the .olean and its parts together.
  say(`packing the compiled Lean files with leantar (${cpus().length} at a time)`);
  const leantar = join(kit, "toolchain", "bin", `leantar${EXE}`);
  const PARTS = ["olean", "olean.server", "olean.private", "ilean", "ir.sig", "ir"];
  const present = new Set(all);
  const modules = all.filter((f) => f.endsWith(".olean") && (f.startsWith("lib/") || f.startsWith("toolchain/lib/lean/"))).map((f) => f.slice(0, -".olean".length));
  const expected = new Map<string, string>();
  const packs: string[] = new Array(modules.length);
  mkdirSync(join(kit, "packs", "t"), { recursive: true });
  let packedBytes = 0, plainBytes = 0, done = 0;
  await pool(modules, cpus().length, async (stem, i) => {
    const n = String(i).padStart(6, "0");
    const files = PARTS.map((e) => `${stem}.${e}`).filter((f) => present.has(f));
    for (const f of files) { expected.set(f, await sha256(join(kit, f))); plainBytes += statSync(join(kit, f)).size; }
    const trace = `packs/t/${n}.trace`;
    writeFileSync(join(kit, trace), JSON.stringify({ schemaVersion: "2025-09-10", depHash: "0000000000000000", log: [] }) + "\n");
    const p = spawn([leantar, `packs/${n}.ltar`, trace, ...files], { cwd: kit, stdout: "ignore", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    if ((await p.exited) !== 0) die(`leantar could not pack ${stem}: ${err.trim()}`);
    for (const f of files) rmSync(join(kit, f));
    packs[i] = `packs/${n}.ltar`;
    packedBytes += statSync(join(kit, packs[i])).size;
    if (++done % 2000 === 0) say(`  ${done} of ${modules.length} modules`);
  });
  rmSync(join(kit, "packs", "t"), { recursive: true, force: true });
  say(`  ${modules.length} modules, ${expected.size} files: ${mb(plainBytes)} → ${mb(packedBytes)}`);

  const manifest: KitManifest & { conda: string[] } = {
    id: KIT_ID, platform: PLATFORM,
    lean: pins.lean.version, mathlib: pins.mathlib, tectonic: pins.tectonic.version, poppler: pins.poppler.version,
    packages: PACKAGES, conda, leanPath, packs, bytes, built: new Date().toISOString(),
  };
  writeFileSync(join(kit, "kit.json"), JSON.stringify(manifest, null, 1) + "\n");

  const archive = join(out, ARCHIVE);
  say(`writing ${archive}`);
  const hash = createHash("sha256");
  const file = createWriteStream(archive);
  // The packs do not compress further; the programs and libraries do.
  const zstd = createZstdCompress({ params: { [zc.ZSTD_c_compressionLevel]: 12 } });
  zstd.on("data", (c: Buffer) => hash.update(c));
  zstd.pipe(file);
  const closed = new Promise<void>((ok, no) => { file.on("close", () => ok()); file.on("error", no); zstd.on("error", no); });
  const tar = new TarWriter(async (chunk) => { if (!zstd.write(chunk)) await new Promise((ok) => zstd.once("drain", ok)); });
  await tar.file("kit.json", join(kit, "kit.json")); // first: the app reads it before anything else is written
  for (const f of walk(kit)) if (f !== "kit.json") await tar.file(f, join(kit, f));
  await tar.end();
  zstd.end();
  await closed;
  const side: KitSidecar = { id: KIT_ID, platform: PLATFORM, file: ARCHIVE, bytes: statSync(archive).size, sha256: hash.digest("hex"), unpacked: bytes };
  writeFileSync(`${archive}.json`, JSON.stringify(side, null, 1) + "\n");
  say(`  ${mb(side.bytes)} (${mb(bytes)} unpacked), SHA-256 ${side.sha256}`);

  // The archive is checked from the archive alone. --tidy first removes what
  // it was built from (never a --lean-from or --project-from of yours): a CI
  // runner's disk does not hold Mathlib three times.
  rmSync(kit, { recursive: true, force: true });
  if (rest.includes("--tidy")) for (const d of ["toolchain", "project", "mathlib-cache", "conda", "micromamba", "tectonic", "warm"]) rmSync(join(work, d), { recursive: true, force: true });
  say("verifying: unpacking the archive as the app does");
  await verify(archive, join(work, "verify"), expected);
  rmSync(join(work, "verify"), { recursive: true, force: true });
  say(`kit ${KIT_ID} for ${PLATFORM} is ${archive}`);
}

// ---------- commands ----------

if (command === "check") {
  const bad = check();
  if (bad.length) die(`the pins disagree:\n  ${bad.join("\n  ")}`);
  say(`the pins agree: Lean ${pins.lean.version}, Mathlib ${pins.mathlib.rev} (${pins.mathlib.commit.slice(0, 10)}) with ${PACKAGES.length - 1} packages locked under it, tectonic ${pins.tectonic.version}, poppler ${pins.poppler.version}. Kit ${KIT_ID}.`);
} else if (command === "id") {
  console.log(KIT_ID);
} else if (command === "build") {
  await build();
} else if (command === "verify") {
  const archive = rest.find((a) => !a.startsWith("--")) ?? die("verify: which archive?");
  await verify(resolve(archive), resolve(flag("work", join(ROOT, "kits", "work"))!, "verify"));
  say(`${archive} works on ${PLATFORM}`);
} else {
  die("check, id, build or verify. See the top of scripts/kit.ts.");
}
