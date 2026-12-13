// catpad, from the diagram back to the Lean: drawing as editing.
//
// Left to right, a `diagram` block in the buffer is elaborated by Lean into a
// spec (its items, each with the source ranges it came from and the state it
// is in), the spec is printed as TikZ, and TeX draws it. This file is the way
// back. An operation on the picture (add an object, join two with an arrow,
// move, bind, rename, delete) is carried out on the spec Lean reported and
// printed as the DSL again, into the ranges the spec's items came from. So
// there is one model, the spec, and the two directions are its two maps:
//
//   buffer  ──Lean──▶  spec  ──tikz──▶  picture
//   buffer  ◀─print──  spec  ◀──op────  picture
//
// The way back never decides whether a drawing makes sense. It writes the
// lines, and the same Lean that checks typing checks them: what was drawn
// comes back as items in the states `hole`, `open`, `mismatch` or `ok`.
//
// Only what the operation is about is rewritten. The term an item is bound to
// is copied as the user wrote it, never from Lean's pretty-printer, and a
// comment at the end of an item's line stays where it is.
import { diagramState, itemLabel, stateOf, suggestions, tallyText } from "./web/machine.js";

export interface Range { line: number; ch: number; endLine: number; endCh: number }
export interface Item {
  kind: "obj" | "hom" | "cell" | "comm";
  state?: string; why?: string | null; ok?: boolean;
  id?: string; name?: string | null; src?: string; tgt?: string;
  row?: number; col?: number;
  term?: string; type?: string; tex?: string | null;
  bend?: number; swap?: boolean; dashed?: boolean;
  how?: string; dom?: string; cod?: string; srcFit?: string; tgtFit?: string;
  lhs?: number[]; rhs?: number[]; // a commuting cell: the items of the two paths it is an equation between
  range?: Range | null; item?: Range; at?: Range | null; decl?: Range | null;
  const?: string | null; doc?: string | null;
}
export interface Spec { title: string; range: Range; titleAt?: Range | null; items: Item[] }

export type Op =
  | { op: "new"; title?: string }
  | { op: "title"; title: string }
  | { op: "add"; item: { kind: "obj"; name?: string; row: number; col: number; term?: string } }
  | { op: "add"; item: { kind: "hom"; src: string; tgt: string; name?: string; term?: string } }
  | { op: "add"; item: { kind: "cell"; src: number; tgt: number; term?: string } } // the indices of two arrows
  | { op: "add"; item: { kind: "comm"; row: number; col: number; term?: string } }
  | { op: "set"; k: number; patch: Patch }
  | { op: "delete"; k: number };

export interface Patch {
  name?: string | null; row?: number; col?: number; src?: string; tgt?: string;
  term?: string; tex?: string | null; bend?: number; swap?: boolean; dashed?: boolean;
}

export type Done = { code: string; what: string; focus: { d: number; k: number | null } | null };
export type Result = Done | { error: string };

// ---------- printing the DSL ----------

const num = (x: number) => { const r = Number((Math.round(x * 100) / 100).toFixed(2)); return String(Object.is(r, -0) ? 0 : r); };
const texLit = (t: string) => (t.includes('"') ? `r#"${t}"#` : `r"${t}"`);
const strLit = (s: string) => JSON.stringify(s.replace(/\s+/g, " ").trim());

// One item as a line of the DSL. `term` is its source text, or "" for none.
export function printItem(it: Item, term: string): string {
  const tex = it.tex ? ` tex ${texLit(it.tex)}` : "";
  const bind = term.trim() ? ` := ${term.trim()}` : "";
  const named = it.name ? `${it.name} : ` : "";
  if (it.kind === "obj") return `obj ${it.id} at (${num(it.row!)}, ${num(it.col!)})${tex}${bind}`;
  if (it.kind === "comm") return `comm at (${num(it.row!)}, ${num(it.col!)})${tex}${bind}`;
  const style = (it.bend ? ` bend ${num(it.bend)}` : "") + (it.swap ? " swap" : "") + (it.dashed ? " dashed" : "");
  return `${it.kind} ${named}${it.src} ${it.tgt}${style}${tex}${bind}`;
}

