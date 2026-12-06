// catpad's page. No build step. One dependency, vendored: KaTeX, for the math
// in the Lean comments (web/vendor/katex, loaded by index.html as `katex`).
//
// Four things are kept in step: the notes (what the user pasted, in any
// notation), the agent's conversation, the Lean buffer, and the diagrams. The
// agent lives on the server: it reads the notes and the buffer, and writes the
// buffer back with a `buffer` message. The page only shows what it is told.
//
// For Lean, state flows one way: the buffer goes to the server on every edit,
// and what comes back (Lean's messages, each diagram's items, each diagram's
// SVG) replaces what is shown. The binding between the two panes is the list
// of items: item k of a diagram knows the source ranges of its line, of its
// Lean term and of the declaration behind it, and the state Lean found it in,
// and the SVG elements that draw it carry `data-k="k"`.
//
// The diagrams are drawn in as well as looked at. Drawing does not change a
// picture: it asks the server for an operation on the diagram (`draw`), the
// server writes it into the buffer as lines of the `diagram` command, and the
// new picture comes back the way every picture does, through Lean. So what is
// on screen is always what the buffer says, and an item that was just drawn
// shows up in whatever state Lean puts it in.
//
// What the page can be in is named: see web/machine.js for the list.
//
// Positions are the language server's everywhere: { line, ch }, lines from 0,
// columns in UTF-16 units, which are JavaScript's own string indices.

import { machine, stateOf, diagramState, tallyText, itemLabel, suggestions, STATE_WORD, ITEM_STATES } from "/machine.js";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

// ---------- editor ----------

const ABBREV = {
  to: "→", r: "→", "->": "→", l: "←", "<-": "←", iff: "↔", lr: "↔", and: "∧", or: "∨", not: "¬", neg: "¬",
  forall: "∀", all: "∀", exists: "∃", ex: "∃", fun: "λ", lam: "λ", "<": "⟨", ">": "⟩", le: "≤", ge: "≥", ne: "≠",
  N: "ℕ", Z: "ℤ", Q: "ℚ", R: "ℝ", C: "ℂ", times: "×", x: "×", ".": "·", cdot: "·", circ: "∘", o: "∘", comp: "∘",
  in: "∈", notin: "∉", sub: "⊆", union: "∪", inter: "∩", a: "α", b: "β", g: "γ", alpha: "α", beta: "β", gamma: "γ",
  "|-": "⊢", top: "⊤", bot: "⊥", "1": "₁", "2": "₂", "3": "₃", "0": "₀", "-1": "⁻¹", inv: "⁻¹", sum: "∑", prod: "∏",
  t: "▸", mid: "∣", hom: "⟶", "-->": "⟶", functor: "⥤", func: "⥤", iso: "≅", equiv: "≃", "~-": "≃", ">>": "≫", ox: "⊗", otimes: "⊗", oplus: "⊕", L: "Λ", b1: "𝟙",
  wedge: "∧", bigwedge: "⋀", "^^": "⋀", "[[": "⟦", "]]": "⟧",
};

// `\name` followed by a key that ends it becomes its symbol, as in VS Code.
// With `atEnd`, a `\name` the text ends with does too: a field is done when it is left.
function expandAbbrev(ta, atEnd = false) {
  if (atEnd) {
    const m = ta.value.match(/\\([^\s\\]+)$/);
    if (m && ABBREV[m[1]]) ta.value = ta.value.slice(0, m.index) + ABBREV[m[1]];
    return;
  }
  const pos = ta.selectionStart, typed = ta.value[pos - 1];
  if (typed == null || !/[\s()[\]{},:;]/.test(typed)) return;
  const m = ta.value.slice(0, pos - 1).match(/\\([^\s\\]+)$/);
  const sym = m && ABBREV[m[1]];
  if (sym) ta.setRangeText(sym + (typed === " " ? "" : typed), pos - 1 - m[0].length, pos, "end");
}

const KEYWORDS = new Set(
  "def theorem lemma example abbrev instance structure class inductive where by fun let have show from at with match do if then else import open namespace section end variable universe in deriving private protected noncomputable simp ring rw exact intro induction cases funext omega linarith simpa using generalizing calc sorry".split(" "),
);
const TOKEN = /(\/-[\s\S]*?(?:-\/|$))|(--[^\n]*)|("(?:\\[\s\S]|[^"\\])*"?)|(#[a-z_]+)|\b(\d+(?:\.\d+)?)\b|([A-Za-z_][A-Za-z0-9_'!?]*)|([\s\S])/g;

// Math in a comment, as doc-gen4 reads it: $$display$$ or $inline$. Inline math
// stays on one line and has no space just inside its dollars, so prices do not match.
const MATH = /\$\$([\s\S]+?)\$\$|\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$/g;

// The highlighted copy of `src`, and the math in its comments as
// [{ from, to, tex, display }]. Each one is a span.tex around its own source,
// so the copy's text stays the buffer's text, character for character.
// `hid` is what is folded away, [{ from, to }] in order: the copy leaves those
// ranges out, as the textarea does, but is still read as the whole text, so a
// comment that closes inside a fold is closed.
function highlight(src, hid = [], math = true) {
  // An empty element where each line starts, and one after the last: the editor reads off them where the rows are.
  const LN = '<i class="ln"></i>';
  const put = (t) => esc(t).replace(/\n/g, "\n" + LN);
  let out = LN;
  const maths = [];
  let lineStart = true; // only whitespace so far on this line
  // The part of src[a, b) that shows. Asked for in order, so `k` only moves forward.
  let k = 0;
  const vis = (a, b) => {
    while (k < hid.length && hid[k].to <= a) k++;
    if (k === hid.length || hid[k].from >= b) return src.slice(a, b);
    let text = "", at = a;
    for (let j = k; j < hid.length && hid[j].from < b; j++) {
      if (hid[j].from > at) text += src.slice(at, hid[j].from);
      at = Math.max(at, hid[j].to);
    }
    return at < b ? text + src.slice(at, b) : text;
  };
  const comment = (text, at) => {
    let html = "", last = 0;
    for (const m of math ? text.matchAll(MATH) : []) {
      const tex = (m[1] ?? m[2]).trim();
      const from = at + m.index, to = from + m[0].length;
      const before = vis(at + last, from), body = vis(from, to);
      last = m.index + m[0].length;
      // A formula that is empty, or partly folded away, is text like the rest.
      if (!tex || body !== m[0]) { html += put(before + body); continue; }
      html += put(before) + `<span class="tex">${put(body)}</span>`;
      maths.push({ from, to, tex, display: m[1] != null });
    }
    return `<span class="com">${html + put(vis(at + last, at + text.length))}</span>`;
  };
  for (const m of src.matchAll(TOKEN)) {
    const [all, block, line, str, hash, num, word] = m;
    const span = (cls) => { const t = vis(m.index, m.index + all.length); return t ? `<span class="${cls}">${put(t)}</span>` : ""; };
    const plain = () => put(vis(m.index, m.index + all.length));
    if (block || line) out += comment(all, m.index);
    else if (str) out += span("str");
    else if (hash) out += span("kw");
    else if (num) out += span("num");
    else if (word) {
      if (word === "diagram" || (lineStart && (word === "obj" || word === "hom" || word === "cell" || word === "comm"))) out += span("dsl");
      else if (KEYWORDS.has(word)) out += span("kw");
      else out += plain();
    } else out += plain();
    if (all.includes("\n")) lineStart = true;
    else if (/\S/.test(all)) lineStart = false;
  }
  return { html: out + "\n" + LN, maths };
}

// What can be folded in `src`: [{ head, end }] in lines, in order of `head`,
// each with at least one line under its first. A region is a command that
// starts in the first column (a theorem, a def, an example, a diagram, …) with
// the lines that belong to it: the indented ones, and the few things Lean lets
// a command go on with in the first column. A namespace, a section or a mutual
// block folds down to its `end`, and a comment of several lines folds too.
const FOLD_OPEN = /^(?:@\[[^\]\n]*\]\s*)*(?:(?:noncomputable|public|private|meta)\s+)*(?:namespace|section|mutual)\b/;
const FOLD_MORE = /^(?:\||where\b|termination_by\b|decreasing_by\b|deriving\b|[)\]}⟩])/;
const FOLD_SKIP = /\/-[\s\S]*?(?:-\/|$)|--[^\n]*|"(?:\\[\s\S]|[^"\\])*"?/g;
function foldRegions(src, starts) {
  const n = starts.length, out = [];
  const lineOf = (o) => {
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= o) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  // Lines that start inside a comment or a string are nobody's first line.
  const inside = new Uint8Array(n);
  for (const m of src.matchAll(FOLD_SKIP)) {
    if (!m[0].includes("\n")) continue;
    const a = lineOf(m.index), b = lineOf(m.index + Math.max(1, m[0].trimEnd().length) - 1);
    for (let l = a + 1; l <= lineOf(m.index + m[0].length - 1); l++) inside[l] = 1;
    if (m.index === starts[a] && m[0].startsWith("/-") && b > a) out.push({ head: a, end: b });
  }
  let open = -1, last = -1; // the command being read, and its last line with text on it
  let prev = -1; // the last line with text on it at all
  const stack = []; // the namespaces, sections and mutual blocks that are open
  const close = () => { if (open >= 0 && last > open) out.push({ head: open, end: last }); open = -1; };
  for (let l = 0; l < n; l++) {
    const line = src.slice(starts[l], l + 1 < n ? starts[l + 1] - 1 : src.length);
    if (!inside[l]) {
      if (!line.trim()) continue;
      if (!/^\s/.test(line) && !FOLD_MORE.test(line)) {
        close();
        if (line.startsWith("--") || line.startsWith("/-")) {}
        else if (FOLD_OPEN.test(line)) stack.push(l);
        else if (/^end\b/.test(line)) { const h = stack.pop(); if (h != null && prev > h) out.push({ head: h, end: prev }); }
        else open = l;
      }
    }
    if (open >= 0) last = l;
    prev = l;
  }
  close();
  for (const h of stack) if (prev > h) out.push({ head: h, end: prev });
  return out.sort((x, y) => x.head - y.head);
}

// KaTeX's HTML for a formula, or null if KaTeX is missing or cannot parse it.
const texHtml = (() => {
  const cache = new Map();
  return (tex, display) => {
    const key = (display ? "D" : "I") + tex;
    if (!cache.has(key)) {
      if (cache.size > 2000) cache.clear();
      let html = null;
      try { html = globalThis.katex?.renderToString(display ? `\\displaystyle ${tex}` : tex, { output: "html", throwOnError: true }) ?? null; } catch {}
      cache.set(key, html);
    }
    return cache.get(key);
  };
})();

