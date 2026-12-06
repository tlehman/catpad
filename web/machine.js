// catpad's state machines, and the states of a diagram. Plain JavaScript with
// no imports, because both sides read it: the page as /machine.js, and the
// server as ./web/machine.js.
//
// Every part of catpad that can be in more than one condition says so here or
// with `machine` below, by name, with the moves it allows. Nothing is in a
// state that has no name.
//
//   an item of a diagram      ok | loose | open | hole | mismatch | error   (lean/Prelude.lean decides)
//   a diagram                 empty | checked | sketch | clash         (diagramState, from its items)
//   Lean, the process         stopped | starting | ready | failed      (server.ts)
//   Lean, the document        closed | elaborating | elaborated        (server.ts)
//   the check of the pad      down | checking | rendering | settled    (server.ts, padCheck)
//   what the agent knows      first | restored | same | typed | drawn  (server.ts, agentView)
//   a turn of the agent       idle | running | stopping                (agent.ts)
//   the page and the server   offline | starting | ready               (app.js, link)
//   the editor and Lean       clean | dirty | checking | stopped       (app.js, sync)
//   a diagram's picture       fresh | stale | broken                   (app.js, cardState)
//   the drawing tool          move | obj | hom | cell | comm           (app.js, tool)
//   the pointer on a diagram  idle | armed | moving | linking          (app.js, gesture)

// A machine: one state out of a fixed set, and a table of which event moves
// which state where. An event the table does not have for the current state
// does nothing and `send` says so by returning false, so a caller can refuse
// what is not allowed now instead of guessing from flags.
//
//   const m = machine("gesture", "idle", { idle: { DOWN: "armed" }, armed: { UP: "idle" } });
//   m.send("DOWN");   // true, and m.state === "armed"
//   m.send("DOWN");   // false: there is no DOWN from armed
export function machine(name, initial, table, onChange) {
  let state = initial;
  return {
    name,
    get state() { return state; },
    is: (...states) => states.includes(state),
    can: (event) => table[state]?.[event] != null,
    send(event) {
      const next = table[state]?.[event];
      if (next == null) return false;
      const prev = state;
      state = next;
      if (prev !== next) onChange?.(next, prev, event);
      return true;
    },
  };
}

// ---------- the states of an item ----------
//
// Decided by Lean, in the `diagram` command (lean/Prelude.lean), one per item:
//
//   ok        bound to a term, and the term fits where it is drawn
//   loose     bound, and it fits, but what the picture says with it is not proved:
//             an arrow whose composition Lean could not prove the category
//             laws for, a commuting cell whose proof is not about the arrows drawn
//   open      bound, nothing contradicts it, but an end of it is not bound yet
//   hole      drawn, with no term yet
//   mismatch  bound to a term that elaborates and does not fit
//   error     the term does not elaborate, or the item names something missing
//
// The moves between them are edits, from either side: binding a hole in the
// Lean or in the diagram's inspector, drawing a new hole, changing a
// definition above. Lean alone says which state an edit lands in.
export const ITEM_STATES = ["ok", "loose", "open", "hole", "mismatch", "error"];

// A check stored before items had states has only `ok`.
export const stateOf = (it) => it?.state ?? (it?.ok === false ? "mismatch" : "ok");

export const STATE_WORD = { ok: "checked", loose: "unproved", open: "open", hole: "unbound", mismatch: "does not fit", error: "error" };

export function tally(items) {
  const t = { ok: 0, loose: 0, open: 0, hole: 0, mismatch: 0, error: 0 };
  for (const it of items) t[stateOf(it)]++;
  return t;
}

// The state of a whole diagram, from its items:
//
//   empty    nothing drawn yet
//   checked  every item is ok: the picture is a theorem's
//   sketch   some items are holes, open or loose, and nothing contradicts anything
//   clash    at least one item is a mismatch or an error
export function diagramState(items) {
  if (!items.length) return "empty";
  const t = tally(items);
  if (t.mismatch || t.error) return "clash";
  if (t.hole || t.open || t.loose) return "sketch";
  return "checked";
}

// "3 checked, 2 unbound, 1 does not fit"
export function tallyText(items) {
  const t = tally(items);
  return ITEM_STATES.filter((s) => t[s]).map((s) => `${t[s]} ${STATE_WORD[s]}`).join(", ") || "nothing drawn";
}

// What to call an item when talking about it.
export function itemLabel(it) {
  const at = `(${it.row}, ${it.col})`;
  if (it.kind === "obj") return `object ${it.id}`;
  if (it.kind === "hom") return `arrow ${it.name ? it.name + " : " : ""}${it.src} → ${it.tgt}`;
  if (it.kind === "cell") return `2-cell ${it.name ? it.name + " : " : ""}${it.src} ⇒ ${it.tgt}`;
  return `commuting cell at ${at}`;
}

// What the arrows at an unbound object say it has to be: the type tetris,
// read the other way. Each bound arrow that ends there knows its own end.
// [{ term, k, side }], one per distinct term, in the order of the arrows.
export function suggestions(items, k) {
  const it = items[k];
  if (!it) return [];
  const pool = it.kind === "obj" ? "hom" : it.kind === "hom" ? "cell" : null;
  const name = it.kind === "obj" ? it.id : it.name;
  if (!pool || name == null) return [];
  const out = [], seen = new Set();
  items.forEach((x, j) => {
    if (x.kind !== pool) return;
    for (const [end, term, side] of [[x.src, x.dom, "source"], [x.tgt, x.cod, "target"]]) {
      if (end !== name || term == null || seen.has(term)) continue;
      seen.add(term);
      out.push({ term, k: j, side });
    }
  });
  return out;
}
