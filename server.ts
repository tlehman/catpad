// catpad's server (catpad: a category theory notepad). Three files, no
// dependencies: `bun server.ts`, with the agent in agent.ts and the history in
// history.ts.
//
//   browser ⇄ WebSocket ⇄ this ⇄ lean --server (the Lean language server)
//                              ⇄ tectonic + pdftocairo (TikZ → PDF → SVG)
//                              ⇄ the agent (agent.ts), whose tools act on the pad
//   MCP client ⇄ POST /mcp ⇄ the same tools
//
// The browser sends the whole buffer on every edit. It becomes the text of one
// document in the language server, which re-elaborates what changed and
// reports diagnostics. Each `diagram` command reports what it bound as a JSON
// diagnostic (see lean/Prelude.lean); that JSON becomes TikZ, the TikZ becomes
// an SVG, and the SVG's elements are tagged with the index of the item they
// draw, so the browser can tie a click on an arrow to the Lean term the arrow
// is bound to. Hover, the goal at the cursor and completion are the language
// server's own, passed through.
//
// The server also keeps the pad: the buffer, the notes, and the last finished
// check (messages, diagrams, and how each diagram's TeX went). The agent's
// tools read and write it. When the agent changes the buffer the server checks
// it itself, page or no page, and tells every page.
//
//   CATPAD_LEAN_DIR   a built Lake project with Mathlib (default ./lean)
//   CATPAD_SANDBOX=0  run Lean without a sandbox (bwrap on Linux, sandbox-exec on macOS)
//   CATPAD_DB         the history's SQLite database (default ./catpad.db)
//   CATPAD_DEBUG=1    log what the language server and the agent report
//   LEAN_TIMEOUT_MS   how long one check may take (60000)
//   PORT              8792
// and the agent's, in agent.ts.
import { spawn, type Subprocess } from "bun";
import { createHash } from "crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { Agent, readPrompt, TOOLS, TOOL_NAMES, type AgentEvent, type Selection, type ToolResult } from "./agent";
import { History, type Check, type Kind } from "./history";

const HERE = import.meta.dir;
const LEAN_DIR = process.env.CATPAD_LEAN_DIR || join(HERE, "lean");
const PORT = Number(process.env.PORT ?? 8792);
const CACHE = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "catpad");
const DB = process.env.CATPAD_DB || join(HERE, "catpad.db");
const DEBUG = !!process.env.CATPAD_DEBUG && process.env.CATPAD_DEBUG !== "0";
const BWRAP = ["/usr/bin/bwrap", "/bin/bwrap"].find((p) => existsSync(p));
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const SANDBOX: "bwrap" | "sandbox-exec" | null =
  process.env.CATPAD_SANDBOX === "0" ? null
  : process.platform === "linux" && BWRAP ? "bwrap"
  : process.platform === "darwin" && existsSync(SANDBOX_EXEC) ? "sandbox-exec"
  : null;
const TIMEOUT_MS = Number(process.env.LEAN_TIMEOUT_MS ?? 60000); // how long one check may take
mkdirSync(join(CACHE, "tex"), { recursive: true });

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

// ---------- Lean ----------

interface Pos { line: number; ch: number }
interface Msg { severity: string; text: string; line?: number; ch?: number; endLine?: number; endCh?: number }

// The document the language server sees is this line and then the buffer, so
// the buffer's line n is the document's line n + 1.
const HEADER = "import Mathlib import Diagram\n";

interface LeanEnv { leanPath: string; sysroot: string; prelude: string }

