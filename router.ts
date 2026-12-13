// The prompt-template router: what is being typed → which of agent/templates/*.md fits.
//
// A Jev model (jevos-v4, 0.9B, https://github.com/feder-cr/jev) is a one-pass
// yes/no decision model. llama.cpp's llama-server hosts it; its raw /completion
// endpoint answers one question in a few milliseconds, and P(yes) is read off
// the logits of the two answer tokens ("0" = 37, "1" = 38). The prompt is
//
//   <evidence>\n state \n</evidence>\n\nQuestion: instruction\nAnswer:
//
// The state goes first (what the editor knows, which hardly changes between
// keystrokes), then what is typed, so llama-server's prompt cache has the
// state already and each question costs only its own tokens.
//
//   CATPAD_JEV_URL    a llama-server that already serves a Jev model
//   CATPAD_JEV=0      no router
//   CATPAD_JEV_MODEL  the -hf repo[:quant] to start when there is no URL (feder-cr/jev:Q4_K_M)
//   CATPAD_JEV_TIER=1 EXPERIMENTAL: also say how hard the request is (tier)
//
// route() never throws and never blocks anything else: when the model is not
// there it says so.
import { spawn, type Subprocess } from "bun";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { ROOT } from "./paths";

// ---------- templates ----------

export interface Template { name: string; label: string; key: string; hint: string; when: string; examples: string; body: string }

const ORDER = ["formalize", "explore", "draw", "fix", "prove", "ask", "learn"];

// Every agent/templates/*.md, read fresh. Frontmatter is `key: value` lines between two `---`.
export function loadTemplates(): Template[] {
  const dir = join(ROOT, "agent", "templates");
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".md")); } catch { return []; }
  const out: Template[] = [];
  for (const f of files) {
    let raw: string;
    try { raw = readFileSync(join(dir, f), "utf8"); } catch { continue; }
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!m) continue;
    const meta: Record<string, string> = {};
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^(\w+):\s*(.*)$/);
      if (kv) meta[kv[1]] = kv[2].trim();
    }
    const name = meta.name || f.slice(0, -3);
    out.push({ name, label: meta.label || name, key: meta.key || "", hint: meta.hint || "", when: meta.when || meta.hint || name, examples: meta.examples || "", body: m[2].trim() });
  }
  const rank = (n: string) => (ORDER.includes(n) ? ORDER.indexOf(n) : ORDER.length);
  return out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

// The request a template stands for. An empty `input` takes its <typed> block out.
export function fillTemplate(t: Template, vars: Record<string, string>): string {
  const body = t.body.replace(/\{\{(\w+)\}\}/g, (all, k) => vars[k] ?? "");
  return (vars.input ?? "").trim() ? body.trim() : body.replace(/\n*[^\n]+\n+<typed>\s*<\/typed>/g, "").trim();
}

// ---------- what the server knows ----------

export interface RouteCtx { errors: boolean; diagrams: boolean; sorry: boolean; selection: boolean; notesEmpty: boolean }
export interface Pick { name: string; label: string; p: number }
export type RouteResult =
  | { ready: true; ms: number; picks: Pick[]; best: string | null; confidence: number; tier?: "fast" | "standard" | "deep" }
  | { ready: false; why: string };

// ---------- the recipe (the bench tunes these; see bench/route.ts) ----------

