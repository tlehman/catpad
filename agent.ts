// catpad's agent: the tool definitions every backend shares, and the backends.
//
//   claude  Claude Code, headless (`claude -p`), one process per user message.
//           It reaches the tools through this server's own MCP endpoint, /mcp.
//   openai  Any OpenAI-compatible chat completions server (Ollama, LM Studio,
//           llama.cpp). This file owns the loop and calls the tools in-process.
//   none    No agent. The page shows `hint`.
//
//   CATPAD_AGENT        claude | openai | none. Default: openai when
//                       CATPAD_LLM_URL is set, else claude when `claude` is on
//                       PATH, else none.
//   CATPAD_AGENT_MODEL  the model Claude Code uses (--model), optional
//   CATPAD_LLM_URL      e.g. http://127.0.0.1:11434/v1
//   CATPAD_LLM_MODEL    the model name the server knows
//   CATPAD_LLM_KEY      sent as a bearer token, optional
import { spawn, type Subprocess } from "bun";
import { mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { machine } from "./web/machine.js";

export type AgentEvent =
  | { kind: "user"; text: string }
  | { kind: "start" }
  | { kind: "text"; text: string }
  | { kind: "tool"; id: string; name: string; summary: string }
  | { kind: "tool-result"; id: string; ok: boolean; summary: string }
  | { kind: "error"; text: string }
  | { kind: "done" }
  | { kind: "reset" };

export interface ToolResult { text: string; isError: boolean }
export type CallTool = (name: string, args: any) => Promise<ToolResult>;

export interface AgentInfo { backend: "claude" | "openai" | "none"; label: string; model?: string; hint?: string }

export interface Selection { from: "notes" | "lean"; text: string }

// ---------- tools ----------

// One definition, used by MCP (`inputSchema`) and by the OpenAI loop (`parameters`).
export const TOOLS: { name: string; description: string; inputSchema: any }[] = [
  {
    name: "read_pad",
    description:
      "Read the whole pad: the user's notes, the Lean buffer with line numbers (1-based, as in the editor's gutter), " +
      "Lean's messages, and a summary of every diagram (items, terms, types, whether each typechecked, TeX render errors). " +
      "Waits for a check in flight. Call it at the start of every turn and whenever you are unsure what the buffer holds.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "write_lean",
    description:
      "Replace the whole Lean buffer with `code`, check it, and return Lean's report (messages and diagrams). " +
      "Do not add imports: the buffer is already checked on top of `import Mathlib` and the diagram prelude. " +
      "Fails if the user edited the buffer since you last read it; then call read_pad and try again. " +
      "Prefer edit_lean for local changes, so the user's own edits elsewhere survive.",
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", description: "The complete new buffer." } },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_lean",
    description:
      "Replace an exact substring of the Lean buffer, check, and return Lean's report. `old` must occur exactly once " +
      "unless replace_all is true; include enough surrounding text to make it unique. Whitespace and indentation must match exactly. " +
      "An empty `new` deletes `old`.",
    inputSchema: {
      type: "object",
      properties: {
        old: { type: "string", description: "The exact text to replace." },
        new: { type: "string", description: "The text to put in its place." },
        replace_all: { type: "boolean", description: "Replace every occurrence. Default false." },
      },
      required: ["old", "new"],
      additionalProperties: false,
    },
  },
  {
    name: "goal_at",
    description:
      "The tactic goal(s) at a position in the buffer, from the Lean language server. `line` is 1-based (the editor's gutter), " +
      "`column` is 0-based. Put the position inside a `by` block, e.g. at the start of a tactic line.",
    inputSchema: {
      type: "object",
      properties: { line: { type: "integer", minimum: 1 }, column: { type: "integer", minimum: 0 } },
      required: ["line", "column"],
      additionalProperties: false,
    },
  },
  {
    name: "hover_at",
    description:
      "What the Lean language server shows on hover at a position: the type of the term there and its docstring. " +
      "`line` is 1-based (the editor's gutter), `column` is 0-based.",
    inputSchema: {
      type: "object",
      properties: { line: { type: "integer", minimum: 1 }, column: { type: "integer", minimum: 0 } },
      required: ["line", "column"],
      additionalProperties: false,
    },
  },
];

export const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

// One short line for the chat log: what a tool call is about to do.
export function summarizeCall(name: string, args: any): string {
  args ??= {};
  switch (name) {
    case "read_pad": return "read the pad";
    case "write_lean": {
      const code = String(args.code ?? "");
      return `replace the buffer (${code.split("\n").length} lines)`;
    }
    case "edit_lean": {
      const old = String(args.old ?? ""), nu = String(args.new ?? "");
      const verb = nu === "" ? "delete" : "replace";
      return `${verb} "${clip(old, 48)}"${nu === "" ? "" : ` with "${clip(nu, 48)}"`}${args.replace_all ? " (all)" : ""}`;
    }
    case "goal_at": return `goal at ${args.line}:${args.column}`;
    case "hover_at": return `hover at ${args.line}:${args.column}`;
    default: return name;
  }
}

// A tool's text starts with a one-line headline; that is the result's summary.
export function summarizeResult(text: string): string {
  return clip(text.split("\n").find((l) => l.trim()) ?? "", 140);
}

// A request the server fills in and sends on the user's behalf: agent/<name>.md,
// with {{placeholders}}. Read each time, so editing the file changes the next request.
export function readTemplate(name: string): string {
  try {
    return readFileSync(join(import.meta.dir, "agent", `${name}.md`), "utf8");
  } catch {
    return "The diagram \"{{title}}\" (lines {{from}}-{{to}}) has items that do not check yet:\n{{items}}\n\nMake them check by editing the Lean and the terms they are bound to. Keep every item, its name and its position.";
  }
}

export function readPrompt(): string {
  try {
    return readFileSync(join(import.meta.dir, "agent/prompt.md"), "utf8");
  } catch {
    return "You are catpad's assistant. Use the tools to read and edit the Lean buffer.";
  }
}

// ---------- the agent ----------

type Emit = (ev: AgentEvent) => void;

interface Backend {
  info: AgentInfo;
  // Runs one user turn to the end, emitting text and tool events. Throws on failure.
  run(message: string, emit: Emit, signal: AbortSignal): Promise<void>;
  reset(): void;
  // What it takes to have this conversation again exactly as it is now, as
  // JSON, or null when there is no conversation. `load` takes one back and
  // returns whether the backend can go on from it.
  save(): unknown;
  load(state: unknown): boolean;
}

export interface AgentOptions {
  port: number;
  cacheDir: string;
  call: CallTool;
  // The compact snapshot that prefixes every user turn.
  snapshot: (selection: Selection | null) => string;
  broadcast: (ev: AgentEvent) => void;
  onTurnEnd?: () => void;
  // After a turn's `done` is in the log: the conversation is whole again.
  onIdle?: () => void;
}

// A restored conversation, as text for a backend that never had it. Tool
// results are not in the log, only their one-line summaries.
function transcript(log: AgentEvent[], max = 24000): string | null {
  const out: string[] = [];
  for (const ev of log) {
    if (ev.kind === "user") out.push(`User: ${ev.text}`);
    else if (ev.kind === "text") out.push(`You: ${ev.text}`);
    else if (ev.kind === "tool") out.push(`(you called ${ev.name} ${ev.summary})`);
    else if (ev.kind === "error") out.push(`(error: ${ev.text})`);
  }
  if (!out.length) return null;
  const all = out.join("\n\n");
  const body = all.length > max ? "… (the beginning is cut)\n" + all.slice(all.length - max) : all;
  return `<earlier-conversation>\nThis conversation was restored from the pad's history. It is what you and the user said up to the point the pad has been put back to, and nothing after it. You no longer have your tool results from it: read the pad before you edit.\n\n${body}\n</earlier-conversation>`;
}

export class Agent {
  info: AgentInfo;
  log: AgentEvent[] = [];
  private backend: Backend | null;
  private ctl: AbortController | null = null;
  // A turn: idle → running → idle, by way of `stopping` when the user stops
  // it. Only an idle agent takes a message, and the pad commits only then.
  private turn = machine("turn", "idle", {
    idle: { SEND: "running" },
    running: { STOP: "stopping", END: "idle" },
    stopping: { END: "idle" },
  });
  get busy(): boolean { return !this.turn.is("idle"); }
  // After a restore the backend has to pick the conversation up where the
  // restored log ends. `exact`: it was given its own state of that moment and
  // goes on from there. `primer`: it has no such state (or `exact` failed), so
  // it starts afresh and the log goes in front of the next message as text.
  // Either way it knows the restored conversation and nothing after it.
  private exact = false;
  private primer: string | null = null;

  constructor(private o: AgentOptions) {
    this.backend = pickBackend(o);
    this.info = this.backend?.info ?? noneInfo();
  }

  private emit = (ev: AgentEvent) => {
    // The log is what a reloaded page redraws, so consecutive text deltas are kept as one.
    const last = this.log[this.log.length - 1];
    if (ev.kind === "text" && last?.kind === "text") this.log[this.log.length - 1] = { kind: "text", text: last.text + ev.text };
    else this.log.push({ ...ev });
    if (this.log.length > 2000) this.log.splice(0, this.log.length - 2000);
    this.o.broadcast(ev);
  };

  // Returns an error to give the sender alone, or null when the turn started.
  // `shown` is what the conversation shows for the message, when the message
  // itself is a long request catpad wrote on the user's behalf.
  send(text: string, selection: Selection | null, shown?: string): string | null {
    if (!this.backend) return this.info.hint ?? "No agent is configured.";
    if (this.busy) return "The agent is still working on the last message. Stop it first, or wait.";
    if (!text.trim()) return "Empty message.";
    this.turn.send("SEND");
    const ctl = (this.ctl = new AbortController());
    this.emit({ kind: "user", text: shown ?? text });
    this.emit({ kind: "start" });
    // The log up to this turn, for the fallback below.
    const before = this.log.slice(0, -2);
    const turn = `${this.o.snapshot(selection)}\n\n${text}`;
    const message = this.primer ? `${this.primer}\n\n${turn}` : turn;
    const exact = this.exact;
    this.primer = null;
    this.exact = false;
    const backend = this.backend;
    (async () => {
      let said = 0;
      const emit: Emit = (ev) => { said++; this.emit(ev); };
      try {
        try {
          await backend.run(message, emit, ctl.signal);
        } catch (e) {
          // The backend could not go on from its restored state (Claude Code
          // deletes old sessions, for one). Start afresh from the text instead.
          if (!exact || said || ctl.signal.aborted) throw e;
          backend.reset();
          const primer = transcript(before);
          await backend.run(primer ? `${primer}\n\n${turn}` : turn, emit, ctl.signal);
        }
      } catch (e: any) {
        if (!ctl.signal.aborted) this.emit({ kind: "error", text: String(e?.message ?? e) });
      }
      if (ctl.signal.aborted) this.emit({ kind: "error", text: "Stopped." });
      this.ctl = null;
      this.turn.send("END");
      try { this.o.onTurnEnd?.(); } catch {}
      this.emit({ kind: "done" });
      try { this.o.onIdle?.(); } catch {}
    })();
    return null;
  }

  // The backend's state, for a commit: see `restore`.
  state(): unknown {
    const data = this.backend?.save();
    return data == null ? null : { backend: this.info.backend, data };
  }

  // Puts back a conversation from the pad's history: the log the pages show,
  // and the context the backend works from. `state` is what `state()` gave
  // when the commit was made. With it the backend goes on from exactly that
  // moment: what was said later is not in its context. Without it (another
  // backend, an old commit) it starts afresh and is told the log as text with
  // the next message. Nothing is broadcast: the caller tells the pages.
  restore(log: AgentEvent[], state?: any) {
    this.stop();
    this.backend?.reset();
    this.log = log.map((ev) => ({ ...ev }));
    this.exact = !!this.backend && state?.backend === this.info.backend && this.backend.load(state.data);
    this.primer = this.exact ? null : transcript(this.log);
  }

  stop() { if (this.turn.send("STOP")) this.ctl?.abort(); }

  reset() {
    this.stop();
    this.backend?.reset();
    this.primer = null;
    this.exact = false;
    this.log = [];
    this.emit({ kind: "reset" });
    this.log = [];
  }
}

function noneInfo(hint?: string): AgentInfo {
  return {
    backend: "none",
    label: "No agent",
    hint: hint ?? "To enable the agent, install Claude Code (`claude`) and log in, or set CATPAD_LLM_URL (and CATPAD_LLM_MODEL) to an OpenAI-compatible server such as Ollama, then restart catpad.",
  };
}

function pickBackend(o: AgentOptions): Backend | null {
  const want = (process.env.CATPAD_AGENT ?? (process.env.CATPAD_LLM_URL ? "openai" : Bun.which("claude") ? "claude" : "none")).toLowerCase();
  if (want === "claude") {
    const bin = Bun.which("claude");
    if (!bin) return null;
    return new ClaudeBackend(bin, o);
  }
  if (want === "openai") {
    if (!process.env.CATPAD_LLM_URL) return null;
    return new OpenAIBackend(o);
  }
  return null;
}

// ---------- claude ----------

// Variables Claude Code sets for its own child processes. When catpad itself
// runs inside a Claude Code session they must not reach the headless agent,
// or it takes itself for a subagent of that session.
const INHERITED = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|CHILD_NOTES_DIR|SESSION_ATTENDED|EXECPATH|MESSAGING_SOCKET|MESSAGING_TOKEN|SSE_PORT))$/;