// LEAN_PATH and the toolchain as Lake sets them for the project, plus
// lean/Prelude.lean compiled to a module named Diagram (once per version of it).
async function leanEnv(): Promise<LeanEnv> {
  const setup = `cd ${LEAN_DIR} && lake exe cache get && lake build`;
  if (!existsSync(LEAN_DIR)) throw new Error(`The Lean project ${LEAN_DIR} does not exist. Set CATPAD_LEAN_DIR to a Lake project with Mathlib built.`);
  if (!["lakefile.toml", "lakefile.lean"].some((f) => existsSync(join(LEAN_DIR, f))))
    throw new Error(`${LEAN_DIR} has no lakefile, so it is not a Lake project. Set CATPAD_LEAN_DIR to a Lake project with Mathlib built.`);
  // Without this check `lake env` would start cloning Mathlib, silently, for many minutes.
  if (!existsSync(join(LEAN_DIR, ".lake/packages/mathlib")))
    throw new Error(`Mathlib is not downloaded in ${LEAN_DIR}. Run: ${setup}`);
  const p = spawn(["lake", "env", "sh", "-c", 'printf "%s\\n%s" "$LEAN_PATH" "$LEAN_SYSROOT"'], { cwd: LEAN_DIR, stdout: "pipe", stderr: "pipe" });
  const text = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(`lake env failed in ${LEAN_DIR}: ${await new Response(p.stderr).text()}`);
  const [leanPath, sysroot] = text.split("\n");
  if (!leanPath.split(":").some((d) => d && existsSync(join(d, "Mathlib.olean"))))
    throw new Error(`Mathlib is not built in ${LEAN_DIR} (no Mathlib.olean on its LEAN_PATH). Run: ${setup}`);
  const src = readFileSync(join(HERE, "lean/Prelude.lean"), "utf8");
  const prelude = join(CACHE, "lean", sha(src + leanPath + sysroot));
  if (!existsSync(join(prelude, "Diagram.olean"))) {
    mkdirSync(prelude, { recursive: true });
    copyFileSync(join(HERE, "lean/Prelude.lean"), join(prelude, "Diagram.lean"));
    const t = Date.now();
    console.log("lean: compiling the prelude (once per version of it)...");
    const c = spawn([join(sysroot, "bin/lean"), "-o", "Diagram.olean.part", "-i", "Diagram.ilean", "Diagram.lean"], { cwd: prelude, env: { LEAN_PATH: leanPath, LEAN_SYSROOT: sysroot, PATH: `${sysroot}/bin:/usr/bin` }, stdout: "pipe", stderr: "pipe" });
    const out = (await new Response(c.stdout).text()) + (await new Response(c.stderr).text());
    if ((await c.exited) !== 0) throw new Error("lean/Prelude.lean doesn't compile:\n" + out);
    await Bun.write(join(prelude, "Diagram.olean"), Bun.file(join(prelude, "Diagram.olean.part")));
    console.log(`lean: compiled the prelude in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
  return { leanPath, sysroot, prelude };
}

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const sbString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

// The macOS sandbox for Lean, in the Seatbelt profile language. Everything is
// allowed except: the network; writing anywhere but the temporary directories;
// and reading the contents of any file under the home directory other than the
// toolchain, the Lean project and the compiled prelude. Names and metadata stay
// readable, because Lean resolves its search path with realpath and stat.
function seatbeltProfile(readable: string[]): string {
  const home = real(homedir());
  const tmp = real(tmpdir());
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    `(allow file-write* (subpath "/private/tmp") (subpath "/private/var/folders") (subpath ${sbString(tmp)})`,
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))',
    `(deny file-read-data (subpath ${sbString(home)}))`,
    `(allow file-read-data ${[...new Set(readable.map(real))].map((p) => `(subpath ${sbString(p)})`).join(" ")})`,
    "",
  ].join("\n");
}

type Listener = (ev: { type: "progress"; version: number; line: number } | { type: "done"; version: number; ms: number; messages: Msg[]; failed?: boolean } | { type: "down" }) => void;

// One `lean --server` and one document in it.
class Lean {
  private env!: LeanEnv;
  private proc: Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private nextId = 0;
  private pending = new Map<number, (r: any) => void>();
  private uri = "";
  private open = false;
  version = 0;
  private sentAt = 0;
  private took = 0;
  private text = "";
  private diagnostics: any[] = [];
  private done = false;
  private doneTimer: Timer | undefined;
  private watchdog: Timer | undefined;
  ready = false;
  error: string | null = null;
  listener: Listener = () => {};

  private starting: Promise<void> | null = null;

  // The buffer Lean has now (or is checking), and whether it has finished with it.
  get code(): string | null { return this.open ? this.text.slice(HEADER.length) : null; }
  get finished(): boolean { return this.done; }

  // Starts Lean unless it is running. Callers that arrive while it is starting wait for the same start.
  start(): Promise<void> {
    if (this.ready && this.proc) return Promise.resolve();
    return (this.starting ??= (async () => {
      try {
        this.env ??= await leanEnv();
        await this.spawn();
        this.ready = true;
        this.error = null;
      } catch (e: any) {
        this.error = String(e.message ?? e);
        console.error(this.error);
      } finally {
        this.starting = null;
      }
    })());
  }

  private async spawn() {
    const { leanPath, sysroot, prelude } = this.env;
    const env = { LEAN_PATH: `${leanPath}:${prelude}`, LEAN_SYSROOT: sysroot, HOME: "/tmp", PATH: `${sysroot}/bin:/usr/bin` };
    const lean = join(sysroot, "bin/lean");
    // The buffer can run `#eval` with IO, so Lean runs sandboxed when it can.
    // On Linux, bubblewrap, as the Academy's does: no network, a read-only view
    // of /usr, the toolchain, the Lean project and the prelude, a throwaway
    // /tmp, and nothing else of this machine's files. On macOS, sandbox-exec:
    // no network, writes only to the temporary directories, and no reading of
    // files under the home directory except the toolchain, the project and the
    // prelude (see seatbeltProfile).
    const ro = (p: string) => (existsSync(p) ? ["--ro-bind", p, p] : []);
    let cmd: string[];
    let procEnv: Record<string, string>;
    if (SANDBOX === "bwrap") {
      cmd = [
        BWRAP!, "--unshare-all", "--die-with-parent", "--new-session",
        ...ro("/usr"),
        ...["/lib", "/lib64", "/bin"].flatMap((d) => (existsSync(d) ? ["--symlink", `usr${d}`, d] : [])),
        ...ro(sysroot), ...ro(LEAN_DIR), ...ro(prelude), ...ro("/etc/localtime"),
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--chdir", "/tmp", "--clearenv",
        ...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v]),
        lean, "--server",
      ];
      procEnv = {};
    } else if (SANDBOX === "sandbox-exec") {
      const readable = [sysroot, LEAN_DIR, prelude, ...leanPath.split(":").filter(Boolean)];
      cmd = [SANDBOX_EXEC, "-p", seatbeltProfile(readable), lean, "--server"];
      procEnv = { ...env, HOME: real(tmpdir()) };
    } else {
      cmd = [lean, "--server"];
      procEnv = { ...env, HOME: homedir() };
    }
    // Outside bubblewrap the document sits in a directory with no lakefile,
    // so the server takes its search path from LEAN_PATH.
    const cwd = SANDBOX === "bwrap" ? "/tmp" : prelude;
    this.uri = `file://${cwd}/Catpad.lean`;
    const proc = spawn(cmd, { cwd: prelude, env: procEnv, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.proc = proc;
    this.open = false;
    this.text = "";
    this.pending.clear();
    this.read(proc);
    proc.exited.then(() => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = false;
      for (const done of this.pending.values()) done(null);
      this.pending.clear();
      this.listener({ type: "down" });
    });
    const init = await this.request("initialize", { processId: process.pid, rootUri: null, capabilities: {} });
    if (!init) throw new Error(`lean --server did not start${SANDBOX ? ` under ${SANDBOX} (CATPAD_SANDBOX=0 runs it without one)` : ""}`);
    this.notify("initialized", {});
  }

  stop() {
    clearTimeout(this.watchdog);
    clearTimeout(this.doneTimer);
    const p = this.proc;
    this.proc = null;
    try { p?.kill(9); } catch {}
  }

  private write(m: object) {
    const body = JSON.stringify({ jsonrpc: "2.0", ...m });
    this.proc?.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    this.proc?.stdin.flush();
  }
  private notify(method: string, params: object) { this.write({ method, params }); }
  private request(method: string, params: object): Promise<any> {
    return new Promise((done) => {
      if (!this.proc) return done(null);
      const id = ++this.nextId;
      this.pending.set(id, done);
      this.write({ id, method, params });
    });
  }

  private async read(proc: Subprocess<"pipe", "pipe", "ignore">) {
    let buf = Buffer.alloc(0);
    for await (const chunk of proc.stdout) {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const h = buf.indexOf("\r\n\r\n");
        if (h < 0) break;
        const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, h).toString())?.[1]);
        if (buf.length < h + 4 + len) break;
        let m: any;
        try { m = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString()); } catch { m = {}; }
        buf = buf.subarray(h + 4 + len);
        this.receive(m);
      }
    }
  }

  private receive(m: any) {
    if (DEBUG && m.method) console.log(`lean: ${m.method} v${m.params?.version ?? m.params?.textDocument?.version} ${m.params?.diagnostics?.length ?? JSON.stringify(m.params?.processing?.map((p: any) => p.range.start.line) ?? "")} (current v${this.version})`);
    if (m.id != null && !m.method) {
      this.pending.get(m.id)?.(m.error ? null : m.result);
      this.pending.delete(m.id);
    } else if (m.id != null) {
      this.write({ id: m.id, result: null }); // the server asking the client something (registerCapability, refresh)
    } else if (m.method === "textDocument/publishDiagnostics" && m.params.version === this.version) {
      this.diagnostics = m.params.diagnostics;
      if (this.done) this.finish();
    } else if (m.method === "$/lean/fileProgress" && m.params.textDocument.version === this.version) {
      const processing: any[] = m.params.processing;
      clearTimeout(this.doneTimer);
      if (processing.length) {
        this.done = false;
        this.listener({ type: "progress", version: this.version, line: Math.max(0, Math.min(...processing.map((p) => p.range.start.line)) - 1) });
      } else {
        // Nothing left to elaborate. The last diagnostics can trail this by a moment.
        this.doneTimer = setTimeout(() => { this.done = true; this.finish(); }, 40);
      }
    }
  }

  private finish() {
    const messages: Msg[] = this.diagnostics
      .filter((d) => d.severity !== 4)
      .map((d) => ({
        severity: d.severity === 1 ? "error" : d.severity === 2 ? "warning" : "information",
        text: d.message,
        line: Math.max(0, d.range.start.line - 1), ch: d.range.start.line < 1 ? 0 : d.range.start.character,
        endLine: Math.max(0, d.range.end.line - 1), endCh: d.range.end.line < 1 ? 0 : d.range.end.character,
      }))
      .sort((a, b) => a.line! - b.line! || a.ch! - b.ch!);
    clearTimeout(this.watchdog);
    this.took ||= Date.now() - this.sentAt;
    if (DEBUG) console.log(`lean: v${this.version} done, ${this.took} ms, ${messages.length} messages`);
    this.listener({ type: "done", version: this.version, ms: this.took, messages });
  }

  // Replaces the buffer. Returns the document version this text has.
  async check(code: string): Promise<number> {
    if (!this.ready || !this.proc) await this.start();
    if (!this.ready || !this.proc) throw new Error(this.error ?? "Lean did not start");
    const text = HEADER + code;
    if (this.open && text === this.text) {
      // Nothing changed, so Lean will say nothing new. Report what it said about this text.
      if (this.done) setTimeout(() => this.done && this.finish(), 0);
      return this.version;
    }
    this.text = text;
    this.version++;
    if (DEBUG) console.log(`lean: sending v${this.version + 0}: ${text.length} chars, ${text.split("\n").length} lines, open=${this.open}, uri=${this.uri}`);
    this.sentAt = Date.now();
    this.done = false;
    this.diagnostics = [];
    this.took = 0;
    clearTimeout(this.doneTimer);
    // A buffer Lean can't finish (an `#eval` that loops) would hold a core
    // forever. Past the limit Lean is stopped and started again.
    clearTimeout(this.watchdog);
    const version = this.version;
    this.watchdog = setTimeout(async () => {
      if (version !== this.version || this.done) return;
      console.error(`lean: v${version} ran past ${TIMEOUT_MS / 1000} s, restarting`);
      this.stop();
      this.ready = false;
      this.listener({ type: "done", version, ms: TIMEOUT_MS, failed: true, messages: [{ severity: "error", text: `Lean ran past ${TIMEOUT_MS / 1000} s on this buffer, so it was stopped and is starting again. Change the buffer to check it again.`, line: 0, ch: 0 }] });
      await this.start();
    }, TIMEOUT_MS);
    const textDocument = { uri: this.uri, version: this.version };
    if (this.open) this.notify("textDocument/didChange", { textDocument, contentChanges: [{ text }] });
    else this.notify("textDocument/didOpen", { textDocument: { ...textDocument, languageId: "lean4", text } });
    this.open = true;
    return this.version;
  }

  private at(p: Pos) { return { textDocument: { uri: this.uri }, position: { line: p.line + 1, character: p.ch } }; }

  async hover(p: Pos): Promise<{ text: string; range?: any } | null> {
    const r = await this.request("textDocument/hover", this.at(p));
    const text = typeof r?.contents === "string" ? r.contents : r?.contents?.value;
    if (!text) return null;
    const g = r.range;
    return { text, range: g && { line: g.start.line - 1, ch: g.start.character, endLine: g.end.line - 1, endCh: g.end.character } };
  }

  async goal(p: Pos): Promise<string[] | null> {
    const r = await this.request("$/lean/plainGoal", this.at(p));
    return r?.goals ?? null;
  }

  // Lean answers with every name that could go here, unfiltered; `prefix` is what has been typed of it.
  async complete(p: Pos, prefix: string): Promise<{ label: string; detail?: string }[]> {
    const r = await this.request("textDocument/completion", this.at(p));
    const items: any[] = r?.items ?? [];
    const want = prefix.toLowerCase();
    const rank = (label: string) => {
      const l = label.toLowerCase();
      return l === want ? 0 : l.startsWith(want) ? 1 : l.includes(want) ? 2 : 3;
    };
    return items
      .map((i) => ({ label: String(i.label), detail: i.detail as string | undefined, rank: rank(String(i.label)), sort: String(i.sortText ?? i.label) }))
      .filter((i) => i.rank < 3)
      .sort((a, b) => a.rank - b.rank || a.label.length - b.label.length || (a.sort < b.sort ? -1 : 1))
      .slice(0, 40)
      .map(({ label, detail }) => ({ label, detail }));
  }
}