// ---------- what may be typed into a name or a term ----------

const RESERVED = new Set("at in from fun do if then else let have show by with match end open def theorem lemma variable section namespace tex bend swap dashed obj hom cell comm diagram Type Prop Sort".split(" "));
const isName = (s: string) => /^[\p{L}_][\p{L}\p{N}_'!?]*$/u.test(s) && !/[λΠΣ]/.test(s) && !RESERVED.has(s);

// A term goes into the buffer as it is typed and Lean judges it. The one thing
// refused here is text that would swallow the lines after it: an open bracket
// or an open string would turn the rest of the diagram into part of this term.
function termProblem(t: string): string | null {
  const close: Record<string, string> = { "(": ")", "[": "]", "{": "}", "⟨": "⟩", "⟦": "⟧" };
  const stack: string[] = [];
  let str = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (str) { if (c === "\\") i++; else if (c === '"') str = false; continue; }
    if (c === '"') str = true;
    else if (c === "-" && t[i + 1] === "-") return "A term cannot hold a `--` comment: it would hide what comes after it.";
    else if (close[c]) stack.push(close[c]);
    else if (Object.values(close).includes(c) && stack.pop() !== c) return `The brackets in this term do not match (at \`${c}\`).`;
  }
  if (str) return "The term has a string that is not closed.";
  if (stack.length) return `The term has a bracket that is not closed (it needs \`${stack.pop()}\`).`;
  return null;
}
const cleanTerm = (t: unknown) => String(t ?? "").replace(/\s*\n\s*/g, " ").trim();

// ---------- the buffer as text ----------

class Text {
  private starts = [0];
  constructor(readonly code: string) {
    for (let i = code.indexOf("\n"); i >= 0; i = code.indexOf("\n", i + 1)) this.starts.push(i + 1);
  }
  lineStart(line: number) { return line < this.starts.length ? this.starts[Math.max(0, line)] : this.code.length; }
  lineEnd(line: number) { return line + 1 < this.starts.length ? this.starts[line + 1] - 1 : this.code.length; }
  off(line: number, ch: number) { return Math.min(this.lineStart(line) + ch, this.lineEnd(line)); }
  span(r: Range): [number, number] { return [this.off(r.line, r.ch), this.off(r.endLine, r.endCh)]; }
  slice(r: Range | null | undefined) { if (!r) return ""; const [a, b] = this.span(r); return this.code.slice(a, b); }
}

interface Edit { from: number; to: number; text: string }

function splice(code: string, edits: Edit[]): string {
  const sorted = [...edits].sort((a, b) => b.from - a.from || b.to - a.to);
  let out = code;
  let floor = Infinity;
  for (const e of sorted) {
    if (e.to > floor) continue; // overlaps one already made: the later range wins
    out = out.slice(0, e.from) + e.text + out.slice(e.to);
    floor = e.from;
  }
  return out;
}

// Taking an item out: its whole lines, when nothing else is on them but a comment.
function removal(t: Text, r: Range): Edit {
  const [a, b] = t.span(r);
  const before = t.code.slice(t.lineStart(r.line), a), after = t.code.slice(b, t.lineEnd(r.endLine));
  if (!before.trim() && (!after.trim() || after.trim().startsWith("--"))) {
    const end = Math.min(t.lineEnd(r.endLine) + 1, t.code.length);
    // The last line of the buffer has no newline after it: take the one before.
    const start = end === t.code.length && t.code[end - 1] !== "\n" ? Math.max(0, t.lineStart(r.line) - 1) : t.lineStart(r.line);
    return { from: start, to: end, text: "" };
  }
  return { from: a, to: b, text: "" };
}

