// Asks a running catpad to do what a user's first minutes ask of it, and
// fails when it does not: the server answers, it is this version, it has set
// itself up from the kit it came with, Lean checks a theorem against Mathlib,
// and a diagram comes back drawn. scripts/smoke.sh runs this against the
// packaged app on every platform before a release is published; on Linux it
// does so with no network, so what passes is what the download alone can do.
//
//   bun scripts/e2e.ts <port> [--serves-only]
//
// --serves-only stops after the server answers with the right version and
// serves its page: for an app started with CATPAD_AUTO_SETUP=0.
import pkg from "../package.json";

const port = Number(process.argv[2]);
const servesOnly = process.argv.includes("--serves-only");
if (!port) { console.error("e2e: which port?"); process.exit(2); }
const base = `http://127.0.0.1:${port}`;
const die = (msg: string): never => { console.error(`e2e: ${msg}`); process.exit(1); };
const say = (msg: string) => console.log(`e2e: ${msg}`);
const started = Date.now();
const secs = () => `${((Date.now() - started) / 1000).toFixed(0)} s`;

async function status(): Promise<any | null> {
  try { return await (await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(3000) })).json(); } catch { return null; }
}

// The server: the launcher may install the app first and hand over, so it is given a while.
let s: any = null;
for (let i = 0; i < 180 && !(s = await status()); i++) await Bun.sleep(1000);
if (!s) die(`nothing answers on port ${port}`);
if (s.version !== pkg.version) die(`the app is version ${s.version}, and this is ${pkg.version}`);
const page = await (await fetch(`${base}/`)).text();
if (!page.includes("<title>catpad</title>")) die("the page did not load");
say(`catpad ${s.version} serves its page (${secs()})`);
if (servesOnly) process.exit(0);

// Setting up: the kit is unpacked, the prelude compiled, Lean started.
let note = "";
for (let i = 0; i < 1500 && !s?.ready; i++) {
  if (s?.error) die(`Lean did not start: ${s.error}`);
  if (s?.note && s.note !== note) say(`  ${(note = s.note)}`);
  await Bun.sleep(1000);
  s = (await status()) ?? s;
}
if (!s?.ready) die(`Lean is not ready after ${secs()}`);
say(`Lean is ready, from ${s.leanDir} (${secs()}; sandbox: ${s.sandbox ?? "none"})`);

const CODE = `theorem two_and_two : (2 : ℝ) + 2 = 4 := by norm_num

open CategoryTheory in
example {C : Type*} [Category C] {X Y : C} (f : X ⟶ Y) : 𝟙 X ≫ f = f := by simp

diagram "The integers of a natural number"
  obj A at (0, 0) := ℕ
  obj B at (0, 1) := ℤ
  hom A B := Int.ofNat
`;

// The server takes this socket from its own page only, so the test says it is that page.
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}` } } as any);
// The server has one document, and whichever page sent the last buffer gets
// Lean's answer. The app's own window is such a page, and it sends its buffer
// when Lean comes up, so this one waits a moment, and asks again when no
// answer comes. A machine that has never read these files can also take
// longer over its first import of Mathlib than one check may: that is tried
// again too, since the second reading is from memory.
const TRIES = 3;
// How long one check may take on this machine (the server reads the same), and a minute.
const PATIENCE = Number(process.env.LEAN_TIMEOUT_MS ?? 60000) + 60000;
const result = await new Promise<string>((done) => {
  let seq = 0, checked = false, again: ReturnType<typeof setTimeout> | undefined;
  const finish = (why: string) => { clearTimeout(again); done(why); };
  const ask = () => {
    if (seq >= TRIES) return finish(`no answer from Lean in ${TRIES} tries`);
    seq++;
    if (seq > 1) say(`asking Lean again (try ${seq} of ${TRIES}, ${secs()})`);
    ws.send(JSON.stringify({ type: "check", seq, code: CODE }));
    clearTimeout(again);
    again = setTimeout(ask, PATIENCE);
  };
  ws.onerror = () => finish("the page's connection to the server failed");
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.type === "hello") again = setTimeout(ask, 5000);
    else if (m.type === "lean" && m.seq === seq && !checked) {
      const errors = (m.messages ?? []).filter((x: any) => x.severity === "error");
      if (m.failed || errors.length) {
        const why = errors.map((e: any) => e.text).join("; ") || "the check failed";
        if (!m.failed || seq >= TRIES) return finish(`Lean rejected the test buffer: ${why}`);
        say(`Lean did not finish: ${why}`);
        clearTimeout(again);
        again = setTimeout(ask, 20000);
        return;
      }
      if (m.diagrams?.length !== 1) return finish(`expected one diagram, and Lean found ${m.diagrams?.length}`);
      checked = true;
      clearTimeout(again);
      again = setTimeout(() => finish("the diagram did not arrive within 5 minutes"), 300000);
      say(`Lean checked the buffer against Mathlib in ${m.ms} ms (${secs()})`);
    } else if (m.type === "svg" && m.seq === seq && checked) {
      if (m.error || !String(m.svg).includes("<svg")) return finish(`the diagram did not draw: ${m.error ?? "no SVG"}`);
      say(`the diagram drew: ${String(m.svg).length} bytes of SVG (${secs()})`);
      finish("");
    }
  };
});
ws.close();
if (result) die(result);
say(`catpad ${s.version} checks Lean and draws diagrams, from what it came with.`);
process.exit(0);
