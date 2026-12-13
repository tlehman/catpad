// Times the edit -> Lean check -> diagram render -> picture cycle of a running
// catpad server (start it on a scratch port and data directory, never on real
// data; see the README).
//
//   PORT=8803 REPS=6 bun bench/cycle.ts [scenario ...]
//
// Opens examples/fib-plucker.catpad, then for each scenario makes REPS edits
// (each one a text Lean has not seen), waiting for the `lean` message and then
// for every `svg` message, and reverting between repetitions. It prints p50/p95
// of what a client sees (edit sent -> `lean` message, edit sent -> last `svg`)
// and the median of the server's own `timings` and each picture's `t`.
import { readFileSync } from "node:fs";

const PORT = Number(process.env.PORT ?? 8792);
const REPS = Number(process.env.REPS ?? 6);
const only = process.argv.slice(2);
const ex = JSON.parse(readFileSync(new URL("../examples/fib-plucker.catpad", import.meta.url), "utf8"));
const BASE: string = ex.code;

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Origin: `http://127.0.0.1:${PORT}` } } as any);
let projectId = "";
let seq = 0;
type Msg = any;
let waiting: ((m: Msg) => void) | null = null;
const queue: Msg[] = [];
ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data));
  if (m.type === "projects") projectId = m.current?.id ?? projectId;
  if (waiting) { const w = waiting; waiting = null; w(m); } else queue.push(m);
};
const next = (): Promise<Msg> => (queue.length ? Promise.resolve(queue.shift()!) : new Promise((r) => (waiting = r)));
const open = new Promise<void>((r, j) => { ws.onopen = () => r(); ws.onerror = () => j(new Error("cannot connect (Origin / port?)")); });

interface Run { early: number; lean: number; svgs: number; timings: any; svgT: any[]; n: number; messages: number }

async function check(code: string): Promise<Run> {
  const my = ++seq;
  const t0 = performance.now();
  ws.send(JSON.stringify({ type: "check", seq: my, code, project: projectId }));
  let lean: Msg = null, tLean = 0, tLast = 0, got = 0, tEarly = 0;
  const svgT: any[] = [];
  for (;;) {
    const m = await Promise.race([next(), new Promise<Msg>((_, j) => setTimeout(() => j(new Error("timeout waiting for the server")), 180000))]);
    if (m.seq !== my) continue;
    if (m.type === "lean-early") { if (!tEarly) tEarly = performance.now() - t0; }
    else if (m.type === "lean") { lean = m; tLean = performance.now() - t0; tLast = tLean; if (!m.diagrams.length) break; }
    else if (m.type === "svg") { got++; tLast = performance.now() - t0; svgT.push({ cache: m.t?.cache, ...m.t, after: m.tAfter }); }
    if (lean && got >= lean.diagrams.length) break;
  }
  return { early: tEarly, lean: tLean, svgs: tLast, timings: lean.timings, svgT, n: lean.diagrams.length, messages: lean.messages.filter((x: any) => x.severity === "error").length };
}

async function mcpCall(name: string, args: object): Promise<number> {
  const t0 = performance.now();
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const j: any = await r.json();
  if (j.result?.isError) console.log("  (tool error)", j.result.content[0].text.slice(0, 200));
  return performance.now() - t0;
}

const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const f = (x: number) => String(Math.round(x)).padStart(6);
const med = (xs: number[]) => (xs.length ? q(xs, 0.5) : NaN);

const rep = (from: string, to: string) => { if (!BASE.includes(from)) throw new Error("bench anchor missing: " + from); return BASE.replace(from, () => to); };
const scenarios: Record<string, { what: string; edit?: (n: number) => string; tool?: (n: number) => Promise<number> }> = {
  noop: { what: "(a) no-op re-check (same text)", edit: () => BASE },
  comment: { what: "(b) one character in a comment", edit: (n) => rep("The plane the Fibonacci numbers live in.", `The plane the Fibonacci numbers live in${n % 10}.`) },
  proof: { what: "(c) edit inside the last proof", edit: (n) => rep("  show plForm y ![u, w, x] = 0\n", `  have _h${n} : True := trivial\n  show plForm y ![u, w, x] = 0\n`) },
  top: { what: "(d) edit near the top of the buffer", edit: (n) => rep("abbrev V := ℤ × ℤ", `abbrev V := ℤ × ℤ -- ${n}`) },
  item_early: { what: "(e2) change an item of the first diagram (line 68 of 199)", edit: (n) => rep("hom A C swap := det", `hom A C bend ${5 + n} swap := det`) },
  item: { what: "(e) change one diagram item (a bend)", edit: (n) => rep("hom T L bend 25 tex", `hom T L bend ${26 + n} tex`) },
  newdiagram: { what: "(f) add a new diagram", edit: (n) => BASE + `\ndiagram "bench ${n}"\n  obj A at (0, 0) := ℤ\n  obj B at (1, 0) := ℤ\n  hom A B tex r"f_{${n}}" := (id : ℤ → ℤ)\n` },
  revert: { what: "(i) revert a diagram edit (pictures cached)", edit: (n) => BASE },
  tool_item: { what: "(g) agent tool edit_lean, diagram item", tool: async (n) => mcpCall("edit_lean", { old: "bend 25 tex", new: `bend ${26 + n} tex` }) },
  tool_comment: { what: "(g2) agent tool edit_lean, a comment", tool: async (n) => mcpCall("edit_lean", { old: "numbers live in.", new: `numbers live in${n % 10}.` }) },
};