class ClaudeBackend implements Backend {
  info: AgentInfo;
  private session: string | null = null;
  // The last entry of the session that this conversation has: the message the next turn follows.
  private last: string | null = null;
  // Set by `load`: the session may go on past `last` (the user went back in
  // the history), so the next turn resumes it at `last`, in a copy of its own.
  private rewind = false;
  private model = process.env.CATPAD_AGENT_MODEL || undefined;
  private cwd: string;

  constructor(private bin: string, private o: AgentOptions) {
    this.info = { backend: "claude", label: this.model ? `Claude Code (${this.model})` : "Claude Code", model: this.model };
    this.cwd = join(o.cacheDir, "agent");
    mkdirSync(this.cwd, { recursive: true });
  }

  reset() { this.session = null; this.last = null; this.rewind = false; }

  save() { return this.session && this.last ? { session: this.session, at: this.last } : null; }
  load(s: any) {
    if (typeof s?.session !== "string" || typeof s?.at !== "string") return false;
    this.session = s.session;
    this.last = s.at;
    this.rewind = true;
    return true;
  }

  args(): string[] {
    // `client=catpad-agent` tells the endpoint not to send the prompt again as
    // MCP instructions: it is already the system prompt.
    const mcp = { mcpServers: { catpad: { type: "http", url: `http://127.0.0.1:${this.o.port}/mcp?client=catpad-agent` } } };
    const a = [
      this.bin, "-p",
      "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--system-prompt", readPrompt(),
      // No built-in tools (no shell, no file access): only catpad's.
      "--tools", "",
      "--mcp-config", JSON.stringify(mcp), "--strict-mcp-config",
      "--allowedTools", TOOLS.map((t) => `mcp__catpad__${t.name}`).join(","),
      // Allowed tools run without asking; anything else is refused, never prompted for.
      "--permission-mode", "dontAsk",
      // No user, project or local settings: the user's hooks, plugins and permission rules stay out.
      "--setting-sources", "",
      "--disable-slash-commands",
    ];
    if (this.session) a.push("--resume", this.session);
    // Only the session up to and including `last`, as a new session: the
    // original keeps its later turns, for the commits that still point at them.
    if (this.session && this.rewind && this.last) a.push("--resume-session-at", this.last, "--fork-session");
    if (this.model) a.push("--model", this.model);
    return a;
  }