// ---------- TikZ ----------

interface Item {
  kind: "obj" | "hom" | "comm";
  id: string; term: string; type: string; tex: string | null;
  row?: number; col?: number; src?: string; tgt?: string;
  bend?: number; swap?: boolean; dashed?: boolean; ok?: boolean; how?: string;
  range?: any; item?: any;
}
interface Spec { title: string; range: any; items: Item[] }

const TEX: Record<string, string> = {
  "ℤ": "\\mathbb{Z}", "ℕ": "\\mathbb{N}", "ℚ": "\\mathbb{Q}", "ℝ": "\\mathbb{R}", "ℂ": "\\mathbb{C}",
  "×": "\\times ", "→": "\\to ", "←": "\\leftarrow ", "↔": "\\leftrightarrow ", "⟶": "\\longrightarrow ", "⥤": "\\Rightarrow ",
  "∘": "\\circ ", "≫": "\\gg ", "⊗": "\\otimes ", "⊕": "\\oplus ", "≃": "\\simeq ", "≅": "\\cong ", "≌": "\\simeq ",
  "⁻¹": "^{-1}", "·": "\\cdot ", "•": "\\bullet ", "∣": "\\mid ", "≤": "\\le ", "≥": "\\ge ", "≠": "\\ne ",
  "∀": "\\forall ", "∃": "\\exists ", "∧": "\\wedge ", "∨": "\\vee ", "¬": "\\neg ", "λ": "\\lambda ", "↦": "\\mapsto ",
  "⟨": "\\langle ", "⟩": "\\rangle ", "∈": "\\in ", "⊆": "\\subseteq ", "∪": "\\cup ", "∩": "\\cap ", "⊤": "\\top ", "⊥": "\\bot ",
  "𝟙": "\\mathbb{1}", "𝟭": "\\mathbb{1}", "Λ": "\\Lambda ", "∑": "\\sum ", "∏": "\\prod ", "↑": "", "⇑": "",
  "α": "\\alpha ", "β": "\\beta ", "γ": "\\gamma ", "δ": "\\delta ", "ε": "\\varepsilon ", "η": "\\eta ", "θ": "\\theta ",
  "ι": "\\iota ", "κ": "\\kappa ", "μ": "\\mu ", "ν": "\\nu ", "π": "\\pi ", "ρ": "\\rho ", "σ": "\\sigma ", "τ": "\\tau ",
  "φ": "\\varphi ", "χ": "\\chi ", "ψ": "\\psi ", "ω": "\\omega ", "Γ": "\\Gamma ", "Δ": "\\Delta ", "Σ": "\\Sigma ", "Φ": "\\Phi ", "Ω": "\\Omega ",
  "{": "\\{", "}": "\\}", "#": "\\#", "%": "\\%", "&": "\\&", "$": "\\$", "~": "\\sim ", "\\": "\\backslash ", "_": "\\_",
};
const SUB = "₀₁₂₃₄₅₆₇₈₉";