// A name nothing in the diagram has: A, B, C, ... for objects, f, g, h, ... for arrows.
function fresh(items: Item[], letters: string, also: string[] = []): string {
  const taken = new Set<string>(also);
  for (const it of items) { if (it.id) taken.add(String(it.id)); if (it.name) taken.add(it.name); }
  for (const c of letters) if (!taken.has(c)) return c;
  for (let n = 1; ; n++) if (!taken.has(letters[0] + n)) return letters[0] + n;
}

// ---------- the operations ----------

// Carries out `op` on diagram `d` of `specs`, which Lean reported for exactly
// `code`. Returns the new buffer, a line for the history saying what was done,
// and which item to select once Lean has checked it; or why not.
export function applyOp(code: string, specs: Spec[], d: number, op: Op): Result {
  const t = new Text(code);
  if (op.op === "new") {
    const titles = new Set(specs.map((s) => s.title));
    let title = String(op.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!title) for (let n = 1; !title || titles.has(title); n++) title = n === 1 ? "Untitled" : `Untitled ${n}`;
    const gap = !code.trim() ? "" : code.endsWith("\n\n") ? "" : code.endsWith("\n") ? "\n" : "\n\n";
    return { code: `${code.trim() ? code : ""}${gap}diagram ${strLit(title)}\n`, what: "start the diagram", focus: { d: specs.length, k: null } };
  }
  const spec = specs[d];
  if (!spec) return { error: "That diagram is not in the buffer any more." };
  const items = spec.items;
  const ed: Edit[] = [];
  const rewrite = (it: Item, next: Item, term?: string) => {
    const [from, to] = t.span(it.item!);
    ed.push({ from, to, text: printItem(next, term ?? t.slice(it.range)) });
  };
  const done = (what: string, k: number | null): Done => ({ code: splice(code, ed), what, focus: { d, k } });

  if (op.op === "title") {
    const title = String(op.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!title) return { error: "A diagram needs a title." };
    if (!spec.titleAt) return { error: "This diagram's title cannot be found in the buffer." };
    const [from, to] = t.span(spec.titleAt);
    ed.push({ from, to, text: strLit(title) });
    return done(`retitle it ${strLit(title)}`, null);
  }

  if (op.op === "add") {
    const x = op.item as any;
    const term = cleanTerm(x.term);
    const bad = term ? termProblem(term) : null;
    if (bad) return { error: bad };
    let it: Item;
    if (x.kind === "obj" || x.kind === "comm") {
      if (!Number.isFinite(x.row) || !Number.isFinite(x.col)) return { error: "An object needs a place: a row and a column." };
      if (x.kind === "comm") it = { kind: "comm", row: x.row, col: x.col };
      else {
        const name = x.name == null || x.name === "" ? fresh(items, "ABCDEFGHJKLMNPQRSTUVWXYZ") : String(x.name);
        if (!isName(name)) return { error: `\`${name}\` cannot be a name in a diagram. Use letters, digits and _.` };
        if (items.some((o) => o.kind === "obj" && o.id === name)) return { error: `There is already an object named ${name} in this diagram.` };
        it = { kind: "obj", id: name, row: x.row, col: x.col };
      }
    } else if (x.kind === "hom") {
      for (const end of [x.src, x.tgt]) if (!items.some((o) => o.kind === "obj" && o.id === end)) return { error: `There is no object named ${end} in this diagram.` };
      if (x.name != null && x.name !== "" && !isName(String(x.name))) return { error: `\`${x.name}\` cannot be a name in a diagram.` };
      it = { kind: "hom", src: x.src, tgt: x.tgt, name: x.name || null };
      // A second arrow between the same two objects would be drawn on top of the first.
      const parallel = items.filter((o) => o.kind === "hom" && ((o.src === x.src && o.tgt === x.tgt) || (o.src === x.tgt && o.tgt === x.src))).length;
      if (parallel && x.src !== x.tgt) it.bend = 25 * Math.ceil(parallel / 2) * (parallel % 2 ? 1 : -1);
    } else if (x.kind === "cell") {
      const f = items[x.src], g = items[x.tgt];
      if (f?.kind !== "hom" || g?.kind !== "hom") return { error: "A 2-cell goes from one arrow to another arrow." };
      if (x.src === x.tgt) return { error: "A 2-cell goes between two different arrows." };
      // A 2-cell names its arrows, so arrows drawn without a name get one now.
      const names: string[] = [];
      for (const h of [f, g]) {
        if (!h.name) {
          const name = fresh(items, "fghkpqrstuvw", names);
          rewrite(h, { ...h, name });
          names.push(name);
        } else names.push(h.name);
      }
      it = { kind: "cell", src: names[0], tgt: names[1] };
    } else return { error: "Nothing to add: the item has no kind catpad knows." };

    // After the last item, on a line of its own, at the items' column. In an
    // empty diagram that is under the title, two spaces in.
    const last = items.length ? items.reduce((a, b) => (b.item!.endLine > a.item!.endLine ? b : a)) : null;
    const lineOf = last ? last.item!.endLine : spec.range.endLine;
    const indent = " ".repeat(items.length ? Math.min(...items.map((o) => o.item!.ch)) : spec.range.ch + 2);
    const at = t.lineEnd(lineOf);
    ed.push({ from: at, to: at, text: `\n${indent}${printItem(it, term)}` });
    return done(`add ${itemLabel(it)}${it.kind === "obj" ? ` at (${num(it.row!)}, ${num(it.col!)})` : ""}${term ? ` := ${term}` : ""}`, items.length);
  }

  const it = items[(op as any).k];
  if (!it || !it.item) return { error: "That item is not in the diagram any more." };

  if (op.op === "delete") {
    // What hangs off it goes with it: an object's arrows, an arrow's 2-cells.
    const gone = new Set<Item>([it]);
    if (it.kind === "obj") for (const h of items) if (h.kind === "hom" && (h.src === it.id || h.tgt === it.id)) gone.add(h);
    const names = new Set([...gone].filter((h) => h.kind === "hom" && h.name).map((h) => h.name));
    for (const c of items) if (c.kind === "cell" && (names.has(c.src!) || names.has(c.tgt!))) gone.add(c);
    for (const g of gone) ed.push(removal(t, g.item!));
    return done(`delete ${itemLabel(it)}${gone.size > 1 ? ` and the ${gone.size - 1} drawn on it` : ""}`, null);
  }

  // op.op === "set"
  const p = op.patch ?? {};
  const keys = Object.keys(p).filter((k) => (p as any)[k] !== undefined);
  if (!keys.length) return { error: "Nothing to change." };
  const k = (op as any).k as number;
  const next: Item = { ...it };
  const said: string[] = [];
  let term: string | undefined;

  if (p.row !== undefined || p.col !== undefined) {
    if (it.kind !== "obj" && it.kind !== "comm") return { error: "Only objects and commuting cells have a place." };
    next.row = p.row ?? it.row; next.col = p.col ?? it.col;
    if (!Number.isFinite(next.row) || !Number.isFinite(next.col)) return { error: "A place is a row and a column." };
    said.push(`move ${itemLabel(it)} to (${num(next.row!)}, ${num(next.col!)})`);
  }
  if (p.term !== undefined) {
    term = cleanTerm(p.term);
    const bad = term ? termProblem(term) : null;
    if (bad) return { error: bad };
    said.push(term ? `bind ${itemLabel(it)} := ${term}` : `unbind ${itemLabel(it)}`);
  }
  if (p.tex !== undefined) {
    const tex = p.tex == null ? "" : String(p.tex).replace(/\s*\n\s*/g, " ").trim();
    if (tex.includes('"#')) return { error: 'A label cannot contain `"#`.' };
    next.tex = tex || null;
    said.push(tex ? `label ${itemLabel(it)} as ${tex}` : `take the label off ${itemLabel(it)}`);
  }
  if (p.bend !== undefined || p.swap !== undefined || p.dashed !== undefined) {
    if (it.kind !== "hom" && it.kind !== "cell") return { error: "Only arrows bend, swap sides and dash." };
    if (p.bend !== undefined) { if (!Number.isFinite(p.bend)) return { error: "A bend is a number of degrees." }; next.bend = Math.max(-90, Math.min(90, p.bend)); }
    if (p.swap !== undefined) next.swap = !!p.swap;
    if (p.dashed !== undefined) next.dashed = !!p.dashed;
    said.push(`restyle ${itemLabel(it)}`);
  }
  if (p.src !== undefined || p.tgt !== undefined) {
    if (it.kind !== "hom") return { error: "Only an arrow can be moved to other objects." };
    next.src = p.src ?? it.src; next.tgt = p.tgt ?? it.tgt;
    for (const end of [next.src, next.tgt]) if (!items.some((o) => o.kind === "obj" && o.id === end)) return { error: `There is no object named ${end} in this diagram.` };
    said.push(`${next.src === it.tgt && next.tgt === it.src ? "reverse" : "re-route"} ${itemLabel(it)} to ${next.src} → ${next.tgt}`);
  }
  if (p.name !== undefined) {
    const name = p.name == null || p.name === "" ? null : String(p.name);
    const old = it.kind === "obj" ? String(it.id) : it.name ?? null;
    if (it.kind === "comm") return { error: "A commuting cell has no name." };
    if (name !== old) {
      if (name != null && !isName(name)) return { error: `\`${name}\` cannot be a name in a diagram. Use letters, digits and _.` };
      if (name != null && items.some((o) => o !== it && (o.id === name || o.name === name))) return { error: `The name ${name} is already used in this diagram.` };
      const users = old == null ? [] : items.filter((o) => o !== it && o.kind === (it.kind === "obj" ? "hom" : "cell") && (o.src === old || o.tgt === old));
      if (it.kind === "obj") {
        if (name == null) return { error: "An object needs a name." };
        next.id = name;
      } else {
        if (name == null && it.kind === "hom" && users.length) return { error: `The 2-cells on this arrow call it ${old}. Delete them first, or give it another name.` };
        next.name = name;
      }
      // Whatever is drawn on it calls it by its name.
      for (const u of users) rewrite(u, { ...u, src: u.src === old ? name! : u.src, tgt: u.tgt === old ? name! : u.tgt });
      said.push(old == null ? `name ${itemLabel(it)} ${name}` : name == null ? `take the name off ${itemLabel(it)}` : `rename ${old} to ${name}`);
    }
  }
  if (!said.length) return { error: "Nothing to change." };

  // The smallest edit that says it: a move rewrites the place alone, a new
  // term replaces the old term alone, and anything else reprints the item.
  const only = (...ks: string[]) => keys.every((key) => ks.includes(key));
  if (only("row", "col") && it.at) {
    const [from, to] = t.span(it.at);
    ed.push({ from, to, text: `(${num(next.row!)}, ${num(next.col!)})` });
  } else if (only("term") && term) {
    if (it.range) { const [from, to] = t.span(it.range); ed.push({ from, to, text: term }); }
    else { const [, to] = t.span(it.item); ed.push({ from: to, to, text: ` := ${term}` }); }
  } else rewrite(it, next, term);
  return done(said.join(", "), k);
}

