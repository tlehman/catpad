// The router's benchmark. `bun bench/route.ts [--split dev|test|all] [--mode yesno|choice] [--tier] [--sweep] [--errors] [--latency N]`
// needs a Jev server: CATPAD_JEV_URL=http://127.0.0.1:8017 (or llama-server on PATH).
// Tuning is done on --split dev (the default). --split test is the held-out
// set: look at it once, at the end, and do not read its errors (--errors is refused there).
import { cases, ctxOf, type Want } from "./cases";
import { config, loadTemplates, rank, scoreRaw, _ready, stop, route, type RouteCtx } from "../router";

const arg = (k: string, d?: string) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : (process.argv[i + 1]?.startsWith("--") || process.argv[i + 1] == null ? "1" : process.argv[i + 1]); };
const split = arg("split", "dev")!;
const mode = (arg("mode", config.mode)!) as typeof config.mode;
if (arg("quote") === "1") config.quote = true;
if (arg("bias")) config.bias = JSON.parse(arg("bias")!);
if (arg("noex") === "1") config.examples = false;
config.mode = mode;
if (arg("instr")) config.instr = arg("instr")!;
if (arg("margin")) config.margin = +arg("margin")!;
if (arg("none")) config.noneMass = +arg("none")!;
if (arg("thr")) config.threshold = +arg("thr")!;
if (arg("pin")) config.pinSlots = arg("pin") === "1";
const show = arg("errors") === "1" && split !== "test" && split !== "all";

if (!(await _ready())) { console.error("no Jev server: set CATPAD_JEV_URL (see the top of this file)"); process.exit(1); }
const ts = loadTemplates();
if (arg("whens")) { const w = JSON.parse(await Bun.file(arg("whens")!).text()); for (const t of ts) if (w[t.name]) { const [a, e] = String(w[t.name]).split(" ## "); t.when = a; if (e != null) t.examples = e; } }
const names = ts.map((t) => t.name);
const set = cases.filter((c) => split === "all" || c.split === split);

type Row = { text: string; want: Want; ctx: RouteCtx; frac: number; raw: number[]; none: number | null; ms: number };
const rows: Row[] = [];
const pct = (n: number, d: number) => (d ? (100 * n / d).toFixed(1) + "%" : "-");
for (const c of set) {
  const ctx = ctxOf(c.ctx);
  for (const frac of arg("nopre") === "1" ? [1] : [1, 0.75, 0.5, 0.25]) {
    const text = frac === 1 ? c.text : c.text.slice(0, Math.max(1, Math.round(c.text.length * frac)));
    if (text.trim().length < config.minChars) continue;
    const t0 = performance.now();
    const r = await scoreRaw(text, ctx, ts);
    rows.push({ text, want: c.want, ctx, frac, ...r, ms: performance.now() - t0 });
  }
}

function evaluate(label: string, cfg = config) {
  const out = rows.map((r) => ({ r, res: rank(ts, r.raw, r.none, r.ctx, cfg, r.text) }));
  const got = (x: (typeof out)[0]) => x.res.best ?? "none";
  const acc = (f: (x: (typeof out)[0]) => boolean) => { const s = out.filter(f); return { n: s.length, ok: s.filter((x) => got(x) === x.r.want).length, wrong: s.filter((x) => got(x) !== "none" && got(x) !== x.r.want).length }; };
  const full = acc((x) => x.r.frac === 1), pre = acc((x) => x.r.frac < 1);
  const top1 = out.filter((x) => x.r.frac === 1 && x.r.want !== "none");
  const top1ok = top1.filter((x) => x.res.picks[0].name === x.r.want).length;
  console.log(`${label.padEnd(34)} full ${pct(full.ok, full.n)} (${full.ok}/${full.n}, wrong-lit ${full.wrong})  prefixes ${pct(pre.ok, pre.n)} (wrong-lit ${pct(pre.wrong, pre.n)})  top1-ignoring-threshold ${pct(top1ok, top1.length)}`);
  return out;
}