// A pretty-printed Lean term as TeX math. Good enough for a default label;
// `tex r"..."` on the item overrides it.
export function texify(term: string, script = false): string {
  let out = "";
  const cs = Array.from(term.replace(/\s+/g, " "));
  for (let i = 0; i < cs.length; ) {
    const two = cs[i] + (cs[i + 1] ?? "");
    if (TEX[two] != null) { out += TEX[two]; i += 2; continue; }
    if (/[A-Za-z]/.test(cs[i])) {
      let j = i;
      while (j < cs.length && /[A-Za-z0-9_.'!?]/.test(cs[j])) j++;
      let word = cs.slice(i, j).join("");
      let sub = "";
      while (j < cs.length && SUB.includes(cs[j])) sub += SUB.indexOf(cs[j++]);
      const esc = word.replace(/_/g, "\\_");
      out += (word.length === 1 ? word : `\\mathrm{${esc}}`) + (sub ? `_{${sub}}` : "");
      i = j;
      continue;
    }
    if (SUB.includes(cs[i])) { out += `_{${SUB.indexOf(cs[i])}}`; i++; continue; }
    if (TEX[cs[i]] != null) out += TEX[cs[i]];
    else if (cs[i] === " ") {
      // A space is an application when it sits between two operands; around an operator it is nothing.
      if (/[A-Za-z0-9_'.)\]₀-₉]/.test(cs[i - 1] ?? "") && /[A-Za-z0-9(\[]/.test(cs[i + 1] ?? "")) out += "\\ ";
      else if (script) out += "\\,"; // TeX drops the space around operators in script size, where arrow labels are set
    }
    else if (cs[i].codePointAt(0)! < 128) out += cs[i];
    else out += "?";
    i++;
  }
  return out;
}

// Item k is drawn in the colour (1, 2, k + 3). Nothing else in the picture is
// that colour, so the colour says which SVG elements belong to which item.
const MAX_ITEMS = 250;

// One column and one row of the diagram's grid, in cm; and in TeX points,
// which are the SVG's units, for the page to turn a drag into coordinates.
const XCM = 4.2, YCM = 2.6;
const UNIT = { x: XCM * 28.3465, y: YCM * 28.3465 };

export function tikz(spec: Spec): string {
  const items = spec.items.slice(0, MAX_ITEMS);
  const name = new Map<string, string>();
  const n = (x: number) => Number(x.toFixed(4));
  const L: string[] = [
    "\\documentclass[tikz,border=8pt]{standalone}",
    "\\usepackage{amsmath,amssymb}",
    "\\usetikzlibrary{cd}",
    ...items.map((_, k) => `\\definecolor{k${k}}{RGB}{1,2,${k + 3}}`),
    "\\begin{document}",
    `\\begin{tikzpicture}[x=${XCM}cm,y=${YCM}cm]`,
  ];
  items.forEach((it, k) => {
    if (it.kind !== "obj") return;
    name.set(it.id, `n${k}`);
    L.push(`\\node[text=k${k}] (n${k}) at (${n(it.col!)},${n(-it.row!)}) {$${it.tex ?? texify(it.term)}$};`);
  });
  items.forEach((it, k) => {
    if (it.kind === "hom") {
      const a = name.get(it.src!), b = name.get(it.tgt!);
      if (!a || !b) return;
      const edge = [it.bend ? `/tikz/bend left=${n(it.bend)}` : "", it.dashed ? "dashed" : ""].filter(Boolean).join(", ");
      L.push(`\\path[commutative diagrams/.cd, every arrow, every label, /tikz/color=k${k}] (${a}) edge[${edge}] node[${it.swap ? "swap" : ""}] {$${it.tex ?? texify(it.term, true)}$} (${b});`);
    } else if (it.kind === "comm") {
      L.push(`\\node[text=k${k}] at (${n(it.col!)},${n(-it.row!)}) {$${it.tex ?? "\\circlearrowright"}$};`);
    }
  });
  L.push("\\end{tikzpicture}", "\\end{document}", "");
  return L.join("\n");
}

// pdftocairo's SVG, with every element tagged by the item it draws
// (`data-k`), colours turned into `currentColor`, and ids made unique so
// several diagrams can share a page.
export function tagSvg(svg: string, key: string): string {
  const colour = (v: string): string | null => {
    const m = v.match(/^rgb\(([\d.]+)%, ?([\d.]+)%, ?([\d.]+)%\)$/);
    if (!m) return null;
    const [r, g, b] = [m[1], m[2], m[3]].map((p) => Math.round(Number(p) * 2.55));
    if (r === 0 && g === 0 && b === 0) return "";
    if (r === 1 && g === 2 && b >= 3) return String(b - 3);
    return null;
  };
  return svg
    .replace(/<\?xml[^>]*\?>\s*/, "")
    .replace(/<(g|path|use|rect|circle|polygon)\b([^>]*?)(\/?)>/g, (tag, el, attrs, close) => {
      let k: string | null = null;
      const a = attrs.replace(/\b(fill|stroke)="(rgb\([^"]*\))"/g, (all: string, prop: string, v: string) => {
        const c = colour(v);
        if (c == null) return all;
        if (c !== "") k = c;
        return `${prop}="currentColor"`;
      });
      return `<${el}${a}${k != null ? ` data-k="${k}"` : ""}${close}>`;
    })
    .replace(/\bid="/g, `id="${key}-`)
    .replace(/href="#/g, `href="#${key}-`)
    .replace(/url\(#/g, `url(#${key}-`)
    .replace(/(<svg\b[^>]*?)\swidth="([\d.]+)pt" height="([\d.]+)pt"/, '$1 data-w="$2" data-h="$3"');
}

type Rendered = { svg?: string; error?: string };
const rendering = new Map<string, Promise<Rendered>>();

function render(src: string): Promise<Rendered> {
  const key = "d" + sha(src);
  let p = rendering.get(key);
  if (p) return p;
  p = (async () => {
    const dir = join(CACHE, "tex", key);
    const out = join(dir, "d.tagged.svg");
    if (existsSync(out)) return { svg: readFileSync(out, "utf8") };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "d.tex"), src);
    const tex = spawn(["tectonic", "--reruns", "0", "--chatter", "minimal", "d.tex"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const log = (await new Response(tex.stderr).text()) + (await new Response(tex.stdout).text());
    if ((await tex.exited) !== 0) {
      const lines = log.split("\n").filter((l) => /^error|^!|^l\.\d+/.test(l));
      return { error: (lines.length ? lines : log.trim().split("\n").slice(-6)).join("\n") };
    }
    const cairo = spawn(["pdftocairo", "-svg", "d.pdf", "d.svg"], { cwd: dir, stdout: "ignore", stderr: "pipe" });
    if ((await cairo.exited) !== 0) return { error: await new Response(cairo.stderr).text() };
    const svg = tagSvg(readFileSync(join(dir, "d.svg"), "utf8"), key);
    writeFileSync(out, svg);
    return { svg };
  })().catch((e) => ({ error: String(e?.message ?? e) }));
  rendering.set(key, p);
  p.then((r) => { if (r.error) rendering.delete(key); });
  if (rendering.size > 500) rendering.delete(rendering.keys().next().value!);
  return p;
}

// ---------- the pad ----------

const MARK = "⟦diagram⟧";
const lean = new Lean();
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    agent.stop();
    lean.stop();
    process.exit(0);
  });
}
lean.start();