// The buffer is `doc`, and every position the editor is asked about or answers
// with is a position in it. The textarea holds `view`: the buffer without the
// lines that are folded away. A fold hides its region from the end of its
// first line to the end of its last, so the first line stays, and the two
// texts differ only by whole ranges that are missing from the view.
//
// Typing changes the view, and the editor reads the change back into the
// buffer. Anything else (a fold, the agent's rewrite, a completion) changes
// the buffer or the folds, and the editor puts the view that follows into the
// textarea as one edit. Both ways the textarea's own undo history stays whole,
// folds included: `past` remembers which buffer and which folds each text the
// textarea has held stands for, so an undo that brings a text back brings
// those back with it.
const editor = (() => {
  const box = $("#editor"), ta = $("textarea", box), hl = $(".hl", box), marks = $(".marks", box), bands = $(".bands", box), flashes = $(".flashes", box), gutter = $(".gutter", box), math = $(".math", box);
  const LH = 21, PAD = 8, KEEP = 200;
  let doc = "", view = "";
  let folds = []; // [{ from, to }] in the buffer. They can nest. Never changed in place.
  let hid = []; // the outermost of them, in order: what the view leaves out
  let starts = [0]; // where each line of the buffer starts
  let regions = new Map(); // first line → { head, end, from, to }: what can be folded
  let ends = new Map(); // the same, from → to
  let rows = [0], rowOf = new Int32Array(1); // the lines that show, and the row each line is on (its fold's first line, if it is hidden)
  let past = [], at = -1; // [{ view, doc, folds }]: what the textarea has held, and where in that it is now
  let busy = false; // the editor is changing the textarea itself
  let maths = [], shownMath = "";
  let fit = []; // per formula: the width its source is squeezed to, or null while the source keeps its own
  let onChange = () => {}, onCursor = () => {};
  let markList = [], findList = [], bandList = [], gutterMarks = new Map(), lensList = new Map();
  // `raw` is true while text that nobody typed goes in: no abbreviations, no completion.
  // `onEdit` is called after every change of the buffer, whoever made it.
  const api = { keyHook: null, onEdit: null, box, ta, raw: false };

  // What the user can switch on and off (the command menu, ⌘K), kept from one visit to the next.
  // `wrap`: long lines go on at the next row instead of off to the right. `numbers`: line numbers in the gutter.
  // `math`: the math in comments is typeset. `lens`: a line's first message is written at its end.
  const OPTS = "catpad.editor";
  const opts = { wrap: false, numbers: true, math: true, lens: true };
  try {
    const s = JSON.parse(localStorage.getItem(OPTS));
    for (const k in opts) if (typeof s?.[k] === "boolean") opts[k] = s[k];
  } catch {}
  // With word wrap a row is as high as its line needs, and the only one who knows is the browser. And there
  // are two answers, because the text is laid out twice. What is seen is the highlighted copy, where a formula
  // takes up the width of the formula: `tops` is where each of its rows starts, and after the last, where it
  // ends, read off the markers `highlight` leaves at the start of every line. The textarea holds the source of
  // every formula at full length, so a line with a formula can take more rows there: `rawTops` is the same for
  // the textarea, read off the ruler, which holds every line of the view as a block of its own in the
  // textarea's font and width. Without word wrap every row is LH in both.
  //
  // All the textarea shows is the caret and the selection, and the lines those are on show their source in the
  // copy too (paintMath), so there the two layouts are the same but for where they start. `align` moves the
  // textarea by that difference, and the caret is where its character is drawn.
  const ruler = el("div", "ruler");
  let tops = null, rawTops = null;
  const rowTop = (r) => (tops ? tops[Math.max(0, Math.min(r, tops.length - 1))] : PAD + r * LH);
  const rowHeight = (r) => (tops ? rowTop(r + 1) - rowTop(r) : LH);
  const measureRaw = () => {
    if (!opts.wrap) { rawTops = null; ruler.remove(); ta.style.height = ""; return; }
    if (!ruler.isConnected) hl.parentNode.prepend(ruler);
    ruler.innerHTML = view.split("\n").map((l) => `<div>${esc(l)}</div>`).join("");
    rawTops = [PAD];
    for (const d of ruler.children) rawTops.push(rawTops.at(-1) + d.offsetHeight);
    // High enough for all of its text wherever `align` puts it, so it never scrolls inside itself.
    ta.style.height = rawTops.at(-1) + innerHeight + "px";
  };
  const measure = () => {
    if (!opts.wrap) { tops = null; return; }
    const ys = [...hl.querySelectorAll("i.ln")].map((m) => m.getBoundingClientRect().top);
    tops = ys.map((y) => PAD + Math.round(y - ys[0]));
  };
  const align = () => {
    let dy = 0;
    if (tops && rawTops && document.activeElement === ta) {
      const r = rowOf[position(toDoc(ta.selectionStart, true)).line];
      dy = rowTop(r) - rawTops[Math.max(0, Math.min(r, rawTops.length - 1))];
    }
    const t = dy ? `translateY(${dy}px)` : "";
    if (ta.style.transform !== t) ta.style.transform = t;
  };

  const eol = (l) => (l + 1 < starts.length ? starts[l + 1] - 1 : doc.length);
  // Which lines show. After the folds change.
  const lay = () => {
    hid = [];
    for (const f of [...folds].sort((a, b) => a.from - b.from || b.to - a.to)) if (!hid.length || f.from >= hid.at(-1).to) hid.push(f);
    rows = [];
    rowOf = new Int32Array(starts.length);
    for (let l = 0, k = 0; l < starts.length; l++) {
      while (k < hid.length && hid[k].to < starts[l]) k++;
      if (!(k < hid.length && hid[k].from < starts[l])) rows.push(l);
      rowOf[l] = rows.length - 1;
    }
  };
  // The lines, and what can be folded. After the buffer changes.
  const index = () => {
    starts = [0];
    for (let i = doc.indexOf("\n"); i >= 0; i = doc.indexOf("\n", i + 1)) starts.push(i + 1);
    regions = new Map(foldRegions(doc, starts).map((r) => [r.head, { ...r, from: eol(r.head), to: eol(r.end) }]));
    ends = new Map([...regions.values()].map((r) => [r.from, r.to]));
    lay();
  };
  const offset = (line, ch) => {
    if (line >= starts.length) return doc.length;
    return Math.min(starts[Math.max(0, line)] + ch, eol(Math.max(0, line)));
  };
  const position = (o) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= o) lo = mid; else hi = mid - 1;
    }
    return { line: lo, ch: o - starts[lo] };
  };

  // Between the buffer and the view. Everything in a fold is at one place in
  // the view, the end of the fold's first line. That place is two places in
  // the buffer, before the fold and after it: `after` says which.
  const toView = (o) => {
    let gone = 0;
    for (const h of hid) {
      if (o <= h.from) break;
      if (o <= h.to) return h.from - gone;
      gone += h.to - h.from;
    }
    return o - gone;
  };
  const toDoc = (v, after = false) => {
    let gone = 0;
    for (const h of hid) {
      const p = h.from - gone;
      if (v < p) break;
      if (v === p) return after ? h.to : h.from;
      gone += h.to - h.from;
    }
    return v + gone;
  };
  const render = () => {
    if (!hid.length) return doc;
    let out = "", o = 0;
    for (const h of hid) { out += doc.slice(o, h.from); o = h.to; }
    return out + doc.slice(o);
  };
  // A selection that starts where a fold is starts after it, and one that ends there ends before it:
  // what is selected is what is lit. Typing and cutting read the view the same way (`took`).
  const range = () => {
    const [a, b] = [ta.selectionStart, ta.selectionEnd];
    const from = toDoc(a, b > a);
    return [from, Math.max(from, toDoc(b))];
  };
  const caret = () => toDoc(ta.selectionEnd);
  // The rows that lines from..to are on. A hidden line is on the row of its fold's first line.
  const stripes = (from, to, cls) => {
    const on = new Set();
    for (let l = Math.max(0, from); l <= Math.min(to, starts.length - 1); l++) on.add(rowOf[l]);
    return [...on].map((r) => {
      const d = el("div", cls);
      d.style.top = rowTop(r) + "px";
      if (tops) d.style.height = rowHeight(r) + "px";
      return d;
    });
  };

  const paintMarks = () => {
    const v = view;
    const cuts = new Set([0, v.length]);
    const ms = [];
    for (const m of markList.concat(findList)) {
      const a = toView(Math.min(m.from, doc.length)), b = toView(Math.min(m.to, doc.length));
      if (b <= a) continue; // nothing of it shows
      ms.push([a, b, m.cls]);
      cuts.add(a);
      cuts.add(b);
    }
    const shutAt = new Set(hid.map((h) => h.from));
    // The worst mark on the lines a fold hides is its first line's too.
    const worst = (l) => {
      let cls = gutterMarks.get(l) ?? "";
      const r = regions.get(l);
      if (r && shutAt.has(r.from)) for (let k = l + 1; k <= r.end && cls !== "err"; k++) cls = gutterMarks.get(k) === "err" ? "err" : cls || (gutterMarks.get(k) ?? "");
      return cls;
    };
    // What goes after the end of a line: a fold's count of lines, and the lens. They go in this
    // copy of the text, just before the line's newline, so they land at the end of the line in
    // the same font without measuring anything.
    const tail = new Map();
    const after = (o, html) => { cuts.add(o); tail.set(o, (tail.get(o) ?? "") + html); };
    for (const h of hid) {
      const head = position(h.from).line, n = position(h.to).line - head;
      after(toView(h.from), `<span class="more ${worst(head)}" data-at="${h.from}">⋯ ${n} line${n > 1 ? "s" : ""}</span>`);
    }
    for (const [line, l] of opts.lens ? lensList : []) {
      if (line >= starts.length || rows[rowOf[line]] !== line) continue;
      after(toView(eol(line)), `<span class="lens ${l.cls}">${esc(l.text)}</span>`);
    }
    // The formulas take up here what they take up in the highlighted copy, so a mark after one is where its text is.
    const texAt = new Map(), texEnd = new Set();
    maths.forEach((m, i) => {
      const a = toView(m.from), b = toView(m.to);
      cuts.add(a);
      cuts.add(b);
      texAt.set(a, fit[i] == null ? `<span class="tex">` : `<span class="tex fit" style="width:${fit[i]}px">`);
      texEnd.add(b);
    });
    const pts = [...cuts].sort((a, b) => a - b);
    let html = "";
    for (let i = 0; i + 1 < pts.length; i++) {
      const [a, b] = [pts[i], pts[i + 1]];
      if (tail.has(a)) html += tail.get(a);
      if (texAt.has(a)) html += texAt.get(a);
      const cls = [...new Set(ms.filter((m) => m[0] <= a && m[1] >= b).map((m) => m[2]))].join(" ");
      html += cls ? `<mark class="${cls}">${esc(v.slice(a, b))}</mark>` : esc(v.slice(a, b));
      if (texEnd.has(b)) html += "</span>";
    }
    marks.innerHTML = html + (tail.get(v.length) ?? "") + "\n";
    bands.replaceChildren(...bandList.flatMap((b) => stripes(b.from, b.to, b.cls)));
    // Each row's number is its line's in the buffer, and next to it the handle of what starts there.
    gutter.replaceChildren(
      ...rows.map((l, n) => {
        const row = el("span", worst(l), String(l + 1));
        if (tops) row.style.height = rowHeight(n) + "px";
        const r = regions.get(l);
        const handle = el("i", !r ? "" : shutAt.has(r.from) ? "fold shut" : "fold");
        if (r) handle.dataset.line = l;
        row.append(handle);
        return row;
      }),
    );
  };
  // The math in the comments, typeset over its own source. The source turns
  // transparent and the formula is drawn in its box. An inline formula is
  // nearly always narrower than its source, so its source is squeezed to the
  // formula's width and the rest of the line closes up behind it. A display
  // formula keeps the box of its source, and is shrunk if it is too big for it.
  //
  // The textarea cannot be squeezed: it holds nothing but text. So a line the
  // caret or the selection is on shows its source, every formula on it, and
  // there the two layers agree again. A formula KaTeX cannot parse shows its
  // source too. With word wrap a squeezed line can also take fewer rows than
  // it does in the textarea: see `align`.
  const mathOpen = () => {
    if (document.activeElement !== ta) return "";
    const [a, b] = [toDoc(ta.selectionStart), toDoc(ta.selectionEnd, true)];
    return maths.map((m, i) => (a <= m.b && b >= m.a ? i : -1)).filter((i) => i >= 0).join();
  };
  const squeeze = (span, w) => {
    if (!span) return;
    span.classList.toggle("fit", w != null);
    span.style.width = w == null ? "" : w + "px";
  };
  const paintMath = () => {
    shownMath = mathOpen();
    const open = new Set(shownMath ? shownMath.split(",").map(Number) : []);
    const spans = hl.querySelectorAll(".tex"), twins = marks.querySelectorAll(".tex");
    const out = [];
    maths.forEach((m, i) => {
      const src = spans[i];
      const html = src && !open.has(i) ? texHtml(m.tex, m.display) : null;
      src?.classList.toggle("raw", html == null);
      src?.classList.toggle("bad", html == null && !open.has(i) && !!globalThis.katex);
      if (html == null) return;
      const d = el("div", m.display ? "m display" : "m");
      const inner = el("span");
      inner.innerHTML = html;
      d.append(inner);
      out.push([d, inner, i]);
    });
    math.replaceChildren(...out.map(([d]) => d));
    // How wide each inline formula is, at the size at which it fits the height of a line: its source gets that width.
    fit = maths.map(() => null);
    for (const [w, h, i] of out.map(([, inner, i]) => [inner.offsetWidth, inner.offsetHeight, i])) {
      if (!maths[i].display && w > 0 && h > 0) fit[i] = Math.ceil(w * Math.min(1, (LH + 4) / h));
    }
    maths.forEach((_, i) => { squeeze(spans[i], fit[i]); squeeze(twins[i], fit[i]); });
    // Now the text is where it stays. One rectangle per line of source: a formula's box is their union.
    measure();
    align();
    const origin = math.getBoundingClientRect();
    const boxes = out.map(([, , i]) => {
      const rs = [...spans[i].getClientRects()].filter((r) => r.width > 0);
      if (!rs.length) return null;
      const left = Math.min(...rs.map((r) => r.left)), right = Math.max(...rs.map((r) => r.right));
      const top = Math.min(...rs.map((r) => r.top)), bottom = Math.max(...rs.map((r) => r.bottom));
      return { left: left - origin.left + "px", top: top - origin.top + "px", width: right - left + "px", height: bottom - top + "px" };
    });
    out.forEach(([d, , i], j) => {
      if (boxes[j]) return Object.assign(d.style, boxes[j]);
      d.hidden = true;
      spans[i].classList.add("raw");
    });
    // Measure them all, then shrink the ones that do not fit.
    const sizes = out.map(([d, inner]) => [d.clientWidth / inner.offsetWidth, (d.clientHeight + 4) / inner.offsetHeight]);
    out.forEach(([, inner], i) => {
      const s = Math.min(1, ...sizes[i].filter(Number.isFinite));
      if (s < 1) inner.style.transform = `scale(${s})`;
    });
  };
  const paint = () => {
    const h = highlight(doc, hid, opts.math);
    hl.innerHTML = h.html;
    // `a` and `b` are the ends of the lines a formula is on.
    maths = h.maths.map((m) => ({ ...m, a: starts[position(m.from).line], b: eol(position(m.to).line) }));
    measureRaw();
    paintMath();
    paintMarks();
  };
  // The formulas again, and with word wrap whatever is placed by row: squeezing a line can change how many it takes.
  const typeset = () => { paintMath(); if (opts.wrap) paintMarks(); };
  // Moving the caret onto or off a line with a formula swaps its source and its picture.
  const caretMoved = () => { if (mathOpen() !== shownMath) typeset(); else align(); };
  document.addEventListener("selectionchange", caretMoved);
  ta.addEventListener("focus", caretMoved);
  ta.addEventListener("blur", caretMoved);
  // KaTeX's fonts arrive after the first paint, and change every formula's size.
  document.fonts?.addEventListener?.("loadingdone", typeset);
  // With word wrap, a pane that changes its width changes where the lines break.
  let wide = 0, resized = false;
  new ResizeObserver(() => {
    const w = hl.clientWidth;
    if (!opts.wrap || w === wide || resized) return;
    resized = true;
    requestAnimationFrame(() => { resized = false; wide = hl.clientWidth; measureRaw(); typeset(); });
  }).observe(hl);
  const dress = () => {
    box.classList.toggle("wrap", opts.wrap);
    box.classList.toggle("nonum", !opts.numbers);
  };
  dress();

  let lastCursor = -1;
  const cursorMoved = () => {
    const c = caret();
    if (c === lastCursor) return;
    lastCursor = c;
    onCursor(position(c));
  };
  document.addEventListener("selectionchange", () => { if (document.activeElement === ta) cursorMoved(); });

  // ---- the textarea's history, and what each text in it stands for ----

  const record = () => {
    past.length = at + 1;
    past.push({ view, doc, folds });
    if (past.length > KEEP) past.shift();
    at = past.length - 1;
  };
  // The textarea went back (or forward again) to `now`: so do the buffer and the folds.
  const travel = (now, back) => {
    for (let i = back ? at - 1 : at + 1; i >= 0 && i < past.length; i += back ? -1 : 1) {
      if (past[i].view !== now) continue;
      at = i;
      ({ view, doc, folds } = past[i]);
      return true;
    }
    return false;
  };
  // The buffer's [a, b) becomes `text`. A fold before the change moves with its text, one after
  // it stays, and one the change reaches into is no fold any more.
  const edit = (a, b, text) => {
    const d = text.length - (b - a);
    doc = doc.slice(0, a) + text + doc.slice(b);
    folds = folds.flatMap((f) => (b <= f.from ? [{ from: f.from + d, to: f.to + d }] : a >= f.to ? [f] : []));
  };
  // The user changed the textarea: the same change, made to the buffer. What was typed where a
  // fold is goes before it, on its first line. What was deleted from there on was after it. A
  // change from one side of a fold to the other takes what it hides along.
  const took = (type = "") => {
    const now = ta.value, old = view;
    if (now === old) return;
    if (type.startsWith("history") && travel(now, type === "historyUndo")) return;
    let p = 0, s = 0;
    const n = Math.min(old.length, now.length);
    while (p < n && old[p] === now[p]) p++;
    while (s < n - p && old[old.length - 1 - s] === now[now.length - 1 - s]) s++;
    const end = old.length - s, text = now.slice(p, now.length - s);
    // An undo this history has lost track of, giving back exactly what a fold hides: the fold opening.
    const back = type.startsWith("history") && end === p && hid.find((h) => toView(h.from) === p && doc.slice(h.from, h.to) === text);
    if (back) folds = folds.filter((f) => f !== back);
    else if (!hid.length) { doc = now; folds = []; }
    else {
      const a = toDoc(p, end > p);
      edit(a, Math.max(a, toDoc(end)), text);
    }
    view = now;
    record();
  };
  const sound = (f) => ends.get(f.from) === f.to;
  const changed = () => {
    index();
    paint();
    onChange(doc);
    api.onEdit?.();
    lastCursor = caret();
    onCursor(position(lastCursor));
    // An edit can leave a fold that hides something else than a region now (a line typed under
    // it, its first line gone). Those open, once the edit is done with.
    queueMicrotask(() => { if (!folds.every(sound)) setFolds(folds.filter(sound)); });
  };

  // Makes the textarea say what the buffer and the folds say, as one edit the browser can undo.
  // Only the span that differs is replaced, so the scroll position and the undo step stay as
  // small as the change. `sel` is the selection afterwards, in the buffer. Focus goes back to
  // wherever it was, unless it is to `stay`: the user may be typing to the agent meanwhile.
  const show = (sel, stay = false) => {
    const want = render(), old = ta.value;
    const back = document.activeElement, top = box.scrollTop, left = box.scrollLeft;
    if (want !== old) {
      const n = Math.min(old.length, want.length);
      let p = 0, s = 0;
      while (p < n && old[p] === want[p]) p++;
      while (s < n - p && old[old.length - 1 - s] === want[want.length - 1 - s]) s++;
      // Never cut a surrogate pair in half.
      if (p > 0 && /[\ud800-\udbff]/.test(old[p - 1])) p--;
      if (s > 0 && /[\udc00-\udfff]/.test(old[old.length - s])) s--;
      const text = want.slice(p, want.length - s);
      busy = api.raw = true;
      try {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(p, old.length - s);
        if (!document.execCommand(text ? "insertText" : "delete", false, text) || ta.value !== want) ta.value = want;
      } finally { busy = api.raw = false; }
    }
    view = want;
    ta.setSelectionRange(toView(sel[0]), toView(sel[1]));
    box.scrollTop = top;
    box.scrollLeft = left;
    if (stay) ta.focus({ preventScroll: true });
    else if (back !== ta) back && back !== document.body ? back.focus({ preventScroll: true }) : ta.blur();
  };
  // A change to the buffer that nobody typed into the textarea.
  const rewrite = (a, b, text, sel, stay) => {
    edit(a, b, text);
    index();
    if (!folds.every(sound)) { folds = folds.filter(sound); lay(); }
    show(sel, stay);
    record();
    paint();
    onChange(doc);
    api.onEdit?.();
    cursorMoved();
  };
  const setFolds = (next) => {
    const sel = [toDoc(ta.selectionStart), toDoc(ta.selectionEnd)];
    folds = next;
    lay();
    show(sel);
    record();
    paint();
    cursorMoved();
  };
  const shut = (r) => folds.some((f) => f.from === r.from);
  const fold = (r, on = !shut(r)) => { if (on !== shut(r)) setFolds(on ? [...folds, { from: r.from, to: r.to }] : folds.filter((f) => f.from !== r.from)); };
  const foldAll = (on) => setFolds(on ? [...regions.values()].map((r) => ({ from: r.from, to: r.to })) : []);
  // Opens the folds that hide any of the buffer's [a, b).
  const uncover = (a, b) => {
    const keep = folds.filter((f) => !(a < f.to && b > f.from));
    if (keep.length !== folds.length) setFolds(keep);
  };

  // At the textarea's selection, as the user's own edit.
  const insert = (s) => {
    ta.focus({ preventScroll: true });
    if (!document.execCommand(s ? "insertText" : "delete", false, s)) { ta.setRangeText(s, ta.selectionStart, ta.selectionEnd, "end"); took(); changed(); }
  };

  ta.addEventListener("input", (e) => {
    if (busy) return;
    if (!api.raw) expandAbbrev(ta);
    took(e.inputType);
    changed();
  });
  ta.addEventListener("keydown", (e) => {
    if (api.keyHook?.(e)) return;
    const plain = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (e.key === "Tab" && plain) { e.preventDefault(); insert("  "); }
    // Enter keeps the line's indentation, which the `diagram` command's items rely on.
    if (e.key === "Enter" && plain && !e.isComposing) {
      const lineStart = ta.value.lastIndexOf("\n", ta.selectionStart - 1) + 1;
      const indent = ta.value.slice(lineStart, ta.selectionStart).match(/^ */)[0];
      if (indent) { e.preventDefault(); insert("\n" + indent); }
    }
    // Fold and unfold what the caret is in: ⌥⌘[ and ⌥⌘], or Ctrl+Shift+[ and Ctrl+Shift+].
    if ((e.metaKey || e.ctrlKey) && (e.altKey || e.shiftKey) && (e.code === "BracketLeft" || e.code === "BracketRight")) {
      e.preventDefault();
      const line = position(caret()).line, on = e.code === "BracketLeft";
      const r = [...regions.values()].filter((x) => x.head <= line && line <= x.end && shut(x) !== on).at(on ? -1 : 0);
      if (r) fold(r, on);
    }
  });
  // What is copied is the buffer's text, with what the folds in it hide.
  for (const type of ["copy", "cut"]) {
    ta.addEventListener(type, (e) => {
      const [a, b] = range();
      const text = doc.slice(a, b);
      if (!e.clipboardData || text === view.slice(ta.selectionStart, ta.selectionEnd)) return;
      e.clipboardData.setData("text/plain", text);
      e.preventDefault();
      if (type === "cut") insert("");
    });
  }
  // The handles in the gutter. With Alt, every region at once.
  gutter.addEventListener("mousedown", (e) => { if (e.target.closest("i.fold")) e.preventDefault(); });
  gutter.addEventListener("click", (e) => {
    const r = regions.get(Number(e.target.closest("i.fold")?.dataset.line));
    if (r) e.altKey ? foldAll(!shut(r)) : fold(r);
  });
  // A click on a fold's count of lines opens it. The count is drawn under the textarea, so the click is the textarea's.
  ta.addEventListener("click", (e) => {
    if (!hid.length || ta.selectionStart !== ta.selectionEnd) return;
    for (const more of marks.querySelectorAll(".more")) {
      const r = more.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return setFolds(folds.filter((f) => f.from !== Number(more.dataset.at)));
    }
  });

  // The offset in the view of the character drawn at a point of the screen, if text is drawn there.
  const viewAt = (x, y) => {
    ta.style.pointerEvents = "none";
    const r = document.caretRangeFromPoint?.(x, y);
    ta.style.pointerEvents = "";
    if (!r || !hl.contains(r.startContainer)) return null;
    const pre = document.createRange();
    pre.setStart(hl, 0);
    pre.setEnd(r.startContainer, r.startOffset);
    return pre.toString().length;
  };
  // A click is the textarea's, and the textarea puts the caret where it has the character. While formulas are
  // squeezed that is not where the character is drawn: further along its line, and with word wrap maybe on
  // another row. So then the mouse is read here, against the drawing: a click puts the caret there, a double
  // click takes the word, a triple click the line, Shift and dragging extend from where the selection began.
  let drag = null; // { a, b }: what the press took, which the drag keeps
  const WORD = /[\p{L}\p{N}_'.!?]/u;
  const taken = (v, clicks) => {
    if (clicks === 2) {
      let a = v, b = v;
      while (a > 0 && WORD.test(view[a - 1])) a--;
      while (b < view.length && WORD.test(view[b])) b++;
      return { a, b };
    }
    if (clicks > 2) {
      const end = view.indexOf("\n", v);
      return { a: view.lastIndexOf("\n", v - 1) + 1, b: end < 0 ? view.length : end + 1 };
    }
    return { a: v, b: v };
  };
  const dragTo = (now) => {
    const a = Math.min(drag.a, now.a), b = Math.max(drag.b, now.b);
    ta.setSelectionRange(a, b, now.a < drag.a ? "backward" : "forward");
  };
  ta.addEventListener("mousedown", (e) => {
    if (e.button || !fit.some((w) => w != null)) return;
    const v = viewAt(e.clientX, e.clientY);
    if (v == null) return;
    e.preventDefault();
    const had = document.activeElement === ta;
    ta.focus({ preventScroll: true });
    const now = taken(v, e.detail);
    if (e.shiftKey && had) {
      const from = ta.selectionDirection === "backward" ? ta.selectionEnd : ta.selectionStart;
      drag = { a: from, b: from };
    } else drag = now;
    dragTo(now);
  });
  document.addEventListener("mousemove", (e) => {
    if (!drag) return;
    if (!(e.buttons & 1)) { drag = null; return; }
    // Past the top or the bottom of the editor, it scrolls.
    const r = box.getBoundingClientRect();
    if (e.clientY < r.top + 4) box.scrollTop -= LH;
    else if (e.clientY > r.bottom - 4) box.scrollTop += LH;
    const v = viewAt(Math.max(r.left + 1, Math.min(e.clientX, r.right - 1)), Math.max(r.top + 1, Math.min(e.clientY, r.bottom - 1)));
    if (v != null) dragTo({ a: v, b: v });
  });
  document.addEventListener("mouseup", () => { drag = null; });

  // The text node and index inside the highlighted copy that offset `o` of the view falls on.
  const nodeAt = (o) => {
    const walk = document.createTreeWalker(hl, NodeFilter.SHOW_TEXT);
    let n, seen = 0;
    while ((n = walk.nextNode())) {
      if (o <= seen + n.length) return [n, o - seen];
      seen += n.length;
    }
    return null;
  };

  // A getter, so not through Object.assign, which would copy its value once.
  Object.defineProperty(api, "value", { get: () => doc });
  return Object.assign(api, {
    // A new text, and a new undo history with it.
    set(v) {
      doc = view = ta.value = v;
      folds = [];
      past = [];
      at = -1;
      record();
      changed();
    },
    on(change, cursor) { onChange = change; onCursor = cursor; },
    offset,
    position,
    replace(from, to, text) { rewrite(from, to, text, [from + text.length, from + text.length], true); },
    caret,
    cursor: () => position(caret()),
    // The selection, as [from, to] in the buffer, and its text.
    range,
    selected: () => { const [a, b] = range(); return doc.slice(a, b); },
    select(from, to = from) {
      uncover(from, to);
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(toView(from), toView(to));
    },
    // marks: [{from, to, cls}] in offsets. bands: [{from, to, cls}] in lines. gutter: Map line → class.
    // lens: Map line → {cls, text}, a message shown at the end of its line.
    decorate(m, b, g, l = new Map()) { markList = m; bandList = b; gutterMarks = g; lensList = l; paintMarks(); },
    // More marks, kept apart from decorate's: what a search found.
    mark(m) { findList = m; paintMarks(); },
    // Lines from..to light up for a moment. Its own layer: decorate() repaints the bands.
    flash(from, to) {
      const out = stripes(from, to);
      flashes.append(...out);
      setTimeout(() => out.forEach((d) => d.remove()), 1700);
    },
    // Lines from..to stay lit until peek(null): while the pointer is on a link to them.
    peek(from, to = from) {
      flashes.querySelectorAll(".peek").forEach((d) => d.remove());
      if (from != null) flashes.append(...stripes(from, to, "peek"));
    },
    lines: () => starts.length,
    // Replaces the whole text with `code` as one edit the browser can undo.
    // Only the span that differs is replaced, so the caret, the scroll position
    // and the undo step all stay as small as the change, and the folds the
    // change does not reach stay shut. Returns the lines of `code` that
    // changed, for flashing.
    swap(code) {
      const old = doc;
      if (old === code) return null;
      const n = Math.min(old.length, code.length);
      let p = 0, s = 0;
      while (p < n && old[p] === code[p]) p++;
      while (s < n - p && old[old.length - 1 - s] === code[code.length - 1 - s]) s++;
      // Never cut a surrogate pair in half.
      if (p > 0 && /[\ud800-\udbff]/.test(old[p - 1])) p--;
      if (s > 0 && /[\udc00-\udfff]/.test(old[old.length - s])) s--;
      const move = (o) => (o <= p ? o : o >= old.length - s ? o + code.length - old.length : p);
      api.raw = true;
      try { rewrite(p, old.length - s, code.slice(p, code.length - s), [move(toDoc(ta.selectionStart)), move(toDoc(ta.selectionEnd))], false); } finally { api.raw = false; }
      // Lines: common prefix and suffix lines, the rest changed.
      const ol = old.split("\n"), nl = code.split("\n");
      let pl = 0, sl = 0;
      while (pl < Math.min(ol.length, nl.length) && ol[pl] === nl[pl]) pl++;
      while (sl < Math.min(ol.length, nl.length) - pl && ol[ol.length - 1 - sl] === nl[nl.length - 1 - sl]) sl++;
      return { from: Math.min(pl, nl.length - 1), to: Math.max(pl, nl.length - 1 - sl) };
    },
    // Scrolls to a line. A hidden line stays hidden: it is its fold's first line that shows.
    reveal(line) {
      const y = rowTop(rowOf[Math.max(0, Math.min(line, starts.length - 1))]);
      if (y < box.scrollTop + 2 * LH || y > box.scrollTop + box.clientHeight - 4 * LH) box.scrollTo({ top: Math.max(0, y - box.clientHeight / 3), behavior: "smooth" });
    },
    // Scrolls to the buffer's [from, to), opening whatever hides it.
    show(from, to) {
      uncover(from, to);
      const r = this.rectAt(from), b = box.getBoundingClientRect(), g = gutter.offsetWidth;
      if (r && (r.left < b.left + g + 8 || r.left > b.right - 60)) box.scrollLeft = Math.max(0, box.scrollLeft + r.left - b.left - g - 80);
      this.reveal(position(from).line);
    },
    goto(line, ch = 0) {
      this.select(offset(line, ch));
      this.reveal(line);
    },
    foldAll,
    // The editor's options, and switching one.
    options: opts,
    option(name, on = !opts[name]) {
      if (!(name in opts) || opts[name] === !!on) return;
      opts[name] = !!on;
      try { localStorage.setItem(OPTS, JSON.stringify(opts)); } catch {}
      dress();
      if (name === "wrap") box.scrollLeft = 0;
      paint();
    },
    // Where offset `o` is on screen.
    rectAt(o) {
      const at = nodeAt(toView(o));
      if (!at) return null;
      const r = document.createRange();
      r.setStart(at[0], at[1]);
      r.setEnd(at[0], at[1]);
      const rects = r.getClientRects();
      return rects[0] ?? r.getBoundingClientRect();
    },
    // The offset of the character under a point of the screen, if there is one.
    offsetAt(x, y) {
      const v = viewAt(x, y);
      if (v == null) return null;
      const c = view[v];
      if (c == null || /\s/.test(c)) return null;
      const o = toDoc(v, true);
      const at = this.rectAt(o);
      if (at && (y < at.top - 2 || y > at.bottom + 2 || x < at.left - 10)) return null; // past the end of a line
      return o;
    },
  });
})();