export const config = {
  // "yesno": one question per template. "choice": the trained choice formulation, candidates listed (one question per candidate, plus "none").
  mode: "yesno" as "yesno" | "choice" | "listed",
  examples: true, // show each template's `examples` in the list
  minChars: 3,
  maxChars: 400, // what is shown to the model of a long paste: its head and its tail
  // The pseudo-probability of "nothing fits" in yesno mode; in choice mode the model's own "none" is used.
  noneMass: 0.1,
  threshold: 0.25, // best is null below this confidence
  // best is null unless it leads the runner-up by this factor: Enter sends with the lit template, and a wrong template is worse than none.
  margin: 1,
  // Priors from the editor state, multiplied into a template's score. 0 is a hard gate.
  gates: {
    fix: (c: RouteCtx) => (c.errors ? 1 : 0),
    prove: (c: RouteCtx) => (c.sorry || c.errors ? 1 : 0),
    draw: (c: RouteCtx) => (c.diagrams ? 0.7 : 1.3),
  } as Record<string, (c: RouteCtx) => number>,
  // A shift in logit space per template, fitted on the dev split (bench/route.ts --fit): the 0.9B model says yes more readily to some questions than to others.
  bias: { explore: -0.75, draw: -0.75 } as Record<string, number>,
  // Priors from the look of the text, for what a 0.9B model gets wrong: a claim without a question mark is not a question.
  textGates: {
    ask: (t: string) => (/\?\s*$/.test(t.trim()) || /^\s*(why|what|how|does|do|is|are|can|could|which|who|explain|wie|was|warum|por qu|qu[eé])\b/i.test(t) ? 2.5 : 0.6),
  } as Record<string, (text: string) => number>,
  pinSlots: true,
  budgetMs: 400,
  memo: 256,
  quote: false,
  instr: "Does the typed text ask for the following?",
};

// ---------- the Jev server ----------

const YES = 38, NO = 37;
let base: string | null = null; // where the model answers, once it does
let slots = 2;
let model = "";
let state: "idle" | "starting" | "ready" | "failed" = "idle";
let why = "";
let child: Subprocess | null = null;
let failures = 0;
let retryAt = 0;

const off = () => process.env.CATPAD_JEV === "0";
const FIX = "Install llama.cpp (brew install llama.cpp) so `llama-server` is on PATH, or start one with the Jev model and set CATPAD_JEV_URL.";

async function ask(prompt: string, slot: number | undefined, signal: AbortSignal): Promise<number> {
  const body: Record<string, unknown> = {
    prompt, n_predict: 1, n_probs: 2, cache_prompt: true, logit_bias: [[NO, 40.0], [YES, 40.0]],
    samplers: [], temperature: 1.0, post_sampling_probs: true,
  };
  if (slot != null) body.id_slot = slot;
  const r = await fetch(base + "/completion", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j: any = await r.json();
  const cp = j.completion_probabilities?.[0];
  const top: { id: number; prob: number }[] = cp?.top_probs ?? cp?.top_logprobs ?? [];
  const py = top.find((x) => x.id === YES)?.prob, pn = top.find((x) => x.id === NO)?.prob;
  if (py == null || pn == null) throw new Error("the server does not answer like a Jev model");
  return py / (py + pn + 1e-300);
}

async function healthy(url: string, ms = 1500): Promise<boolean> {
  try { return (await fetch(url + "/health", { signal: AbortSignal.timeout(ms) })).ok; } catch { return false; }
}

async function warm(url: string): Promise<void> {
  base = url;
  try {
    const p: any = await (await fetch(url + "/props", { signal: AbortSignal.timeout(2000) })).json();
    if (Number.isInteger(p.total_slots) && p.total_slots > 0) slots = p.total_slots;
    model = String(p.model_alias || p.model_path || "").split("/").pop() || "jev";
  } catch { model = model || "jev"; }
  for (let i = 0; i < 2; i++) await ask(promptOf("Editor: nothing is open.", "warm up", "Is this a greeting?"), 0, AbortSignal.timeout(20000));
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const p = s.port as number;
  await s.stop(true);
  return p;
}

function killChild() { try { child?.kill(); } catch {} child = null; }
let hooked = false;
function hook() {
  if (hooked) return;
  hooked = true;
  process.on("exit", killChild);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => { killChild(); process.exit(0); });
}