// One finished check of one version of the buffer.
interface Checked {
  version: number;
  code: string;
  ms: number;
  failed: boolean;
  messages: Msg[];
  specs: Spec[];
  sources: string[];
  renders: Promise<Rendered>[];
  rendered: (Rendered | undefined)[]; // `renders`, as each one arrives
}

const pad = {
  code: "", // the buffer, as the page or the agent last set it
  known: false, // whether anyone has set it since the server started
  notes: "",
  last: null as Checked | null, // the latest finished check of Lean's current version
  // The buffer as the agent last read or wrote it. write_lean refuses to
  // overwrite a buffer the user changed after that.
  agentSeen: null as string | null,
  // The buffer at the end of the agent's last turn, for "has the user changed it since".
  afterTurn: null as string | null,
  // Whether the pad was put back from its history since the agent's last turn.
  restored: false,
};

// A range the prelude reported, moved from the document's lines to the buffer's.
const shift = (r: any) => (r ? { ...r, line: r.line - 1, endLine: r.endLine - 1 } : r);

function digest(ev: { version: number; ms: number; messages: Msg[]; failed?: boolean }, code: string): Checked {
  const specs: Spec[] = [];
  const messages = ev.messages.filter((x) => {
    if (x.severity !== "information" || !x.text.startsWith(MARK)) return true;
    try {
      const spec = JSON.parse(x.text.slice(MARK.length));
      spec.range = shift(spec.range);
      for (const it of spec.items) for (const k of ["range", "item", "decl", "at"]) it[k] = shift(it[k]);
      specs.push(spec);
    } catch {}
    return false;
  });
  const sources = specs.map(tikz);
  const renders = sources.map(render);
  const rendered: (Rendered | undefined)[] = sources.map(() => undefined);
  renders.forEach((p, i) => p.then((r) => { rendered[i] = r; }));
  return { version: ev.version, code, ms: ev.ms, failed: !!ev.failed, messages, specs, sources, renders, rendered };
}

// Waiting for a check to finish. Lean can report "done" more than once as
// trailing diagnostics arrive, so a waiter resolves once no more has come for
// SETTLE_MS, and after the diagrams' TeX is rendered.
type Outcome = { ok: true; checked: Checked } | { ok: false; reason: string };
const SETTLE_MS = 300;
interface Waiter { version: number; timer?: Timer; deadline: Timer; resolve: (o: Outcome) => void }
const waiters = new Set<Waiter>();

function settle(w: Waiter) {
  clearTimeout(w.timer);
  w.timer = setTimeout(async () => {
    const c = pad.last;
    if (!c || c.version !== w.version) return;
    await Promise.all(c.renders);
    if (!waiters.has(w)) return;
    if (lean.version !== w.version || pad.last !== c) {
      if (lean.version !== w.version) finishWaiter(w, { ok: false, reason: superseded });
      else settle(w); // another "done" came in while TeX ran
      return;
    }
    finishWaiter(w, { ok: true, checked: c });
  }, SETTLE_MS);
}

function finishWaiter(w: Waiter, o: Outcome) {
  if (!waiters.delete(w)) return;
  clearTimeout(w.timer);
  clearTimeout(w.deadline);
  w.resolve(o);
}

const superseded = "The buffer changed (the user edited it) before Lean finished checking this version. Call read_pad to see the buffer as it is now.";

function waitFor(version: number): Promise<Outcome> {
  return new Promise((resolve) => {
    const w: Waiter = {
      version, resolve,
      deadline: setTimeout(() => finishWaiter(w, { ok: false, reason: `Lean did not finish checking within ${(TIMEOUT_MS + 20000) / 1000} s.` }), TIMEOUT_MS + 20000),
    };
    waiters.add(w);
    if (lean.version !== version) finishWaiter(w, { ok: false, reason: superseded });
    else if (pad.last?.version === version && lean.finished) settle(w);
  });
}

// Sends a buffer to Lean. Every caller goes through here, so a new version
// supersedes whoever was waiting for an older one.
async function submit(code: string): Promise<number> {
  const v = await lean.check(code);
  for (const w of waiters) if (w.version < v) finishWaiter(w, { ok: false, reason: superseded });
  return v;
}

// The check of the buffer as it is now, starting one if nobody has.
async function current(): Promise<Outcome> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let v: number;
    if (pad.last && pad.last.code === pad.code && pad.last.version === lean.version && lean.finished && lean.code === pad.code) v = lean.version;
    else if (lean.code === pad.code && lean.ready) v = lean.version;
    else {
      try { v = await submit(pad.code); } catch (e: any) { return { ok: false, reason: String(e?.message ?? e) }; }
    }
    const o = await waitFor(v);
    if (o.ok || o.reason !== superseded) return o;
  }
  return { ok: false, reason: "The user keeps editing the buffer; Lean has not caught up. Try again in a moment." };
}

// ---------- sockets ----------

const sockets = new Set<any>();
const broadcast = (m: object) => { const s = JSON.stringify(m); for (const ws of sockets) ws.send(s); };

// There is one document, so one page drives it at a time: whichever sent the
// last buffer. `seq` is that page's own counter for the buffer.
let owner: { ws: any; seq: number; version: number } | null = null;
let lastProgress = 0;

lean.listener = (ev) => {
  if (ev.type === "down") {
    // Lean went away (it ran out of memory, or was killed). Start another; the page asks again when it is up.
    console.error("lean: the language server exited, starting another");
    broadcast({ type: "status", ready: false });
    for (const w of waiters) finishWaiter(w, { ok: false, reason: "The Lean server exited (out of memory, or killed). It is starting again; try again in a moment." });
    setTimeout(() => lean.start().then(() => broadcast({ type: "status", ready: lean.ready, error: lean.error })), 500);
    return;
  }
  if (ev.type === "progress") {
    for (const w of waiters) if (w.version === ev.version) clearTimeout(w.timer);
    if (!owner || ev.version !== owner.version) return;
    if (Date.now() - lastProgress < 80) return;
    lastProgress = Date.now();
    owner.ws.send(JSON.stringify({ type: "progress", seq: owner.seq, line: ev.line }));
    return;
  }
  const code = ev.version === lean.version ? lean.code ?? "" : "";
  const c = digest(ev, code);
  if (ev.version === lean.version) pad.last = c;
  for (const w of waiters) if (w.version === ev.version) settle(w);
  if (!owner || ev.version !== owner.version) return;
  const { ws, seq } = owner;
  ws.send(JSON.stringify({ type: "lean", seq, ms: c.ms, failed: c.failed, messages: c.messages, diagrams: c.specs.map((s, i) => ({ ...s, key: "d" + sha(c.sources[i]), tikz: c.sources[i], unit: UNIT })) }));
  c.renders.forEach(async (p, index) => {
    const out = await p;
    ws.send(JSON.stringify({ type: "svg", seq, index, key: "d" + sha(c.sources[index]), ...out }));
  });
};

// ---------- the agent's tools ----------

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const numbered = (code: string) => {
  const lines = code.split("\n");
  const w = String(lines.length).length;
  return lines.map((l, i) => `${String(i + 1).padStart(w)} | ${l}`).join("\n");
};
const one = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);

