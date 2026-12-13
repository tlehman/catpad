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
// Information runs both ways along one line, and through the same stations:
//
//   notes ─▶ agent ─▶ buffer ─▶ Lean ─▶ spec ─▶ TikZ ─▶ picture      (left to right)
//   agent ◀─ report ◀─ states ◀─ Lean ◀─ buffer ◀─ op ◀─ picture     (right to left)
//
// Left to right is derivation: each station is computed from the one before
// it and from nothing else. Right to left is editing: a drawing operation on
// the picture is carried out on the spec and printed into the buffer
// (draw.ts), and from there it goes left to right again like any other edit.
// So the picture is never changed directly, a drawing is checked by the same
// Lean as typing, and the buffer stays the one thing that is stored.
//
// Whoever changes the buffer (the user typing, the user drawing, the agent, a
// restore from the history) goes through `setCode`, which is also where the
// history hears of it. The states everything here can be in are named in
// web/machine.js.
//
//   CATPAD_LEAN_DIR   a built Lake project with Mathlib, to use instead of
//                     ./lean (setup.ts)
//   CATPAD_SANDBOX=0  run Lean without a sandbox (bwrap on Linux, sandbox-exec on macOS)
//   CATPAD_DATA       catpad's own files: its settings (see paths.ts)
//   CATPAD_PROJECTS   the projects and their histories, default ~/catpad (see paths.ts)
//   CATPAD_DEBUG=1    log what the language server and the agent report
//   LEAN_TIMEOUT_MS   how long one check may take (60000)
//   PORT              8792
// and the agent's, in agent.ts.
import { spawn, type Subprocess } from "bun";
import { createHash } from "crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { delimiter, join } from "path";
import { pathToFileURL } from "url";
import { Agent, BACKENDS, probeAgents, readPrompt, readTemplate, settingsForPage, testChoice, TOOLS, TOOL_NAMES, type AgentChoice, type AgentEvent, type Selection, type ToolResult } from "./agent";
import { applyOp, diagramHead, itemLine, resolveRequest, type Item, type Op, type Spec } from "./draw";
import { fillTemplate, loadTemplates, route, routerStatus, startRouter, type RouteCtx } from "./router";
import { History, type Check, type Kind } from "./history";
import { DATA, PROJECTS, ROOT, VERSION } from "./paths";
import { drawTools, leanSource, requirements } from "./setup";
import { claim } from "./lock";
import { parseProject, Projects, serializeProject, type ProjectInfo } from "./projects";
import { diagramState, machine, stateOf, tallyText } from "./web/machine.js";

// Where Lean and Mathlib are: a Lake project (setup.ts).
const leanWhere = () => leanSource()?.project ?? null;
const PORT = Number(process.env.PORT ?? 8792);
const CACHE = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "catpad");
// Whether catpad fetches Mathlib into a Lake project that has none. run.sh
// does that before it starts the server, so this is off unless asked for.
const AUTO_SETUP = !!process.env.CATPAD_AUTO_SETUP && process.env.CATPAD_AUTO_SETUP !== "0";

// One server per data directory (lock.ts).
{
  const c = claim(DATA, PORT);
  if (!c.ok) {
    console.error(`catpad is already running on the projects in ${DATA} (process ${c.pid}${c.port ? `, http://127.0.0.1:${c.port}/` : ""}). Stop it first, or set CATPAD_DATA to another directory.`);
    process.exit(1);
  }
}
const DEBUG = !!process.env.CATPAD_DEBUG && process.env.CATPAD_DEBUG !== "0";
const BWRAP = ["/usr/bin/bwrap", "/bin/bwrap"].find((p) => existsSync(p));
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const WIN = process.platform === "win32";
// Lean's own executable, and the PATH it runs with (its toolchain's bin, and the system's).
const leanExe = (sysroot: string) => join(sysroot, "bin", WIN ? "lean.exe" : "lean");
const leanPATH = (sysroot: string) => [join(sysroot, "bin"), WIN ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : "/usr/bin"].join(delimiter);
// bubblewrap can be installed and still not able to make a sandbox: some
// distributions keep user namespaces from programs they have no profile for.
// Lean would then never start, so the sandbox is tried once, as it is used below.
function bwrapWorks(): boolean {
  if (!BWRAP) return false;
  try {
    const r = Bun.spawnSync([
      BWRAP, "--unshare-all", "--die-with-parent", "--ro-bind", "/usr", "/usr",
      ...["/lib", "/lib64", "/bin"].flatMap((d) => (existsSync(d) ? ["--symlink", `usr${d}`, d] : [])),
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "/usr/bin/true",
    ], { stdout: "ignore", stderr: "pipe" });
    if (r.exitCode !== 0) console.error(`lean: bubblewrap is installed and cannot make a sandbox here (${r.stderr.toString().trim().split("\n")[0]}). Lean runs without one.`);
    return r.exitCode === 0;
  } catch {
    return false;
  }
}
const SANDBOX: "bwrap" | "sandbox-exec" | null =
  process.env.CATPAD_SANDBOX === "0" ? null
  : process.platform === "linux" && bwrapWorks() ? "bwrap"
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

// `roots`: the directories Lean reads from, for the sandbox to let it.
interface LeanEnv { leanPath: string; sysroot: string; prelude: string; roots: string[] }

// What Lean is doing while it is neither ready nor failed, for the page to say.
let leanNote: string | null = null;

// Fetches Mathlib into the Lean project: `lake update`, whose post-update hook
// downloads Mathlib's prebuilt cache (several GB, once). A project directory
// that does not exist yet is made from the lakefile and toolchain catpad ships.
async function setupLean(LEAN_DIR: string) {
  mkdirSync(LEAN_DIR, { recursive: true });
  if (!existsSync(join(LEAN_DIR, "lakefile.lean")))
    for (const f of ["lakefile.toml", "lean-toolchain"]) if (!existsSync(join(LEAN_DIR, f))) copyFileSync(join(ROOT, "lean", f), join(LEAN_DIR, f));
  leanNote = "Setting up Lean: downloading Mathlib and its cache (several GB, once)";
  console.log(`lean: running lake update in ${LEAN_DIR}. ${leanNote}.`);
  const p = spawn(["lake", "update"], { cwd: LEAN_DIR, stdout: "pipe", stderr: "pipe" });
  const tail: string[] = [];
  const watch = async (s: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const chunk of s) for (const line of dec.decode(chunk, { stream: true }).split(/\r|\n/)) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > 20) tail.shift();
      leanNote = `Setting up Lean (once): ${line.trim().slice(0, 120)}`;
    }
  };
  await Promise.all([watch(p.stdout), watch(p.stderr)]);
  const code = await p.exited;
  leanNote = null;
  if (code !== 0) throw new Error(`lake update failed in ${LEAN_DIR}:\n${tail.join("\n")}`);
}