// ---------- telling the agent ----------

const one = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// One item, as the agent reads it: where it is, what it is bound to, and the
// state it is in with the reason. The same line is in every report of the
// buffer and in the request to resolve a diagram, so the two never disagree.
export function itemLine(it: Item, code: string): string {
  const t = new Text(code);
  const st = stateOf(it);
  const src = one(t.slice(it.range));
  const head = one(printItem({ ...it }, ""));
  const bound = it.term != null ? ` := ${one(it.term)} : ${clip(one(it.type ?? "?"), 200)}` : src ? ` := ${clip(src, 120)}` : "";
  const why = it.why ? `: ${clip(one(it.why), 400)}` : it.how && st === "ok" ? `, a ${it.how}` : "";
  const where = it.item ? `line ${it.item.line + 1}: ` : "";
  return `${where}${head}${bound}  [${st === "mismatch" || st === "error" ? st.toUpperCase() : st}${why}]`;
}

export function diagramHead(s: Spec, i: number): string {
  const r = s.range;
  return `${i + 1}. "${s.title}" (lines ${r ? r.line + 1 : "?"}-${r ? r.endLine + 1 : "?"}): ${diagramState(s.items)}. ${tallyText(s.items)}.`;
}

// ---------- the context a request to resolve carries ----------

const numbered = (lines: string[], from: number, to: number) => {
  const w = String(to + 1).length;
  return lines.slice(from, to + 1).map((l, i) => `${String(from + 1 + i).padStart(w)} | ${l}`);
};