console.log(`split=${split} mode=${mode} cases=${set.length} queries=${rows.length}  noneMass=${config.noneMass} threshold=${config.threshold} pinSlots=${config.pinSlots}`);
let out = evaluate("current");
{
  // the best (noneMass, threshold) on this set, by full-text accuracy then prefix accuracy, with at most 10% wrong-lit
  let bestCfg: any = null, bs = -1;
  for (const nm of [0, 0.05, 0.1, 0.2, 0.3, 0.5, 0.8, 1.2, 2]) for (const th of [0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.6]) {
    const o = rows.map((r) => ({ r, b: rank(ts, r.raw, r.none, r.ctx, { ...config, noneMass: nm, threshold: th }, r.text).best ?? "none" }));
    const f = o.filter((x) => x.r.frac === 1), p = o.filter((x) => x.r.frac < 1);
    const fa = f.filter((x) => x.b === x.r.want).length / f.length, pa = p.length ? p.filter((x) => x.b === x.r.want).length / p.length : fa;
    const sc = fa + pa;
    if (sc > bs) { bs = sc; bestCfg = { noneMass: nm, threshold: th, full: (100 * fa).toFixed(1), prefix: (100 * pa).toFixed(1) }; }
  }
  console.log("best grid point on this split:", JSON.stringify(bestCfg));
}
if (arg("fit") === "1") {
  // coordinate ascent on the dev rows: per-template bias, noneMass, threshold
  const cfg = { ...config, bias: { ...config.bias } };
  const obj = (c: typeof config) => {
    const o = rows.map((r) => ({ r, b: rank(ts, r.raw, r.none, r.ctx, c, r.text).best ?? "none" }));
    const f = o.filter((x) => x.r.frac === 1), p = o.filter((x) => x.r.frac < 1);
    const fa = f.filter((x) => x.b === x.r.want).length / f.length;
    const pa = p.length ? p.filter((x) => x.b === x.r.want).length / p.length : fa;
    const wl = p.length ? p.filter((x) => x.b !== "none" && x.b !== x.r.want).length / p.length : 0;
    return fa + pa - 0.5 * wl - 0.04 * Object.values(c.bias).reduce((a, b) => a + Math.abs(b), 0);
  };
  let cur = obj(cfg);
  for (let round = 0; round < 6; round++) {
    for (const n of names) for (const d of [-1, -0.5, -0.25, 0.25, 0.5, 1]) { const t = { ...cfg, bias: { ...cfg.bias, [n]: (cfg.bias[n] ?? 0) + d } }; const v = obj(t); if (v > cur + 1e-9) { cfg.bias = t.bias; cur = v; } }
    for (const d of [-0.2, -0.1, 0.1, 0.2]) { const t = { ...cfg, noneMass: Math.max(0, cfg.noneMass + d) }; const v = obj(t); if (v > cur + 1e-9) { cfg.noneMass = t.noneMass; cur = v; } }
    for (const d of [-0.1, -0.05, 0.05, 0.1]) { const t = { ...cfg, threshold: cfg.threshold + d }; const v = obj(t); if (v > cur + 1e-9) { cfg.threshold = t.threshold; cur = v; } }
  }
  console.log("fitted:", JSON.stringify({ bias: cfg.bias, noneMass: +cfg.noneMass.toFixed(2), threshold: +cfg.threshold.toFixed(2) }), "objective", cur.toFixed(3));
  Object.assign(config, cfg);
  out = evaluate("fitted");
}
if (arg("sweep") === "1") {
  for (const nm of [0, 0.1, 0.2, 0.3, 0.5, 0.8, 1.2]) for (const th of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7])
    evaluate(`none=${nm} thr=${th}`, { ...config, noneMass: nm, threshold: th });
}