// ---------- state ----------

// The pad is the server's: it is the open project's, and the server saves it.
// The page shows it once the server has said what it is (`hello`), and only
// then sends edits back.
let loaded = false;

const state = {
  seq: 0,
  checked: null, // the buffer text the messages and diagrams on screen are about
  messages: [],
  diagrams: [], // { title, items, key, tikz, unit, svg?, svgKey?, error? }
  sel: null, // { d, k }: what was clicked
  hov: null, // { d, k }: what the pointer is over
  cur: [], // [{ d, k }]: what the caret is in
  showTikz: new Set(),
};

// The page and the server. offline: no socket. starting: connected, and Lean
// is not up yet (or went down). ready: Lean answers.
const link = machine("link", "offline", {
  offline: { OPEN: "starting" },
  starting: { UP: "ready", CLOSE: "offline" },
  ready: { DOWN: "starting", CLOSE: "offline" },
}, () => { paintStatus(); paintTools(); });
let leanError = null; // why Lean did not start, while the link is `starting`
let leanNote = null; // what Lean is doing meanwhile, when it is more than starting (setting up Mathlib)

// The editor and Lean.
//   clean     what is on screen (messages, diagrams, states) is about the text in the editor
//   dirty     the text has changed since, and Lean has not been sent it
//   checking  Lean has it
//   stopped   Lean gave up on this text: an edit starts again
// Only a clean pad can be drawn in, because a drawing is written into the
// ranges Lean reported, and they are ranges of the text it checked.
const sync = machine("sync", "dirty", {
  clean: { EDIT: "dirty", RESET: "dirty" },
  dirty: { EDIT: "dirty", SEND: "checking", RESET: "dirty" },
  checking: { EDIT: "dirty", SEND: "checking", RESULT: "clean", FAIL: "stopped", RESET: "dirty" },
  stopped: { EDIT: "dirty", RESET: "dirty" },
}, () => { paintStatus(); paintTools(); });
let progress = null; // the line Lean is at, while checking

// A diagram's picture. fresh: it draws the items shown. stale: the items are
// newer than it, and TeX is at work. broken: TeX could not draw them.
const cardState = (dg) => (!dg ? "stale" : dg.error ? "broken" : dg.svgKey !== dg.key ? "stale" : "fresh");

const same = (a, b) => a && b && a.d === b.d && a.k === b.k;
const itemOf = (p) => (p ? state.diagrams[p.d]?.items[p.k] : undefined);
const inside = (r, p) => r && (p.line > r.line || (p.line === r.line && p.ch >= r.ch)) && (p.line < r.endLine || (p.line === r.endLine && p.ch <= r.endCh));
const span = (r) => [editor.offset(r.line, r.ch), editor.offset(r.endLine, r.endCh)];

// ---------- the binding, both ways ----------

// Code → diagram: everything bound to what the caret is in. On an item's own
// line that is the one item. On a declaration it is every item bound to it.
function hitsAt(pos) {
  const out = [];
  state.diagrams.forEach((dg, d) => {
    const here = dg.items.findIndex((it) => inside(it.item, pos));
    if (here >= 0) return out.push({ d, k: here });
    dg.items.forEach((it, k) => { if (inside(it.decl, pos)) out.push({ d, k }); });
  });
  return out;
}

// The first line of a message, short enough to sit at the end of a line of code.
const firstLine = (t, n = 110) => { const l = t.trim().split("\n")[0]; return l.length > n ? l.slice(0, n - 1) + "…" : l; };

function decorateEditor() {
  const marks = [], bands = [], gutter = new Map(), lens = new Map();
  for (const m of state.messages) {
    if (m.line == null || m.severity === "information") continue;
    const cls = m.severity === "error" ? "err" : "warn";
    const from = editor.offset(m.line, m.ch ?? 0);
    let to = m.endLine != null ? editor.offset(m.endLine, m.endCh ?? 0) : from + 1;
    if (to <= from) to = from + 1;
    // A whole-proof range would underline everything; the first line is enough.
    const nl = editor.value.indexOf("\n", from);
    if (nl >= 0 && to > nl) to = Math.max(nl, from + 1);
    marks.push({ from, to, cls });
    if (cls === "err" || !gutter.has(m.line)) gutter.set(m.line, cls);
    // One lens per line: the first error, or else the first warning, and how many more there are.
    const l = lens.get(m.line);
    if (!l) lens.set(m.line, { cls: "l" + cls, text: firstLine(m.text), more: 0 });
    else if (cls === "err" && l.cls !== "lerr") lens.set(m.line, { cls: "lerr", text: firstLine(m.text), more: l.more + 1 });
    else l.more++;
  }
  for (const l of lens.values()) if (l.more) l.text += `  (+${l.more})`;
  const show = (p, cls, bandCls) => {
    const it = itemOf(p);
    if (!it) return;
    if (it.range) { const [from, to] = span(it.range); marks.push({ from, to, cls }); }
    if (it.decl) bands.push({ from: it.decl.line, to: it.decl.endLine, cls: bandCls });
  };
  if (state.hov && !same(state.hov, state.sel)) show(state.hov, "hov", "cur");
  show(state.sel, "sel", "sel");
  editor.decorate(marks, bands, gutter, lens);
}

// The item in diagram `d` that the name at an end of `it` means: an object for an arrow, an arrow for a 2-cell.
function endOf(d, it, name) {
  const items = state.diagrams[d]?.items ?? [];
  const k = it.kind === "cell" ? items.findIndex((x) => x.kind === "hom" && x.name === name) : items.findIndex((x) => x.kind === "obj" && x.id === name);
  return k < 0 ? null : { d, k };
}

function decorateDiagrams() {
  // Where the selected or hovered arrow does not fit, and where it cannot say yet: the ends themselves light up.
  const clash = [], wanted = [], path = [];
  for (const p of [state.sel, state.hov]) {
    const it = itemOf(p);
    // The two paths a commuting cell is an equation between.
    if (it?.kind === "comm") for (const k of [...(it.lhs ?? []), ...(it.rhs ?? [])]) path.push({ d: p.d, k });
    if (!it || (it.kind !== "hom" && it.kind !== "cell")) continue;
    for (const [fit, name] of [[it.srcFit, it.src], [it.tgtFit, it.tgt]]) {
      const end = fit === "bad" || fit === "open" ? endOf(p.d, it, name) : null;
      if (end) (fit === "bad" ? clash : wanted).push(end);
    }
  }
  document.querySelectorAll("#diagrams .card").forEach((card) => {
    const d = Number(card.dataset.d);
    card.querySelectorAll("[data-k]").forEach((e) => {
      const p = { d, k: Number(e.dataset.k) };
      const it = itemOf(p);
      e.classList.toggle("sel", same(p, state.sel));
      e.classList.toggle("hov", same(p, state.hov));
      e.classList.toggle("cur", state.cur.some((c) => same(c, p)));
      for (const st of ITEM_STATES) e.classList.toggle("s-" + st, !!it && stateOf(it) === st);
      e.classList.toggle("clash", clash.some((c) => same(c, p)));
      e.classList.toggle("wanted", wanted.some((c) => same(c, p)));
      e.classList.toggle("path", path.some((c) => same(c, p)));
      e.classList.toggle("movable", !!it?.at);
    });
  });
}

function select(p, { reveal = true } = {}) {
  state.sel = p;
  const it = itemOf(p);
  if (it && reveal) editor.reveal((it.decl ?? it.range)?.line ?? 0);
  decorateEditor();
  decorateDiagrams();
  inspect();
}

const KIND = { obj: "object", hom: "arrow", cell: "2-cell", comm: "commuting cell" };

// The inspector: what the selected item is, the state Lean found it in and
// why, and the fields that change it. A field is a drawing operation like any
// other: it rewrites the item's line in the buffer, and Lean answers.
function inspect() {
  const box = $("#inspector");
  // Not while a field in it is being typed in: the text would go.
  const typing = document.activeElement;
  if (box.contains(typing) && typing.matches("input[type=text], input[type=number]") && typing.value !== typing.dataset.was && same(state.sel, box.shown)) return;
  box.shown = state.sel;
  const it = itemOf(state.sel);
  if (!it) {
    box.replaceChildren(el("p", "hint", "Click an object, an arrow or a ⟳ in a diagram to see what it is bound to and change it. Or put the cursor on a definition in the code."));
    return;
  }
  const { d, k } = state.sel;
  const st = stateOf(it);
  const set = (patch) => draw(d, { op: "set", k, patch });
  const head = el("div");
  head.append(el("span", "kind s-" + st, (it.how && (it.kind === "hom" || it.kind === "cell") ? it.how : KIND[it.kind]) + (st === "ok" ? "" : " · " + STATE_WORD[st])));
  if (it.kind === "hom") head.append(el("span", "note", `${it.name ? it.name + " : " : ""}${it.src} → ${it.tgt}`));
  if (it.kind === "cell") head.append(el("span", "note", `${it.src} ⇒ ${it.tgt}`));
  if (it.kind === "obj") head.append(el("span", "note", `named ${it.id} in the diagram`));
  const kids = [head];
  if (it.term != null) {
    const sig = el("div", "sig");
    if (it.kind === "comm") sig.append(el("span", null, it.term + " : "), el("span", "ty", it.type));
    else sig.append(el("span", null, it.term), el("span", "ty", " : " + it.type));
    kids.push(sig);
  }
  // Why it is in the state it is in. Each end of an arrow is a piece that fits or does not.
  if (st !== "ok" && it.why) {
    const why = el("div", "why s-" + st);
    for (const line of it.why.split("; ")) why.append(el("div", null, line));
    kids.push(why);
  }
  // What the arrows at an unbound thing say it has to be.
  const fits = st === "hole" || st === "error" ? suggestions(state.diagrams[d].items, k) : [];
  if (fits.length) {
    const row = el("div", "fits");
    row.append(el("span", "note", fits.length > 1 ? "Its arrows disagree about what it is:" : "Its arrows say it is"));
    for (const f of fits) {
      const b = el("button", "use", f.term);
      b.type = "button";
      b.title = `${itemLabel(state.diagrams[d].items[f.k])} has this as its ${f.side}. Click to bind it.`;
      b.onclick = () => set({ term: f.term });
      row.append(b);
    }
    kids.push(row);
  }
  if (it.doc && it.decl) kids.push(el("div", "doc", it.doc));

  // The fields. Each writes on Enter or when it is left.
  const form = el("div", "form");
  const field = (label, value, opts, apply) => {
    const row = el("label", "field " + (opts.cls ?? ""));
    const input = el("input");
    input.type = opts.type ?? "text";
    input.spellcheck = false;
    input.autocomplete = "off";
    if (opts.placeholder) input.placeholder = opts.placeholder;
    if (opts.step) input.step = opts.step;
    input.value = input.dataset.was = value ?? "";
    if (opts.math) input.addEventListener("input", () => expandAbbrev(input));
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } if (e.key === "Escape") { input.value = input.dataset.was; input.blur(); } });
    input.addEventListener("change", () => {
      if (opts.math) expandAbbrev(input, true);
      if (input.value === input.dataset.was) return;
      const was = input.dataset.was;
      input.dataset.was = input.value;
      if (!apply(input.value.trim())) input.value = input.dataset.was = was; // refused: the field says what is true
    });
    row.append(el("span", null, label), input);
    return row;
  };
  const source = it.range && state.checked === editor.value ? editor.value.slice(...span(it.range)) : it.term ?? "";
  form.append(field(it.kind === "comm" ? "Proof" : "Term", source.replace(/\s*\n\s*/g, " "), { math: true, cls: "wide", placeholder: it.kind === "comm" ? "not bound: a proof that this cell commutes" : "not bound: the Lean term this is" }, (v) => set({ term: v })));
  if (it.kind === "obj") form.append(field("Name", it.id, {}, (v) => set({ name: v })));
  if (it.kind === "hom") form.append(field("Name", it.name ?? "", { placeholder: "none" }, (v) => set({ name: v || null })));
  form.append(field("Label", it.tex ?? "", { placeholder: it.kind === "comm" ? "TeX, in place of ⟳" : "TeX, in place of the term" }, (v) => set({ tex: v || null })));
  if (it.kind === "hom" || it.kind === "cell") {
    form.append(field("Bend", String(it.bend ?? 0), { type: "number", step: 5, cls: "narrow" }, (v) => set({ bend: Number(v) || 0 })));
    const tick = (label, on, key) => {
      const row = el("label", "tick");
      const c = el("input");
      c.type = "checkbox";
      c.checked = !!on;
      c.onchange = () => { if (!set({ [key]: c.checked })) c.checked = !c.checked; };
      row.append(c, el("span", null, label));
      return row;
    };
    form.append(tick("label on the other side", it.swap, "swap"), tick("dashed", it.dashed, "dashed"));
  }
  kids.push(form);

  const links = el("div", "links");
  const act = (label, title, fn, cls) => { const b = el("button", cls, label); b.type = "button"; b.title = title; b.onclick = fn; links.append(b); return b; };
  if (st !== "ok") {
    const b = act("Ask the agent", agent.why() || "Hand this item to the agent: it keeps the drawing and works on the Lean until the item checks", () => resolve(d, k), "primary");
    b.disabled = !agent.canAsk();
  }
  if (it.kind === "hom" && it.src !== it.tgt) act("Reverse", "Turn the arrow round", () => set({ src: it.tgt, tgt: it.src }));
  if (it.decl) act(`${it.const} is defined at line ${it.decl.line + 1}`, "Go to the definition", () => editor.goto(it.decl.line, it.decl.ch));
  else if (it.const) links.append(el("span", "note", `${it.const} comes from the library`));
  if (it.item) act(`line ${it.item.line + 1}`, "Go to this item's line in the code", () => editor.goto(it.item.line, (it.range ?? it.item).ch));
  act("Delete", "Take this out of the diagram, with whatever is drawn on it (Delete key)", () => draw(d, { op: "delete", k }), "danger");
  kids.push(links);
  box.replaceChildren(...kids);
}