function counts(c: Checked) {
  const errors = c.messages.filter((m) => m.severity === "error").length;
  const warnings = c.messages.filter((m) => m.severity === "warning").length;
  return { errors, warnings };
}

// What Lean made of the buffer, for the agent. Lines are 1-based like the
// editor's gutter, columns 0-based.
async function report(c: Checked): Promise<string> {
  const lines = c.code.split("\n");
  const { errors, warnings } = counts(c);
  const infos = c.messages.length - errors - warnings;
  const rendered = await Promise.all(c.renders);
  const texErrors = rendered.filter((r) => r.error).length;
  const out: string[] = [];
  out.push(
    (errors ? `Lean: ${plural(errors, "error")}` : "Lean: no errors") +
    (warnings ? `, ${plural(warnings, "warning")}` : "") +
    (infos ? `, ${plural(infos, "info message")}` : "") +
    `. ${plural(c.specs.length, "diagram")}` +
    (texErrors ? `, ${texErrors} failed to render` : "") +
    `. (${c.ms} ms)`,
  );
  if (c.failed) out.push("The check did not finish: see the error below.");
  if (c.messages.length) {
    out.push("", "Messages (line:column, lines 1-based, columns 0-based):");
    const shown = c.messages.slice(0, 40);
    for (const m of shown) {
      const l = (m.line ?? 0) + 1;
      out.push(`- ${l}:${m.ch ?? 0} ${m.severity}: ${cut(m.text.trim(), 1500).replace(/\n/g, "\n    ")}`);
      const src = lines[m.line ?? 0];
      if (src != null && src.trim()) out.push(`    ${l} | ${src}`);
    }
    if (c.messages.length > shown.length) out.push(`- … and ${c.messages.length - shown.length} more`);
  }
  if (c.specs.length) {
    out.push("", "Diagrams:");
    c.specs.forEach((s, i) => {
      const r = s.range;
      out.push(`${i + 1}. "${s.title}" (lines ${r ? r.line + 1 : "?"}-${r ? r.endLine + 1 : "?"})`);
      for (const it of s.items) {
        const at = it.item ? it.item.line : null;
        const itemErrors = c.messages.filter((m) => m.severity === "error" && at != null && m.line! >= it.item.line && m.line! <= it.item.endLine);
        const where = at != null ? `line ${at + 1}: ` : "";
        const opts = [it.tex ? `tex "${it.tex}"` : "", it.bend ? `bend ${it.bend}` : "", it.swap ? "swap" : "", it.dashed ? "dashed" : ""].filter(Boolean).join(" ");
        let status: string;
        if (it.kind === "obj") status = itemErrors.length ? "ERROR" : "ok";
        else if (it.kind === "hom") status = it.ok ? `ok (${it.how})` : itemErrors.length ? `ERROR (${it.how ? `as a ${it.how}, ` : ""}endpoints do not match or the term does not elaborate)` : "ERROR";
        else status = it.ok ? "ok, a proof" : "ERROR, not a proof";
        if (it.kind === "obj") out.push(`   - ${where}obj ${it.id} at (${it.row}, ${it.col})${opts ? " " + opts : ""} := ${one(it.term)} : ${one(it.type)}  [${status}]`);
        else if (it.kind === "hom") out.push(`   - ${where}hom ${it.src} → ${it.tgt}${opts ? " " + opts : ""} := ${one(it.term)} : ${one(it.type)}  [${status}]`);
        else out.push(`   - ${where}comm at (${it.row}, ${it.col})${opts ? " " + opts : ""} := ${one(it.term)} : ${one(it.type)}  [${status}]`);
      }
      const rr = rendered[i];
      out.push(rr.error ? `   TeX failed: ${cut(rr.error.trim(), 600).replace(/\n/g, "\n     ")}` : "   TeX: rendered.");
    });
  }
  return out.join("\n");
}

const result = (text: string, isError = false): ToolResult => ({ text, isError });

function setBuffer(code: string) {
  pad.code = code;
  pad.known = true;
  pad.agentSeen = code;
  broadcast({ type: "buffer", code });
  saveSoon();
}

async function writeAndCheck(code: string, what: string): Promise<ToolResult> {
  setBuffer(code);
  let v: number;
  try { v = await submit(code); } catch (e: any) { return result(`${what}, but Lean could not check it: ${e?.message ?? e}`, true); }
  const o = await waitFor(v);
  if (!o.ok) return result(`${what}. ${o.reason}`, true);
  return result(`${what}. ` + (await report(o.checked)));
}

async function callTool(name: string, args: any): Promise<ToolResult> {
  args ??= {};
  switch (name) {
    case "read_pad": {
      const o = await current();
      pad.agentSeen = pad.code;
      const head = [
        `Notes:\n${pad.notes.trim() ? pad.notes : "(empty)"}`,
        "",
        pad.code.trim() ? `Lean buffer (line numbers are the editor's, 1-based; the buffer is checked on top of \`import Mathlib\` and the diagram prelude):\n${numbered(pad.code)}` : "Lean buffer: (empty)",
        "",
      ].join("\n");
      if (!o.ok) return result(`${head}Lean report unavailable: ${o.reason}`, false);
      const r = await report(o.checked);
      return result(`${r.split("\n")[0]}\n\n${head}${r}`);
    }
    case "write_lean": {
      if (typeof args.code !== "string") return result("write_lean needs `code`, the whole new buffer, as a string.", true);
      if (pad.code.trim() && pad.agentSeen !== pad.code)
        return result("Not written: the user has edited the buffer since you last read it. Call read_pad, then make your change again (edit_lean keeps their edits).", true);
      if (/^\s*import\s/m.test(args.code))
        return result("Not written: the buffer must not contain `import` lines. It is already checked on top of `import Mathlib` and the diagram prelude.", true);
      return writeAndCheck(args.code, `Wrote the buffer (${plural(args.code.split("\n").length, "line")})`);
    }
    case "edit_lean": {
      const old = args.old, nu = args.new;
      if (typeof old !== "string" || typeof nu !== "string") return result("edit_lean needs `old` and `new`, both strings.", true);
      if (!old) return result("`old` is empty. Use write_lean to fill an empty buffer.", true);
      const n = pad.code.split(old).length - 1;
      if (n === 0) return result("Not edited: `old` does not occur in the buffer. It must match exactly, whitespace included. Call read_pad to see the buffer as it is now.", true);
      if (n > 1 && !args.replace_all) return result(`Not edited: \`old\` occurs ${n} times. Include more surrounding text to pick one, or pass replace_all: true.`, true);
      const code = args.replace_all ? pad.code.split(old).join(nu) : pad.code.replace(old, () => nu);
      if (/^\s*import\s/m.test(code) && !/^\s*import\s/m.test(pad.code))
        return result("Not edited: the buffer must not contain `import` lines. It is already checked on top of `import Mathlib` and the diagram prelude.", true);
      const at = pad.code.slice(0, pad.code.indexOf(old)).split("\n").length;
      return writeAndCheck(code, `Edited ${n > 1 ? `${n} places` : `at line ${at}`}`);
    }
    case "goal_at":
    case "hover_at": {
      const line = Number(args.line), column = Number(args.column);
      const total = pad.code.split("\n").length;
      if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 0) return result("`line` (1-based) and `column` (0-based) must be integers.", true);
      if (line > total) return result(`The buffer has ${total} lines.`, true);
      const o = await current();
      if (!o.ok) return result(o.reason, true);
      const src = pad.code.split("\n")[line - 1];
      const p = { line: line - 1, ch: column };
      if (name === "goal_at") {
        const goals = await lean.goal(p);
        if (!goals) return result(`No goal at ${line}:${column}. Put the position inside a tactic block.\n    ${line} | ${src}`);
        if (!goals.length) return result(`No goals left at ${line}:${column}: the proof is complete there.`);
        return result(`${plural(goals.length, "goal")} at ${line}:${column}:\n\n${goals.join("\n\n")}`);
      }
      const h = await lean.hover(p);
      if (!h) return result(`Nothing to show at ${line}:${column}.\n    ${line} | ${src}`);
      return result(`Hover at ${line}:${column}:\n${cut(h.text, 4000)}`);
    }
  }
  return result(`There is no tool named ${name}.`, true);
}