// per template and confusion, final texts
const full = out.filter((x) => x.r.frac === 1);
const labels = [...names, "none"];
console.log("\nper template (full text): recall   | prefixes recall");
for (const l of labels) {
  const f = full.filter((x) => x.r.want === l), p = out.filter((x) => x.r.frac < 1 && x.r.want === l);
  console.log(`  ${l.padEnd(10)} ${pct(f.filter((x) => (x.res.best ?? "none") === l).length, f.length).padStart(7)} (${f.length})   | ${pct(p.filter((x) => (x.res.best ?? "none") === l).length, p.length).padStart(7)} (${p.length})`);
}
for (const [title, sel] of [["full text", full], ["prefixes", out.filter((x) => x.r.frac < 1)]] as const) {
  console.log(`\nconfusion, ${title} (rows: wanted, columns: best)`);
  console.log("            " + labels.map((l) => l.slice(0, 7).padStart(8)).join(""));
  for (const w of labels) console.log(w.padEnd(12) + labels.map((l) => String(sel.filter((x) => x.r.want === w && (x.res.best ?? "none") === l).length).padStart(8)).join(""));
}
const byFrac = [0.25, 0.5, 0.75, 1].map((f) => { const s = out.filter((x) => x.r.frac === f); return `${f * 100}%: ${pct(s.filter((x) => (x.res.best ?? "none") === x.r.want).length, s.length)}`; });
console.log("\naccuracy by how much was typed  " + byFrac.join("   "));
// stability: along one text's prefixes, how often does `best` change (25 -> 50 -> 75 -> 100)
const bytext = new Map<string, (typeof out)>();
for (const x of out) { const k = x.r.want + "|" + set.find((c) => x.r.frac === 1 ? c.text === x.r.text : c.text.startsWith(x.r.text))?.text; bytext.set(k, [...(bytext.get(k) ?? []), x]); }
let flips = 0, steps = 0;
for (const v of bytext.values()) { v.sort((a, b) => a.r.frac - b.r.frac); for (let i = 1; i < v.length; i++) { steps++; if (v[i].res.best !== v[i - 1].res.best) flips++; } }
console.log(`stability: best changed in ${flips} of ${steps} steps along the prefixes (${pct(flips, steps)})`);

if (show) {
  console.log("\nerrors (dev):");
  for (const x of full) if ((x.res.best ?? "none") !== x.r.want) console.log(`  [${x.r.want} -> ${x.res.best ?? "none"} ${x.res.confidence}] ${x.res.picks.slice(0, 3).map((p) => p.name + ":" + p.p.toFixed(2)).join(" ")}  ${JSON.stringify(x.r.text.slice(0, 70))}`);
}

// latency: the whole route(), one text at a time, as typing does it (no memo)
const N = +(arg("latency", "0") ?? 0);
if (N) {
  const samples: number[] = [];
  const texts = set.map((c) => ({ t: c.text, ctx: ctxOf(c.ctx) }));
  for (let i = 0; i < N; i++) { const { t, ctx } = texts[i % texts.length]; const t0 = performance.now(); await route(t + (i >= texts.length ? " " + i : ""), ctx, { noMemo: true }); samples.push(performance.now() - t0); }
  samples.sort((a, b) => a - b);
  const q = (p: number) => samples[Math.min(samples.length - 1, Math.floor(p * samples.length))].toFixed(1);
  console.log(`\nlatency of one whole ranking (${N} texts, ${ts.length} questions each, mode ${mode}, ${process.env.CATPAD_JEV_TIER === "1" ? "with" : "without"} tier): p50 ${q(0.5)} ms  p95 ${q(0.95)} ms  max ${samples.at(-1)!.toFixed(1)} ms`);
}
if (arg("typing") === "1") {
  // typing: every prefix of the first 12 longer texts, one keystroke after another (no memo): what the app does
  const samples: number[] = [];
  for (const c of set.filter((c) => c.text.length >= 25).slice(0, 12)) for (let n = 1; n <= c.text.length; n++) {
    if (c.text.slice(0, n).trim().length < config.minChars) continue;
    const t0 = performance.now(); await route(c.text.slice(0, n), ctxOf(c.ctx), { noMemo: true }); samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const q = (p: number) => samples[Math.min(samples.length - 1, Math.floor(p * samples.length))].toFixed(1);
  console.log(`latency while typing (${samples.length} keystrokes, mode ${mode}, pinSlots ${config.pinSlots}): p50 ${q(0.5)} ms  p95 ${q(0.95)} ms  max ${samples.at(-1)!.toFixed(1)} ms`);
}
stop();
process.exit(0);