// LEAN_PATH and the toolchain as Lake sets them for a Lake project.
async function projectEnv(LEAN_DIR: string): Promise<{ leanPath: string; sysroot: string }> {
  const setup = `cd ${LEAN_DIR} && lake exe cache get && lake build`;
  const hasLakefile = () => ["lakefile.toml", "lakefile.lean"].some((f) => existsSync(join(LEAN_DIR, f)));
  if (!Bun.which("lake")) throw new Error(`There is no \`lake\` on PATH to run the Lean project ${LEAN_DIR}. Install elan: see the README.`);
  if (AUTO_SETUP && (!hasLakefile() || !existsSync(join(LEAN_DIR, ".lake/packages/mathlib")))) await setupLean(LEAN_DIR);
  if (!existsSync(LEAN_DIR)) throw new Error(`The Lean project ${LEAN_DIR} does not exist. Set CATPAD_LEAN_DIR to a Lake project with Mathlib built.`);
  if (!hasLakefile())
    throw new Error(`${LEAN_DIR} has no lakefile, so it is not a Lake project. Set CATPAD_LEAN_DIR to a Lake project with Mathlib built.`);
  // Without this check `lake env` would start cloning Mathlib, silently, for many minutes.
  if (!existsSync(join(LEAN_DIR, ".lake/packages/mathlib")))
    throw new Error(`Mathlib is not downloaded in ${LEAN_DIR}. Run: ${setup}`);
  // Lake's environment, printed by this same bun, so it needs no shell (there is none on Windows).
  const p = spawn(["lake", "env", process.execPath, "-e", 'process.stdout.write(process.env.LEAN_PATH + "\\n" + process.env.LEAN_SYSROOT)'], { cwd: LEAN_DIR, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_BE_BUN: "1" } });
  const text = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(`lake env failed in ${LEAN_DIR}: ${await new Response(p.stderr).text()}`);
  const [leanPath, sysroot] = text.split("\n");
  if (!leanPath.split(delimiter).some((d) => d && existsSync(join(d, "Mathlib.olean"))))
    throw new Error(`Mathlib is not built in ${LEAN_DIR} (no Mathlib.olean on its LEAN_PATH). Run: ${setup}`);
  return { leanPath, sysroot };
}