// ---------- diagrams ----------

const SCALE = 2.3; // CSS px per TeX pt

// Makes the tagged SVG clickable: a wide invisible stroke over each arrow,
// an invisible box over each label, and a halo behind objects and cells.
function wire(card, dg) {
  const svg = $("svg", card);
  if (!svg) return;
  const NS = "http://www.w3.org/2000/svg";
  svg.setAttribute("width", Number(svg.dataset.w) * SCALE);
  svg.removeAttribute("height");
  const vb = svg.viewBox.baseVal, outer = svg.getBoundingClientRect();
  const s = vb.width / (outer.width || 1);
  const groups = new Map();
  svg.querySelectorAll("[data-k]").forEach((e) => {
    if (!groups.has(e.dataset.k)) groups.set(e.dataset.k, []);
    groups.get(e.dataset.k).push(e);
  });
  const first = svg.querySelector(":scope > :not(defs)");
  for (const [k, els] of groups) {
    const it = dg.items[Number(k)];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const e of els) {
      if (e.tagName === "path" && e.getAttribute("fill") === "none") {
        const hit = e.cloneNode();
        hit.setAttribute("class", "hit");
        hit.setAttribute("stroke-width", "9");
        hit.setAttribute("stroke-opacity", "0");
        hit.setAttribute("pointer-events", "stroke");
        hit.removeAttribute("stroke-dasharray");
        e.after(hit);
      } else {
        const r = e.getBoundingClientRect();
        if (!r.width && !r.height) continue;
        x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top); x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom);
      }
    }
    if (x0 === Infinity) continue;
    const pad = 3;
    const rect = (cls) => {
      const r = document.createElementNS(NS, "rect");
      r.setAttribute("x", (x0 - outer.left) * s + vb.x - pad);
      r.setAttribute("y", (y0 - outer.top) * s + vb.y - pad);
      r.setAttribute("width", (x1 - x0) * s + 2 * pad);
      r.setAttribute("height", (y1 - y0) * s + 2 * pad);
      r.setAttribute("rx", 3);
      r.setAttribute("class", cls);
      if (cls === "hit") { r.setAttribute("fill-opacity", "0"); r.setAttribute("pointer-events", "all"); }
      r.dataset.k = k;
      return r;
    };
    if (it?.kind !== "hom") svg.insertBefore(rect("halo"), first);
    svg.append(rect("hit"));
  }
}

// ---------- drawing: diagram → code ----------
//
// Every change made in the diagram pane is an operation sent to the server
// (`draw`), which writes it into the buffer. The page never edits a picture or
// the diagram's lines itself, so drawing and typing reach Lean by one road.

// Whether the pad can be drawn in now, and if not, why not.
const whyNotDraw = () =>
  !link.is("ready") ? (link.is("offline") ? "Not connected to the server." : "Lean is starting.")
  : agent.busy() ? "The agent is working on the buffer. Stop it first, or wait."
  : !sync.is("clean") ? (sync.is("stopped") ? "Lean stopped on this buffer. Edit the code to check it again." : "Lean is still checking the code. The diagram can be changed when it has caught up.")
  : "";

const drawNote = (() => {
  let timer;
  return (text) => {
    const n = $("#draw-note");
    n.textContent = text;
    n.hidden = !text;
    clearTimeout(timer);
    if (text) timer = setTimeout(() => { n.hidden = true; }, 5000);
  };
})();

// What to select once Lean has checked the buffer a drawing went into.
let focusNext = null;

// Asks for one operation on diagram `d`. Returns whether it was sent.
function draw(d, op) {
  const why = whyNotDraw();
  if (why) { drawNote(why); return false; }
  drawNote("");
  send({ type: "draw", code: editor.value, d, op, project: proj.id() });
  return true;
}

// Hands a diagram, or one item of it, to the agent (agent/resolve.md on the server).
function resolve(d, k = null) {
  if (!agent.canAsk()) return drawNote(agent.why());
  if (!sync.is("clean")) return drawNote("Lean is still checking the code. Ask when it has caught up.");
  send({ type: "resolve", d, ...(k != null && { k }) });
}

// The tool: what a press in a diagram means.
const TOOLS = {
  move: { label: "Select", hint: "Click to select. Drag an object or a ⟳ to move it." },
  obj: { label: "Object", hint: "Click an empty place in a diagram to put an object there." },
  hom: { label: "Arrow", hint: "Drag from one object to another to draw an arrow." },
  cell: { label: "2-cell", hint: "Drag from one arrow to another to draw a 2-cell between them." },
  comm: { label: "Commutes", hint: "Click inside a cell to mark it as commuting." },
};
const tool = machine("tool", "move", Object.fromEntries(Object.keys(TOOLS).map((a) => [a, Object.fromEntries(Object.keys(TOOLS).map((b) => [b, b]))])), () => paintTools());

function paintTools() {
  const why = whyNotDraw();
  for (const b of document.querySelectorAll("#tools [data-tool]")) {
    b.classList.toggle("on", tool.is(b.dataset.tool));
    b.setAttribute("aria-pressed", String(tool.is(b.dataset.tool)));
  }
  $("#tool-hint").textContent = why && !tool.is("move") ? why : TOOLS[tool.state].hint;
  $("#new-diagram").disabled = !!why;
  $("#new-diagram").title = why || "Start an empty diagram at the end of the buffer";
  const host = $("#diagrams");
  for (const name of Object.keys(TOOLS)) host.classList.toggle("tool-" + name, tool.is(name));
  host.classList.toggle("locked", !!why);
}

// The pointer on a diagram: idle, then armed when the button goes down on
// something the tool can act on, then moving (an item follows the pointer) or
// linking (a line follows it, from the item it started on), then idle again.
const gesture = machine("gesture", "idle", {
  idle: { DOWN: "armed" },
  armed: { MOVE: "moving", LINK: "linking", UP: "idle", CANCEL: "idle" },
  moving: { UP: "idle", CANCEL: "idle" },
  linking: { UP: "idle", CANCEL: "idle" },
});
let held = null; // what the gesture is holding, while it is not idle
let suppressClick = false;

const NS = "http://www.w3.org/2000/svg";
// CSS pixels per TeX point in a card's picture.
const scaleOf = (svg) => svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
// The middle of what draws item `k`, on screen.
function centreOf(card, k) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of card.querySelectorAll(`svg [data-k="${k}"]:not(.hit):not(.halo)`)) {
    const r = e.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top); x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom);
  }
  return x0 === Infinity ? null : { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
}
// The item of this card under a point of the screen, if it is of the kind wanted.
function itemUnder(card, d, x, y, kind) {
  for (const e of document.elementsFromPoint(x, y)) {
    const t = e.closest?.("[data-k]");
    if (!t || !card.contains(t)) continue;
    const k = Number(t.dataset.k);
    if (state.diagrams[d]?.items[k]?.kind === kind) return k;
  }
  return null;
}
// Where a point of the screen is on the diagram's grid: (row, column). The
// grid is found from an object that is drawn, since its place is known. With
// none there is no grid yet, and the first object makes it.
function gridAt(card, dg, x, y, step) {
  const svg = $("svg", card);
  const k0 = dg.items.findIndex((it, k) => it.kind === "obj" && it.at && centreOf(card, k));
  if (!svg || k0 < 0) return { row: 0, col: 0 };
  const c = centreOf(card, k0), px = scaleOf(svg), it = dg.items[k0];
  const snap = (v) => Number((Math.round(v / step) * step).toFixed(2)) + 0;
  return { row: snap(it.row + (y - c.y) / px / dg.unit.y), col: snap(it.col + (x - c.x) / px / dg.unit.x) };
}

function pointerDown(e, d, card) {
  suppressClick = false;
  if (e.button !== 0 || !gesture.is("idle") || !tool.is("move", "hom", "cell")) return;
  const t = e.target.closest("[data-k]");
  const dg = state.diagrams[d];
  // Only in a picture that draws the text in the editor: an operation is
  // written into the ranges Lean reported for the buffer it last checked.
  if (!t || !dg || cardState(dg) !== "fresh" || whyNotDraw()) return;
  const k = Number(t.dataset.k), it = dg.items[k];
  const mode = tool.is("move") ? (it?.at ? "move" : null) : it?.kind === (tool.is("hom") ? "obj" : "hom") ? "link" : null;
  if (!mode || !gesture.send("DOWN")) return;
  const svg = $("svg", card);
  held = { mode, d, k, it, card, x: e.clientX, y: e.clientY, id: e.pointerId, far: 0, els: [...card.querySelectorAll(`[data-k="${k}"]`)], px: scaleOf(svg), unit: dg.unit, target: null };
}

function pointerMove(e, pic) {
  const g = held;
  if (!g || e.pointerId !== g.id) return;
  const dx = e.clientX - g.x, dy = e.clientY - g.y;
  g.far = Math.max(g.far, Math.hypot(dx, dy));
  if (gesture.is("armed")) {
    if (g.far < 4) return;
    gesture.send(g.mode === "move" ? "MOVE" : "LINK");
    pic.setPointerCapture(e.pointerId);
    pic.classList.add(g.mode === "move" ? "dragging" : "linking");
    if (g.mode === "link") {
      const svg = $("svg", g.card), vb = svg.viewBox.baseVal, box = svg.getBoundingClientRect(), c = centreOf(g.card, g.k) ?? { x: g.x, y: g.y };
      g.at = (x, y) => [(x - box.left) / g.px + vb.x, (y - box.top) / g.px + vb.y];
      g.line = document.createElementNS(NS, "line");
      g.line.setAttribute("class", "rubber");
      const [x1, y1] = g.at(c.x, c.y);
      g.line.setAttribute("x1", x1); g.line.setAttribute("y1", y1);
      svg.append(g.line);
    }
  }
  if (gesture.is("moving")) for (const x of g.els) x.style.transform = `translate(${dx / g.px}px, ${dy / g.px}px)`;
  if (gesture.is("linking")) {
    const [x2, y2] = g.at(e.clientX, e.clientY);
    g.line.setAttribute("x2", x2); g.line.setAttribute("y2", y2);
    const k = itemUnder(g.card, g.d, e.clientX, e.clientY, g.it.kind);
    if (k !== g.target) {
      g.card.querySelectorAll(".target").forEach((x) => x.classList.remove("target"));
      g.target = k;
      if (k != null) g.card.querySelectorAll(`[data-k="${k}"]`).forEach((x) => x.classList.add("target"));
    }
  }
}

function pointerUp(e, pic) {
  const g = held;
  if (!g || e.pointerId !== g.id) return;
  const was = gesture.state;
  gesture.send(e.type === "pointercancel" ? "CANCEL" : "UP");
  held = null;
  pic.classList.remove("dragging", "linking");
  g.line?.remove();
  g.card.querySelectorAll(".target").forEach((x) => x.classList.remove("target"));
  if (was === "armed") return; // a click: the click handler selects
  suppressClick = true;
  const back = () => { for (const x of g.els) x.style.transform = ""; };
  if (e.type === "pointercancel") return back();
  if (was === "moving") {
    const snap = (v) => Number((Math.round(v * 20) / 20).toFixed(2)) + 0;
    const row = snap(g.it.row + (e.clientY - g.y) / g.px / g.unit.y);
    const col = snap(g.it.col + (e.clientX - g.x) / g.px / g.unit.x);
    // The item stays where it was dropped until the new picture arrives. If nothing is to change, it goes back.
    if ((row === g.it.row && col === g.it.col) || !draw(g.d, { op: "set", k: g.k, patch: { row, col } })) back();
  } else if (was === "linking") {
    const to = g.target;
    if (to == null) return;
    const dg = state.diagrams[g.d];
    if (g.it.kind === "obj") {
      // Back on the object it left is a loop, when the pointer really went somewhere.
      if (to === g.k && g.far < 40) return;
      draw(g.d, { op: "add", item: { kind: "hom", src: g.it.id, tgt: dg.items[to].id } });
    } else if (to !== g.k) draw(g.d, { op: "add", item: { kind: "cell", src: g.k, tgt: to } });
  }
}

function renderDiagrams() {
  const host = $("#diagrams");
  const old = new Map([...host.querySelectorAll(".card")].map((c) => [Number(c.dataset.d), c]));
  if (!state.diagrams.length) {
    host.replaceChildren(el("div", "empty", link.is("ready") ? "No diagram in this buffer yet. Press “New diagram” and draw one, or write one with the `diagram` command." : "Waiting for Lean."));
    return;
  }
  const cards = state.diagrams.map((dg, d) => {
    let card = old.get(d);
    if (!card) {
      card = el("div", "card");
      card.dataset.d = d;
      const h = el("h2");
      const t = el("span", "t");
      t.title = "Click to show this diagram in the code. Double-click to change its title.";
      t.onclick = () => editor.goto(state.diagrams[d].range.line, 0);
      t.ondblclick = () => {
        const input = el("input", "retitle");
        input.value = state.diagrams[d].title;
        input.maxLength = 120;
        input.setAttribute("aria-label", "Diagram title");
        let over = false;
        const end = (keep) => {
          if (over) return;
          over = true;
          const title = input.value.trim();
          input.replaceWith(t);
          if (keep && title && title !== state.diagrams[d].title) draw(d, { op: "title", title });
        };
        input.onkeydown = (e) => { if (e.key === "Enter") end(true); if (e.key === "Escape") end(false); };
        input.onblur = () => end(true);
        t.replaceWith(input);
        input.focus();
        input.select();
      };
      const st = el("span", "st");
      const ask = el("button", "ask", "Ask the agent");
      ask.type = "button";
      ask.onclick = () => resolve(d);
      const b = el("button", null, "TikZ");
      b.onclick = () => { state.showTikz.has(d) ? state.showTikz.delete(d) : state.showTikz.add(d); renderDiagrams(); };
      h.append(t, st, ask, b);
      const pic = el("div", "pic");
      pic.addEventListener("click", (e) => {
        if (suppressClick) return void (suppressClick = false);
        const t = e.target.closest("[data-k]");
        const dg = state.diagrams[d];
        // On an empty place, the object and ⟳ tools put one there.
        if (!t && tool.is("obj", "comm") && dg) {
          if (cardState(dg) !== "fresh") return drawNote("This picture is being drawn again. Try in a moment.");
          const at = gridAt(card, dg, e.clientX, e.clientY, tool.is("obj") ? 0.25 : 0.05);
          return void draw(d, { op: "add", item: { kind: tool.state, ...at } });
        }
        select(t ? { d, k: Number(t.dataset.k) } : null);
      });
      pic.addEventListener("mouseover", (e) => {
        if (!gesture.is("idle")) return;
        const t = e.target.closest("[data-k]");
        const p = t ? { d, k: Number(t.dataset.k) } : null;
        if (same(p, state.hov) || (!p && !state.hov)) return;
        state.hov = p;
        decorateEditor();
        decorateDiagrams();
      });
      pic.addEventListener("mouseleave", () => { state.hov = null; decorateEditor(); decorateDiagrams(); });
      pic.addEventListener("pointerdown", (e) => pointerDown(e, d, card));
      pic.addEventListener("pointermove", (e) => pointerMove(e, pic));
      pic.addEventListener("pointerup", (e) => pointerUp(e, pic));
      pic.addEventListener("pointercancel", (e) => pointerUp(e, pic));
      card.append(h, pic);
    }
    if ($(".t", card)) $(".t", card).textContent = dg.title;
    // The state of the diagram as a whole, and the way to hand it to the agent while it is not checked.
    const whole = diagramState(dg.items);
    const st = $(".st", card);
    st.className = "st d-" + whole;
    st.textContent = whole === "checked" ? "checked" : whole === "empty" ? "empty" : `${whole} · ${tallyText(dg.items.filter((it) => stateOf(it) !== "ok"))}`;
    st.title = { checked: "Every item is bound to a Lean term that fits where it is drawn.", empty: "Nothing drawn yet. Pick the Object tool and click in the card.", sketch: "Some items are not bound to Lean terms yet, or what they say is not proved: an arrow whose composition Lean could not prove the category laws for, a ⟳ whose proof is not an equation between the arrows drawn. Select the item to see which. Nothing contradicts anything.", clash: "At least one item does not fit where it is drawn, or does not elaborate." }[whole];
    const ask = $(".ask", card);
    ask.hidden = whole !== "sketch" && whole !== "clash";
    ask.disabled = !agent.canAsk();
    ask.title = agent.why() || "Hand this diagram to the agent: it keeps the drawing as it is and works on the Lean until the items check";
    const pic = $(".pic", card);
    if (dg.error) {
      pic.replaceChildren(el("div", "texerr", "TeX could not draw this:\n" + dg.error));
      card.dataset.key = "";
    } else if (dg.svg && card.dataset.key !== dg.svgKey) {
      pic.innerHTML = dg.svg;
      card.dataset.key = dg.svgKey;
      host.contains(card) ? wire(card, dg) : queueMicrotask(() => wire(card, dg));
    }
    card.classList.toggle("stale", cardState(dg) === "stale");
    $("pre.tikz", card)?.remove();
    if (state.showTikz.has(d)) card.append(el("pre", "tikz", dg.tikz));
    return card;
  });
  host.replaceChildren(...cards);
  queueMicrotask(decorateDiagrams);
}