// What is in scope where the diagram stands, as far as the text shows: the
// `section`s and `namespace`s still open above it, and their `variable`,
// `open` and `universe` lines. A term the agent solves for can use these and
// nothing from a section that has ended.
function scopeAbove(lines: string[], upTo: number): string {
  const frames: string[][] = [[]];
  let comment = false;
  for (let i = 0; i < upTo; i++) {
    const l = lines[i];
    if (comment) { if (l.includes("-/")) comment = false; continue; }
    if (/^\s*\/-/.test(l) && !l.includes("-/")) { comment = true; continue; }
    if (/^(section|namespace)\b/.test(l)) frames.push(numbered(lines, i, i));
    else if (/^end\b/.test(l)) { if (frames.length > 1) frames.pop(); }
    else if (/^(variable|open|universe)\b/.test(l)) {
      let j = i;
      while (j + 1 < upTo && /^\s+\S/.test(lines[j + 1])) j++; // a declaration that runs on
      frames[frames.length - 1].push(...numbered(lines, i, j));
      i = j;
    }
  }
  const all = frames.flat();
  return all.length ? all.join("\n") : "(no section, variable or open above the diagram: only top-level declarations are in scope)";
}

// The declarations of this buffer that the diagram's bound terms are headed
// by, as source: what the pieces already on the board are made of.
function declsBehind(s: Spec, lines: string[]): string {
  const seen = new Set<string>(), out: string[] = [];
  let budget = 220;
  for (const it of s.items) {
    if (!it.decl || !it.const || seen.has(it.const)) continue;
    seen.add(it.const);
    const end = Math.min(it.decl.endLine, it.decl.line + 29);
    if (end - it.decl.line + 1 > budget) { out.push(`(and ${it.const}, at line ${it.decl.line + 1}: read it with read_pad)`); continue; }
    budget -= end - it.decl.line + 1;
    // A docstring sits just above the declaration and says what it is for.
    let from = it.decl.line;
    if (from > 0 && /-\/\s*$/.test(lines[from - 1])) { let j = from - 1; while (j > 0 && !/\/--/.test(lines[j]) && from - j < 8) j--; if (/\/--/.test(lines[j])) from = j; }
    out.push(...numbered(lines, from, end), ...(end < it.decl.endLine ? [`  … (${it.decl.endLine - end} more lines)`] : []), "");
  }
  return out.length ? out.join("\n").trimEnd() : "(none of the bound terms is headed by a declaration of this buffer: they come from Mathlib or from variables)";
}