// Lean and Mathlib, from a Lake project (setup.ts), plus
// lean/Prelude.lean compiled to a module named Diagram (once per version of it).
async function leanEnv(): Promise<LeanEnv> {
  const from = leanSource();
  if (!from) throw new Error("There is no `lake` on PATH. Install elan (see the README), then start catpad again.");
  const { leanPath, sysroot } = await projectEnv(from.project);
  const roots = [sysroot, from.project];
  const src = readFileSync(join(ROOT, "lean/Prelude.lean"), "utf8");
  const prelude = join(CACHE, "lean", sha(src + leanPath + sysroot));
  if (!existsSync(join(prelude, "Diagram.olean"))) {
    mkdirSync(prelude, { recursive: true });
    copyFileSync(join(ROOT, "lean/Prelude.lean"), join(prelude, "Diagram.lean"));
    const t = Date.now();
    console.log("lean: compiling the prelude (once per version of it)...");
    const c = spawn([leanExe(sysroot), "-o", "Diagram.olean.part", "-i", "Diagram.ilean", "Diagram.lean"], { cwd: prelude, env: { ...(WIN ? process.env : {}), LEAN_PATH: leanPath, LEAN_SYSROOT: sysroot, PATH: leanPATH(sysroot) }, stdout: "pipe", stderr: "pipe" });
    const out = (await new Response(c.stdout).text()) + (await new Response(c.stderr).text());
    if ((await c.exited) !== 0) throw new Error("lean/Prelude.lean doesn't compile:\n" + out);
    await Bun.write(join(prelude, "Diagram.olean"), Bun.file(join(prelude, "Diagram.olean.part")));
    console.log(`lean: compiled the prelude in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
  return { leanPath, sysroot, prelude, roots };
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

type Listener = (ev: { type: "progress"; version: number; line: number } | { type: "partial"; version: number; ms: number; messages: Msg[] } | { type: "confirmed"; version: number } | { type: "done"; version: number; ms: number; messages: Msg[]; failed?: boolean } | { type: "down" }) => void;

// When the message that led to this check arrived (performance.now()); see `timings`.
let tRecv = 0;

// One `lean --server` and one document in it.
class Lean {
  private env!: LeanEnv;
  private proc: Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private nextId = 0;
  private pending = new Map<number, (r: any) => void>();
  private uri = "";
  // The process: stopped → starting → ready → stopped again when it exits or
  // is killed. A start that fails is `failed`, and can be tried again.
  private life = machine("lean", "stopped", {
    stopped: { START: "starting", FAIL: "failed" },
    starting: { UP: "ready", FAIL: "failed", EXIT: "stopped" },
    ready: { EXIT: "stopped" },
    failed: { START: "starting", EXIT: "failed" },
  });
  // The document in it: closed until the first buffer is sent, then
  // elaborating, then elaborated, and elaborating again with every new text
  // (or when Lean finds it has more to do after all).
  private doc = machine("document", "closed", {
    closed: { SEND: "elaborating" },
    elaborating: { SEND: "elaborating", MORE: "elaborating", DONE: "elaborated", CLOSE: "closed" },
    elaborated: { SEND: "elaborating", MORE: "elaborating", DONE: "elaborated", CLOSE: "closed" },
  });
  version = 0;
  private sentAt = 0;
  private took = 0;
  private text = "";
  private diagnostics: any[] = [];
  // When (performance.now()) the stages of the current version happened, for `timings`.
  barrier = false; // whether Lean has said it sent every diagnostic of the current version
  stamp = { recv: 0, sent: 0, diag: 0, idle: 0, done: 0 };
  private doneTimer: Timer | undefined;
  private watchdog: Timer | undefined;
  error: string | null = null;
  listener: Listener = () => {};

  private starting: Promise<void> | null = null;

  // The buffer Lean has now (or is checking), and whether it has finished with it.
  get code(): string | null { return this.doc.is("closed") ? null : this.text.slice(HEADER.length); }
  get finished(): boolean { return this.doc.is("elaborated"); }
  get ready(): boolean { return this.life.is("ready"); }
  get phase(): string { return this.life.state; }

  // Starts Lean unless it is running. Callers that arrive while it is starting wait for the same start.
  start(): Promise<void> {
    if (this.ready && this.proc) return Promise.resolve();
    return (this.starting ??= (async () => {
      this.life.send("START");
      try {
        this.env ??= await leanEnv();
        await this.spawn();
        this.life.send("UP");
        this.error = null;
      } catch (e: any) {
        this.life.send("FAIL");
        this.error = String(e.message ?? e);
        console.error(this.error);
      } finally {
        this.starting = null;
      }
    })());
  }

  private async spawn() {
    const { leanPath, sysroot, prelude, roots } = this.env;
    const env = { LEAN_PATH: [leanPath, prelude].join(delimiter), LEAN_SYSROOT: sysroot, HOME: "/tmp", PATH: leanPATH(sysroot) };
    const lean = leanExe(sysroot);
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
        ...roots.flatMap(ro), ...ro(prelude), ...ro("/etc/localtime"),
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--chdir", "/tmp", "--clearenv",
        ...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v]),
        lean, "--server",
      ];
      procEnv = {};
    } else if (SANDBOX === "sandbox-exec") {
      const readable = [...roots, prelude, ...leanPath.split(delimiter).filter(Boolean)];
      cmd = [SANDBOX_EXEC, "-p", seatbeltProfile(readable), lean, "--server"];
      procEnv = { ...env, HOME: real(tmpdir()) };
    } else {
      cmd = [lean, "--server"];
      // Windows has no sandbox for Lean, and its programs want the rest of the environment (SystemRoot, TEMP).
      procEnv = WIN ? { ...(process.env as Record<string, string>), ...env, HOME: homedir() } : { ...env, HOME: homedir() };
    }
    // Outside bubblewrap the document sits in a directory with no lakefile,
    // so the server takes its search path from LEAN_PATH.
    const cwd = SANDBOX === "bwrap" ? "/tmp" : prelude;
    this.uri = SANDBOX === "bwrap" ? `file://${cwd}/Catpad.lean` : pathToFileURL(join(cwd, "Catpad.lean")).href;
    const proc = spawn(cmd, { cwd: prelude, env: procEnv, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.proc = proc;
    this.doc.send("CLOSE");
    this.text = "";
    this.pending.clear();
    this.read(proc);
    proc.exited.then(() => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.life.send("EXIT");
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
    this.life.send("EXIT");
    this.doc.send("CLOSE");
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
      this.stamp.diag = performance.now();
      if (DEBUG && this.barrier && this.finished) console.log(`lean: LATE diagnostics for v${this.version} after waitForDiagnostics`);
      if (this.finished) this.finish();
      else this.listener({ type: "partial", version: this.version, ms: Date.now() - this.sentAt, messages: this.mapped() });
    } else if (m.method === "$/lean/fileProgress" && m.params.textDocument.version === this.version) {
      const processing: any[] = m.params.processing;
      clearTimeout(this.doneTimer);
      if (processing.length) {
        this.doc.send("MORE");
        this.stamp.idle = 0;
        this.barrier = false;
        this.listener({ type: "progress", version: this.version, line: Math.max(0, Math.min(...processing.map((p) => p.range.start.line)) - 1) });
      } else {
        // Nothing left to elaborate. The last diagnostics can trail this by a moment.
        this.stamp.idle = performance.now();
        this.doneTimer = setTimeout(() => { if (this.doc.send("DONE")) this.finish(); }, 40);
        // Lean can say when it has sent the last diagnostic of this version
        // (waitForDiagnostics, about 75 ms after the progress ends: later than the timer,
        // so it does not end the check, but it lets a waiter stop waiting for more).
        const v = this.version, idleAt = this.stamp.idle;
        this.request("textDocument/waitForDiagnostics", { uri: this.uri, version: v }).then((r) => {
          if (DEBUG) console.log(`lean: waitForDiagnostics v${v} ${r == null ? "failed" : "answered"} ${Math.round(performance.now() - idleAt)} ms after idle`);
          if (r == null || v !== this.version || idleAt !== this.stamp.idle) return;
          this.barrier = true;
          this.listener({ type: "confirmed", version: v });
        });
      }
    }
  }

  // The diagnostics Lean has sent for this version, as the page and the agent have them.
  private mapped(): Msg[] {
    return this.diagnostics
      .filter((d) => d.severity !== 4)
      .map((d) => ({
        severity: d.severity === 1 ? "error" : d.severity === 2 ? "warning" : "information",
        text: d.message,
        line: Math.max(0, d.range.start.line - 1), ch: d.range.start.line < 1 ? 0 : d.range.start.character,
        endLine: Math.max(0, d.range.end.line - 1), endCh: d.range.end.line < 1 ? 0 : d.range.end.character,
      }))
      .sort((a, b) => a.line! - b.line! || a.ch! - b.ch!);
  }

  private finish() {
    const messages = this.mapped();
    clearTimeout(this.watchdog);
    this.took ||= Date.now() - this.sentAt;
    this.stamp.done = performance.now();
    if (DEBUG) console.log(`lean: v${this.version} done, ${this.took} ms, ${messages.length} messages`);
    this.listener({ type: "done", version: this.version, ms: this.took, messages });
  }

  // Replaces the buffer. Returns the document version this text has.
  async check(code: string): Promise<number> {
    if (!this.ready || !this.proc) await this.start();
    if (!this.ready || !this.proc) throw new Error(this.error ?? "Lean did not start");
    const text = HEADER + code;
    if (!this.doc.is("closed") && text === this.text) {
      // Nothing changed, so Lean will say nothing new. Report what it said about this text.
      if (this.finished) setTimeout(() => this.finished && this.finish(), 0);
      return this.version;
    }
    this.text = text;
    this.version++;
    if (DEBUG) console.log(`lean: sending v${this.version + 0}: ${text.length} chars, ${text.split("\n").length} lines, document ${this.doc.state}, uri=${this.uri}`);
    this.sentAt = Date.now();
    this.barrier = false;
    this.stamp = { recv: tRecv || performance.now(), sent: performance.now(), diag: 0, idle: 0, done: 0 };
    const first = this.doc.is("closed");
    this.doc.send("SEND");
    this.diagnostics = [];
    this.took = 0;
    clearTimeout(this.doneTimer);
    // A buffer Lean can't finish (an `#eval` that loops) would hold a core
    // forever. Past the limit Lean is stopped and started again.
    clearTimeout(this.watchdog);
    const version = this.version;
    this.watchdog = setTimeout(async () => {
      if (version !== this.version || this.finished) return;
      console.error(`lean: v${version} ran past ${TIMEOUT_MS / 1000} s, restarting`);
      this.stop();
      this.listener({ type: "done", version, ms: TIMEOUT_MS, failed: true, messages: [{ severity: "error", text: `Lean ran past ${TIMEOUT_MS / 1000} s on this buffer, so it was stopped and is starting again. Change the buffer to check it again.`, line: 0, ch: 0 }] });
      await this.start();
    }, TIMEOUT_MS);
    const textDocument = { uri: this.uri, version: this.version };
    if (first) this.notify("textDocument/didOpen", { textDocument: { ...textDocument, languageId: "lean4", text } });
    else this.notify("textDocument/didChange", { textDocument, contentChanges: [{ text }] });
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

// The picture says what state each item is in as well as what it is. An
// object that is not bound (or whose term does not elaborate) is its name in
// a dashed box. An arrow with no term is dotted and labelled `?`. The colour
// of a state is the page's to choose (style.css), since every element knows
// its item.
export function tikz(spec: Spec): string {
  const items = spec.items.slice(0, MAX_ITEMS);
  const node = new Map<string, string>(); // an object's name → its TikZ node
  const mid = new Map<string, string>(); // a named arrow → the node at its middle, where 2-cells attach
  const n = (x: number) => Number(x.toFixed(4));
  const L: string[] = [
    "\\documentclass[tikz,border=8pt]{standalone}",
    "\\usepackage{amsmath,amssymb}",
    "\\usetikzlibrary{cd}",
    ...items.map((_, k) => `\\definecolor{k${k}}{RGB}{1,2,${k + 3}}`),
    "\\begin{document}",
    `\\begin{tikzpicture}[x=${XCM}cm,y=${YCM}cm]`,
  ];
  const cd = (k: number) => `\\path[commutative diagrams/.cd, every arrow, every label, /tikz/color=k${k}]`;
  items.forEach((it, k) => {
    if (it.kind !== "obj") return;
    if (!node.has(it.id!)) node.set(it.id!, `n${k}`);
    const bound = stateOf(it) === "ok" && it.term != null;
    const box = bound ? "" : `, draw=k${k}, densely dashed, rounded corners=2pt, inner sep=4pt`;
    L.push(`\\node[text=k${k}${box}] (n${k}) at (${n(it.col!)},${n(-it.row!)}) {$${it.tex ?? texify(bound ? it.term! : String(it.id))}$};`);
  });
  // An empty diagram is still a place to draw in.
  if (!node.size) L.push("\\path (0,0) rectangle (1,-1);");
  items.forEach((it, k) => {
    const hole = stateOf(it) === "hole";
    if (it.kind === "hom") {
      const a = node.get(it.src!), b = node.get(it.tgt!);
      if (!a || !b) return;
      // An arrow from an object to itself is a loop: above it, or below with a negative bend.
      const loop = `/tikz/every loop/.style={/tikz/min distance=11mm}, /tikz/loop ${it.bend! < 0 ? "below" : "above"}`;
      const edge = [a === b ? loop : it.bend ? `/tikz/bend left=${n(it.bend)}` : "", it.dashed ? "dashed" : "", hole ? "/tikz/densely dotted" : ""].filter(Boolean).join(", ");
      const label = it.tex ?? (it.term != null ? texify(it.term, true) : "?");
      L.push(`${cd(k)} (${a}) edge[${edge}] node[${it.swap ? "swap" : ""}] {$${label}$} node[/tikz/auto=false, /tikz/anchor=center, /tikz/pos=0.5, /tikz/inner sep=2pt] (m${k}) {} (${b});`);
      if (it.name && !mid.has(it.name)) mid.set(it.name, `m${k}`);
    } else if (it.kind === "cell") {
      const a = mid.get(it.src!), b = mid.get(it.tgt!);
      if (!a || !b || a === b) return;
      // The double line is the edge's own: TikZ starts every path single again.
      const edge = ["/tikz/commutative diagrams/Rightarrow", "/tikz/shorten <=2pt", "/tikz/shorten >=2pt", it.bend ? `/tikz/bend left=${n(it.bend)}` : "", it.dashed ? "dashed" : "", hole ? "/tikz/densely dotted" : ""].filter(Boolean).join(", ");
      const label = it.tex ?? (it.term != null ? texify(it.term, true) : "?");
      L.push(`${cd(k)} (${a}) edge[${edge}] node[${it.swap ? "swap" : ""}] {$${label}$} (${b});`);
    } else if (it.kind === "comm") {
      L.push(`\\node[text=k${k}] at (${n(it.col!)},${n(-it.row!)}) {$${it.tex ?? (hole ? "\\circlearrowright^{?}" : "\\circlearrowright")}$};`);
    }
  });
  L.push("\\end{tikzpicture}", "\\end{document}", "");
  return L.join("\n");
}

// pdftocairo's SVG, with every element tagged by the item it draws
// (`data-k`), colours turned into `currentColor`, and ids made unique so
// several diagrams can share a page. White is the gap of a double arrow (a
// 2-cell's ⇒), and becomes the card's own background.
export function tagSvg(svg: string, key: string): string {
  const colour = (v: string): string | null => {
    const m = v.match(/^rgb\(([\d.]+)%, ?([\d.]+)%, ?([\d.]+)%\)$/);
    if (!m) return null;
    const [r, g, b] = [m[1], m[2], m[3]].map((p) => Math.round(Number(p) * 2.55));
    if (r === 255 && g === 255 && b === 255) return "gap";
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
        if (c === "gap") return `${prop}="var(--panel, white)"`;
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

// `t` says what the render cost: where the picture came from (a render
// already running or done in this process, the disk cache, or TeX), and the
// milliseconds of each step. Sent on the `svg` message.
// A "mem" picture is one an earlier look at this text started (see "partial"):
// `inflight` says it had not finished when this check asked, and `waited` is
// how long this check then waited; `tex`, `cairo`, `post`, `ms` are its own cost.
// `at` is when it finished (performance.now()).
type RenderTimes = { cache: "mem" | "disk" | "miss"; tex?: number; cairo?: number; post?: number; ms?: number; at?: number; waited?: number; inflight?: boolean };
type Rendered = { svg?: string; error?: string; t?: RenderTimes };
const rendering = new Map<string, Promise<Rendered>>();

function render(src: string): Promise<Rendered> {
  const key = "d" + sha(src);
  const t0 = performance.now();
  let p = rendering.get(key);
  if (p) return p.then((r) => ({ ...r, t: { ...r.t, cache: "mem" as const, waited: Math.round(performance.now() - t0), inflight: (r.t?.at ?? 0) > t0 } }));
  p = (async () => {
    const dir = join(CACHE, "tex", key);
    const out = join(dir, "d.tagged.svg");
    if (existsSync(out)) return { svg: readFileSync(out, "utf8"), t: { cache: "disk" as const, ms: Math.round(performance.now() - t0), at: performance.now() } };
    const tools = drawTools();
    if (!tools) return { error: "tectonic and pdftocairo (poppler) draw the diagrams, and they are not on PATH." };
    const env = process.env;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "d.tex"), src);
    const run = async (...more: string[]) => {
      const tex = spawn([tools.tectonic, "--reruns", "0", "--chatter", "minimal", ...more, "d.tex"], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
      const log = (await new Response(tex.stderr).text()) + (await new Response(tex.stdout).text());
      return { ok: (await tex.exited) === 0, log };
    };
    // tectonic fetches the TeX files it has not seen yet, the first time.
    const tTex = performance.now();
    const tex = await run();
    const texMs = Math.round(performance.now() - tTex);
    if (!tex.ok) {
      const lines = tex.log.split("\n").filter((l) => /^error|^!|^l\.\d+/.test(l));
      return { error: (lines.length ? lines : tex.log.trim().split("\n").slice(-6)).join("\n") };
    }
    const tCairo = performance.now();
    const cairo = spawn([tools.pdftocairo, "-svg", "d.pdf", "d.svg"], { cwd: dir, env, stdout: "ignore", stderr: "pipe" });
    if ((await cairo.exited) !== 0) return { error: await new Response(cairo.stderr).text() };
    const tPost = performance.now();
    const svg = tagSvg(readFileSync(join(dir, "d.svg"), "utf8"), key);
    writeFileSync(out, svg);
    const now = performance.now();
    return { svg, t: { cache: "miss" as const, tex: texMs, cairo: Math.round(tPost - tCairo), post: Math.round(now - tPost), ms: Math.round(now - t0), at: now } };
  })().catch((e) => ({ error: String(e?.message ?? e) }));
  rendering.set(key, p);
  p.then((r) => { if (r.error) rendering.delete(key); });
  if (rendering.size > 500) rendering.delete(rendering.keys().next().value!);
  return p;
}

// ---------- the pad ----------

const MARK = "⟦diagram⟧";
const lean = new Lean();
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => process.exit(0));
// However the process ends, the pad is written to its project and Lean goes with it.
process.on("exit", () => {
  try { persistNow(); } catch {}
  agent.stop();
  lean.stop();
});
if (leanSource()) lean.start();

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
  tikz: number; // ms spent turning the diagrams' JSON into TikZ
}

const pad = {
  code: "", // the buffer, as whoever wrote it last set it (see setCode)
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
  // What was drawn in the diagram pane, one line per operation: since the
  // agent's last turn (it is told), and since the last commit (the commit says).
  drawn: [] as string[],
  uncommitted: [] as { title: string; what: string }[],
};

// Who changed the buffer. `user` typed in the editor, `diagram` is the user
// drawing in the diagram pane, `agent` is a tool call, `restore` is a commit
// coming back from the history.
type By = "user" | "diagram" | "agent" | "restore";

// Every change to the buffer goes through here, whichever way it travelled,
// so that the pad, the pages, the agent's view of the buffer and the history
// hear of it in one place. A page that typed the text has it already. Any
// other change is sent to every page, which takes it as an edit.
function setCode(code: string, by: By, more: { title?: string; what?: string; focus?: { d: number; k: number | null } | null } = {}) {
  const changed = code !== pad.code || !pad.known;
  pad.code = code;
  pad.known = true;
  if (changed) persistSoon();
  if (by === "agent") pad.agentSeen = code;
  if (by === "diagram" && more.what) {
    pad.drawn.push(`${JSON.stringify(more.title ?? "")}: ${more.what}`);
    pad.uncommitted.push({ title: more.title ?? "", what: more.what });
  }
  if (by === "restore") {
    pad.agentSeen = null;
    pad.afterTurn = null;
    pad.restored = true;
    pad.drawn = [];
    pad.uncommitted = [];
    return; // the restore tells the pages itself, with the rest of the commit
  }
  if (by !== "user") broadcast({ type: "buffer", code, by, focus: more.focus ?? null });
  // A stroke of a drawing is a whole step, so it is committed as soon as Lean
  // and TeX have drawn it (strokes faster than that share a commit). Typing
  // is committed when it pauses.
  if (by === "diagram") void save("edit");
  else if (changed) saveSoon();
}

// The check of the buffer as it is now: how far Lean and TeX have got with it.
//
//   down       Lean is not running: it is starting, or it could not start
//   checking   Lean has not finished with this text (or has not been sent it)
//   rendering  Lean has, so the diagrams' items and states are known; TeX has not
//   settled    both have
type PadCheck = { state: "down" | "checking" } | { state: "rendering" | "settled"; checked: Checked };
function padCheck(): PadCheck {
  const c = pad.last;
  if (c && c.code === pad.code && c.version === lean.version && lean.finished)
    return { state: c.rendered.some((r) => !r) ? "rendering" : "settled", checked: c };
  return { state: lean.ready ? "checking" : "down" };
}

// What the agent knows of the buffer when a turn starts.
//
//   first     it has not had a turn since catpad started or the conversation was reset
//   restored  the pad was put back from its history since its last turn
//   same      nobody has changed the buffer since its last turn
//   typed     the user has, in the editor
//   drawn     the user has, in the diagram pane (and perhaps in the editor too)
type AgentView = "first" | "restored" | "same" | "typed" | "drawn";
function agentView(): AgentView {
  if (pad.restored) return "restored";
  if (pad.afterTurn == null) return "first";
  if (pad.drawn.length) return "drawn";
  return pad.afterTurn === pad.code ? "same" : "typed";
}

// A range the prelude reported, moved from the document's lines to the buffer's.
const shift = (r: any) => (r ? { ...r, line: r.line - 1, endLine: r.endLine - 1 } : r);

function digest(ev: { version: number; ms: number; messages: Msg[]; failed?: boolean }, code: string): Checked {
  const specs: Spec[] = [];
  const messages = ev.messages.filter((x) => {
    if (x.severity !== "information" || !x.text.startsWith(MARK)) return true;
    try {
      const spec = JSON.parse(x.text.slice(MARK.length));
      spec.range = shift(spec.range);
      spec.titleAt = shift(spec.titleAt);
      for (const it of spec.items) for (const k of ["range", "item", "decl", "at"]) it[k] = shift(it[k]);
      specs.push(spec);
    } catch {}
    return false;
  });
  const tT = performance.now();
  const sources = specs.map(tikz);
  const tikzMs = performance.now() - tT;
  const renders = sources.map(render);
  const rendered: (Rendered | undefined)[] = sources.map(() => undefined);
  renders.forEach((p, i) => p.then((r) => { rendered[i] = { svg: r.svg, error: r.error }; })); // not `t`: that is only for the `svg` message
  return { version: ev.version, code, ms: ev.ms, failed: !!ev.failed, messages, specs, sources, renders, rendered, tikz: tikzMs };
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
  // 300 ms of quiet, unless Lean has said it has sent everything (waitForDiagnostics): then no more can come.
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
  }, lean.barrier && lean.version === w.version ? 0 : SETTLE_MS);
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
    const now = padCheck().state;
    if (now === "rendering" || now === "settled" || (lean.code === pad.code && lean.ready)) v = lean.version;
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

// Pages that asked for `lean-early` (`{type:"subscribe", early:true}`).
const earlyClients = new WeakSet<object>();

lean.listener = (ev) => {
  if (ev.type === "partial") {
    // Lean has part of its answer. Start the pictures of the diagrams it has
    // already elaborated (a picture is a function of its TikZ, and is only
    // *sent* with a finished check of the text that has it), and tell a page
    // that asked, so it can show the diagnostics before the rest of the file is done.
    const c = digest({ version: ev.version, ms: ev.ms, messages: ev.messages }, "");
    if (owner && ev.version === owner.version && earlyClients.has(owner.ws))
      owner.ws.send(JSON.stringify({ type: "lean-early", seq: owner.seq, ms: ev.ms, messages: c.messages }));
    return;
  }
  if (ev.type === "confirmed") {
    for (const w of waiters) if (w.version === ev.version) settle(w);
    return;
  }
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
  const st = lean.stamp, now = performance.now(), r1 = (x: number) => Math.round(x * 10) / 10;
  // Where the time went, in ms: `recv` (message in, text sent to Lean), `lean` (sent to the last diagnostic, then to the end of its progress, then the wait before "done"), `tikz`, and `total` (message in, this message out). Each picture's own cost is on its `svg` message.
  const timings = { recv: r1(st.sent - st.recv), lean: r1(st.done - st.sent), leanDiag: st.diag ? r1(st.diag - st.sent) : null, leanIdle: st.idle ? r1(st.idle - st.sent) : null, tikz: r1(c.tikz), total: r1(now - st.recv) };
  if (DEBUG) console.log("timings", JSON.stringify(timings));
  ws.send(JSON.stringify({ type: "lean", seq, ms: c.ms, failed: c.failed, timings, messages: c.messages, diagrams: c.specs.map((s, i) => ({ ...s, key: "d" + sha(c.sources[i]), tikz: c.sources[i], unit: UNIT })) }));
  c.renders.forEach(async (p, index) => {
    const out = await p;
    ws.send(JSON.stringify({ type: "svg", seq, index, key: "d" + sha(c.sources[index]), ...out, tAfter: Math.round(performance.now() - st.recv) }));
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
    out.push("", "Diagrams (each item: its line, what it is bound to, and [its state: ok, loose, hole, open, MISMATCH or ERROR, with the reason]):");
    c.specs.forEach((s, i) => {
      out.push(diagramHead(s, i));
      for (const it of s.items) out.push("   - " + itemLine(it, c.code));
      const rr = rendered[i];
      out.push(rr.error ? `   TeX failed: ${cut(rr.error.trim(), 600).replace(/\n/g, "\n     ")}` : "   TeX: rendered.");
    });
  }
  return out.join("\n");
}

const result = (text: string, isError = false): ToolResult => ({ text, isError });

async function writeAndCheck(code: string, what: string): Promise<ToolResult> {
  setCode(code, "agent");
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
  const now = padCheck();
  const c = now.state === "rendering" || now.state === "settled" ? now.checked : null;
  let status: string;
  if (!pad.code.trim()) status = "The Lean buffer is empty.";
  else if (now.state === "down") status = lean.error ? `Lean is not running: ${lean.error.split("\n")[0]}` : "Lean is starting.";
  else if (!c) status = "Lean is checking the buffer.";
  else {
    const { errors } = counts(c);
    status = `Lean: ${plural(errors, "error")}, ${plural(c.specs.length, "diagram")}.`;
  }
  const changed = {
    restored: "The user has put the pad back to an earlier point in its history: the notes, the buffer and this conversation are as they were then, and the buffer may not be what you last wrote. Read the pad before editing.",
    first: "This is your first turn since catpad started or the conversation was reset; read the pad before editing.",
    same: "The user has not changed the buffer since your last turn.",
    typed: "The user has changed the buffer since your last turn.",
    drawn: "The user has drawn in the diagram pane since your last turn, which changed the buffer: what they drew is listed below. They may have typed in the editor too.",
  }[agentView()];
  out.push("", `${status} ${changed}`);
  // The picture's side of the pad: which state each diagram is in, and what was drawn.
  if (c?.specs.length) out.push("", "Diagrams (checked: every item is bound and fits. sketch: some items are not bound yet, or loose. clash: an item does not fit or does not elaborate):", ...c.specs.map(diagramHead));
  if (pad.drawn.length) out.push("", "Drawn in the diagram pane since your last turn, in order:", ...pad.drawn.slice(-40).map((x) => "- " + x));
  out.push("</pad>");
  return out.join("\n");
}

const agent = new Agent({
  port: PORT,
  cacheDir: CACHE,
  call: callTool,
  snapshot,
  broadcast: (ev: AgentEvent) => broadcast({ type: "agent", ev }),
  onTurnEnd: () => { pad.afterTurn = pad.code; pad.restored = false; pad.drawn = []; },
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

// The open project's history. Each project has its own (projects.ts).
let history!: History;
const IDLE_MS = 20000; // how long after the last edit an edit commits itself

// What Lean and TeX made of the buffer as it is now, if they have finished.
function checkNow(): Check | null {
  const now = padCheck();
  if (now.state !== "settled") return null;
  const c = now.checked;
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
  // Edits that were drawn are a commit of their own kind, and say what was drawn.
  const drew = pad.uncommitted;
  pad.uncommitted = [];
  if (kind === "edit" && drew.length) {
    kind = "diagram";
    const titles = [...new Set(drew.map((x) => x.title))];
    const said = titles.map((t) => `Draw in “${t}”: ` + drew.filter((x) => x.title === t).map((x) => x.what).join("; ")).join(". ");
    message = said.length > 200 ? said.slice(0, 199) + "…" : said;
  }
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

// ---------- drawing: the picture changes the buffer ----------

// One operation from the diagram pane (draw.ts has what they are). It is
// carried out on the diagrams Lean reported for the buffer as it is now, and
// on nothing older: the ranges an operation writes to are that check's.
// Returns why not, or null when the buffer has the drawing in it.
function draw(code: unknown, d: number, op: Op): string | null {
  if (agent.busy) return "The agent is working on the buffer. Stop it first, or wait.";
  if (code !== pad.code) return "The code has changed since this picture was drawn. Wait for Lean to check it.";
  const now = padCheck();
  if (now.state !== "rendering" && now.state !== "settled") return now.state === "down" ? "Lean is not running yet." : "Lean has not finished checking the code this picture is drawn from.";
  const r = applyOp(pad.code, now.checked.specs, d, op);
  if ("error" in r) return r.error;
  let title = now.checked.specs[d]?.title ?? "";
  if (op.op === "new") try { title = JSON.parse(r.code.match(/diagram (".*")\n$/)?.[1] ?? '""'); } catch {}
  submit(r.code).catch(() => {});
  setCode(r.code, "diagram", { title, what: r.what, focus: r.focus });
  return null;
}

// Hands a diagram that Lean has not caught up with to the agent, with the
// request agent/resolve.md describes. Returns why not, or null when the turn started.
function resolve(d: number, k: number | null): string | null {
  const now = padCheck();
  if (now.state !== "rendering" && now.state !== "settled") return "Lean has not finished checking the buffer. Ask again when it has.";
  const req = resolveRequest(readTemplate("resolve"), pad.code, now.checked.specs, d, k, pad.drawn, pad.notes);
  if ("error" in req) return req.error;
  if (!agent.busy) { clearTimeout(idle); record("edit"); }
  return agent.send(req.text, null, req.shown);
}

// Starts a lesson: the request agent/learn.md describes, about what the user
// has selected, or the notes, or failing both what the buffer holds. The agent
// builds Lean and diagrams that are unfinished on purpose, and Lean's errors
// are the exercises. Returns why not, or null when the turn started.
function learn(selection: Selection | null, typed = ""): string | null {
  const one = (s: string) => s.replace(/\s+/g, " ").trim();
  const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const sel = selection?.text?.trim() ? selection : null;
  const notes = pad.notes.trim(), code = pad.code.trim();
  // `typed` is what the user wrote with the request (the router's template "learn"): it is the topic.
  const [topic, source, about] = typed.trim()
    ? [typed.trim(), "The topic is what the user typed with the request. The notes and the buffer are context.", `“${cut(one(typed), 60)}”`]
    : sel
    ? [sel.text.trim(), `The topic is what the user had selected in the ${sel.from === "lean" ? "Lean buffer" : "notes"} when they pressed the button. The notes around it are context.`, `“${cut(one(sel.text), 60)}”`]
    : notes
      ? [pad.notes.trim(), "The topic is the notes, in full. They may be an expression, a question, a name, or a paragraph out of a paper: find the idea in them that is worth a lesson.", `“${cut(one(notes), 60)}”`]
      : code
        ? ["(the notes are empty: the topic is what the Lean buffer holds now)", "The notes are empty, so teach what the buffer is about. Read it, find the idea behind it, and build the lesson on that idea below what is there.", "what is in the Lean"]
        : ["(none)", "The notes and the buffer are both empty, so there is no topic. Ask, as the request says below.", "something new"];
  const lines = pad.code.split("\n").length;
  const buffer = code
    ? `The Lean buffer holds ${plural(lines, "line")} already${/^\s*-- EXERCISE\b/m.test(pad.code) ? ", and some of them are exercises of an earlier lesson. If this topic carries that lesson on, build on it. If it is a new topic, leave the old lesson as it is and put the new one below" : ". They are the user's: the lesson goes below them"}.`
    : "The Lean buffer is empty: the lesson is the whole of it.";
  const text = readTemplate("learn", "The user wants to learn this by doing it:\n\n{{topic}}\n\nSet up a lesson in the Lean buffer: a setting that compiles, then three to six exercises that do not (a `_` where a definition's body goes, a proof that stops at `done`, diagram items with no `:= term`), each under a comment `-- EXERCISE n: ...`. Solve it yourself first so you know it can be done, then take the answers out. List the exercises, and afterwards give hints, not answers.")
    .replace(/\{\{(\w+)\}\}/g, (all, key) => ({ topic, source, buffer } as Record<string, string>)[key] ?? all);
  if (!agent.busy) { clearTimeout(idle); record("edit"); }
  return agent.send(text, sel, `Learn: teach me ${about}, with exercises in the Lean and the diagrams left for me to finish.`);
}

// ---------- templates and the router (router.ts) ----------

// What the router is told of the editor, cheaply: from the last finished check.
function routeCtx(selection: boolean): RouteCtx {
  const now = padCheck();
  const c = now.state === "rendering" || now.state === "settled" ? now.checked : null;
  return {
    errors: c ? counts(c).errors > 0 : false,
    diagrams: c ? c.specs.length > 0 : /^\s*diagram\b/m.test(pad.code),
    sorry: /\bsorry\b/.test(pad.code),
    selection,
    notesEmpty: !pad.notes.trim(),
  };
}
// A `route` may name some of the templates (`only`) and say what it is about (`of`, echoed in the answer):
// the notes are ranked among their own buttons, apart from the prompt.
function routeOpts(m: any): { only?: string[]; of?: string } {
  const only = Array.isArray(m?.only) ? m.only.filter((x: unknown) => typeof x === "string").slice(0, 32) : null;
  return { ...(only?.length ? { only } : {}), ...(typeof m?.of === "string" && m.of ? { of: m.of.slice(0, 32) } : {}) };
}
const wsIds = new WeakMap<object, number>();
let wsSeq = 0;
const templatesNow = () => ({ type: "templates", items: loadTemplates().map(({ name, label, key, hint }) => ({ name, label, key, hint })), router: routerStatus() });
// The Jev model starts with the server, not with the first keystroke; the pages hear when it is ready.
startRouter(() => broadcast(templatesNow()));

// A message with a template: the template's request, with what was typed filled in. Returns why not, or null when the turn started.
function sendTemplate(name: string, text: string, selection: Selection | null): string | null {
  const t = loadTemplates().find((x) => x.name === name);
  if (!t) return `There is no template "${name}". The templates are: ${loadTemplates().map((x) => x.name).join(", ") || "none"}.`;
  if (t.name === "learn") return learn(selection, text);
  if (!agent.busy) { clearTimeout(idle); record("edit"); }
  return agent.send(fillTemplate(t, { input: text.trim() }), selection, `[${t.label}] ${text.trim()}`.trim());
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
  setCode(t.code, "restore");
  persistSoon();
  agent.restore(t.log as AgentEvent[], t.agent);
  broadcast({ type: "restore", id, notes: t.notes, code: t.code, log: agent.log, check: t.check });
  announce();
  return null;
}

// ---------- projects ----------
//
// The pad is always one project's (projects.ts). Its file is what the pad is
// now, written a moment after every change; its history is the commits above.
// Opening another project commits and writes this one first, so switching
// loses nothing, and then puts the other one's notes, buffer, conversation and
// agent context in place, the way a checkout does.

const projects = new Projects(DATA, PROJECTS);
const EXAMPLE = join(ROOT, "examples", "fib-plucker.catpad");
let project!: ProjectInfo;

let persistTimer: Timer | undefined;
function persistNow() {
  clearTimeout(persistTimer);
  if (!project || !pad.known) return;
  try { projects.write(project.id, { notes: pad.notes, code: pad.code }); }
  catch (e: any) { console.error(`projects: could not save ${project.id}: ${e?.message ?? e}`); }
}
function persistSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistNow, 800);
}

const projectNow = () => ({ type: "projects", current: project, projects: projects.list(), example: existsSync(EXAMPLE) });

// Makes project `id` the pad. Nothing is broadcast: the caller tells the pages.
function load(id: string) {
  const file = projects.read(id);
  history?.close();
  history = new History(projects.dbPath(id));
  projects.current = id;
  project = { id, name: file.name, updated: Date.now() };
  const t = history.head ? history.get(history.head) : null;
  // The file is newer than HEAD (edits commit after a pause). A project that
  // came from an older catpad has an empty file and all of it in its history.
  const fromHistory = !!t && !file.notes && !file.code;
  pad.notes = fromHistory ? t!.notes : file.notes;
  pad.code = fromHistory ? t!.code : file.code;
  pad.known = true;
  pad.last = null;
  pad.agentSeen = null;
  pad.afterTurn = null;
  pad.restored = false;
  pad.drawn = [];
  pad.uncommitted = [];
  // HEAD is where the conversation ended, so this is no rewind.
  agent.restore((t?.log ?? []) as AgentEvent[], t?.agent, false);
  return t && t.code === pad.code ? t.check : null;
}

// Commits and saves the open project, then opens `id` and tells every page.
// Returns why not, or null when it is open.
function openProject(id: string): string | null {
  if (agent.busy) return "The agent is working. Stop it first, or wait.";
  if (!projects.exists(id)) return "That project is gone.";
  clearTimeout(idle);
  record("edit");
  persistNow();
  const check = load(id);
  // Which project it is first, so the page's next edits are already marked as this one's.
  broadcast(projectNow());
  broadcast({ type: "project", notes: pad.notes, code: pad.code, log: agent.log, check });
  announce();
  return null;
}

// A new project from a project file's text (or an empty one), opened.
function newProject(p: { name: string; notes: string; code: string } | null): string | null {
  if (agent.busy) return "The agent is working. Stop it first, or wait.";
  const made = projects.create(p ?? { name: projects.freshName(), notes: "", code: "" });
  return openProject(made.id);
}

function exampleProject(): { name: string; notes: string; code: string } | { error: string } {
  try { return parseProject(readFileSync(EXAMPLE, "utf8")); } catch (e: any) { return { error: `The example is missing: ${e?.message ?? e}` }; }
}

// Hands the page the open project as the text of a .catpad file, for it to save.
function exportProject(ws: any) {
  persistNow();
  const text = serializeProject({ name: project.name, notes: pad.notes, code: pad.code });
  const file = (project.name.replace(/[\/\\:*?"<>|]+/g, "-").trim() || "project") + ".catpad";
  ws.send(JSON.stringify({ type: "project-file", file, text }));
}

// Where the pad starts: the project open last. The very first time, the
// example, so there is something to look at; a history from before there were
// projects becomes a project of its own.
{
  projects.adoptLegacy(join(ROOT, "catpad.db"));
  let id = projects.current ?? projects.list()[0]?.id ?? null;
  if (!id) {
    const ex = exampleProject();
    id = projects.create("error" in ex ? { name: "Untitled", notes: "", code: "" } : ex).id;
  }
  load(id);
}

// ---------- the agent's connection ----------
//
// "Connect your agent" (the page) asks what is on this machine, tests a
// choice, and connects it. The choice is the user's, so it is kept
// (agent.ts, DATA/agent.json) and wins over the environment from then on.

// A choice as a page sent it, checked field by field.
function choiceOf(c: any): AgentChoice | null {
  if (!c || !BACKENDS.includes(c.backend)) return null;
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 2000) : undefined);
  return { backend: c.backend, model: s(c.model), url: s(c.url), key: s(c.key) };
}

async function connectAgent(c: AgentChoice): Promise<{ ok: boolean; text: string }> {
  const t = await testChoice(c);
  if (!t.ok) return t;
  // A server that was given no model gets its first one, rather than a name it may not know.
  if ((c.backend === "openai" || c.backend === "functorial") && !c.model && t.models?.length) c = { ...c, model: t.models[0] };
  const err = agent.connect(c);
  if (err) return { ok: false, text: err };
  broadcast({ type: "agent-info", agent: agent.info });
  return { ok: true, text: c.backend === "none" ? "No agent: you write the Lean." : `Connected: ${agent.info.label}.` };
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
        serverInfo: { name: "catpad", version: VERSION },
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
    if (url.pathname === "/api/route") {
      // For benchmarking with curl: POST {"text": "..."}. Local only, like /mcp.
      if (req.headers.get("origin") != null) return new Response("forbidden: browser requests are not accepted", { status: 403 });
      const host = req.headers.get("host");
      if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return new Response("forbidden: bad Host", { status: 403 });
      if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
      let body: any = {};
      try { body = await req.json(); } catch {}
      const r = await route(typeof body.text === "string" ? body.text : "", routeCtx(typeof body.selection?.text === "string" && !!body.selection.text.trim()), { only: routeOpts(body).only });
      return Response.json("stale" in r ? { ready: false, why: "superseded" } : r);
    }
    if (url.pathname === "/api/status") return Response.json({ ready: lean.ready, error: lean.error, note: leanNote, leanDir: leanWhere(), sandbox: SANDBOX, agent: agent.info, version: VERSION });
    const path = url.pathname === "/" ? "/web/index.html" : url.pathname.startsWith("/examples/") ? url.pathname : "/web" + url.pathname;
    if (path.includes("..")) return new Response("no", { status: 400 });
    const file = Bun.file(join(ROOT, path));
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
      // The server has the pad (it is the open project's), and a page takes it from here.
      ws.send(JSON.stringify({ type: "hello", agent: agent.info, log: agent.log, busy: agent.busy, pad: { code: pad.code, notes: pad.notes }, version: VERSION }));
      ws.send(JSON.stringify(projectNow()));
      ws.send(JSON.stringify(historyNow()));
      ws.send(JSON.stringify({ type: "setup", items: requirements() }));
      ws.send(JSON.stringify(templatesNow()));
    },
    close(ws) {
      sockets.delete(ws);
      if (owner?.ws === ws) owner = null;
    },
    async message(ws, raw) {
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      const pos = (): Pos | null => (Number.isInteger(m.line) && Number.isInteger(m.ch) && m.line >= 0 && m.ch >= 0 ? { line: m.line, ch: m.ch } : null);
      // A page's edits say which project they are edits of. One sent before the
      // page heard that another project was opened belongs to the one that was
      // left, and must not land in this one.
      if ((m.type === "check" || m.type === "notes" || m.type === "draw") && m.project != null && m.project !== project.id) return;
      if (m.type === "check" && typeof m.code === "string") {
        tRecv = performance.now();
        setCode(m.code, "user");
        try {
          // Set before the text is sent: Lean can answer before `check` returns.
          owner = { ws, seq: m.seq, version: -1 };
          const v = await submit(m.code);
          if (owner?.ws === ws && owner.seq === m.seq) owner.version = v;
        } catch (e: any) {
          ws.send(JSON.stringify({ type: "lean", seq: m.seq, ms: 0, failed: true, messages: [{ severity: "error", text: String(e.message ?? e), line: 0, ch: 0 }], diagrams: [] }));
        }
      } else if (m.type === "subscribe") {
        if (m.early) earlyClients.add(ws); else earlyClients.delete(ws);
      } else if (m.type === "hover" && pos()) {
        ws.send(JSON.stringify({ type: "hover", id: m.id, hover: await lean.hover(pos()!) }));
      } else if (m.type === "goal" && pos()) {
        ws.send(JSON.stringify({ type: "goal", id: m.id, goals: await lean.goal(pos()!) }));
      } else if (m.type === "complete" && pos() && typeof m.prefix === "string") {
        ws.send(JSON.stringify({ type: "complete", id: m.id, items: await lean.complete(pos()!, m.prefix) }));
      } else if (m.type === "notes" && typeof m.text === "string") {
        if (m.text !== pad.notes || !pad.known) { saveSoon(); persistSoon(); }
        pad.notes = m.text;
        pad.known = true;
      } else if (m.type === "agent" && typeof m.text === "string") {
        const sel = m.selection && (m.selection.from === "notes" || m.selection.from === "lean") && typeof m.selection.text === "string" ? (m.selection as Selection) : null;
        // The user's own edits are a commit of their own, apart from what the agent is about to do.
        if (!agent.busy && m.text.trim()) { clearTimeout(idle); record("edit"); }
        const err = typeof m.template === "string" ? sendTemplate(m.template, m.text, sel) : agent.send(m.text, sel);
        if (err) ws.send(JSON.stringify({ type: "agent", ev: { kind: "error", text: err } }));
      } else if (m.type === "templates") {
        ws.send(JSON.stringify(templatesNow()));
      } else if (m.type === "route" && typeof m.text === "string") {
        // Only the newest text of a socket matters, per thing it asks about (the prompt, the notes): an older one
        // that is still being ranked is dropped without an answer.
        const { only, of } = routeOpts(m);
        const r = await route(m.text, routeCtx(typeof m.selection?.text === "string" && !!m.selection.text.trim()), { key: "ws" + (wsIds.get(ws) ?? wsIds.set(ws, ++wsSeq).get(ws)) + ":" + (of ?? ""), only });
        if (!("stale" in r)) ws.send(JSON.stringify({ type: "route", id: m.id, ...(of ? { of } : {}), ...r }));
      } else if (m.type === "learn") {
        const sel = m.selection && (m.selection.from === "notes" || m.selection.from === "lean") && typeof m.selection.text === "string" ? (m.selection as Selection) : null;
        const err = learn(sel);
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
        pad.drawn = [];
        saveSoon();
      } else if (m.type === "draw" && Number.isInteger(m.d) && m.op && typeof m.op.op === "string") {
        const err = draw(m.code, m.d, m.op as Op);
        if (err) ws.send(JSON.stringify({ type: "draw-note", text: err }));
      } else if (m.type === "resolve" && Number.isInteger(m.d)) {
        const err = resolve(m.d, Number.isInteger(m.k) ? m.k : null);
        if (err) ws.send(JSON.stringify({ type: "draw-note", text: err }));
      } else if (m.type === "commit") {
        const note = (text: string): void => { ws.send(JSON.stringify({ type: "history-note", text })); };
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
      } else if (m.type?.startsWith?.("project-")) {
        const note = (text: string | null): void => { if (text) ws.send(JSON.stringify({ type: "project-note", text })); };
        if (m.type === "project-new") note(newProject(null));
        else if (m.type === "project-open" && typeof m.id === "string") note(m.id === project.id ? null : openProject(m.id));
        else if (m.type === "project-example") {
          const ex = exampleProject();
          note("error" in ex ? ex.error : newProject({ ...ex, name: projects.freshName(ex.name) }));
        } else if (m.type === "project-import") {
          // The page read the file.
          const text: string | null = typeof m.text === "string" ? m.text : null;
          if (text == null) return;
          const p = parseProject(text);
          note("error" in p ? p.error : newProject({ ...p, name: projects.freshName(p.name) }));
        } else if (m.type === "project-export") exportProject(ws);
        else if (m.type === "project-rename" && typeof m.name === "string") {
          const err = projects.rename(project.id, m.name);
          if (!err) project = { ...project, name: projects.read(project.id).name };
          note(err);
          broadcast(projectNow());
        }
      } else if (m.type === "agent-probe") {
        ws.send(JSON.stringify({ type: "agent-probe", probe: await probeAgents(), saved: settingsForPage(), current: agent.info }));
      } else if (m.type === "agent-test" || m.type === "agent-connect") {
        const c = choiceOf(m.choice);
        const r = !c ? { ok: false, text: "That is not an agent catpad knows." } : m.type === "agent-test" ? await testChoice(c) : await connectAgent(c);
        ws.send(JSON.stringify({ type: m.type, ...r }));
      } else if (m.type === "setup-check") {
        ws.send(JSON.stringify({ type: "setup", items: requirements() }));
      }
    },
  },
});

console.log(`catpad ${VERSION}: http://127.0.0.1:${PORT}/   (project ${project.name}, projects in ${projects.where}, data in ${DATA}, Lean from ${leanWhere() ?? "nowhere: no lake on PATH"}, sandbox: ${SANDBOX ?? "none, NOT sandboxed"}, agent: ${agent.info.backend}${agent.info.backend !== "none" ? ` (${agent.info.label})` : ""}, MCP: http://127.0.0.1:${PORT}/mcp)`);