// The tools, and the keys that go with drawing.
for (const [name, t] of Object.entries(TOOLS)) {
  const b = el("button", null, t.label);
  b.type = "button";
  b.dataset.tool = name;
  b.title = t.hint;
  b.onclick = () => tool.send(name);
  $("#tools .set").append(b);
}
$("#new-diagram").onclick = () => draw(0, { op: "new" });
document.addEventListener("keydown", (e) => {
  if (e.target.closest?.("input, textarea, [contenteditable]")) return;
  if (e.key === "Escape" && !tool.is("move")) tool.send("move");
  if ((e.key === "Delete" || e.key === "Backspace") && itemOf(state.sel)) { e.preventDefault(); draw(state.sel.d, { op: "delete", k: state.sel.k }); }
});

function renderMessages() {
  const host = $("#messages");
  const can = agent.canAsk();
  const why = can ? "" : agent.why();
  const fixButton = (label, title, msgs) => {
    const b = el("button", "fix", label);
    b.type = "button";
    b.disabled = !can;
    b.title = why || title;
    b.onclick = (e) => { e.stopPropagation(); agent.ask(fixRequest(msgs), { attach: false }); };
    return b;
  };
  const errors = state.messages.filter((m) => m.severity === "error");
  const kids = [];
  if (errors.length) {
    const bar = el("div", "msgbar");
    bar.append(el("span", "count", `${errors.length} error${errors.length > 1 ? "s" : ""}`), el("span", "grow"), fixButton("Ask the agent to fix", "Send these errors to the agent and ask for the smallest fix", errors));
    kids.push(bar);
  }
  for (const m of state.messages) {
    const row = el("div", "msg " + m.severity);
    row.append(el("span", "at", m.line != null ? `line ${m.line + 1}` : ""), el("span", null, m.text));
    if (m.severity === "error" || m.severity === "warning") row.append(fixButton("fix", "Ask the agent to fix this one", [m]));
    else row.append(el("span"));
    if (m.line != null) row.onclick = () => editor.goto(m.line, m.ch ?? 0);
    kids.push(row);
  }
  host.replaceChildren(...kids);
}

// The request behind the fix buttons: each message with its line of code, as
// Lean saw it, so the agent does not have to guess which line is meant.
function fixRequest(msgs) {
  const lines = (state.checked ?? editor.value).split("\n");
  const one = msgs.length === 1;
  const body = msgs
    .map((m) => {
      const at = m.line != null ? `line ${m.line + 1}` : "no line";
      const src = m.line != null && lines[m.line] != null ? `\n    ${m.line + 1} | ${lines[m.line]}` : "";
      return `${at} (${m.severity}): ${m.text.trim()}${src}`;
    })
    .join("\n\n");
  return (
    (one ? "Lean reports this problem in the buffer." : "Lean reports these problems in the buffer.") +
    " Fix " + (one ? "it" : "them") + " with the smallest change that keeps the intent of the code and of the diagrams." +
    " Do not weaken a statement or delete a proof to make the error go away: if a proof is out of reach, leave `sorry` there and tell me what is missing." +
    " Check the buffer again until Lean accepts it, then say in a sentence or two what was wrong.\n\n" + body
  );
}

function status(text, cls = "") {
  const s = $("#status");
  s.textContent = text;
  s.className = "pill " + cls;
}

// The pill in the header: where the link and the sync are, in words.
function paintStatus() {
  if (link.is("offline")) return status("server is gone, retrying", "bad");
  if (link.is("starting")) return leanError ? status("Lean did not start: " + leanError.split("\n")[0], "bad") : status(leanNote ?? "Lean is starting", "busy");
  if (sync.is("stopped")) return status("Lean stopped", "bad");
  if (sync.is("checking")) return status(progress == null ? "checking" : `checking · line ${progress + 1}`, "busy");
  if (sync.is("dirty")) return; // for the moment of a typing pause: what it says is still the last thing known
  const errors = state.messages.filter((x) => x.severity === "error").length;
  // No errors is not the same as checked: a sketch has items Lean could not check yet.
  const open = state.diagrams.flatMap((dg) => dg.items).filter((it) => ["hole", "open", "loose"].includes(stateOf(it)));
  const ms = state.ms ?? 0;
  if (errors) return status(`${errors} error${errors > 1 ? "s" : ""}`, "bad");
  status(`checked in ${ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s"}${open.length ? ` · ${tallyText(open)}` : ""}`, open.length ? "busy" : "good");
}

// ---------- hover, goal, completion: the language server's, passed through ----------

// Markdown as the language server and the agent write it: fenced code, rules,
// paragraphs, lists, headings, inline code, bold. Light on purpose. Whatever
// it does not know shows as the text it is. An unclosed fence, as in a reply
// still streaming in, is code to the end.
// Where the agent names a place in the buffer, a link to it: "line 12",
// "lines 12-20" (or "12–20", "12 to 20"), "line 12:4", and "at 12:4" as the
// tools' summaries put it. Lines are 1-based there, as in the gutter. Takes
// and returns HTML that is already escaped and has no tags in it.
const LINE_REF = /\b(lines?)\s+(\d+)(?::(\d+))?(?:\s*(?:-|–|—|to|through)\s*(\d+))?|\bat (\d+):(\d+)\b/gi;
function lineLinks(html) {
  return html.replace(LINE_REF, (all, word, a, ch, b, at, atCh) => {
    const from = Number(a ?? at), to = Math.max(from, Number(b ?? from));
    if (!from) return all;
    return `<a class="lref" href="#" data-from="${from}" data-to="${to}" data-ch="${Number(ch ?? atCh ?? 0)}" title="Show ${to > from ? `lines ${from}–${to}` : `line ${from}`} in the code">${all}</a>`;
  });
}

// Math in prose: as in a comment (MATH), and as \(inline\) and \[display\] too, which agents also write.
const PROSE_MATH = /\$\$(.+?)\$\$|\\\[(.+?)\\\]|\\\((.+?)\\\)|\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$/g;
// A display formula written over several lines.
const TALL_MATH = /\$\$([^$]+?)\$\$|\\\[([\s\S]+?)\\\]/g;

// Code spans are set aside first, so bold can wrap one (**`name`**) and a `**` inside one stays as it is.
// Then the math, which KaTeX typesets. A formula it cannot read stays as it was written.
// With `links`, the places in the buffer it names become links (lineLinks), outside code spans and math.
const inline = (s, links = false) => {
  const code = [], math = [];
  const text = s
    .replace(/`([^`\n]+)`/g, (_, c) => `\u0001${code.push(c) - 1}\u0001`)
    .replace(PROSE_MATH, (all, dd, db, ip, id) => {
      const display = dd != null || db != null;
      const tex = (dd ?? db ?? ip ?? id).replace(/\u0001(\d+)\u0001/g, (_, n) => "`" + code[n] + "`").trim();
      const out = tex ? texHtml(tex, display) : null;
      return out == null ? all : `\u0002${math.push(`<span class="tex${display ? " display" : ""}">${out}</span>`) - 1}\u0002`;
    });
  const html = esc(text).replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  return (links ? html.split(/(<\/?strong>)/).map((part) => (part.startsWith("<") ? part : lineLinks(part))).join("") : html)
    .replace(/\u0001(\d+)\u0001/g, (_, n) => `<code>${esc(code[n])}</code>`)
    .replace(/\u0002(\d+)\u0002/g, (_, n) => math[n]);
};

function block(p, links = false) {
  const inl = (s) => inline(s, links);
  let out = "", para = [], list = null;
  const endPara = () => { if (para.length) out += `<p>${para.map(inl).join("\n")}</p>`; para = []; };
  const endList = () => { if (list) out += `<${list.tag}>${list.items.map((it) => `<li>${it.map(inl).join("\n")}</li>`).join("")}</${list.tag}>`; list = null; };
  for (const line of p.split("\n")) {
    const h = line.match(/^#{1,6}\s+(.*)$/);
    const li = line.match(/^\s*(?:([-*•])|\d+[.)])\s+(.*)$/);
    if (h) { endPara(); endList(); out += `<h4>${inl(h[1])}</h4>`; }
    else if (li) {
      endPara();
      const tag = li[1] ? "ul" : "ol";
      if (list?.tag !== tag) { endList(); list = { tag, items: [] }; }
      list.items.push([li[2]]);
    } else if (list && /^\s+\S/.test(line)) list.items.at(-1).push(line.trim());
    else { endList(); para.push(line); }
  }
  endPara();
  endList();
  return out;
}

function markdown(src, { links = false } = {}) {
  return src
    .split("```")
    .map((part, i) => {
      if (i % 2) return `<pre>${esc(part.replace(/^[a-z0-9]*\n/, "").replace(/\n$/, ""))}</pre>`;
      // A display formula becomes one line in a paragraph of its own, which `inline` reads.
      return part
        .replace(TALL_MATH, (all, a, b) => (/\n\s*\n/.test(all) ? all : "\n\n$$" + (a ?? b).replace(/\s*\n\s*/g, " ").trim() + "$$\n\n"))
        .split(/\n\*\*\*\n|\n\s*\n/)
        .map((p) => p.replace(/^\*\*\*\n?/, "").trim())
        .filter(Boolean)
        .map((p) => block(p, links))
        .join("");
    })
    .join("");
}

const tip = (() => {
  const box = el("div", "tip");
  box.hidden = true;
  document.body.append(box);
  let timer, id = 0, at = null;
  const hide = () => { clearTimeout(timer); id++; box.hidden = true; at = null; };
  editor.box.addEventListener("mousemove", (e) => {
    if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) < 12) return;
    hide();
    if (e.buttons || !link.is("ready")) return;
    const { clientX: x, clientY: y } = e;
    timer = setTimeout(() => {
      const o = editor.offsetAt(x, y);
      if (o == null) return;
      at = { x, y };
      send({ type: "hover", id: ++id, ...editor.position(o) });
    }, 300);
  });
  for (const ev of ["mouseleave", "scroll", "keydown", "mousedown"]) editor.box.addEventListener(ev, hide, true);
  return {
    show(m) {
      if (m.id !== id || !m.hover || !at) return;
      box.innerHTML = markdown(m.hover.text);
      box.hidden = false;
      const w = box.offsetWidth, h = box.offsetHeight;
      box.style.left = Math.max(8, Math.min(at.x + 10, innerWidth - w - 8)) + "px";
      box.style.top = (at.y + 18 + h > innerHeight ? Math.max(8, at.y - h - 10) : at.y + 18) + "px";
    },
  };
})();

const goal = (() => {
  const box = $("#goal");
  let timer, id = 0;
  return {
    ask() {
      clearTimeout(timer);
      timer = setTimeout(() => link.is("ready") && send({ type: "goal", id: ++id, ...editor.cursor() }), 120);
    },
    show(m) {
      if (m.id !== id) return;
      // Lean answers with no goals both after a finished proof and outside any proof, so that case shows nothing.
      box.hidden = !m.goals?.length;
      if (box.hidden) return;
      box.replaceChildren(el("div", "label", m.goals.length > 1 ? `${m.goals.length} goals at the cursor` : "Goal at the cursor"), ...m.goals.map((g) => el("pre", null, g)));
    },
  };
})();

const complete = (() => {
  const box = el("div", "complete");
  box.hidden = true;
  document.body.append(box);
  let timer, id = 0, items = [], index = 0, from = 0, quiet = false;
  const close = () => { clearTimeout(timer); id++; box.hidden = true; items = []; };
  const paint = () => {
    box.replaceChildren(
      ...items.map((it, i) => {
        const row = el("div", i === index ? "on" : "", it.label);
        if (it.detail) row.append(el("span", "detail", it.detail));
        row.onmousedown = (e) => { e.preventDefault(); index = i; accept(); };
        return row;
      }),
    );
    box.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  };
  const accept = () => {
    const it = items[index];
    if (!it) return;
    quiet = true;
    editor.replace(from, editor.caret(), it.label);
    quiet = false;
    close();
  };
  // What is being typed: the identifier that ends at the caret, and the part of it after its last dot.
  const typed = () => {
    const o = editor.caret(), v = editor.value;
    const m = v.slice(Math.max(0, o - 120), o).match(/[A-Za-z_][A-Za-z0-9_.'!?]*$/);
    const word = m ? m[0] : "";
    const prefix = word.slice(word.lastIndexOf(".") + 1);
    return { o, word, prefix };
  };
  const ask = (force) => {
    clearTimeout(timer);
    const { o, word, prefix } = typed();
    if (!force && prefix.length < 2 && !(word.endsWith(".") && word.length > 1)) return close();
    timer = setTimeout(() => {
      if (!link.is("ready")) return;
      check(); // Lean must have this text before it can complete in it
      from = o - prefix.length;
      send({ type: "complete", id: ++id, ...editor.position(o), prefix });
    }, force ? 0 : 180);
  };
  editor.ta.addEventListener("input", (e) => {
    if (quiet) return;
    if (editor.raw) return close();
    if (e.inputType === "insertText" || e.inputType === "deleteContentBackward") ask(false);
    else close();
  });
  editor.ta.addEventListener("blur", close);
  editor.ta.addEventListener("mousedown", close);
  editor.keyHook = (e) => {
    if (e.key === " " && e.ctrlKey) { e.preventDefault(); ask(true); return true; }
    if (box.hidden) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      index = (index + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      paint();
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); accept(); return true; }
    if (e.key === "Escape") { e.preventDefault(); close(); return true; }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") close();
    return false;
  };
  return {
    show(m) {
      if (m.id !== id) return;
      const { o, prefix } = typed();
      items = m.items.filter((it) => it.label !== prefix);
      if (!items.length || o - prefix.length !== from) return close();
      index = 0;
      paint();
      const r = editor.rectAt(from);
      if (!r) return close();
      box.hidden = false;
      box.style.left = Math.min(r.left, innerWidth - box.offsetWidth - 8) + "px";
      box.style.top = (r.bottom + 4 + box.offsetHeight > innerHeight ? r.top - box.offsetHeight - 4 : r.bottom + 4) + "px";
    },
  };
})();

// ---------- storage ----------

// Local storage can be missing or full (private windows, blocked site data). Nothing here is worth an exception.
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

// ---------- notes: the idea, in whatever notation it came in ----------

const notes = (() => {
  const ta = $("#notes");
  let timer;
  const push = () => loaded && send({ type: "notes", text: ta.value, project: proj.id() });
  ta.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(push, 400);
  });
  return {
    ta,
    push() { clearTimeout(timer); push(); },
    set(v) { ta.value = v; this.push(); },
    // What the server has already: shown, not sent back.
    show(v) { clearTimeout(timer); ta.value = v; },
  };
})();

// ---------- the agent ----------

// The canned requests behind the quick actions. They are prompts: they say
// what to do, what not to do, and what to report, because the agent reads
// them with nothing else from the user. Learn is not here: its request is a
// template the server fills in (agent/learn.md).
const QUICK = {
  formalize:
    "Formalize what is in the notes. State it in Lean 4 with Mathlib, in the buffer, and state it faithfully: the same quantifiers, the same domains, nothing stronger and nothing weaker than what is written. " +
    "Where the notes are ambiguous (does a variable range over ℕ or ℤ? is F a sequence Mathlib already has?) choose the reading the notes most likely mean, and say which you chose. " +
    "Use Mathlib's definitions where they exist. Define anything else as a `def` with a docstring. Keep what is already in the buffer unless it conflicts. " +
    "Prove the statement if you can. If you cannot, leave `sorry` in the proof and say what is missing. Check the buffer until Lean accepts it. " +
    "Then tell me in two or three sentences what the Lean statement says.",
  explore:
    "Look for categorical structure in the notes. Treat the expression as the shadow of something more structured, and try readings: a universal property (a limit, a colimit, an adjunction, a representable functor), a naturality square, a factorisation through an intermediate object, a functor applied to a simpler identity, a symmetry or group action, an instance of a known relation. " +
    "For each reading that fits, say in one or two sentences what the objects and arrows are and how well it fits. Be blunt about readings that only fit superficially. " +
    "Then take the most promising one, define its objects and arrows in Lean in the buffer, and draw it with the `diagram` command, so that every object and arrow is a Lean term that typechecks and every `comm` cell is a proof. " +
    "A small diagram that explains why the identity holds beats a big one that restates it. Check until Lean accepts the buffer and the diagram renders.",
  draw:
    "Draw or redraw diagrams for what the Lean in the buffer says now. Use the `diagram` command: objects for the types, arrows for the functions, maps and morphisms that are actually defined, and a `comm` cell for each proved equation that says a square or a triangle commutes. " +
    "Bind every item to a real Lean term, never a placeholder. Lay the objects out so arrows cross as little as possible, and put each diagram next to the declarations it pictures. " +
    "Keep diagrams that are still right, fix the ones that are wrong or stale, and do not change the mathematics. Check until Lean accepts the buffer and every diagram renders.",
};