  async run(message: string, emit: Emit, signal: AbortSignal) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v != null && !INHERITED.test(k)) env[k] = v;
    // The user's CLAUDE.md files and auto-memory are about their own projects, not
    // this pad. (--setting-sources "" keeps out settings and hooks, but not these.)
    env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    const proc = spawn(this.args(), { cwd: this.cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const kill = () => { try { proc.kill("SIGTERM"); } catch {} };
    signal.addEventListener("abort", kill, { once: true });
    proc.stdin.write(message);
    proc.stdin.end();
    const stderr = new Response(proc.stderr).text();

    let result: any = null;
    let sawText = false;
    const tools = new Map<string, string>(); // tool_use id -> name
    try {
      let buf = "";
      const dec = new TextDecoder();
      for await (const chunk of proc.stdout) {
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let m: any;
          try { m = JSON.parse(line); } catch { continue; }
          if (process.env.CATPAD_DEBUG && process.env.CATPAD_DEBUG !== "0") console.log("claude:", line.slice(0, 300));
          if (m.session_id && m.session_id !== this.session) { this.session = m.session_id; this.rewind = false; }
          if ((m.type === "assistant" || m.type === "user") && typeof m.uuid === "string") { this.last = m.uuid; this.rewind = false; }
          if (m.type === "system" && m.subtype === "init") {
            const s = (m.mcp_servers ?? []).find((x: any) => x.name === "catpad");
            if (s && s.status !== "connected") emit({ kind: "error", text: `Claude Code could not reach catpad's MCP endpoint (${s.status}).` });
          } else if (m.type === "stream_event") {
            const ev = m.event;
            if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
              sawText = true;
              emit({ kind: "text", text: ev.delta.text });
            }
          } else if (m.type === "assistant") {
            for (const b of m.message?.content ?? []) {
              if (b.type !== "tool_use") continue;
              const name = String(b.name).replace(/^mcp__catpad__/, "");
              tools.set(b.id, name);
              emit({ kind: "tool", id: b.id, name, summary: summarizeCall(name, b.input) });
            }
          } else if (m.type === "user") {
            const content = m.message?.content;
            for (const b of Array.isArray(content) ? content : []) {
              if (b.type !== "tool_result") continue;
              const text = typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c.text ?? "").join("\n");
              emit({ kind: "tool-result", id: b.tool_use_id, ok: !b.is_error, summary: summarizeResult(text) });
            }
          } else if (m.type === "result") {
            result = m;
          }
        }
      }
    } finally {
      signal.removeEventListener("abort", kill);
    }
    const code = await proc.exited;
    if (signal.aborted) return;
    if (result?.is_error || (result && result.subtype !== "success")) {
      const why = result.result || (result.errors ?? []).join("; ") || result.subtype;
      // A conversation that cannot be resumed is started again next time.
      if (/no conversation found/i.test(String(why))) this.reset();
      throw new Error(`Claude Code: ${why}`);
    }
    if (!result) {
      const err = (await stderr).trim();
      if (/no conversation found/i.test(err)) this.reset();
      throw new Error(`Claude Code exited (${code})${err ? `: ${err.split("\n").slice(-5).join(" ")}` : " without a result"}`);
    }
    // Without partial messages (an older Claude Code), the final text is all there is.
    if (!sawText && result.result) emit({ kind: "text", text: String(result.result) });
  }
}