// The compact snapshot that starts every user turn sent to the agent.
function snapshot(selection: Selection | null): string {
  const out = ["<pad>", "Notes (in full):", pad.notes.trim() ? pad.notes : "(empty)"];
  if (selection?.text?.trim()) out.push("", `The user has selected this in the ${selection.from === "lean" ? "Lean buffer" : "notes"}:`, selection.text);
  const c = pad.last;
  let status: string;
  if (!lean.ready) status = lean.error ? `Lean is not running: ${lean.error.split("\n")[0]}` : "Lean is starting.";
  else if (!pad.code.trim()) status = "The Lean buffer is empty.";
  else if (!c || c.code !== pad.code) status = "Lean is checking the buffer.";
  else {
    const { errors } = counts(c);
    status = `Lean: ${plural(errors, "error")}, ${plural(c.specs.length, "diagram")}.`;
  }
  const changed = pad.restored ? "The user has put the pad back to an earlier point in its history: the notes, the buffer and this conversation are as they were then, and the buffer may not be what you last wrote. Read the pad before editing." : pad.afterTurn == null ? "This is your first turn since catpad started or the conversation was reset; read the pad before editing." : pad.afterTurn === pad.code ? "The user has not changed the buffer since your last turn." : "The user has changed the buffer since your last turn.";
  out.push("", `${status} ${changed}`, "</pad>");
  return out.join("\n");
}

const agent = new Agent({
  port: PORT,
  cacheDir: CACHE,
  call: callTool,
  snapshot,
  broadcast: (ev: AgentEvent) => broadcast({ type: "agent", ev }),
  onTurnEnd: () => { pad.afterTurn = pad.code; pad.restored = false; },
  // A turn is a commit: what was asked, and everything the agent did about it.
  onIdle: () => {
    const asked = [...agent.log].reverse().find((ev) => ev.kind === "user") as { text: string } | undefined;
    const said = one(asked?.text ?? "");
    void save("agent", "Agent: " + (said.length > 72 ? said.slice(0, 71) + "…" : said));
  },
});

// ---------- history ----------
//
// The pad is committed as a whole (see history.ts) at the moments where its
// four parts agree: when the agent finishes a turn, when the user asks for a
// commit, and when the user has edited and then stopped for a while. What is
// not committed yet is committed before anything replaces it: before a turn
// starts, before a new conversation, before a restore.

const history = new History(DB);
const IDLE_MS = 20000; // how long after the last edit an edit commits itself

// What Lean and TeX made of the buffer as it is now, if they have finished.
function checkNow(): Check | null {
  const c = pad.last;
  if (!c || c.code !== pad.code || c.rendered.some((r) => !r)) return null;
  return {
    ms: c.ms, failed: c.failed, messages: c.messages,
    diagrams: c.specs.map((s, i) => ({ ...s, key: "d" + sha(c.sources[i]), tikz: c.sources[i], unit: UNIT, ...c.rendered[i] })),
  };
}

const historyNow = () => ({ type: "history", head: history.head, branch: history.branch, branches: history.branches(), commits: history.list() });
const announce = () => broadcast(historyNow());

// Commits the pad as it is this instant, with the check only if it is ready.
// Returns whether there was anything to commit.
function record(kind: Kind, message?: string): boolean {
  if (!pad.known || agent.busy) return false;
  let c;
  try { c = history.commit({ notes: pad.notes, code: pad.code, log: agent.log, check: checkNow(), agent: agent.state() }, kind, message); }
  catch (e: any) { console.error("history: could not commit:", e?.message ?? e); return false; }
  if (c) announce();
  return !!c;
}

// Commits once Lean and TeX have caught up with the buffer, so that the commit
// has its diagrams. One at a time, in the order asked.
let saving: Promise<unknown> = Promise.resolve();
let idle: Timer | undefined;
function save(kind: Kind, message?: string): Promise<boolean> {
  clearTimeout(idle);
  const p = saving.then(async () => {
    if (agent.busy) return false;
    if (lean.ready && pad.code.trim()) await current();
    return record(kind, message);
  }).catch(() => false);
  saving = p;
  return p;
}
function saveSoon() {
  clearTimeout(idle);
  idle = setTimeout(() => void save("edit"), IDLE_MS);
}

// Puts the pad back to a commit: notes, buffer, conversation and diagrams
// together, and the agent's own context with them, so that it knows what it
// knew at that commit and nothing that came after. Returns why not, or null
// when it is done.
function checkout(id: string): string | null {
  if (agent.busy) return "The agent is working. Stop it first, or wait.";
  const t = history.get(id);
  if (!t) return "That commit is not in the history.";
  clearTimeout(idle);
  record("edit"); // whatever is not committed yet, so a restore loses nothing
  history.checkout(id);
  pad.notes = t.notes;
  pad.code = t.code;
  pad.known = true;
  pad.agentSeen = null;
  pad.afterTurn = null;
  pad.restored = true;
  agent.restore(t.log as AgentEvent[], t.agent);
  broadcast({ type: "restore", id, notes: t.notes, code: t.code, log: agent.log, check: t.check });
  announce();
  return null;
}

// The pad starts where it was left: HEAD's conversation, notes and buffer.
// A page that connects brings its own notes and buffer, and those win.
{
  const t = history.head && history.get(history.head);
  if (t) {
    pad.notes = t.notes;
    pad.code = t.code;
    pad.known = true;
    agent.restore(t.log as AgentEvent[], t.agent);
  }
}

// ---------- MCP ----------

// A minimal MCP server over streamable HTTP: JSON-RPC in, plain JSON out, no
// SSE stream and no sessions. The Claude Code backend reaches the tools this
// way, and so can any MCP client the user attaches.
const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

async function mcpOne(m: any, own: boolean): Promise<object | null> {
  const id = m?.id;
  const ok = (r: object) => ({ jsonrpc: "2.0", id, result: r });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return id === undefined ? null : fail(-32600, "Invalid Request");
  if (id === undefined) return null; // a notification: notifications/initialized, notifications/cancelled, ...
  switch (m.method) {
    case "initialize": {
      const want = m.params?.protocolVersion;
      return ok({
        protocolVersion: MCP_VERSIONS.includes(want) ? want : MCP_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "catpad", version: "0.1.0" },
        // catpad's own Claude Code agent has the prompt as its system prompt already.
        ...(own ? {} : { instructions: readPrompt() }),
      });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
    case "tools/call": {
      const name = m.params?.name;
      if (!TOOL_NAMES.has(name)) return fail(-32602, `Unknown tool: ${name}`);
      let r: ToolResult;
      try { r = await callTool(name, m.params?.arguments ?? {}); } catch (e: any) { r = { text: String(e?.message ?? e), isError: true }; }
      return ok({ content: [{ type: "text", text: r.text }], isError: r.isError });
    }
    default: return fail(-32601, `Method not found: ${m.method}`);
  }
}