const agent = (() => {
  const log = $("#log"), prompt = $("#prompt"), sendB = $("#send"), stopB = $("#stop"), chip = $("#attach");
  let info = null; // the `agent` of the last hello: { backend, label, model?, hint? }
  let busy = false, connected = false;
  let pending = false; // a message is sent and the server has not answered yet: the dot blinks from the keystroke, not from the echo
  let cur = null; // the assistant text being streamed: { node, raw }
  const tools = new Map(); // tool call id → its row

  // ---- the conversation, rebuilt from events ----

  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 48;
  const add = (node) => {
    const stick = nearBottom();
    log.append(node);
    if (stick) log.scrollTop = log.scrollHeight;
  };
  let painting = false;
  const paintSoon = () => {
    if (painting) return;
    painting = true;
    requestAnimationFrame(() => {
      painting = false;
      if (!cur) return;
      const stick = nearBottom();
      cur.node.innerHTML = markdown(cur.raw, { links: true });
      if (stick) log.scrollTop = log.scrollHeight;
    });
  };
  // The streamed text is complete: what comes next starts a new block.
  const settle = () => {
    if (!cur) return;
    cur.node.innerHTML = markdown(cur.raw, { links: true });
    cur.node.classList.remove("live");
    cur = null;
  };

  function apply(ev) {
    switch (ev.kind) {
      case "user": {
        settle();
        const d = el("div", "turn user");
        d.innerHTML = lineLinks(esc(ev.text));
        if (ev.selection?.text) d.append(el("span", "sel", `${ev.selection.from === "lean" ? "Lean" : "notes"}: ${ev.selection.text}`));
        add(d);
        break;
      }
      case "start":
        settle();
        pending = false;
        setBusy(true);
        break;
      case "text":
        if (!cur) { cur = { node: el("div", "turn assistant live"), raw: "" }; add(cur.node); }
        cur.raw += ev.text;
        paintSoon();
        break;
      case "tool": {
        settle();
        const row = el("div", "tool pending");
        const sum = el("span", "sum");
        sum.innerHTML = lineLinks(esc(ev.summary ?? ""));
        row.append(el("span", "dot"), el("span", "name", ev.name), sum, el("span", "res"));
        row.title = `${ev.name} ${ev.summary ?? ""}`.trim();
        tools.set(ev.id, row);
        add(row);
        break;
      }
      case "tool-result": {
        const row = tools.get(ev.id);
        if (!row) break;
        row.className = "tool " + (ev.ok ? "ok" : "failed");
        $(".res", row).innerHTML = lineLinks(esc(ev.summary ?? ""));
        if (ev.summary) row.title += "\n→ " + ev.summary;
        break;
      }
      case "error":
        settle();
        add(el("div", "turn error", ev.text));
        // The server refused the message: no turn is coming.
        if (pending) { pending = false; refresh(); }
        break;
      case "done":
        settle();
        pending = false;
        // A call that never answered was cut off by a stop or a failure.
        for (const row of tools.values()) if (row.classList.contains("pending")) row.className = "tool stopped";
        setBusy(false);
        break;
      case "reset":
        cur = null;
        tools.clear();
        log.replaceChildren();
        break;
    }
  }

  function setBusy(b) {
    busy = b;
    $("#agent-pill").hidden = !b;
    refresh();
    renderMessages(); // the fix buttons
    paintTools(); // nobody draws while the agent writes
    if (state.diagrams.length) renderDiagrams(); // the "Ask the agent" buttons
    inspect();
  }

  // ---- what can be sent, and the buttons that say so ----

  const live = () => connected && info && info.backend !== "none";
  const canAsk = () => live() && !busy && !pending;
  const why = () => (!connected ? "Not connected to the server" : !info ? "Waiting for the server" : info.backend === "none" ? "No agent is configured" : busy || pending ? "The agent is working" : "");

  function refresh() {
    $("#working").hidden = !(busy || pending);
    const none = info?.backend === "none";
    $("#composer").hidden = none;
    $("#nobackend").hidden = !none;
    log.classList.toggle("none", none);
    if (none) {
      const b = el("button", "primary", "Connect your agent…");
      b.type = "button";
      b.onclick = () => connectAgent.open();
      $("#nobackend").replaceChildren(el("p", null, info.hint || "No agent is connected."), b);
    }
    $("#connect-btn").hidden = !connected;
    $("#connect-btn").textContent = none ? "Connect…" : "Change…";
    $("#backend").textContent = !connected ? "disconnected" : !info ? "connecting" : none ? "no agent" : info.label + (info.model ? ` · ${info.model}` : "");
    $("#backend").title = $("#backend").textContent;
    stopB.hidden = !busy;
    sendB.disabled = !canAsk();
    sendB.title = why();
    for (const b of document.querySelectorAll("[data-quick]")) { b.disabled = !canAsk(); b.title = why() || b.dataset.title; }
    $("#new-chat").disabled = !live();
  }

  // ---- the selection that goes along with a message ----

  // Whichever of the notes and the Lean editor the user last selected in. A
  // textarea keeps its selection when it loses focus, so it is still there
  // when the user clicks into the composer.
  const sources = { notes: notes.ta, lean: editor.ta };
  let lastSource = null;
  for (const [k, t] of Object.entries(sources)) for (const type of ["mouseup", "keyup"]) t.addEventListener(type, () => { lastSource = k; showChip(); });
  const attachment = () => {
    const t = sources[lastSource];
    if (!t) return null;
    // The editor's selection is the buffer's text, with what the folds in it hide.
    const text = t === editor.ta ? editor.selected() : t.value.slice(t.selectionStart, t.selectionEnd);
    return text.trim() ? { from: lastSource, text } : null;
  };
  function showChip() {
    const a = attachment();
    chip.hidden = !a;
    if (!a) return;
    const lines = a.text.trim().split("\n").length;
    const what = lines > 1 ? `${lines} lines` : `“${firstLine(a.text, 40)}”`;
    $(".what", chip).textContent = `Attached: ${what} from ${a.from === "lean" ? "Lean" : "the notes"}`;
    chip.title = a.text;
  }
  // Dropping the attachment is dropping the selection: what is attached is always what is selected.
  const drop = () => {
    const t = sources[lastSource];
    if (t) t.setSelectionRange(t.selectionEnd, t.selectionEnd);
    showChip();
  };
  $(".x", chip).onclick = drop;
  prompt.addEventListener("focus", showChip);

  // ---- the places in the buffer the conversation names (lineLinks) ----

  // A link's lines, 0-based and inside the buffer as it is now. The agent may
  // have spoken about a longer buffer than the one there is.
  const refOf = (a) => {
    const n = editor.lines();
    const from = Math.min(Math.max(1, Number(a.dataset.from)), n) - 1;
    return { from, to: Math.min(Math.max(from + 1, Number(a.dataset.to)), n) - 1, ch: Number(a.dataset.ch) || 0 };
  };
  const linkAt = (node) => node?.closest?.("a.lref") ?? null;
  // Hovering lights the lines up and brings them into view; a click puts the caret there and flashes them.
  log.addEventListener("mouseover", (e) => {
    const a = linkAt(e.target);
    if (!a || a === linkAt(e.relatedTarget)) return;
    const r = refOf(a);
    editor.peek(r.from, r.to);
    editor.reveal(r.from);
  });
  log.addEventListener("mouseout", (e) => {
    const a = linkAt(e.target);
    if (a && a !== linkAt(e.relatedTarget)) editor.peek(null);
  });
  log.addEventListener("click", (e) => {
    const a = linkAt(e.target);
    if (!a) return;
    e.preventDefault();
    const r = refOf(a);
    editor.peek(null);
    editor.goto(r.from, r.ch);
    editor.flash(r.from, r.to);
  });

  // ---- sending ----

  // Not shown until the server echoes it as a `user` event, so a reload and this page tell the same story.
  function post(m, attach) {
    if (!canAsk()) return false;
    const selection = attach ? attachment() : null;
    send({ ...m, ...(selection && { selection }) });
    if (selection) drop();
    pending = true;
    refresh();
    return true;
  }
  const ask = (text, { attach = true } = {}) => !!text.trim() && post({ type: "agent", text }, attach);
  // A lesson on the selection, or the notes: the server writes the request (agent/learn.md).
  const learn = ({ attach = true } = {}) => post({ type: "learn" }, attach);
  const submit = () => { if (ask(prompt.value)) { prompt.value = ""; grow(); } };
  const grow = () => { prompt.style.height = "auto"; prompt.style.height = prompt.scrollHeight + 2 + "px"; };
  prompt.addEventListener("input", grow);
  prompt.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  sendB.onclick = submit;
  stopB.onclick = () => send({ type: "agent-stop" });
  $("#new-chat").onclick = () => send({ type: "agent-reset" });
  $("#connect-btn").onclick = () => connectAgent.open();
  $("#backend").onclick = () => connectAgent.open();
  for (const b of document.querySelectorAll("[data-quick]")) {
    b.dataset.title = b.title;
    b.onclick = () => (b.dataset.quick === "learn" ? learn() : ask(QUICK[b.dataset.quick]));
  }
  refresh();

  return {
    canAsk,
    why,
    ask,
    learn,
    event: apply,
    // The server's whole log replaces whatever is on screen: after a reload, or a reconnect, they are the same conversation.
    hello(m) {
      info = m.agent ?? { backend: "none" };
      this.restore(m.log, m.busy);
    },
    // A whole log in place of the one on screen: the server's on connecting, a commit's on a restore.
    restore(events, working = false) {
      cur = null;
      tools.clear();
      log.replaceChildren();
      busy = pending = false;
      for (const ev of events ?? []) apply(ev);
      if (!working) settle();
      setBusy(!!working);
      log.scrollTop = log.scrollHeight;
    },
    busy: () => busy,
    // Another backend was connected (from this page or another): the conversation stays, the label and buttons change.
    setInfo(i) {
      info = i;
      refresh();
      renderMessages();
      if (state.diagrams.length) renderDiagrams();
      inspect();
    },
    info: () => info,
    connected(c) {
      connected = c;
      if (!c) { info = null; busy = pending = false; $("#agent-pill").hidden = true; }
      refresh();
      renderMessages();
      if (state.diagrams.length) renderDiagrams();
    },
  };
})();

// The buffer was written somewhere else (by the agent, or by a drawing in the
// diagram pane): in as an edit the user can undo, the changed lines lit up,
// and checked at once rather than after the typing pause.
function applyBuffer(code, { flash = true } = {}) {
  const changed = editor.swap(code);
  if (!changed) return;
  if (flash) editor.flash(changed.from, changed.to);
  editor.reveal(changed.from);
  check();
}

// ---------- history ----------
//
// The server commits the pad as a whole: the notes, the Lean, the conversation
// and the diagrams of one moment (history.ts). The page draws the commits as
// the tree they are, a lane per branch, and asks for one back. Going back and
// then changing something starts a new branch, and every branch stays here to
// come back to.

const ago = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

// A line at the bottom of the window, for a few seconds.
const toast = (() => {
  const box = el("div", "toast");
  box.setAttribute("role", "status");
  box.hidden = true;
  document.body.append(box);
  let timer;
  return (text, ms = 5000) => {
    box.textContent = text;
    box.hidden = !text;
    clearTimeout(timer);
    if (text) timer = setTimeout(() => { box.hidden = true; }, ms);
  };
})();

// The header's panels (projects, history): one open at a time, closed by a click elsewhere or Escape.
function panel(btn, box, onOpen) {
  const show = (open) => {
    box.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
    if (open) {
      for (const other of document.querySelectorAll("aside.panel")) if (other !== box && !other.hidden) other.hidden = true;
      onOpen?.();
    }
  };
  btn.addEventListener("click", () => show(box.hidden));
  document.addEventListener("pointerdown", (e) => { if (!box.hidden && !box.contains(e.target) && !btn.contains(e.target)) show(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !box.hidden) show(false); });
  return show;
}

const hist = (() => {
  const btn = $("#history-btn"), box = $("#history"), bar = $("#branches"), list = $("#commits"), form = $("#commit-form"), msg = $("#commit-msg"), noteEl = $("#history-note");
  let head = null, branch = null, branches = [], commits = [], noteTimer;
  // The picture: one row per commit, one lane per branch, in CSS pixels.
  const ROW = 44, LANE = 16, X0 = 16, R = 4.5;
  const COLORS = ["--accent", "--cur", "--good", "--kw", "--warn", "--str", "--num"];
  const NS = "http://www.w3.org/2000/svg";
  const svg = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

  // What is typed but not sent yet goes first, so the server commits what is on screen.
  const flush = () => { notes.push(); check(); };
  const checkout = (id) => {
    if (agent.busy()) return say("The agent is working. Stop it first, or wait.");
    flush();
    send({ type: "checkout", id });
  };

  // The branches, each a button that goes to its tip. The one the pad is on can be renamed.
  function renderBranches(color) {
    const chips = branches.map((b) => {
      const chip = el("span", "branch" + (b.name === branch ? " on" : ""));
      chip.style.setProperty("--c", color(b.name));
      const go = el("button", "go", b.name);
      go.type = "button";
      go.title = b.name === branch ? `The pad is on ${b.name}: new commits go here.` : `Go to the tip of ${b.name}: its notes, Lean, conversation and diagrams.`;
      go.onclick = () => checkout(b.tip);
      chip.append(el("span", "dot"), go);
      if (b.name === branch) {
        const edit = el("button", "edit", "✎");
        edit.type = "button";
        edit.title = "Rename this branch";
        edit.onclick = () => {
          const input = el("input");
          input.value = b.name;
          input.maxLength = 40;
          input.setAttribute("aria-label", "Branch name");
          let done = false;
          const end = (keep) => {
            if (done) return;
            done = true;
            if (keep && input.value.trim() && input.value.trim() !== b.name) send({ type: "branch-rename", from: b.name, to: input.value });
            else render();
          };
          input.onkeydown = (e) => {
            if (e.key === "Enter") { e.preventDefault(); end(true); }
            if (e.key === "Escape") { e.stopPropagation(); end(false); }
          };
          input.onblur = () => end(true);
          chip.replaceChildren(el("span", "dot"), input);
          input.focus();
          input.select();
        };
        chip.append(edit);
      }
      return chip;
    });
    if (head && !branch) chips.push(el("span", "detached", `at ${head.slice(0, 7)}, on no branch: the next change starts one`));
    bar.replaceChildren(...chips);
    bar.hidden = !chips.length;
  }

  // The commits as git draws them: newest at the top, each branch in a lane of
  // its own, a line from every commit down to its parent. A branch's first
  // commit has its parent in another lane, and the line bends over to it.
  function render() {
    const lane = new Map(branches.map((b, i) => [b.name, i]));
    for (const c of commits) if (!lane.has(c.branch)) lane.set(c.branch, lane.size);
    const color = (name) => `var(${COLORS[(lane.get(name) ?? 0) % COLORS.length]})`;
    renderBranches(color);
    if (!commits.length) return list.replaceChildren(el("p", "hint", "No commits yet. The pad commits itself when the agent finishes a turn, when you draw in a diagram, and when you stop editing for a while."));
    const row = new Map(commits.map((c, i) => [c.id, i]));
    const tips = new Map();
    for (const b of branches) tips.set(b.tip, [...(tips.get(b.tip) ?? []), b.name]);
    const x = (c) => X0 + lane.get(c.branch) * LANE, y = (i) => i * ROW + ROW / 2;
    const width = X0 * 2 + (lane.size - 1) * LANE;
    const g = svg("svg", { class: "graph", width, height: commits.length * ROW, "aria-hidden": "true" });
    const dots = [];
    commits.forEach((c, i) => {
      const j = row.get(c.parent), cx = x(c), cy = y(i);
      if (j != null) {
        const px = x(commits[j]), py = y(j), k = Math.sign(px - cx) * 8;
        g.append(svg("path", { d: px === cx ? `M${cx} ${cy}V${py}` : `M${cx} ${cy}V${py - 8}Q${cx} ${py} ${cx + k} ${py}H${px}`, stroke: color(c.branch) }));
      } else if (c.parent) g.append(svg("path", { d: `M${cx} ${cy}V${cy + ROW / 2}`, stroke: color(c.branch), "stroke-dasharray": "2 3" })); // its parent is older than the list goes
      if (c.id === head) dots.push(svg("circle", { cx, cy, r: R + 3.5, class: "ring", stroke: color(c.branch) }));
      dots.push(svg("circle", { cx, cy, r: R, fill: color(c.branch), stroke: color(c.branch), class: c.kind }));
    });
    g.append(...dots);
    const rows = commits.map((c) => {
      const r = el("button", "commit" + (c.id === head ? " head" : ""));
      r.type = "button";
      r.style.paddingLeft = width + "px";
      const top = el("span", "line");
      for (const name of tips.get(c.id) ?? []) { const t = el("span", "ref", name); t.style.setProperty("--c", color(name)); top.append(t); }
      if (c.id === head) top.append(el("span", "ref here", "HEAD"));
      top.append(el("span", "what", c.message));
      r.append(top, el("span", "meta", `${c.id.slice(0, 7)} · ${ago(c.at)} · ${{ agent: "agent turn", manual: "committed by hand", diagram: "drawn in the diagram" }[c.kind] ?? "edit"}`));
      r.title = `${c.message}\n${new Date(c.at).toLocaleString()} · on ${c.branch}\n${c.id === head ? "The pad is at this commit. Click to put it back exactly." : "Click to go here: the notes, the Lean, the conversation and the diagrams of this commit, and the agent with the context it had then."}`;
      r.onclick = () => checkout(c.id);
      return r;
    });
    list.replaceChildren(g, ...rows);
  }
  function say(text) {
    noteEl.textContent = text;
    noteEl.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { noteEl.hidden = true; }, 4000);
  }
  const show = panel(btn, box, () => {
    render(); // the times have moved on
    $(".commit.head", list)?.scrollIntoView({ block: "nearest" });
  });
  form.onsubmit = (e) => {
    e.preventDefault();
    flush();
    if (ws?.readyState !== 1) return say("Not connected to the server.");
    send({ type: "commit", message: msg.value });
    msg.value = "";
  };

  return {
    set(m) {
      head = m.head; branch = m.branch ?? null; branches = m.branches ?? []; commits = m.commits ?? [];
      btn.textContent = branch ? `History · ${branch}` : head ? `History · ${head.slice(0, 7)}` : "History";
      if (!box.hidden) render();
    },
    say,
    show,
  };
})();

// A commit comes back: all four parts at once. Its diagrams are shown as they
// were stored, and Lean then checks the buffer again like any other edit.
function restore(m) {
  notes.set(m.notes);
  agent.restore(m.log);
  if (m.check) {
    state.messages = m.check.messages;
    state.diagrams = m.check.diagrams.map((dg) => ({ ...dg, svgKey: dg.svg ? dg.key : undefined }));
    state.checked = m.code;
  }
  state.sel = state.hov = null;
  applyBuffer(m.code, { flash: false });
  state.cur = hitsAt(editor.cursor());
  renderMessages();
  renderDiagrams();
  decorateEditor();
  inspect();
}

// ---------- projects ----------
//
// The pad is one project's at a time (projects.ts on the server). The server
// says which, and switching is the server's: it commits and saves the project
// that is open, then sends the other one whole, the way a restore does.

// The pad as the server has it, when the page connects.
function showPad(n, code) {
  notes.show(n);
  loaded = true;
  if (editor.value !== code) {
    state.sel = state.hov = null;
    editor.set(code);
  }
  check();
}

// Another project is open: everything on screen is replaced, and the editor
// starts a new undo history, since undoing into another project's text would
// be a strange way to lose it.
function openedProject(m) {
  notes.show(m.notes);
  agent.restore(m.log);
  state.messages = m.check?.messages ?? [];
  state.diagrams = (m.check?.diagrams ?? []).map((dg) => ({ ...dg, svgKey: dg.svg ? dg.key : undefined }));
  state.checked = m.check ? m.code : null;
  state.sel = state.hov = null;
  state.showTikz.clear();
  focusNext = null;
  editor.set(m.code);
  editor.box.scrollTop = 0;
  state.cur = hitsAt(editor.cursor());
  renderMessages();
  renderDiagrams();
  decorateEditor();
  inspect();
  check();
}

