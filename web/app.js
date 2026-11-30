// catpad's page. No build step. One dependency, vendored: KaTeX, for the math
// in the Lean comments (web/vendor/katex, loaded by index.html as `katex`).
//
// Four things are kept in step: the notes (what the user pasted, in any
// notation), the agent's conversation, the Lean buffer, and the diagrams. The
// agent lives on the server: it reads the notes and the buffer, and writes the
// buffer back with a `buffer` message. The page only shows what it is told.
//
// For Lean, state flows one way: the buffer goes to the server on every edit,
// and what comes back (Lean's messages, each diagram's bound items, each
// diagram's SVG) replaces what is shown. The binding between the two panes is the list
// of items: item k of a diagram knows the source ranges of its Lean term and
// of the declaration behind it, and the SVG elements that draw it carry
// `data-k="k"`.
//
// Positions are the language server's everywhere: { line, ch }, lines from 0,
// columns in UTF-16 units, which are JavaScript's own string indices.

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
function highlight(src) {
  let out = "";
  const maths = [];
  let lineStart = true; // only whitespace so far on this line
  const comment = (text, at) => {
    let html = "", last = 0;
    for (const m of text.matchAll(MATH)) {
      const tex = (m[1] ?? m[2]).trim();
      if (!tex) continue;
      html += esc(text.slice(last, m.index)) + `<span class="tex">${esc(m[0])}</span>`;
      last = m.index + m[0].length;
      maths.push({ from: at + m.index, to: at + last, tex, display: m[1] != null });
    }
    return `<span class="com">${html + esc(text.slice(last))}</span>`;
  };
  for (const m of src.matchAll(TOKEN)) {
    const [all, block, line, str, hash, num, word] = m;
    const span = (cls) => `<span class="${cls}">${esc(all)}</span>`;
    if (block || line) out += comment(all, m.index);
    else if (str) out += span("str");
    else if (hash) out += span("kw");
    else if (num) out += span("num");
    else if (word) {
      if (word === "diagram" || (lineStart && (word === "obj" || word === "hom" || word === "comm"))) out += span("dsl");
      else if (KEYWORDS.has(word)) out += span("kw");
      else out += esc(all);
    } else out += esc(all);
    if (all.includes("\n")) lineStart = true;
    else if (/\S/.test(all)) lineStart = false;
  }
  return { html: out, maths };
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

const editor = (() => {
  const box = $("#editor"), ta = $("textarea", box), hl = $(".hl", box), marks = $(".marks", box), bands = $(".bands", box), flashes = $(".flashes", box), gutter = $(".gutter", box), math = $(".math", box);
  const LH = 21, PAD = 8;
  let starts = [0];
  let maths = [], shownMath = "";
  let onChange = () => {}, onCursor = () => {};
  let markList = [], bandList = [], gutterMarks = new Map(), lensList = new Map();
  // `raw` is true while text that nobody typed goes in: no abbreviations, no completion.
  const api = { keyHook: null, box, ta, raw: false };

  const index = () => {
    starts = [0];
    const v = ta.value;
    for (let i = v.indexOf("\n"); i >= 0; i = v.indexOf("\n", i + 1)) starts.push(i + 1);
  };
  const offset = (line, ch) => {
    if (line >= starts.length) return ta.value.length;
    const end = line + 1 < starts.length ? starts[line + 1] - 1 : ta.value.length;
    return Math.min(starts[Math.max(0, line)] + ch, end);
  };
  const position = (o) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= o) lo = mid; else hi = mid - 1;
    }
    return { line: lo, ch: o - starts[lo] };
  };

  const paintMarks = () => {
    const v = ta.value;
    const cuts = new Set([0, v.length]);
    for (const m of markList) { cuts.add(Math.min(m.from, v.length)); cuts.add(Math.min(m.to, v.length)); }
    // The lens goes in this copy of the text, just before its line's newline, so
    // it lands at the end of the line in the same font without measuring anything.
    const lens = new Map();
    for (const [line, l] of lensList) {
      if (line >= starts.length) continue;
      const end = line + 1 < starts.length ? starts[line + 1] - 1 : v.length;
      cuts.add(end);
      lens.set(end, `<span class="lens ${l.cls}">${esc(l.text)}</span>`);
    }
    const pts = [...cuts].sort((a, b) => a - b);
    let html = "";
    for (let i = 0; i + 1 < pts.length; i++) {
      const [a, b] = [pts[i], pts[i + 1]];
      if (lens.has(a)) html += lens.get(a);
      const cls = [...new Set(markList.filter((m) => m.from <= a && m.to >= b && m.to > m.from).map((m) => m.cls))].join(" ");
      html += cls ? `<mark class="${cls}">${esc(v.slice(a, b))}</mark>` : esc(v.slice(a, b));
    }
    marks.innerHTML = html + (lens.get(v.length) ?? "") + "\n";
    bands.replaceChildren(
      ...bandList.flatMap((b) => {
        const out = [];
        for (let l = b.from; l <= Math.min(b.to, starts.length - 1); l++) {
          const d = el("div", b.cls);
          d.style.top = PAD + l * LH + "px";
          out.push(d);
        }
        return out;
      }),
    );
    gutter.replaceChildren(...starts.map((_, i) => el("span", gutterMarks.get(i) ?? "", String(i + 1))));
  };
  // The math in the comments, typeset over its own source. The textarea cannot
  // hold anything but text, so a formula gets exactly the box its source takes
  // up: the source turns transparent and the formula is drawn in that box,
  // shrunk if it is too big for it. A formula the caret or the selection
  // touches shows its source instead, and so does one KaTeX cannot parse.
  const mathOpen = () => {
    if (document.activeElement !== ta) return "";
    const [a, b] = [ta.selectionStart, ta.selectionEnd];
    return maths.map((m, i) => (a <= m.to && b >= m.from ? i : -1)).filter((i) => i >= 0).join();
  };
  const paintMath = () => {
    shownMath = mathOpen();
    const open = new Set(shownMath ? shownMath.split(",").map(Number) : []);
    const spans = hl.querySelectorAll(".tex");
    const origin = math.getBoundingClientRect();
    const out = [];
    maths.forEach((m, i) => {
      const src = spans[i];
      const html = src && !open.has(i) ? texHtml(m.tex, m.display) : null;
      src?.classList.toggle("raw", html == null);
      src?.classList.toggle("bad", html == null && !open.has(i) && !!globalThis.katex);
      if (html == null) return;
      // One rectangle per line of source: the box is their union.
      const rs = [...src.getClientRects()].filter((r) => r.width > 0);
      if (!rs.length) return src.classList.add("raw");
      const left = Math.min(...rs.map((r) => r.left)), right = Math.max(...rs.map((r) => r.right));
      const top = Math.min(...rs.map((r) => r.top)), bottom = Math.max(...rs.map((r) => r.bottom));
      const d = el("div", m.display ? "m display" : "m");
      Object.assign(d.style, { left: left - origin.left + "px", top: top - origin.top + "px", width: right - left + "px", height: bottom - top + "px" });
      const inner = el("span");
      inner.innerHTML = html;
      d.append(inner);
      out.push([d, inner]);
    });
    math.replaceChildren(...out.map(([d]) => d));
    // Measure them all, then shrink the ones that do not fit.
    const sizes = out.map(([d, inner]) => [d.clientWidth / inner.offsetWidth, (d.clientHeight + 4) / inner.offsetHeight]);
    out.forEach(([, inner], i) => {
      const s = Math.min(1, ...sizes[i].filter(Number.isFinite));
      if (s < 1) inner.style.transform = `scale(${s})`;
    });
  };
  const paint = () => {
    index();
    const h = highlight(ta.value);
    hl.innerHTML = h.html + "\n";
    maths = h.maths;
    paintMath();
    paintMarks();
  };
  // Moving the caret into or out of a formula swaps its source and its picture.
  const caretMoved = () => { if (mathOpen() !== shownMath) paintMath(); };
  document.addEventListener("selectionchange", caretMoved);
  ta.addEventListener("focus", caretMoved);
  ta.addEventListener("blur", caretMoved);
  // KaTeX's fonts arrive after the first paint, and change every formula's size.
  document.fonts?.addEventListener?.("loadingdone", paintMath);
  const changed = () => { paint(); onChange(ta.value); onCursor(position(ta.selectionEnd)); };
  const insert = (s, from = ta.selectionStart, to = ta.selectionEnd) => {
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(from, to);
    if (!document.execCommand("insertText", false, s)) { ta.setRangeText(s, from, to, "end"); changed(); }
  };

  ta.addEventListener("input", () => {
    // `\name` followed by a key that ends it becomes its symbol, as in VS Code.
    const pos = ta.selectionStart, typed = ta.value[pos - 1];
    if (!api.raw && typed != null && /[\s()[\]{},:;]/.test(typed)) {
      const m = ta.value.slice(0, pos - 1).match(/\\([^\s\\]+)$/);
      const sym = m && ABBREV[m[1]];
      if (sym) ta.setRangeText(sym + (typed === " " ? "" : typed), pos - 1 - m[0].length, pos, "end");
    }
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
  });
  let lastCursor = -1;
  document.addEventListener("selectionchange", () => {
    if (document.activeElement !== ta || ta.selectionEnd === lastCursor) return;
    lastCursor = ta.selectionEnd;
    onCursor(position(ta.selectionEnd));
  });

  // The text node and index inside the highlighted copy that offset `o` falls on.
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
  Object.defineProperty(api, "value", { get: () => ta.value });
  return Object.assign(api, {
    set(v) { ta.value = v; changed(); },
    on(change, cursor) { onChange = change; onCursor = cursor; },
    offset,
    position,
    replace: (from, to, text) => insert(text, from, to),
    caret: () => ta.selectionEnd,
    cursor: () => position(ta.selectionEnd),
    // marks: [{from, to, cls}] in offsets. bands: [{from, to, cls}] in lines. gutter: Map line → class.
    // lens: Map line → {cls, text}, a message shown at the end of its line.
    decorate(m, b, g, l = new Map()) { markList = m; bandList = b; gutterMarks = g; lensList = l; paintMarks(); },
    // Lines from..to light up for a moment. Its own layer: decorate() repaints the bands.
    flash(from, to) {
      const out = [];
      for (let l = from; l <= Math.min(to, starts.length - 1); l++) {
        const d = el("div");
        d.style.top = PAD + l * LH + "px";
        out.push(d);
      }
      flashes.append(...out);
      setTimeout(() => out.forEach((d) => d.remove()), 1700);
    },
    // Replaces the whole text with `code` as one edit the browser can undo.
    // Only the span that differs is replaced, so the caret, the scroll position
    // and the undo step all stay as small as the change. Focus goes back to
    // wherever it was: the user may be typing to the agent while it writes.
    // Returns the lines of `code` that changed, for flashing.
    swap(code) {
      const old = ta.value;
      if (old === code) return null;
      const n = Math.min(old.length, code.length);
      let p = 0, s = 0;
      while (p < n && old[p] === code[p]) p++;
      while (s < n - p && old[old.length - 1 - s] === code[code.length - 1 - s]) s++;
      // Never cut a surrogate pair in half.
      if (p > 0 && /[\ud800-\udbff]/.test(old[p - 1])) p--;
      if (s > 0 && /[\udc00-\udfff]/.test(old[old.length - s])) s--;
      const back = document.activeElement, top = box.scrollTop, left = box.scrollLeft;
      const move = (o) => (o <= p ? o : o >= old.length - s ? o + code.length - old.length : p);
      const [a, b] = [move(ta.selectionStart), move(ta.selectionEnd)];
      api.raw = true;
      try { insert(code.slice(p, code.length - s), p, old.length - s); } finally { api.raw = false; }
      ta.setSelectionRange(a, b);
      box.scrollTop = top;
      box.scrollLeft = left;
      if (back !== ta) back && back !== document.body ? back.focus({ preventScroll: true }) : ta.blur();
      // Lines: common prefix and suffix lines, the rest changed.
      const ol = old.split("\n"), nl = code.split("\n");
      let pl = 0, sl = 0;
      while (pl < Math.min(ol.length, nl.length) && ol[pl] === nl[pl]) pl++;
      while (sl < Math.min(ol.length, nl.length) - pl && ol[ol.length - 1 - sl] === nl[nl.length - 1 - sl]) sl++;
      return { from: Math.min(pl, nl.length - 1), to: Math.max(pl, nl.length - 1 - sl) };
    },
    reveal(line) {
      const y = PAD + line * LH;
      if (y < box.scrollTop + 2 * LH || y > box.scrollTop + box.clientHeight - 4 * LH) box.scrollTo({ top: Math.max(0, y - box.clientHeight / 3), behavior: "smooth" });
    },
    goto(line, ch = 0) {
      const o = offset(line, ch);
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(o, o);
      this.reveal(line);
    },
    // Where offset `o` is on screen.
    rectAt(o) {
      const at = nodeAt(o);
      if (!at) return null;
      const r = document.createRange();
      r.setStart(at[0], at[1]);
      r.setEnd(at[0], at[1]);
      const rects = r.getClientRects();
      return rects[0] ?? r.getBoundingClientRect();
    },
    // The offset of the character under a point of the screen, if there is one.
    offsetAt(x, y) {
      ta.style.pointerEvents = "none";
      const r = document.caretRangeFromPoint?.(x, y);
      ta.style.pointerEvents = "";
      if (!r || !hl.contains(r.startContainer)) return null;
      const pre = document.createRange();
      pre.setStart(hl, 0);
      pre.setEnd(r.startContainer, r.startOffset);
      const o = pre.toString().length;
      const c = ta.value[o];
      if (c == null || /\s/.test(c)) return null;
      const at = this.rectAt(o);
      if (at && (y < at.top - 2 || y > at.bottom + 2 || x < at.left - 10)) return null; // past the end of a line
      return o;
    },
  });
})();