// Starts what is needed, once. Not awaited by route(): the first words typed answer "starting".
let booting: Promise<void> | null = null;
function boot(): Promise<void> {
  if (booting) return booting;
  state = "starting";
  booting = (async () => {
    try {
      const url = process.env.CATPAD_JEV_URL?.replace(/\/+$/, "");
      if (url) {
        if (!(await healthy(url))) { state = "failed"; why = `No Jev server answers at ${url}. Start one, or unset CATPAD_JEV_URL.`; return; }
        await warm(url);
        state = "ready";
        return;
      }
      const bin = Bun.which("llama-server");
      if (!bin) { state = "failed"; why = `No Jev server: llama-server is not on PATH. ${FIX}`; return; }
      const repo = process.env.CATPAD_JEV_MODEL || "feder-cr/jev:Q4_K_M";
      const port = await freePort();
      hook();
      child = spawn([bin, "-hf", repo, "--port", String(port), "--host", "127.0.0.1", "-ngl", "999", "-c", "16384", "-np", "8", "--no-webui"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      child.exited.then(() => { if (state !== "idle") { if (state !== "failed") { state = "failed"; why = "llama-server exited (the model may not have downloaded). Run `llama-server -hf " + repo + "` once in a terminal to see why."; } base = null; booting = null; } });
      const url2 = `http://127.0.0.1:${port}`;
      // The first start may download the model: wait for as long as llama-server is alive.
      for (let i = 0; child && !child.killed && child.exitCode == null; i++) {
        if (await healthy(url2, 800)) break;
        await Bun.sleep(i < 20 ? 250 : 1000);
        if (i > 3600) { killChild(); state = "failed"; why = "llama-server did not become ready in an hour."; return; }
      }
      if (!child) return;
      model = repo;
      await warm(url2);
      state = "ready";
    } catch (e: any) {
      state = "failed";
      why = `The Jev model did not start: ${String(e?.message ?? e).split("\n")[0]}`;
    }
  })();
  return booting;
}

// Starts the model before anyone types, and says when the router's status changes (ready, or failed),
// so the pages can be told and a text typed while it was starting can be ranked.
export function startRouter(onChange: () => void): void {
  if (off()) return;
  if (state === "idle") void boot().then(onChange, onChange);
}

export function routerStatus(): { ready: boolean; model?: string; why?: string } {
  if (off()) return { ready: false, why: "The router is off (CATPAD_JEV=0)." };
  if (state === "ready") return { ready: true, model };
  if (state === "starting") return { ready: false, why: "The Jev model is starting." };
  if (state === "failed") return { ready: false, why };
  return { ready: false, why: "The Jev model starts when you first type." };
}

// ---------- the questions ----------

const yn = (b: boolean) => (b ? "yes" : "no");
function stateOf(c: RouteCtx): string {
  return `Editor: Lean errors: ${yn(c.errors)}. Diagrams: ${c.diagrams ? "some" : "none"}. sorry in the buffer: ${yn(c.sorry)}. Text selected: ${yn(c.selection)}. Notes: ${c.notesEmpty ? "empty" : "written"}.`;
}
const promptOf = (st: string, typed: string, q: string, list = "") => `<evidence>\n${st}\n${list}${config.quote ? `The user is typing (between the quotes):\n\"${typed}\"` : `The user is typing: ${typed}`}\n</evidence>\n\nQuestion: ${q}\nAnswer:`;

// The kinds of request, in the evidence, before what is typed: this part never changes between keystrokes, so it is cached.
function kinds(ts: Template[]): string {
  return "Kinds of request the assistant knows:" + ts.map((t) => `\n- ${t.name}: ${t.when}${config.examples && t.examples ? ` (for example: ${t.examples.split("|").map((e) => `"${e.trim()}"`).join(", ")})` : ""}`).join("") + "\n" + `- none: anything else, such as a greeting, a remark, a note to self or noise\n`;
}
const listedQ = (t: Template) => `Is what the user is typing a request of the kind "${t.name}"?`;

function shown(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  const n = config.maxChars;
  return t.length <= n ? t : t.slice(0, n * 0.6) + " [...] " + t.slice(-n * 0.4);
}

const NONE = "none: nothing above; a greeting, a remark, a note to self, or noise";
function choiceQ(ts: Template[], i: number | "none"): string {
  const opts = [...ts.map((t) => `${t.name}: ${t.when}`), NONE];
  return `The user is typing into a notepad that has an assistant. Which request is it?\nCandidates:` + opts.map((o) => "\n- " + o).join("") +
    `\nAmong the candidates, is it this one?\nCandidate: ${i === "none" ? NONE : opts[i]}`;
}
const yesnoQ = (t: Template) => `${config.instr}\n${t.when}`;

// ---------- ranking ----------

const memo = new Map<string, RouteResult>();
// Per asker (a socket): only its newest text matters. A text that arrives while one is being ranked waits for it
// (the model has few slots, and queueing behind answers nobody wants only makes the wanted one late); a text
// that is overtaken while it waits is dropped, and so is the answer to one overtaken while it ran.
const lanes = new Map<string, { ticket: number; run: Promise<unknown> }>();

export type Stale = { stale: true };

// The model's raw answers for one text: P(yes) per template, and for "none" in choice mode. For the bench.
export async function scoreRaw(text: string, ctx: RouteCtx, ts: Template[] = loadTemplates(), signal: AbortSignal = AbortSignal.timeout(5000)): Promise<{ raw: number[]; none: number | null; tier?: number[] }> {
  const st = stateOf(ctx), typed = shown(text.trim());
  const n = ts.length;
  const qs: string[] = config.mode === "choice" ? [...ts.map((_, i) => choiceQ(ts, i)), choiceQ(ts, "none")] : config.mode === "listed" ? ts.map(listedQ) : ts.map(yesnoQ);
  const tierQs = process.env.CATPAD_JEV_TIER === "1" ? tierQuestions() : [];
  const list = config.mode === "listed" ? kinds(ts) : "";
  const all = [...qs, ...tierQs].map((q) => promptOf(st, typed, q, list));
  // A template the editor state rules out (fix with no errors, prove with nothing to prove) is not asked about:
  // its score would be multiplied by 0 anyway, and each question skipped makes the ranking faster.
  const skip = (i: number) => config.mode !== "choice" && i < n && config.gates[ts[i].name]?.(ctx) === 0;
  const ps = await Promise.all(all.map((p, i) => (skip(i) ? 0 : ask(p, config.pinSlots ? i % slots : undefined, signal))));
  return { raw: ps.slice(0, n), none: config.mode === "choice" ? ps[n] : null, tier: tierQs.length ? ps.slice(qs.length) : undefined };
}

// `only` ranks among some of the templates: the notes have four of them as buttons.
export interface RouteOpts { key?: string; noMemo?: boolean; only?: string[] }

export async function route(text: string, ctx: RouteCtx, opts: RouteOpts = {}): Promise<RouteResult | Stale> {
  if (!opts.key) return rankNow(text, ctx, opts, () => true);
  const lane = lanes.get(opts.key) ?? { ticket: 0, run: Promise.resolve() };
  lanes.set(opts.key, lane);
  const mine = ++lane.ticket, wanted = () => lane.ticket === mine;
  const prev = lane.run;
  const p = (async () => { await prev; return wanted() ? rankNow(text, ctx, opts, wanted) : ({ stale: true } as Stale); })();
  lane.run = p.catch(() => {});
  lane.run.then(() => { if (lane.ticket === mine && lanes.get(opts.key!) === lane) lanes.delete(opts.key!); });
  return p;
}

async function rankNow(text: string, ctx: RouteCtx, opts: RouteOpts, wanted: () => boolean): Promise<RouteResult | Stale> {
  if (off()) return { ready: false, why: "The router is off (CATPAD_JEV=0)." };
  const trimmed = text.trim();
  if (state === "idle" || (state === "failed" && Date.now() > retryAt && !child)) {
    // Spawn on the first real use; a failed start is retried at most once a minute.
    if (state === "failed") { booting = null; }
    if (trimmed.length >= config.minChars || state === "failed") { retryAt = Date.now() + 60000; void boot(); }
  }
  if (state !== "ready") return { ready: false, ...(routerStatus().why ? { why: routerStatus().why! } : { why: "not ready" }) };
  const all = loadTemplates();
  if (!all.length) return { ready: false, why: "There are no templates in agent/templates." };
  const ts = opts.only ? all.filter((t) => opts.only!.includes(t.name)) : all;
  if (!ts.length) return { ready: false, why: `None of the templates asked for (${opts.only!.join(", ")}) is in agent/templates.` };
  const t0 = performance.now();
  const empty = (): RouteResult => ({ ready: true, ms: 0, picks: ts.map((t) => ({ name: t.name, label: t.label, p: 1 / ts.length })), best: null, confidence: 0 });
  if (trimmed.length < config.minChars) return empty();

  const mkey = JSON.stringify([config.mode, ctx, trimmed, ts.map((t) => t.when)]);
  if (!opts.noMemo) { const hit = memo.get(mkey); if (hit) return hit.ready ? { ...hit, ms: 0 } : hit; }

  const signal = AbortSignal.timeout(config.budgetMs);
  try {
    const { raw, none, tier } = await scoreRaw(trimmed, ctx, ts, signal);
    failures = 0;
    if (!wanted()) return { stale: true };
    const r = rank(ts, raw, none, ctx, config, trimmed);
    if (tier) r.tier = tierOf(tier);
    r.ms = Math.round((performance.now() - t0) * 10) / 10;
    if (!opts.noMemo) { memo.set(mkey, r); if (memo.size > config.memo) memo.delete(memo.keys().next().value!); }
    return r;
  } catch (e: any) {
    if (!wanted()) return { stale: true };
    if (++failures >= 3) { state = "failed"; why = `The Jev server stopped answering (${String(e?.message ?? e).split("\n")[0]}).`; booting = null; retryAt = Date.now() + 10000; }
    return { ready: false, why: signal.aborted ? "The Jev model did not answer in time." : `The Jev model failed: ${String(e?.message ?? e).split("\n")[0]}` };
  }
}

const logit = (p: number) => Math.log(Math.max(p, 1e-6) / Math.max(1 - p, 1e-6));
const sig = (x: number) => 1 / (1 + Math.exp(-x));

// Scores → picks. `raw` is P(yes) per template. `none` is the model's own P(yes) for "nothing fits" (choice mode).
export function rank(ts: Template[], raw: number[], none: number | null, ctx: RouteCtx, cfg = config, text = ""): Extract<RouteResult, { ready: true }> {
  const s = ts.map((t, i) => sig(logit(raw[i]) + (cfg.bias[t.name] ?? 0)) * (cfg.gates[t.name]?.(ctx) ?? 1) * (cfg.textGates[t.name]?.(text) ?? 1));
  const sNone = none ?? cfg.noneMass;
  const sum = s.reduce((a, b) => a + b, 0);
  const total = sum + sNone;
  const order = s.map((_, i) => i).sort((a, b) => s[b] - s[a]);
  const picks = order.map((i) => ({ name: ts[i].name, label: ts[i].label, p: sum > 0 ? s[i] / sum : 1 / ts.length }));
  const confidence = total > 0 ? s[order[0]] / total : 0;
  const lead = picks.length > 1 && picks[1].p > 0 ? picks[0].p / picks[1].p : Infinity;
  const best = sum > 0 && confidence >= cfg.threshold && lead >= cfg.margin ? picks[0].name : null;
  return { ready: true, ms: 0, picks, best, confidence: Math.round(confidence * 1000) / 1000 };
}

// ---------- EXPERIMENTAL: how hard is the request (CATPAD_JEV_TIER=1) ----------

const LEVELS = ["fast", "standard", "deep"] as const;
function tierQuestions(): string[] {
  const head = "How much thinking does the assistant's answer to this request need?\nScale from lowest to highest: fast < standard < deep";
  return LEVELS.slice(1).map((l) => `${head}\nIs the answer at the following level or higher?\nLevel: ${l}`);
}
// The model's answers are compressed (P(>= standard) between 0.55 and 0.78, P(deep) between 0.08 and 0.28 on everything
// tried), so the cut points sit where the long, hard-sounding requests start (see the README: this is weak).
function tierOf(p: number[]): (typeof LEVELS)[number] {
  return p[0] < 0.6 ? "fast" : p[1] > 0.17 ? "deep" : "standard";
}
export const tierProbe = { tierQuestions, tierOf };

// ---------- bench hooks ----------

export function _state() { return { state, slots, base }; }
export async function _ready(): Promise<boolean> { await boot(); return state === "ready"; }
export function stop() { killChild(); }