const proj = (() => {
  const btn = $("#project-btn"), box = $("#projects"), list = $("#project-list"), name = $("#project-name"), picker = $("#project-file");
  let current = null, all = [];
  const say = (text) => text && toast(text);
  // What is typed but not sent yet goes first, so the project that is left is saved as it is on screen.
  const ask = (m) => {
    if (agent.busy()) return say("The agent is working. Stop it first, or wait.");
    if (ws?.readyState !== 1) return say("Not connected to the server.");
    notes.push();
    check();
    send(m);
    show(false);
  };

  function render() {
    btn.textContent = current ? current.name : "Project";
    btn.title = current ? `The project open now: ${current.name}. Click for the others, and to start a new one.` : "Projects";
    if (current && document.activeElement !== name) name.value = current.name;
    list.replaceChildren(...all.map((p) => {
      const b = el("button", "project" + (p.id === current?.id ? " on" : ""));
      b.type = "button";
      b.append(el("span", "what", p.name), el("span", "meta", p.id === current?.id ? "open now" : ago(p.updated)));
      b.title = p.id === current?.id ? "This project is open." : `Open ${p.name}. The project open now is saved first.`;
      b.onclick = () => p.id !== current?.id && ask({ type: "project-open", id: p.id });
      return b;
    }));
  }
  const show = panel(btn, box, render);

  $("#project-new").onclick = () => ask({ type: "project-new" });
  $("#project-example").onclick = () => ask({ type: "project-example" });
  $("#project-export").onclick = () => ask({ type: "project-export" });
  // The app picks the file with its own dialog. A browser reads it here.
  $("#project-import").onclick = () => picker.click();
  picker.onchange = async () => {
    const f = picker.files?.[0];
    picker.value = "";
    if (f) ask({ type: "project-import", text: await f.text() });
  };
  const rename = () => {
    const v = name.value.trim();
    if (!current || !v || v === current.name) return void (name.value = current?.name ?? "");
    send({ type: "project-rename", name: v });
  };
  name.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); name.blur(); }
    if (e.key === "Escape") { e.stopPropagation(); name.value = current?.name ?? ""; name.blur(); }
  });
  name.addEventListener("change", rename);

  return {
    id: () => current?.id ?? null,
    show,
    // The File menu's commands, which are the panel's buttons.
    run(type) {
      if (type === "project-import") return picker.click();
      ask({ type });
    },
    set(m) {
      current = m.current;
      all = m.projects ?? [];
      $("#project-example").hidden = !m.example;
      document.title = current ? `${current.name} · catpad` : "catpad";
      render();
    },
    say,
    // A browser saves the exported project as a download.
    download(file, text) {
      const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
      const a = el("a");
      a.href = url;
      a.download = file;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  };
})();

// ---------- connect your agent ----------
//
// What runs the agent, chosen here: Claude Code, Codex, a local model server,
// the Functorial Agent, or none. The server says what this machine has
// (`agent-probe`: installed, signed in, which local servers answer), tests a
// choice (`agent-test`) and connects it (`agent-connect`), and from then on
// the choice is kept. A key typed here goes to the server once and stays
// there: the page is only told whether one is saved.

// Where the Functorial Agent's sign-up page is, until the agent is open.
const FUNCTORIAL_SIGNUP = "https://agent.functorial.inc/";

// Opens a page outside catpad, in a new tab.
function openExternal(url) {
  window.open(url, "_blank", "noopener");
}

const connectAgent = (() => {
  const dlg = $("#connect"), list = $("#connect-options"), detail = $("#connect-detail"), statusEl = $("#connect-status");
  const testB = $("#connect-test"), goB = $("#connect-go");
  const CHOICES = [
    { id: "claude", name: "Claude Code", blurb: "Anthropic's coding agent, run on this machine with your Claude account." },
    { id: "codex", name: "Codex", blurb: "OpenAI's coding agent, run on this machine with your ChatGPT account or OpenAI key." },
    { id: "openai", name: "Local model", blurb: "Any OpenAI-compatible server: Ollama, LM Studio, llama.cpp, vLLM. The model has to support tool calls." },
    { id: "functorial", name: "Functorial Agent", blurb: "Hosted by Functorial. Coming soon!" },
    { id: "none", name: "No agent", blurb: "You write the Lean. The notes, the checking and the diagrams all still work." },
  ];
  let probe = null, saved = null, current = null, pick = null, busy = false;
  // What the user has typed or chosen for each backend, while the dialog is open.
  const form = { claude: {}, codex: {}, openai: {}, functorial: {}, none: {} };

  const status = (text, cls = "") => { statusEl.textContent = text; statusEl.className = cls; };
  const sending = (b) => { busy = b; testB.disabled = goB.disabled = b; };

  // The most likely choice when nothing is connected yet: whatever is ready.
  const best = () => {
    if (probe?.claude.installed && probe.claude.signedIn !== false) return "claude";
    if (probe?.codex.installed && probe.codex.signedIn !== false) return "codex";
    if (probe?.local.length) return "openai";
    if (saved?.functorial?.hasKey) return "functorial";
    return "claude";
  };

  // A short line on each option: is it ready, and if not, what is missing.
  function badge(id) {
    if (id === "none") return null;
    if (!probe) return { cls: "dim", text: "looking…" };
    if (id === "claude" || id === "codex") {
      const p = probe[id];
      if (!p.installed) return { cls: "warn", text: "not installed" };
      if (p.signedIn === false) return { cls: "warn", text: "installed, not signed in" };
      return { cls: "good", text: `ready${p.version ? ` · ${p.version}` : ""}` };
    }
    if (id === "openai") {
      if (probe.local.length) return { cls: "good", text: probe.local.map((s) => s.name).join(", ") + " running" };
      return saved?.openai?.url ? { cls: "dim", text: "saved: " + saved.openai.url } : { cls: "dim", text: "no local server found" };
    }
    return saved?.functorial?.hasKey ? { cls: "good", text: "key saved" } : { cls: "soon", text: "coming soon" };
  }

  function renderOptions() {
    list.replaceChildren(...CHOICES.map((c) => {
      const row = el("label", "option" + (pick === c.id ? " on" : ""));
      const radio = el("input");
      radio.type = "radio";
      radio.name = "agent";
      radio.value = c.id;
      radio.checked = pick === c.id;
      radio.onchange = () => { pick = c.id; status(""); renderOptions(); renderDetail(); };
      const text = el("span", "text");
      const top = el("span", "top");
      top.append(el("span", "name", c.name));
      const b = badge(c.id);
      if (b) top.append(el("span", "badge " + b.cls, b.text));
      if (current?.backend === c.id) top.append(el("span", "badge now", "connected"));
      text.append(top, el("span", "blurb", c.blurb));
      row.append(radio, text);
      return row;
    }));
  }

  // A command to run in a terminal, with a button that copies it.
  function step(label, cmd) {
    const row = el("div", "step");
    const code = el("code", null, cmd);
    const copy = el("button", null, "Copy");
    copy.type = "button";
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(cmd); copy.textContent = "Copied"; }
      catch { getSelection()?.selectAllChildren(code); copy.textContent = "Selected"; }
      setTimeout(() => { copy.textContent = "Copy"; }, 1500);
    };
    row.append(el("span", "label", label), code, copy);
    return row;
  }

  // A text field bound to form[pick][key].
  function field(label, key, opts = {}) {
    const row = el("label", "field");
    const input = el("input");
    input.type = opts.type ?? "text";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.placeholder = opts.placeholder ?? "";
    input.value = form[pick][key] ?? "";
    input.oninput = () => { form[pick][key] = input.value; status(""); };
    row.append(el("span", null, label), input);
    if (opts.note) row.append(el("span", "hint", opts.note));
    return row;
  }

  // The model: a list when the server said what it has, a text field otherwise.
  function modelField(models, placeholder) {
    if (!models?.length) return field("Model", "model", { placeholder });
    const row = el("label", "field");
    const sel = el("select");
    if (!models.includes(form[pick].model)) form[pick].model = models[0];
    for (const m of models) { const o = el("option", null, m); o.value = m; o.selected = m === form[pick].model; sel.append(o); }
    sel.onchange = () => { form[pick].model = sel.value; status(""); };
    row.append(el("span", null, "Model"), sel);
    return row;
  }

  function renderDetail() {
    const kids = [];
    const again = () => {
      const b = el("button", null, "Check again");
      b.type = "button";
      b.onclick = () => { status("Looking again…"); send({ type: "agent-probe" }); };
      return b;
    };
    if (pick === "claude" || pick === "codex") {
      const p = probe?.[pick];
      const name = pick === "claude" ? "Claude Code" : "Codex";
      if (p && !p.installed) {
        kids.push(el("p", null, `${name} is not on this machine, or not on the PATH catpad sees. In a terminal:`), step("Install", p.install), step("Sign in", p.signIn), again());
      } else if (p && p.signedIn === false) {
        kids.push(el("p", null, `${name} is installed, and not signed in. In a terminal:`), step("Sign in", p.signIn), again());
      } else if (p) {
        // Say exactly what it can reach: Claude Code gets catpad's tools only; Codex keeps its shell, read-only.
        const reach = pick === "claude"
          ? "with catpad's tools and nothing else: no shell, no file access"
          : "with catpad's tools, and its own shell sandboxed read-only (it can read files, not change them)";
        kids.push(el("p", "ok", `${name} ${p.version ?? ""} is installed${p.account ? ` and signed in with ${p.account}` : ""}. catpad runs it headless, ${reach}. Your own ${name} settings, hooks and MCP servers stay out.`));
      }
      kids.push(field("Model", "model", { placeholder: `${name}'s default`, note: pick === "claude" ? "Optional: sonnet, opus, or a full model name." : "Optional: a model your Codex account can use." }));
    } else if (pick === "openai") {
      const servers = probe?.local ?? [];
      if (servers.length) {
        const row = el("div", "servers");
        row.append(el("span", "label", "Found:"));
        for (const s of servers) {
          const b = el("button", form.openai.url === s.url ? "on" : "", `${s.name} (${s.models.length} model${s.models.length === 1 ? "" : "s"})`);
          b.type = "button";
          b.onclick = () => { form.openai.url = s.url; form.openai.models = s.models; form.openai.model = s.models[0]; renderDetail(); };
          row.append(b);
        }
        kids.push(row);
      } else {
        kids.push(el("p", null, "No model server answered on the usual ports (Ollama 11434, LM Studio 1234, llama.cpp 8080, vLLM 8000, Jan 1337). Start one, or give its URL."), again());
      }
      kids.push(field("Server URL", "url", { placeholder: "http://127.0.0.1:11434/v1" }));
      kids.push(modelField(form.openai.models, "the model's name, e.g. qwen3:14b"));
      kids.push(field("API key", "key", { type: "password", placeholder: saved?.openai?.hasKey ? "saved: leave empty to keep it" : "optional: most local servers want none" }));
    } else if (pick === "functorial") {
      // Not open yet: the way in is the sign-up page, and the fields are for whoever already has a key.
      kids.push(el("p", null, "The Functorial Agent is a hosted agent for Lean and Mathlib, from the people who make catpad. It is not open yet."));
      const notify = el("a", "notify", "Notify me in catpad when this is ready!");
      notify.href = FUNCTORIAL_SIGNUP;
      notify.target = "_blank";
      notify.rel = "noopener";
      notify.title = `Sign up at ${FUNCTORIAL_SIGNUP}`;
      notify.onclick = (e) => { e.preventDefault(); openExternal(FUNCTORIAL_SIGNUP); };
      kids.push(notify);
      const more = el("details", "have-key");
      more.open = !!saved?.functorial?.hasKey || !!form.functorial.key;
      more.append(
        el("summary", null, "I already have a key"),
        el("p", null, "It runs on Functorial's servers: your notes and your Lean are sent there with each message."),
        field("API key", "key", { type: "password", placeholder: saved?.functorial?.hasKey ? "saved: leave empty to keep it" : "your Functorial API key" }),
        modelField(form.functorial.models, "Functorial's default"),
        field("Endpoint", "url", { placeholder: "https://agent.functorial.inc/v1", note: "Change it only for a staging or self-hosted endpoint." }),
      );
      kids.push(more);
    } else if (pick === "none") {
      kids.push(el("p", null, "catpad works without an agent: write the Lean, and Lean checks it and the diagrams draw. Connect one here whenever you want."));
    }
    detail.replaceChildren(...kids);
    goB.textContent = pick === "none" ? "Use no agent" : current?.backend === pick ? "Reconnect" : "Connect";
  }

  const choice = () => {
    const f = form[pick];
    return { backend: pick, model: f.model || "", url: f.url || "", key: f.key || "" };
  };

  testB.onclick = () => { if (busy || !pick) return; sending(true); status("Testing…"); send({ type: "agent-test", choice: choice() }); };
  $("#connect-form").onsubmit = (e) => {
    e.preventDefault();
    if (busy || !pick) return;
    sending(true);
    status("Connecting…");
    send({ type: "agent-connect", choice: choice() });
  };
  $("#connect-close").onclick = () => dlg.close();
  // A click on the backdrop closes it, as Escape does.
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });

  return {
    open() {
      if (ws?.readyState !== 1) return toast("Not connected to the server.");
      for (const k of Object.keys(form)) form[k] = {};
      probe = saved = null;
      current = agent.info();
      pick = current && current.backend !== "none" ? current.backend : null;
      sending(false);
      status("Looking for agents on this machine…");
      renderOptions();
      detail.replaceChildren();
      if (!dlg.open) dlg.showModal();
      send({ type: "agent-probe" });
    },
    onProbe(m) {
      probe = m.probe;
      saved = m.saved;
      current = m.current;
      // What was saved is where the fields start. Keys stay on the server.
      for (const k of ["claude", "codex"]) form[k].model ??= saved?.[k]?.model ?? "";
      for (const k of ["openai", "functorial"]) { form[k].url ??= saved?.[k]?.url ?? ""; form[k].model ??= saved?.[k]?.model ?? ""; }
      if (!form.openai.url && probe.local[0]) { form.openai.url = probe.local[0].url; form.openai.models = probe.local[0].models; }
      else form.openai.models ??= probe.local.find((s) => s.url === form.openai.url)?.models;
      pick ??= best();
      status("");
      renderOptions();
      renderDetail();
    },
    onTest(m) {
      sending(false);
      status(m.text, m.ok ? "good" : "bad");
      if (m.models?.length && (pick === "openai" || pick === "functorial")) { form[pick].models = m.models; renderDetail(); }
    },
    onConnect(m) {
      sending(false);
      if (!m.ok) return status(m.text, "bad");
      dlg.close();
      toast(m.text);
    },
  };
})();

// ---------- setting up: Lean, tectonic, poppler ----------
//
// What catpad needs on the machine (setup.ts on the server). When something is
// missing, a bar says so above the pad, and "Set up…" lists each thing with
// the command that installs it.

const setup = (() => {
  const bar = $("#setup-bar"), dlg = $("#setup"), list = $("#setup-items");
  let items = [], shown = false;

  function render() {
    const missing = items.filter((it) => !it.ok && !it.optional);
    bar.hidden = !missing.length;
    $(".what", bar).textContent = missing.length ? `catpad needs ${missing.map((it) => it.name).join(", ")} on this computer.` : "";
    list.replaceChildren(...items.map((it) => {
      const row = el("div", "req" + (it.ok ? " ok" : ""));
      const text = el("div", "text");
      text.append(el("span", "name", it.name), el("span", "why", it.why));
      row.append(el("span", "mark", it.ok ? "✓" : "○"), text);
      if (it.ok) row.append(el("span", "state", "installed"));
      else {
        const cmd = el("code", null, it.manual);
        const copy = el("button", null, "Copy");
        copy.type = "button";
        copy.onclick = async () => { try { await navigator.clipboard.writeText(it.manual); copy.textContent = "Copied"; } catch { getSelection()?.selectAllChildren(cmd); copy.textContent = "Selected"; } };
        const manual = el("div", "manual");
        manual.append(el("span", "note", it.optional ? "Optional. In a terminal:" : "In a terminal:"), cmd, copy);
        text.append(manual);
        const again = el("button", null, "Check again");
        again.type = "button";
        again.onclick = () => send({ type: "setup-check" });
        row.append(again);
      }
      return row;
    }));
  }

  $("#setup-open").onclick = () => { send({ type: "setup-check" }); dlg.showModal(); render(); };
  $("#setup-close").onclick = () => dlg.close();
  $("#setup-done").onclick = () => dlg.close();

  return {
    set(m) {
      items = m.items ?? [];
      render();
      // The first time something is missing, the dialog opens by itself: the pad cannot work without it.
      if (!bar.hidden && !shown && !dlg.open) { shown = true; dlg.showModal(); }
    },
  };
})();

// ---------- menus ----------
//
// The commands of the menus the page draws in its header. Each does what the
// button for it does.

const COMMANDS = {
  "project-new": () => proj.run("project-new"),
  "project-example": () => proj.run("project-example"),
  "project-import": () => proj.run("project-import"),
  "project-export": () => proj.run("project-export"),
  "projects-open": () => proj.show(true),
  "history-open": () => hist.show(true),
  "agent-connect": () => connectAgent.open(),
  "agent-stop": () => send({ type: "agent-stop" }),
  "agent-new": () => send({ type: "agent-reset" }),
  "quick-formalize": () => agent.ask(QUICK.formalize, { attach: false }) || toast(agent.why() || "The agent cannot take a message now."),
  "quick-explore": () => agent.ask(QUICK.explore, { attach: false }) || toast(agent.why() || "The agent cannot take a message now."),
  "quick-draw": () => agent.ask(QUICK.draw, { attach: false }) || toast(agent.why() || "The agent cannot take a message now."),
  "quick-learn": () => agent.learn({ attach: false }) || toast(agent.why() || "The agent cannot take a message now."),
  "notes-toggle": () => $("#collapse").click(),
  "full-screen": () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch?.(() => {}),
};
const runCommand = (name) => COMMANDS[name]?.();

// Zoom is the browser's own: ⌘+ and ⌘− already drive it, and the menu says so.
const MOD = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl+";
COMMANDS["browser-zoom"] = () => toast(`The browser zooms the page: ${MOD}+ and ${MOD}− (and ${MOD}0 for actual size).`);

// ---------- find: ⌘F, or Ctrl+F, in the Lean ----------