await open;
await Promise.race([next().then(function f1(m): any { return m.type === "hello" ? 0 : next().then(f1); })]);
if (process.env.EARLY) ws.send(JSON.stringify({ type: "subscribe", early: true }));
ws.send(JSON.stringify({ type: "project-example" }));
for (let i = 0; i < 200 && !queue.some((m) => m.type === "project"); i++) { const m = await next(); if (m.type === "project") { queue.push(m); break; } }
queue.length = 0;
console.log(`catpad bench: port ${PORT}, project ${projectId}, ${REPS} reps`);
console.log("warming up: first check of the example (Mathlib import, every diagram rendered)");
const w = await check(BASE);
console.log(`  first check ${Math.round(w.lean)} ms to lean message, ${Math.round(w.svgs)} ms to last picture, ${w.n} diagrams, ${w.messages} errors`);

for (const [name, s] of Object.entries(scenarios)) {
  if (only.length && !only.includes(name)) continue;
  const runs: Run[] = [], tool: number[] = [];
  for (let n = 0; n < REPS; n++) {
    if (s.tool) {
      if (name.startsWith("tool")) { await check(BASE); await new Promise((r) => setTimeout(r, 400)); }
      tool.push(await s.tool(n));
      continue;
    }
    if (name !== "noop" && name !== "revert") {
      // revert is itself a measured scenario: an edit first, then back to the base text.
    }
    if (name === "revert") { await check(scenarios.item.edit!(n)); }
    runs.push(await check(s.edit!(n)));
    if (name !== "noop" && name !== "revert") await check(BASE);
  }
  console.log(`\n${s.what}`);
  if (s.tool) {
    console.log(`  tool call (until its reply)  p50 ${f(q(tool, 0.5))}  p95 ${f(q(tool, 0.95))} ms`);
    continue;
  }
  const L = runs.map((r) => r.lean), S = runs.map((r) => r.svgs);
  console.log(`  edit -> lean message         p50 ${f(q(L, 0.5))}  p95 ${f(q(L, 0.95))} ms`);
  console.log(`  edit -> last picture         p50 ${f(q(S, 0.5))}  p95 ${f(q(S, 0.95))} ms`);
  if (runs.some((r) => r.early)) console.log(`  edit -> lean-early message   p50 ${f(q(runs.map((r) => r.early), 0.5))}  p95 ${f(q(runs.map((r) => r.early), 0.95))} ms`);
  const T = runs.map((r) => r.timings).filter(Boolean);
  const k = (key: string) => med(T.map((t) => t[key]).filter((x) => typeof x === "number"));
  console.log(`  server (median): recv ${k("recv")}  lean ${k("lean")} (last diagnostic at ${k("leanDiag")}, progress idle at ${k("leanIdle")})  tikz ${k("tikz")}  total to lean msg ${k("total")}`);
  const svgs = runs.flatMap((r) => r.svgT);
  const hit = svgs.filter((x) => x.cache !== "miss" && !x.inflight);
  const pre = svgs.filter((x) => x.inflight);
  const miss = svgs.filter((x) => x.cache === "miss" || x.inflight);
  console.log(`  pictures: ${hit.length} already there, ${pre.length} still rendering when the check finished (waited ${med(pre.map((x) => x.waited))} ms), ${svgs.filter((x) => x.cache === "miss").length} first asked by the final check`);
  if (miss.length) console.log(`  per render, median: tex ${med(miss.map((x) => x.tex))} cairo ${med(miss.map((x) => x.cairo))} post ${med(miss.map((x) => x.post))} total ${med(miss.map((x) => x.ms))} ms`);
  if (runs.some((r) => r.messages)) console.log(`  errors in the checked text: ${runs.map((r) => r.messages).join(",")} (base has ${w.messages})`);
}
ws.close();
process.exit(0);