// The unknowns of the drawing, read as a problem to solve: for each object
// that is not bound, what the picture alone says about it. An end of a bound
// arrow forces it. A shape with nothing bound on it does not: an object that
// only receives arrows is the apex of a cocone, one that only sends them the
// apex of a cone, and which object that is (a colimit, a terminal object, a
// particular one) is a choice about the mathematics that the drawing leaves
// open. Those are marked CHOICE, and the request tells the agent to ask.
function unknowns(s: Spec): string {
  const items = s.items;
  const objs = new Map(items.filter((it) => it.kind === "obj").map((it) => [String(it.id), it]));
  const says = (name: string) => { const o = objs.get(name); return o?.term != null && stateOf(o) === "ok" ? `${name} (= ${one(o.term)})` : `${name} (unbound)`; };
  const arrow = (h: Item) => `${h.name ? h.name + " : " : ""}${h.src} → ${h.tgt}${h.term != null ? ` := ${one(h.term)}` : " (unbound)"}`;
  const out: string[] = [];
  items.forEach((it, k) => {
    if (it.kind !== "obj" || stateOf(it) === "ok") return;
    const X = String(it.id);
    const homs = items.filter((h) => h.kind === "hom");
    const into = homs.filter((h) => h.tgt === X && h.src !== X), outOf = homs.filter((h) => h.src === X && h.tgt !== X), loops = homs.filter((h) => h.src === X && h.tgt === X);
    const forced = suggestions(items, k);
    const around = new Set([...into.map((h) => h.src!), ...outOf.map((h) => h.tgt!)]);
    const base = homs.filter((h) => around.has(h.src!) && around.has(h.tgt!));
    const L = [`- object ${X} (line ${it.item!.line + 1}), drawn at (${it.row}, ${it.col}):`];
    if (into.length) L.push(`    arrows into it: ${into.map(arrow).join(", ")}; from ${[...new Set(into.map((h) => h.src!))].map(says).join(", ")}`);
    if (outOf.length) L.push(`    arrows out of it: ${outOf.map(arrow).join(", ")}; to ${[...new Set(outOf.map((h) => h.tgt!))].map(says).join(", ")}`);
    if (loops.length) L.push(`    arrows from it to itself: ${loops.length}`);
    if (base.length) L.push(`    arrows among those neighbours (the diagram it sits over or under): ${base.map(arrow).join(", ")}`);
    if (forced.length === 1) L.push(`    FORCED: a bound arrow has \`${one(forced[0].term)}\` at this end. Bind it to that, unless that contradicts another arrow.`);
    else if (forced.length > 1) L.push(`    CONFLICT: the bound arrows at it disagree: ${forced.map((f) => `\`${one(f.term)}\` (the ${f.side} of ${itemLabel(items[f.k])})`).join(" versus ")}. No single binding fits. Work out which arrow is wrong, or ask.`);
    else if (!into.length && !outOf.length) L.push("    CHOICE: nothing is drawn on it, so nothing in the picture says what it is. Use the title, the notes and the conversation, or ask.");
    else {
      const n = around.size;
      const shape =
        into.length && !outOf.length
          ? `it only receives arrows, from ${n} object${n > 1 ? "s" : ""}: the apex of a cocone${base.length ? " under the diagram those arrows form" : ""}. Readings that differ in substance: the colimit of what is under it (${base.length ? "a coequalizer, pushout or quotient, depending on the arrows among the neighbours" : n > 1 ? "with no arrows among the neighbours, their coproduct or direct sum" : "of one object, that object itself"}), with the drawn arrows as its structure maps; a terminal or zero object, with the drawn arrows as the unique maps; or one particular object the user has in mind that these all map to (a common codomain, a quotient, an invariant).`
          : outOf.length && !into.length
            ? `it only sends arrows, to ${n} object${n > 1 ? "s" : ""}: the apex of a cone${base.length ? " over the diagram those arrows form" : ""}. Readings that differ in substance: the limit of what is under it (${base.length ? "an equalizer, pullback or kernel, depending on the arrows among the neighbours" : n > 1 ? "with no arrows among the neighbours, their product" : "of one object, that object itself"}), with the drawn arrows as its projections; an initial or zero object, with the drawn arrows as the unique maps; or one particular object the user has in mind that maps to all of these (a common domain, a subobject, a parameter space).`
            : `arrows go in and come out: something the neighbours factor through. Readings that differ in substance: an image or a quotient (a factorisation of a map that is already there), an intermediate object of a composite, or a (co)limit that the arrows on one side are the structure maps of.`;
      L.push(`    CHOICE: none of its arrows is bound, so the picture gives its shape and not its type. ${shape}`);
    }
    out.push(L.join("\n"));
  });
  // Arrows with no term between two objects that are bound: the type is known, the map is not.
  for (const h of items) {
    if (h.kind !== "hom" || stateOf(h) !== "hole") continue;
    const a = objs.get(h.src!), b = objs.get(h.tgt!);
    if (a?.term == null || b?.term == null || stateOf(a) !== "ok" || stateOf(b) !== "ok") continue;
    const twins = items.filter((x) => x !== h && x.kind === "hom" && x.term != null && x.dom === one(a.term!) && x.cod === one(b.term!)).map((x) => one(x.term!));
    out.push(`- arrow ${h.src} → ${h.tgt} (line ${h.item!.line + 1}): its type is known, ${one(a.term)} → ${one(b.term)}, and the map is not.${twins.length ? ` Other arrows of this diagram between the same two types are bound to ${[...new Set(twins)].map((x) => `\`${x}\``).join(", ")}: if it is one of those, the user most likely means that. If several maps would fit and say different things, that is a CHOICE.` : " If exactly one natural map exists, it is FORCED. If several would fit and say different things, that is a CHOICE."}`);
  }
  return out.length ? out.join("\n") : "(no unbound object and no unbound arrow between bound objects: what is open is a term to fix or a proof to find)";
}