// A search of the buffer, shown as marks in the editor. It looks through what
// is folded away too, and going to a match opens the fold it is in. What is
// typed is the text to find, with the editor's `\name` abbreviations, so `\to`
// finds →. With `.*` on it is a regular expression, and typed as it is.
const find = (() => {
  const bar = $("#find"), q = $("#find-q"), count = $("#find-n");
  const MAX = 2000; // matches counted and lit
  const opts = { cs: false, re: false };
  let hits = [], cur = -1, bad = false;
  let anchor = 0; // where in the buffer the search goes on from
  const scan = () => {
    hits = [];
    bad = false;
    if (!q.value) return;
    const source = opts.re ? q.value : q.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let re;
    // With `u`, case and `.` know about ℕ and 𝟙. A pattern only the older syntax allows is tried without it.
    for (const flags of ["gmu", "gm"]) {
      try { re = new RegExp(source, flags + (opts.cs ? "" : "i")); break; } catch {}
    }
    if (!re) { bad = true; return; }
    const v = editor.value;
    for (let m; hits.length < MAX && (m = re.exec(v)); ) {
      if (m[0]) hits.push({ from: m.index, to: m.index + m[0].length });
      else re.lastIndex++;
    }
  };
  const paint = () => {
    editor.mark(hits.map((h, i) => ({ ...h, cls: i === cur ? "find on" : "find" })));
    q.classList.toggle("bad", bad || (!!q.value && !hits.length));
    count.textContent = !q.value ? "" : bad ? "Bad pattern" : !hits.length ? "No results" : `${cur + 1} of ${hits.length}${hits.length === MAX ? "+" : ""}`;
  };
  // Scans again, and stands on the first match from the anchor on. With `go`, shows it.
  const search = (go) => {
    scan();
    cur = hits.length ? Math.max(0, hits.findIndex((h) => h.from >= anchor)) : -1;
    paint();
    if (go && cur >= 0) editor.show(hits[cur].from, hits[cur].to);
  };
  const step = (d) => {
    if (bar.hidden) return open();
    if (!hits.length) return;
    cur = (cur + d + hits.length) % hits.length;
    anchor = hits[cur].from;
    paint();
    editor.show(hits[cur].from, hits[cur].to);
  };
  // Opens with what is selected in the editor, if that is on one line, and starts from there.
  function open() {
    const [a, b] = editor.range();
    const text = editor.value.slice(a, b);
    if (bar.hidden || document.activeElement === editor.ta) anchor = a;
    if (text && !text.includes("\n")) q.value = text;
    bar.hidden = false;
    q.focus();
    q.select();
    search(true);
  }
  // Closing leaves the match it stood on selected in the editor.
  const close = () => {
    if (bar.hidden) return;
    const h = hits[cur];
    bar.hidden = true;
    hits = [];
    cur = -1;
    editor.mark([]);
    if (h) editor.select(h.from, h.to);
    else editor.ta.focus({ preventScroll: true });
  };
  q.addEventListener("input", () => {
    if (!opts.re) expandAbbrev(q);
    search(true);
  });
  q.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
  });
  for (const [id, key] of [["#find-case", "cs"], ["#find-re", "re"]]) {
    $(id).onclick = (e) => {
      opts[key] = !opts[key];
      e.currentTarget.setAttribute("aria-pressed", String(opts[key]));
      search(true);
      q.focus();
    };
  }
  $("#find-prev").onclick = () => step(-1);
  $("#find-next").onclick = () => step(1);
  $("#find-x").onclick = close;
  // The buffer changed under the search: the same search, of the new text, staying where it is.
  editor.onEdit = () => { if (!bar.hidden) search(false); };
  document.addEventListener("keydown", (e) => {
    if (e.key === "F3") { e.preventDefault(); return step(e.shiftKey ? -1 : 1); }
    const mac = MOD === "⌘";
    if (!(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "f" && !e.shiftKey) {
      // In a browser, the browser's own find keeps the other fields (the notes, the message to the agent).
      const field = document.activeElement?.closest?.("input, textarea, [contenteditable]");
      if (field && !field.closest("#left")) return;
      e.preventDefault();
      open();
    } else if (k === "g" && !bar.hidden) {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    }
  });
  return { open, step };
})();
COMMANDS["find"] = () => find.open();
COMMANDS["find-next"] = () => find.step(1);
COMMANDS["fold-all"] = () => editor.foldAll(true);
COMMANDS["unfold-all"] = () => editor.foldAll(false);

// The page's own menu bar: File, AI and View.
// Which commands can run now. The menus and the command menu show the rest greyed.
const canRun = (name) =>
  name.startsWith("quick-") ? agent.canAsk()
  : name === "agent-stop" ? agent.busy()
  : name.startsWith("project-") || name === "agent-new" ? !agent.busy()
  : true;

// ---------- the command menu: ⌘K, or Ctrl+K ----------

// Everything catpad can be told to do, in one list with a field to narrow it
// down: the agent, the editor's options, the projects, the view. A command
// runs and the menu closes. An option is switched and the menu stays, so
// several can be set in one go.
const palette = (() => {
  const dlg = $("#palette"), q = $("#palette-q"), list = $("#palette-list");
  const opt = (label, name, note) => ({ label, note, option: name });
  const GROUPS = [
    ["AI Agent", [
      { label: "AI Agent…", run: "agent-connect", note: "choose what runs it: Claude Code, Codex, a local model" },
      { label: "Write to the Agent", do: () => { if ($("main").classList.contains("collapsed") || !$("#prompt").offsetParent) runCommand("notes-toggle"); $("#prompt").focus(); }, note: "go to the message box" },
      { label: "Formalize the Notes", run: "quick-formalize" },
      { label: "Explore the Notes", run: "quick-explore" },
      { label: "Draw the Lean", run: "quick-draw" },
      { label: "Learn from the Notes", run: "quick-learn" },
      { label: "Stop the Agent", run: "agent-stop" },
      { label: "New Conversation", run: "agent-new" },
    ]],
    ["Editor", [
      opt("Word Wrap", "wrap", "long lines go on at the next row"),
      opt("Line Numbers", "numbers"),
      opt("Typeset Math in Comments", "math", "$…$ and $$…$$"),
      opt("Messages at the End of Lines", "lens", "an error or a warning, next to its line"),
      { label: "Find in the Lean…", run: "find", key: `${MOD}F` },
      { label: "Fold All", run: "fold-all" },
      { label: "Unfold All", run: "unfold-all" },
    ]],
    ["Project", [
      { label: "New Project", run: "project-new" },
      { label: "Open Example", run: "project-example" },
      { label: "Import Project…", run: "project-import" },
      { label: "Export Project…", run: "project-export" },
      { label: "Projects…", run: "projects-open" },
      { label: "History…", run: "history-open" },
    ]],
    ["View", [
      { label: "Show or Hide the Notes", run: "notes-toggle" },
      { label: "Full Screen", run: "full-screen" },
    ]],
  ];
  let shown = [], at = 0, asked = -1e9;
  const can = (it) => !it.run || canRun(it.run);
  const paint = () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    shown = [];
    list.replaceChildren();
    for (const [group, items] of GROUPS) {
      const hits = items.filter((it) => words.every((w) => `${group} ${it.label} ${it.note ?? ""}`.toLowerCase().includes(w)));
      if (!hits.length) continue;
      list.append(el("div", "group", group));
      for (const it of hits) {
        const b = el("button");
        b.type = "button";
        b.setAttribute("role", "option");
        b.disabled = !can(it);
        b.append(el("span", "check", it.option && editor.options[it.option] ? "✓" : ""), el("span", null, it.label));
        if (it.note) b.append(el("span", "note", it.note));
        if (it.key) b.append(el("span", "key", it.key));
        const i = shown.push({ it, b }) - 1;
        b.onmousemove = () => { if (at !== i) { at = i; mark(); } };
        b.onclick = () => { at = i; pick(); };
        list.append(b);
      }
    }
    if (!shown.length) list.append(el("div", "none", "No command like that."));
    at = Math.max(0, Math.min(at, shown.length - 1));
    if (shown[at]?.b.disabled) step(1);
    mark();
  };
  const mark = () => shown.forEach(({ b }, i) => {
    b.classList.toggle("on", i === at);
    b.setAttribute("aria-selected", String(i === at));
    if (i === at) b.scrollIntoView({ block: "nearest" });
  });
  // To the next one that can run, around the ends.
  const step = (d) => {
    for (let n = 0, i = at; n < shown.length; n++) {
      i = (i + d + shown.length) % shown.length;
      if (!shown[i].b.disabled) { at = i; break; }
    }
    mark();
  };
  const pick = () => {
    const it = shown[at]?.it;
    if (!it || !can(it)) return;
    if (it.option) { editor.option(it.option); paint(); q.focus(); return; }
    close();
    it.do ? it.do() : runCommand(it.run);
  };
  const close = () => { if (dlg.open) dlg.close(); };
  const open = () => {
    // In the macOS app the key comes one of two ways. While the page has the keyboard it comes here as a key,
    // and the menu bar never hears of it. While it does not, the menu bar takes it and sends the command. Should
    // one press ever come both ways, the second is the same press, and is dropped.
    const now = performance.now();
    if (now - asked < 300) return;
    asked = now;
    if (dlg.open) return close();
    q.value = "";
    at = 0;
    dlg.showModal();
    paint();
    q.focus();
  };
  q.addEventListener("input", () => { at = 0; paint(); });
  dlg.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); step(e.key === "ArrowDown" ? 1 : -1); }
    else if (e.key === "Enter") { e.preventDefault(); pick(); }
  });
  // A click on the dimmed page around it closes it.
  dlg.addEventListener("mousedown", (e) => { if (e.target === dlg) close(); });
  document.addEventListener("keydown", (e) => {
    const mac = MOD === "⌘";
    if (!(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return;
    e.preventDefault();
    open();
  });
  return { open };
})();
COMMANDS["palette"] = () => palette.open();

const menubar = (() => {
  const bar = $("#menubar");
  const MENUS = [
    ["File", [["New Project", "project-new"], ["Open Example", "project-example"], ["Import Project…", "project-import"], ["Export Project…", "project-export"], null, ["Projects…", "projects-open"], ["History…", "history-open"]]],
    ["AI", [["AI Agent…", "agent-connect"], null, ["Formalize the Notes", "quick-formalize"], ["Explore the Notes", "quick-explore"], ["Draw the Lean", "quick-draw"], ["Learn from the Notes", "quick-learn"], null, ["Stop the Agent", "agent-stop"], ["New Conversation", "agent-new"]]],
    // Zoom is the browser's own ⌘+ and ⌘−, said here so it can be found.
    ["View", [["Command Menu…", "palette", `${MOD}K`], null, ["Zoom In", "browser-zoom", `${MOD}+`], ["Zoom Out", "browser-zoom", `${MOD}−`], ["Actual Size", "browser-zoom", `${MOD}0`], null, ["Show or Hide the Notes", "notes-toggle"], ["Full Screen", "full-screen"], null, ["Find in the Lean…", "find", `${MOD}F`], ["Fold All", "fold-all"], ["Unfold All", "unfold-all"]]],
  ];
  let open = null;
  const close = () => { open?.pop.remove(); open?.btn.setAttribute("aria-expanded", "false"); open = null; };
  for (const [label, items] of MENUS) {
    const btn = el("button", "menu-btn", label);
    btn.type = "button";
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", "false");
    btn.onclick = () => {
      const was = open?.btn === btn;
      close();
      if (was) return;
      const pop = el("div", "menu");
      pop.setAttribute("role", "menu");
      for (const it of items) {
        if (!it) { pop.append(el("div", "sep")); continue; }
        const b = el("button", null, it[0]);
        if (it[2]) b.append(el("span", "key", it[2])); // the shortcut, as a menu shows it
        b.type = "button";
        b.setAttribute("role", "menuitem");
        b.disabled = !canRun(it[1]);
        b.onclick = () => { close(); runCommand(it[1]); };
        pop.append(b);
      }
      const r = btn.getBoundingClientRect();
      pop.style.left = r.left + "px";
      pop.style.top = r.bottom + 4 + "px";
      document.body.append(pop);
      btn.setAttribute("aria-expanded", "true");
      open = { btn, pop };
      pop.querySelector("button:not(:disabled)")?.focus();
    };
    // Once a menu is open, moving to another menu's name opens that one, as a menu bar does.
    btn.onmouseenter = () => { if (open && open.btn !== btn) btn.click(); };
    bar.append(btn);
  }
  document.addEventListener("pointerdown", (e) => { if (open && !open.pop.contains(e.target) && !bar.contains(e.target)) close(); });
  document.addEventListener("keydown", (e) => {
    if (!open) return;
    if (e.key === "Escape") { close(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const all = [...open.pop.querySelectorAll("button:not(:disabled)")];
      const i = all.indexOf(document.activeElement);
      all[(i + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
    }
  });
  return { show(on) { bar.hidden = !on; } };
})();

// ---------- layout: three columns, the first one foldable ----------

const layout = (() => {
  const main = $("main"), btn = $("#collapse"), KEY = "catpad.cols", MIN = 220, GAP = 5;
  let w = [26, 40, 34], collapsed = false;
  try {
    const s = JSON.parse(store.get(KEY));
    if (s?.w?.length === 3 && s.w.every((x) => x > 0)) w = s.w;
    collapsed = !!s?.collapsed;
  } catch {}
  const save = () => store.set(KEY, JSON.stringify({ w, collapsed }));
  const paint = () => {
    const c = (x) => `minmax(0, ${x}fr)`;
    main.classList.toggle("collapsed", collapsed);
    main.style.gridTemplateColumns = collapsed ? `${c(w[1])} ${GAP}px ${c(w[2])}` : `${c(w[0])} ${GAP}px ${c(w[1])} ${GAP}px ${c(w[2])}`;
    btn.textContent = collapsed ? "▸ Notes" : "◂ Notes";
    btn.title = collapsed ? "Show the notes and the agent" : "Hide the notes and the agent";
  };
  btn.onclick = () => { collapsed = !collapsed; paint(); save(); };
  // A splitter moves the boundary between its two neighbours and leaves the third alone.
  for (const bar of document.querySelectorAll(".split")) {
    const i = Number(bar.dataset.split);
    let drag = null;
    bar.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const shown = collapsed ? [1, 2] : [0, 1, 2];
      const total = shown.reduce((t, k) => t + w[k], 0);
      const px = (main.clientWidth - GAP * (shown.length - 1)) / total; // CSS px per fr
      drag = { x: e.clientX, a: w[i], b: w[i + 1], px };
      bar.setPointerCapture(e.pointerId);
      bar.classList.add("dragging");
      document.body.classList.add("resizing");
      e.preventDefault();
    });
    bar.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const { a, b, px } = drag, min = Math.min(MIN / px, (a + b) / 2);
      const na = Math.max(min, Math.min(a + b - min, a + (e.clientX - drag.x) / px));
      w[i] = na;
      w[i + 1] = a + b - na;
      paint();
    });
    const end = () => {
      if (!drag) return;
      drag = null;
      bar.classList.remove("dragging");
      document.body.classList.remove("resizing");
      save();
    };
    bar.addEventListener("pointerup", end);
    bar.addEventListener("pointercancel", end);
    // Double-click puts the widths back.
    bar.addEventListener("dblclick", () => { w = [26, 40, 34]; paint(); save(); });
  }
  paint();
})();

// ---------- the wire ----------

let ws;
const send = (m) => ws?.readyState === 1 && ws.send(JSON.stringify(m));

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { link.send("OPEN"); agent.connected(true); };
  ws.onmessage = (e) => receive(JSON.parse(e.data));
  ws.onclose = () => { link.send("CLOSE"); sync.send("RESET"); agent.connected(false); setTimeout(connect, 1500); };
}

// The server said Lean's state changed. Ask until Lean is up, then send it the buffer.
let waiting = false;
async function waitForLean() {
  if (waiting) return;
  waiting = true;
  try {
    for (;;) {
      try {
        const s = await (await fetch("/api/status")).json();
        leanError = s.error ?? null;
        leanNote = s.note ?? null;
        if (s.error) return paintStatus();
        if (s.ready) { link.send("UP"); sync.send("RESET"); return check(); }
      } catch {}
      paintStatus();
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    waiting = false;
  }
}

// Sends the editor's text to Lean, unless Lean has it or has answered for it.
let timer, sent = null;
function check() {
  clearTimeout(timer);
  if (!loaded || !link.is("ready") || ws.readyState !== 1 || !sync.is("dirty")) return;
  sent = editor.value;
  progress = null;
  sync.send("SEND");
  send({ type: "check", seq: ++state.seq, code: sent, project: proj.id() });
}

function receive(m) {
  if (m.type === "status") { link.send("DOWN"); return void waitForLean(); }
  if (m.type === "hover") return tip.show(m);
  if (m.type === "goal") return goal.show(m);
  if (m.type === "complete") return complete.show(m);
  // The agent's messages are about the conversation, not about one buffer: no seq.
  if (m.type === "hello") { $("#version").textContent = m.version ? `v${m.version}` : ""; agent.hello(m); menubar.show(true); return showPad(m.pad.notes, m.pad.code); }
  if (m.type === "setup") return setup.set(m);
  if (m.type === "agent-info") return agent.setInfo(m.agent);
  if (m.type === "agent-probe") return connectAgent.onProbe(m);
  if (m.type === "agent-test") return connectAgent.onTest(m);
  if (m.type === "agent-connect") return connectAgent.onConnect(m);
  if (m.type === "projects") return proj.set(m);
  if (m.type === "project") return openedProject(m);
  if (m.type === "project-note") return proj.say(m.text);
  if (m.type === "project-file") return proj.download(m.file, m.text);
  if (m.type === "agent") return agent.event(m.ev);
  if (m.type === "buffer") { focusNext = m.focus ?? null; return applyBuffer(m.code); }
  if (m.type === "draw-note") return drawNote(m.text);
  if (m.type === "history") return hist.set(m);
  if (m.type === "history-note") return hist.say(m.text);
  if (m.type === "restore") return restore(m);
  if (m.seq !== state.seq) return; // about an older buffer
  if (m.type === "progress") { progress = m.line; return paintStatus(); }
  if (m.type === "lean") {
    state.checked = sent;
    state.messages = m.messages;
    state.ms = m.ms;
    // Keep the picture that is on screen until its replacement arrives.
    state.diagrams = m.diagrams.map((dg, d) => ({ ...dg, svg: state.diagrams[d]?.svg, svgKey: state.diagrams[d]?.svgKey }));
    // Typed since it was sent: the answer is shown, and the sync stays dirty.
    if (m.failed) sync.send("FAIL");
    else if (sent === editor.value) sync.send("RESULT");
    // What was just drawn is what is selected, so its fields are there to fill in.
    const focus = focusNext;
    if (focus && sync.is("clean")) {
      focusNext = null;
      state.sel = focus.k == null ? null : { d: focus.d, k: focus.k };
    }
    if (state.sel && !itemOf(state.sel)) state.sel = null;
    state.cur = hitsAt(editor.cursor());
    renderMessages();
    renderDiagrams();
    decorateEditor();
    inspect();
    paintStatus();
    goal.ask();
    if (focus && focus.k == null) document.querySelector(`#diagrams .card[data-d="${focus.d}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  } else if (m.type === "svg") {
    const dg = state.diagrams[m.index];
    if (!dg || dg.key !== m.key) return;
    dg.error = m.error;
    if (m.svg) { dg.svg = m.svg; dg.svgKey = m.key; }
    renderDiagrams();
  }
}

// ---------- start ----------

editor.on(
  () => {
    sync.send("EDIT");
    clearTimeout(timer);
    timer = setTimeout(check, 250);
  },
  (pos) => {
    goal.ask();
    const hits = hitsAt(pos);
    if (hits.length === state.cur.length && hits.every((h, i) => same(h, state.cur[i]))) return;
    state.cur = hits;
    decorateDiagrams();
  },
);

renderDiagrams();
inspect();
paintTools();
connect();