// ---------- openai ----------

const MAX_STEPS = 25;

class OpenAIBackend implements Backend {
  info: AgentInfo;
  private url = process.env.CATPAD_LLM_URL!.replace(/\/+$/, "");
  private model = process.env.CATPAD_LLM_MODEL || "default";
  private key = process.env.CATPAD_LLM_KEY;
  private history: any[] = [];

  constructor(private o: AgentOptions) {
    let host = this.url;
    try { host = new URL(this.url).host; } catch {}
    this.info = { backend: "openai", label: `${this.model} at ${host}`, model: this.model };
  }

  reset() { this.history = []; }

  // The messages themselves are the state: a copy of them is the conversation.
  save() { return this.history.length ? structuredClone(this.history) : null; }
  load(s: any) {
    if (!Array.isArray(s)) return false;
    this.history = structuredClone(s);
    return true;
  }

  private tools() {
    return TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
  }

  async run(message: string, emit: Emit, signal: AbortSignal) {
    this.history.push({ role: "user", content: message });
    for (let step = 0; step < MAX_STEPS; step++) {
      const { content, calls } = await this.complete(emit, signal);
      const msg: any = { role: "assistant", content: content || null };
      if (calls.length) msg.tool_calls = calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args || "{}" } }));
      this.history.push(msg);
      if (!calls.length) return;
      for (const c of calls) {
        // The history must answer every call, even when the turn is stopped half way.
        if (signal.aborted) { this.history.push({ role: "tool", tool_call_id: c.id, content: "Not run: the user stopped the turn." }); continue; }
        let args: any;
        try { args = c.args.trim() ? JSON.parse(c.args) : {}; } catch { args = null; }
        emit({ kind: "tool", id: c.id, name: c.name, summary: summarizeCall(c.name, args) });
        let r: ToolResult;
        if (args == null) r = { text: `The arguments were not valid JSON: ${c.args.slice(0, 200)}`, isError: true };
        else if (!TOOL_NAMES.has(c.name)) r = { text: `There is no tool named ${c.name}. The tools are: ${[...TOOL_NAMES].join(", ")}.`, isError: true };
        else {
          try { r = await this.o.call(c.name, args); } catch (e: any) { r = { text: String(e?.message ?? e), isError: true }; }
        }
        emit({ kind: "tool-result", id: c.id, ok: !r.isError, summary: summarizeResult(r.text) });
        this.history.push({ role: "tool", tool_call_id: c.id, content: r.text });
      }
      if (signal.aborted) return;
    }
    throw new Error(`Stopped after ${MAX_STEPS} model calls in one turn.`);
  }

  // One streamed chat completion. Text deltas go out as they arrive; tool calls are assembled.
  private async complete(emit: Emit, signal: AbortSignal): Promise<{ content: string; calls: { id: string; name: string; args: string }[] }> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.key) headers.authorization = `Bearer ${this.key}`;
    const res = await fetch(`${this.url}/chat/completions`, {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({
        model: this.model,
        stream: true,
        messages: [{ role: "system", content: readPrompt() }, ...this.history],
        tools: this.tools(),
      }),
    });
    if (!res.ok || !res.body) throw new Error(`${this.url}/chat/completions: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`);
    let content = "";
    const calls: { id: string; name: string; args: string }[] = [];
    const dec = new TextDecoder();
    let buf = "";
    const take = (data: string) => {
      if (data === "[DONE]") return;
      let j: any;
      try { j = JSON.parse(data); } catch { return; }
      if (j.error) throw new Error(`model server: ${j.error.message ?? JSON.stringify(j.error)}`);
      const d = j.choices?.[0]?.delta ?? j.choices?.[0]?.message;
      if (!d) return;
      if (typeof d.content === "string" && d.content) {
        content += d.content;
        emit({ kind: "text", text: d.content });
      }
      for (const tc of d.tool_calls ?? []) {
        const i = Number.isInteger(tc.index) ? tc.index : calls.length;
        const c = (calls[i] ??= { id: "", name: "", args: "" });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.name += tc.function.name;
        if (tc.function?.arguments != null) c.args += typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      }
    };
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.startsWith("data:")) take(line.slice(5).trim());
      }
    }
    if (buf.trim().startsWith("data:")) take(buf.trim().slice(5).trim());
    const out = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${Date.now().toString(36)}_${i}` }));
    return { content, calls: out };
  }
}