async function mcp(req: Request): Promise<Response> {
  // Only local, non-browser clients. A page in the browser always sends Origin;
  // DNS rebinding shows up as a foreign Host.
  if (req.headers.get("origin") != null) return new Response("forbidden: browser requests are not accepted", { status: 403 });
  const host = req.headers.get("host");
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return new Response("forbidden: bad Host", { status: 403 });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return new Response("expected application/json", { status: 415 });
  let body: any;
  try { body = await req.json(); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 }); }
  const own = new URL(req.url).searchParams.get("client") === "catpad-agent";
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => mcpOne(m, own)))).filter(Boolean);
    return out.length ? Response.json(out) : new Response(null, { status: 202 });
  }
  const out = await mcpOne(body, own);
  return out ? Response.json(out) : new Response(null, { status: 202 });
}

// ---------- HTTP ----------

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".lean": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2" };

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 255,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      // Only this server's own page may talk to Lean: any other page open in the
      // same browser could otherwise open this socket and have code elaborated.
      const origin = req.headers.get("origin");
      if (origin !== `http://127.0.0.1:${PORT}` && origin !== `http://localhost:${PORT}`) return new Response("forbidden", { status: 403 });
      return server.upgrade(req) ? undefined : new Response("expected a WebSocket", { status: 400 });
    }
    if (url.pathname === "/mcp") {
      server.timeout(req, 0); // a tool call waits for Lean, which can take a minute
      return mcp(req);
    }
    if (url.pathname === "/api/status") return Response.json({ ready: lean.ready, error: lean.error, leanDir: LEAN_DIR, sandbox: SANDBOX, agent: agent.info });
    const path = url.pathname === "/" ? "/web/index.html" : url.pathname.startsWith("/examples/") ? url.pathname : "/web" + url.pathname;
    if (path.includes("..")) return new Response("no", { status: 400 });
    const file = Bun.file(join(HERE, path));
    if (!(await file.exists())) return new Response("not found", { status: 404 });
    const ext = path.slice(path.lastIndexOf("."));
    return new Response(file, { headers: { "content-type": TYPES[ext] ?? "application/octet-stream", "cache-control": "no-store" } });
  },
  websocket: {
    idleTimeout: 0,
    maxPayloadLength: 8 << 20,
    open(ws) {
      sockets.add(ws);
      ws.send(JSON.stringify({ type: "status", ready: lean.ready, error: lean.error }));
      ws.send(JSON.stringify({ type: "hello", agent: agent.info, log: agent.log, busy: agent.busy, pad: pad.known ? { code: pad.code, notes: pad.notes } : null }));
      ws.send(JSON.stringify(historyNow()));
    },
    close(ws) {
      sockets.delete(ws);
      if (owner?.ws === ws) owner = null;
    },
    async message(ws, raw) {
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      const pos = (): Pos | null => (Number.isInteger(m.line) && Number.isInteger(m.ch) && m.line >= 0 && m.ch >= 0 ? { line: m.line, ch: m.ch } : null);
      if (m.type === "check" && typeof m.code === "string") {
        if (m.code !== pad.code || !pad.known) saveSoon();
        pad.code = m.code;
        pad.known = true;
        try {
          // Set before the text is sent: Lean can answer before `check` returns.
          owner = { ws, seq: m.seq, version: -1 };
          const v = await submit(m.code);
          if (owner?.ws === ws && owner.seq === m.seq) owner.version = v;
        } catch (e: any) {
          ws.send(JSON.stringify({ type: "lean", seq: m.seq, ms: 0, failed: true, messages: [{ severity: "error", text: String(e.message ?? e), line: 0, ch: 0 }], diagrams: [] }));
        }
      } else if (m.type === "hover" && pos()) {
        ws.send(JSON.stringify({ type: "hover", id: m.id, hover: await lean.hover(pos()!) }));
      } else if (m.type === "goal" && pos()) {
        ws.send(JSON.stringify({ type: "goal", id: m.id, goals: await lean.goal(pos()!) }));
      } else if (m.type === "complete" && pos() && typeof m.prefix === "string") {
        ws.send(JSON.stringify({ type: "complete", id: m.id, items: await lean.complete(pos()!, m.prefix) }));
      } else if (m.type === "notes" && typeof m.text === "string") {
        if (m.text !== pad.notes || !pad.known) saveSoon();
        pad.notes = m.text;
        pad.known = true;
      } else if (m.type === "agent" && typeof m.text === "string") {
        const sel = m.selection && (m.selection.from === "notes" || m.selection.from === "lean") && typeof m.selection.text === "string" ? (m.selection as Selection) : null;
        // The user's own edits are a commit of their own, apart from what the agent is about to do.
        if (!agent.busy && m.text.trim()) { clearTimeout(idle); record("edit"); }
        const err = agent.send(m.text, sel);
        if (err) ws.send(JSON.stringify({ type: "agent", ev: { kind: "error", text: err } }));
      } else if (m.type === "agent-stop") {
        agent.stop();
      } else if (m.type === "agent-reset") {
        // The conversation that is about to go stays in the history.
        if (!agent.busy) record("edit");
        agent.reset();
        pad.agentSeen = null;
        pad.afterTurn = null;
        pad.restored = false;
        saveSoon();
      } else if (m.type === "commit") {
        const note = (text: string) => ws.send(JSON.stringify({ type: "history-note", text }));
        if (agent.busy) return note("The agent is working. Its turn is committed when it ends.");
        const said = typeof m.message === "string" ? m.message.slice(0, 200).trim() : "";
        if (await save("manual", said)) return note("Committed.");
        // Nothing has changed since the pad last committed itself: the message is for that commit.
        if (!said || !history.head) return note("Nothing to commit: the pad is as HEAD has it.");
        history.rename(history.head, said);
        announce();
        note("Nothing has changed since HEAD, so HEAD got your message.");
      } else if (m.type === "branch-rename" && typeof m.from === "string" && typeof m.to === "string") {
        const err = history.renameBranch(m.from, m.to);
        if (err) ws.send(JSON.stringify({ type: "history-note", text: err }));
        else announce();
      } else if (m.type === "checkout" && typeof m.id === "string") {
        const err = checkout(m.id);
        if (err) ws.send(JSON.stringify({ type: "history-note", text: err }));
      }
    },
  },
});

console.log(`catpad: http://127.0.0.1:${PORT}/   (Lean from ${LEAN_DIR}, sandbox: ${SANDBOX ?? "none, NOT sandboxed"}, agent: ${agent.info.backend}${agent.info.backend !== "none" ? ` (${agent.info.label})` : ""}, MCP: http://127.0.0.1:${PORT}/mcp)`);