// ---------- state ----------

const EXAMPLE = "/examples/fib-plucker.lean", EXAMPLE_NOTES = "/examples/fib-plucker.txt";
const STORE = "catpad.code", NOTES = "catpad.notes", OLD_STORE = "diagram-explorer.code";

const state = {
  ready: false,
  seq: 0,
  checked: null, // the buffer text the messages and diagrams on screen are about
  messages: [],
  diagrams: [], // { title, items, key, tikz, unit, svg?, svgKey?, error? }
  sel: null, // { d, k }: what was clicked
  hov: null, // { d, k }: what the pointer is over
  cur: [], // [{ d, k }]: what the caret is in
  showTikz: new Set(),
};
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

function decorateDiagrams() {
  document.querySelectorAll("#diagrams .card").forEach((card) => {
    const d = Number(card.dataset.d);
    card.querySelectorAll("[data-k]").forEach((e) => {
      const p = { d, k: Number(e.dataset.k) };
      e.classList.toggle("sel", same(p, state.sel));
      e.classList.toggle("hov", same(p, state.hov));
      e.classList.toggle("cur", state.cur.some((c) => same(c, p)));
      e.classList.toggle("bad", itemOf(p)?.ok === false);
      e.classList.toggle("movable", !!itemOf(p)?.at);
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

const KIND = { obj: "object", hom: "arrow", comm: "commuting cell" };

function inspect() {
  const box = $("#inspector");
  const it = itemOf(state.sel);
  if (!it) {
    box.replaceChildren(el("p", "hint", "Click an object, an arrow or a ⟳ in a diagram, or drag an object to move it. Or put the cursor on a definition in the code."));
    return;
  }
  const head = el("div");
  head.append(el("span", "kind" + (it.ok === false ? " bad" : ""), (it.kind === "hom" && it.how ? it.how : KIND[it.kind]) + (it.ok === false ? " · does not typecheck" : "")));
  if (it.kind === "hom") head.append(el("span", "note", `${it.src} → ${it.tgt}`));
  if (it.kind === "obj") head.append(el("span", "note", `named ${it.id} in the diagram`));
  const sig = el("div", "sig");
  if (it.kind === "comm") sig.append(el("span", null, it.term + " : "), el("span", "ty", it.type));
  else sig.append(el("span", null, it.term), el("span", "ty", " : " + it.type));
  const kids = [head, sig];
  if (it.doc && it.decl) kids.push(el("div", "doc", it.doc));
  const links = el("div", "links");
  if (it.decl) {
    const b = el("button", null, `${it.const} is defined at line ${it.decl.line + 1}`);
    b.onclick = () => editor.goto(it.decl.line, it.decl.ch);
    links.append(b);
  } else if (it.const) links.append(el("span", "note", `${it.const} comes from the library`));
  if (it.range) {
    const b = el("button", null, `bound at line ${it.range.line + 1}`);
    b.onclick = () => editor.goto(it.range.line, it.range.ch);
    links.append(b);
  }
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

// Diagram → code, as an edit: dragging an object or a cell rewrites its
// `(row, column)` in the buffer, and Lean and TeX draw the diagram again.
let drag = null;
let suppressClick = false;

function dragStart(e, d, card) {
  suppressClick = false;
  const t = e.target.closest("[data-k]");
  const dg = state.diagrams[d];
  // Only when what is on screen is about the text in the editor: the ranges
  // an edit goes to are the ones Lean reported for the buffer it last checked.
  if (!t || e.button !== 0 || !dg || dg.svgKey !== dg.key || state.checked !== editor.value) return;
  const k = Number(t.dataset.k), it = dg.items[k];
  if (!it?.at) return;
  const svg = $("svg", card);
  drag = { d, k, it, x: e.clientX, y: e.clientY, moved: false, id: e.pointerId, els: [...card.querySelectorAll(`[data-k="${k}"]`)], px: svg.getBoundingClientRect().width / svg.viewBox.baseVal.width, unit: dg.unit };
}

function dragMove(e, pic) {
  if (!drag || e.pointerId !== drag.id) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  if (!drag.moved) { drag.moved = true; pic.setPointerCapture(e.pointerId); pic.classList.add("dragging"); }
  for (const x of drag.els) x.style.transform = `translate(${dx / drag.px}px, ${dy / drag.px}px)`;
}

function dragEnd(e, pic) {
  if (!drag || e.pointerId !== drag.id) return;
  const g = drag;
  drag = null;
  pic.classList.remove("dragging");
  if (!g.moved) return;
  suppressClick = true;
  const snap = (v) => { const r = Math.round(v * 20) / 20; return String(Object.is(r, -0) ? 0 : Number(r.toFixed(2))); };
  const row = snap(g.it.row + (e.clientY - g.y) / g.px / g.unit.y);
  const col = snap(g.it.col + (e.clientX - g.x) / g.px / g.unit.x);
  if (e.type === "pointercancel" || (Number(row) === g.it.row && Number(col) === g.it.col)) {
    for (const x of g.els) x.style.transform = "";
    return;
  }
  const [from, to] = span(g.it.at);
  const caret = editor.caret();
  editor.replace(from, to, `(${row}, ${col})`);
  editor.ta.setSelectionRange(caret, caret);
  state.sel = { d: g.d, k: g.k };
  check(); // no need to wait for the typing pause
}

function renderDiagrams() {
  const host = $("#diagrams");
  const old = new Map([...host.querySelectorAll(".card")].map((c) => [Number(c.dataset.d), c]));
  if (!state.diagrams.length) {
    host.replaceChildren(el("div", "empty", state.ready ? "No diagram in this buffer yet. Write one with the `diagram` command." : "Waiting for Lean."));
    return;
  }
  const cards = state.diagrams.map((dg, d) => {
    let card = old.get(d);
    if (!card) {
      card = el("div", "card");
      card.dataset.d = d;
      const h = el("h2");
      const t = el("span", "t");
      t.title = "Show this diagram in the code";
      t.onclick = () => editor.goto(state.diagrams[d].range.line, 0);
      const b = el("button", null, "TikZ");
      b.onclick = () => { state.showTikz.has(d) ? state.showTikz.delete(d) : state.showTikz.add(d); renderDiagrams(); };
      h.append(t, b);
      const pic = el("div", "pic");
      pic.addEventListener("click", (e) => {
        if (suppressClick) return void (suppressClick = false);
        const t = e.target.closest("[data-k]");
        select(t ? { d, k: Number(t.dataset.k) } : null);
      });
      pic.addEventListener("mouseover", (e) => {
        if (drag) return;
        const t = e.target.closest("[data-k]");
        const p = t ? { d, k: Number(t.dataset.k) } : null;
        if (same(p, state.hov) || (!p && !state.hov)) return;
        state.hov = p;
        decorateEditor();
        decorateDiagrams();
      });
      pic.addEventListener("mouseleave", () => { state.hov = null; decorateEditor(); decorateDiagrams(); });
      pic.addEventListener("pointerdown", (e) => dragStart(e, d, card));
      pic.addEventListener("pointermove", (e) => dragMove(e, pic));
      pic.addEventListener("pointerup", (e) => dragEnd(e, pic));
      pic.addEventListener("pointercancel", (e) => dragEnd(e, pic));
      card.append(h, pic);
    }
    $(".t", card).textContent = dg.title;
    const pic = $(".pic", card);
    if (dg.error) {
      pic.replaceChildren(el("div", "texerr", "TeX could not draw this:\n" + dg.error));
      card.dataset.key = "";
    } else if (dg.svg && card.dataset.key !== dg.svgKey) {
      pic.innerHTML = dg.svg;
      card.dataset.key = dg.svgKey;
      host.contains(card) ? wire(card, dg) : queueMicrotask(() => wire(card, dg));
    }
    card.classList.toggle("stale", !dg.error && dg.svgKey !== dg.key);
    $("pre.tikz", card)?.remove();
    if (state.showTikz.has(d)) card.append(el("pre", "tikz", dg.tikz));
    return card;
  });
  host.replaceChildren(...cards);
  queueMicrotask(decorateDiagrams);
}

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

// ---------- hover, goal, completion: the language server's, passed through ----------

// Markdown as the language server and the agent write it: fenced code, rules,
// paragraphs, lists, headings, inline code, bold. Light on purpose. Whatever
// it does not know shows as the text it is. An unclosed fence, as in a reply
// still streaming in, is code to the end.
// Code spans are set aside first, so bold can wrap one (**`name`**) and a `**` inside one stays as it is.
const inline = (s) => {
  const code = [];
  return esc(s.replace(/`([^`\n]+)`/g, (_, c) => `\u0001${code.push(c) - 1}\u0001`))
    .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\u0001(\d+)\u0001/g, (_, n) => `<code>${esc(code[n])}</code>`);
};

function block(p) {
  let out = "", para = [], list = null;
  const endPara = () => { if (para.length) out += `<p>${para.map(inline).join("\n")}</p>`; para = []; };
  const endList = () => { if (list) out += `<${list.tag}>${list.items.map((it) => `<li>${it.map(inline).join("\n")}</li>`).join("")}</${list.tag}>`; list = null; };
  for (const line of p.split("\n")) {
    const h = line.match(/^#{1,6}\s+(.*)$/);
    const li = line.match(/^\s*(?:([-*•])|\d+[.)])\s+(.*)$/);
    if (h) { endPara(); endList(); out += `<h4>${inline(h[1])}</h4>`; }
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

function markdown(src) {
  return src
    .split("```")
    .map((part, i) => {
      if (i % 2) return `<pre>${esc(part.replace(/^[a-z0-9]*\n/, "").replace(/\n$/, ""))}</pre>`;
      return part
        .split(/\n\*\*\*\n|\n\s*\n/)
        .map((p) => p.replace(/^\*\*\*\n?/, "").trim())
        .filter(Boolean)
        .map(block)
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
    if (e.buttons || !state.ready) return;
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
      timer = setTimeout(() => state.ready && send({ type: "goal", id: ++id, ...editor.cursor() }), 120);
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
      if (!state.ready) return;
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
  const push = () => send({ type: "notes", text: ta.value });
  ta.addEventListener("input", () => {
    store.set(NOTES, ta.value);
    clearTimeout(timer);
    timer = setTimeout(push, 400);
  });
  return {
    ta,
    push() { clearTimeout(timer); push(); },
    set(v) { ta.value = v; store.set(NOTES, v); this.push(); },
  };
})();

// ---------- the agent ----------

// The canned requests behind the quick actions. They are prompts: they say
// what to do, what not to do, and what to report, because the agent reads
// them with nothing else from the user.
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
      cur.node.innerHTML = markdown(cur.raw);
      if (stick) log.scrollTop = log.scrollHeight;
    });
  };
  // The streamed text is complete: what comes next starts a new block.
  const settle = () => {
    if (!cur) return;
    cur.node.innerHTML = markdown(cur.raw);
    cur.node.classList.remove("live");
    cur = null;
  };

  function apply(ev) {
    switch (ev.kind) {
      case "user": {
        settle();
        const d = el("div", "turn user", ev.text);
        if (ev.selection?.text) d.append(el("span", "sel", `${ev.selection.from === "lean" ? "Lean" : "notes"}: ${ev.selection.text}`));
        add(d);
        break;
      }
      case "start":
        settle();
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
        row.append(el("span", "dot"), el("span", "name", ev.name), el("span", "sum", ev.summary ?? ""), el("span", "res"));
        row.title = `${ev.name} ${ev.summary ?? ""}`.trim();
        tools.set(ev.id, row);
        add(row);
        break;
      }
      case "tool-result": {
        const row = tools.get(ev.id);
        if (!row) break;
        row.className = "tool " + (ev.ok ? "ok" : "failed");
        $(".res", row).textContent = ev.summary ?? "";
        if (ev.summary) row.title += "\n→ " + ev.summary;
        break;
      }
      case "error":
        settle();
        add(el("div", "turn error", ev.text));
        break;
      case "done":
        settle();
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
  }

  // ---- what can be sent, and the buttons that say so ----

  const live = () => connected && info && info.backend !== "none";
  const canAsk = () => live() && !busy;
  const why = () => (!connected ? "Not connected to the server" : !info ? "Waiting for the server" : info.backend === "none" ? "No agent is configured" : busy ? "The agent is working" : "");

  function refresh() {
    const none = info?.backend === "none";
    $("#composer").hidden = none;
    $("#nobackend").hidden = !none;
    log.classList.toggle("none", none);
    if (none) $("#nobackend").textContent = info.hint || "No agent backend is configured on the server.";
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
    const text = t.value.slice(t.selectionStart, t.selectionEnd);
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

  // ---- sending ----

  // Not shown until the server echoes it as a `user` event, so a reload and this page tell the same story.
  function ask(text, { attach = true } = {}) {
    if (!text.trim() || !canAsk()) return false;
    const selection = attach ? attachment() : null;
    send({ type: "agent", text, ...(selection && { selection }) });
    if (selection) drop();
    return true;
  }
  const submit = () => { if (ask(prompt.value)) { prompt.value = ""; grow(); } };
  const grow = () => { prompt.style.height = "auto"; prompt.style.height = prompt.scrollHeight + 2 + "px"; };
  prompt.addEventListener("input", grow);
  prompt.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  sendB.onclick = submit;
  stopB.onclick = () => send({ type: "agent-stop" });
  $("#new-chat").onclick = () => send({ type: "agent-reset" });
  for (const b of document.querySelectorAll("[data-quick]")) {
    b.dataset.title = b.title;
    b.onclick = () => ask(QUICK[b.dataset.quick]);
  }
  refresh();

  return {
    canAsk,
    why,
    ask,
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
      busy = false;
      for (const ev of events ?? []) apply(ev);
      if (!working) settle();
      setBusy(!!working);
      log.scrollTop = log.scrollHeight;
    },
    busy: () => busy,
    connected(c) {
      connected = c;
      if (!c) { info = null; busy = false; $("#agent-pill").hidden = true; }
      refresh();
      renderMessages();
    },
  };
})();

// The agent wrote the buffer: in as an edit the user can undo, the changed
// lines lit up, and checked at once rather than after the typing pause.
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

const hist = (() => {
  const btn = $("#history-btn"), panel = $("#history"), bar = $("#branches"), list = $("#commits"), form = $("#commit-form"), msg = $("#commit-msg"), noteEl = $("#history-note");
  let head = null, branch = null, branches = [], commits = [], noteTimer;
  // The picture: one row per commit, one lane per branch, in CSS pixels.
  const ROW = 44, LANE = 16, X0 = 16, R = 4.5;
  const COLORS = ["--accent", "--cur", "--good", "--kw", "--warn", "--str", "--num"];
  const NS = "http://www.w3.org/2000/svg";
  const svg = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

  const ago = (t) => {
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 45) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };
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
    if (!commits.length) return list.replaceChildren(el("p", "hint", "No commits yet. The pad commits itself when the agent finishes a turn, and when you stop editing for a while."));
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
      r.append(top, el("span", "meta", `${c.id.slice(0, 7)} · ${ago(c.at)} · ${c.kind === "agent" ? "agent turn" : c.kind === "manual" ? "committed by hand" : "edit"}`));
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
  function show(open) {
    panel.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
    if (!open) return;
    render(); // the times have moved on
    $(".commit.head", list)?.scrollIntoView({ block: "nearest" });
  }

  btn.onclick = () => show(panel.hidden);
  form.onsubmit = (e) => {
    e.preventDefault();
    flush();
    if (ws?.readyState !== 1) return say("Not connected to the server.");
    send({ type: "commit", message: msg.value });
    msg.value = "";
  };
  document.addEventListener("pointerdown", (e) => { if (!panel.hidden && !panel.contains(e.target) && e.target !== btn) show(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) show(false); });

  return {
    set(m) {
      head = m.head; branch = m.branch ?? null; branches = m.branches ?? []; commits = m.commits ?? [];
      btn.textContent = branch ? `History · ${branch}` : head ? `History · ${head.slice(0, 7)}` : "History";
      if (!panel.hidden) render();
    },
    say,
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
  ws.onopen = () => { agent.connected(true); notes.push(); };
  ws.onmessage = (e) => receive(JSON.parse(e.data));
  ws.onclose = () => { status("server is gone, retrying", "bad"); state.ready = false; agent.connected(false); setTimeout(connect, 1500); };
}

let waiting = false;
async function waitForLean() {
  if (waiting) return;
  waiting = true;
  try {
    for (;;) {
      try {
        const s = await (await fetch("/api/status")).json();
        if (s.error) return status("Lean did not start: " + s.error.split("\n")[0], "bad");
        if (s.ready) { state.ready = true; sent = null; return check(); }
      } catch {}
      status("Lean is starting", "busy");
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    waiting = false;
  }
}

let timer, sent = null;
function check() {
  clearTimeout(timer);
  if (!state.ready || ws.readyState !== 1 || sent === editor.value) return;
  sent = editor.value;
  status("checking", "busy");
  send({ type: "check", seq: ++state.seq, code: sent });
}

function receive(m) {
  if (m.type === "status") { state.ready = false; return void waitForLean(); }
  if (m.type === "hover") return tip.show(m);
  if (m.type === "goal") return goal.show(m);
  if (m.type === "complete") return complete.show(m);
  // The agent's messages are about the conversation, not about one buffer: no seq.
  if (m.type === "hello") return agent.hello(m);
  if (m.type === "agent") return agent.event(m.ev);
  if (m.type === "buffer") return applyBuffer(m.code);
  if (m.type === "history") return hist.set(m);
  if (m.type === "history-note") return hist.say(m.text);
  if (m.type === "restore") return restore(m);
  if (m.seq !== state.seq) return; // about an older buffer
  if (m.type === "progress") return status(`checking · line ${m.line + 1}`, "busy");
  if (m.type === "lean") {
    state.checked = sent;
    state.messages = m.messages;
    // Keep the picture that is on screen until its replacement arrives.
    state.diagrams = m.diagrams.map((dg, d) => ({ ...dg, svg: state.diagrams[d]?.svg, svgKey: state.diagrams[d]?.svgKey }));
    const errors = m.messages.filter((x) => x.severity === "error").length;
    if (m.failed) { status("Lean stopped", "bad"); sent = null; }
    else status(errors ? `${errors} error${errors > 1 ? "s" : ""}` : `checked in ${m.ms < 1000 ? m.ms + " ms" : (m.ms / 1000).toFixed(1) + " s"}`, errors ? "bad" : "good");
    if (state.sel && !itemOf(state.sel)) state.sel = null;
    state.cur = hitsAt(editor.cursor());
    renderMessages();
    renderDiagrams();
    decorateEditor();
    inspect();
    goal.ask();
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
  (v) => {
    store.set(STORE, v);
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

const example = async (path) => { try { const r = await fetch(path); return r.ok ? await r.text() : ""; } catch { return ""; } };

// Both halves of the example: the identity as pasted, and its Lean. As an edit, so Undo brings the old buffer back.
$("#reset").onclick = async () => {
  const [n, code] = await Promise.all([example(EXAMPLE_NOTES), example(EXAMPLE)]);
  notes.set(n);
  applyBuffer(code, { flash: false });
};

(async () => {
  // Before the rename this was the diagram explorer. Its buffer comes along, once.
  if (store.get(STORE) == null && store.get(OLD_STORE) != null) {
    store.set(STORE, store.get(OLD_STORE));
    try { localStorage.removeItem(OLD_STORE); } catch {}
  }
  const [code, n] = [store.get(STORE), store.get(NOTES)];
  notes.ta.value = n ?? (await example(EXAMPLE_NOTES));
  editor.set(code ?? (await example(EXAMPLE)));
  renderDiagrams();
  inspect();
  connect();
})();