// Fills agent/resolve.md for one diagram: the request that hands a drawing
// that Lean has not caught up with to the agent. `k` narrows it to one item.
// Returns the text for the agent, and the line the conversation shows for it.
export function resolveRequest(template: string, code: string, specs: Spec[], d: number, k: number | null, drawn: string[], notes = ""): { text: string; shown: string } | { error: string } {
  const s = specs[d];
  if (!s) return { error: "That diagram is not in the buffer any more." };
  const open = s.items.filter((it) => stateOf(it) !== "ok");
  const focus = k == null ? null : s.items[k] ?? null;
  if (k != null && !focus) return { error: "That item is not in the diagram any more." };
  if (!open.length) return { error: "Every item of this diagram checks already." };
  const lines = code.split("\n");
  const source = numbered(lines, s.range.line, s.range.endLine).join("\n");
  const others = specs.map((x, i) => (i === d ? null : diagramHead(x, i))).filter(Boolean) as string[];
  const items = s.items.map((it) => "- " + itemLine(it, code)).join("\n");
  const hints: string[] = [];
  s.items.forEach((it, j) => {
    if (stateOf(it) === "ok") return;
    const sug = suggestions(s.items, j);
    if (sug.length) hints.push(`- ${itemLabel(it)} (line ${it.item!.line + 1}): ${sug.map((x) => `${itemLabel(s.items[x.k])} has it as its ${x.side}, so it would be \`${one(x.term)}\``).join("; ")}`);
  });
  const fill: Record<string, string> = {
    n: String(d + 1),
    title: s.title,
    from: String(s.range.line + 1),
    to: String(s.range.endLine + 1),
    state: diagramState(s.items),
    tally: tallyText(s.items),
    source,
    items,
    hints: hints.length ? hints.join("\n") : "(none: no bound arrow touches an unbound item)",
    unknowns: unknowns(s),
    scope: scopeAbove(lines, s.range.line),
    declarations: declsBehind(s, lines),
    notes: notes.trim() ? clip(notes.trim(), 4000) : "(empty)",
    others: others.length ? others.join("\n") : "(this is the only diagram)",
    drawn: drawn.length ? drawn.map((x) => "- " + x).join("\n") : "(nothing recorded since your last turn: the drawing is as the buffer has it)",
    focus: focus ? `The user asked about one item in particular: ${itemLine(focus, code)}\nStart there. The other open items of this diagram are yours to resolve too, in the same turn, unless resolving this one settles them.` : "The user asked about the whole diagram.",
  };
  const text = template.replace(/\{\{(\w+)\}\}/g, (all, key) => fill[key] ?? all);
  const shown = focus
    ? `Resolve ${itemLabel(focus)} in “${s.title}” (${stateOf(focus) === "hole" ? "unbound" : stateOf(focus)}).`
    : `Resolve the diagram “${s.title}”: ${tallyText(open)}.`;
  return { text, shown };
}
