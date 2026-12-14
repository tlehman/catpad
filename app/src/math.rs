//! The math in the agent's replies and in the Lean comments, typeset as Unicode.
//!
//! The page has KaTeX. Here a formula becomes text: `\mathbb{R}` is ℝ, `\pi^{-1}(U)` is π⁻¹(U),
//! `\to` is →, letters are italic and `\mathbf` is bold. Spaces are TeX's: those in the source
//! are dropped, and relations and binary operators get one on each side. A script with no
//! Unicode form keeps its `^` or `_`, and a command this does not know keeps its backslash.

use std::ops::Range;

/// How a stretch of typeset text is drawn.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Style {
    Italic,
    Bold,
    BoldItalic,
}

/// A formula, typeset: the text, and the stretches of it that are not upright (byte ranges).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Typeset {
    pub text: String,
    pub styles: Vec<(Range<usize>, Style)>,
}

/// One formula found in a text: where it is, with its delimiters, and what is between them.
#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub range: Range<usize>,
    pub tex: Range<usize>,
    pub display: bool,
}

/// The formulas in `s`, as doc-gen4 and the page read them (MATH in web/app.js): `$$display$$`
/// or `$inline$`, where an inline one does not start or end with a space and stays on one line,
/// so "costs $5 and $10" is no formula. `\(inline\)` and `\[display\]` too. `\$` is a dollar.
pub fn find(s: &str) -> Vec<Found> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' if i + 1 < b.len() && (b[i + 1] == b'(' || b[i + 1] == b'[') => {
                let close = if b[i + 1] == b'(' { "\\)" } else { "\\]" };
                if let Some(e) = s[i + 2..].find(close) {
                    out.push(Found { range: i..i + 2 + e + 2, tex: i + 2..i + 2 + e, display: b[i + 1] == b'[' });
                    i += 2 + e + 2;
                    continue;
                }
                i += 2;
            }
            b'\\' => i += 2,
            b'$' if b.get(i + 1) == Some(&b'$') => {
                let from = i + 2;
                match s[from..].find("$$") {
                    Some(e) if e > 0 && !s[from..from + e].trim().is_empty() => {
                        out.push(Found { range: i..from + e + 2, tex: from..from + e, display: true });
                        i = from + e + 2;
                    }
                    _ => i += 2,
                }
            }
            b'$' => {
                let from = i + 1;
                let mut j = from;
                let mut end = None;
                while j < b.len() {
                    match b[j] {
                        b'\\' => j += 2,
                        b'\n' => break,
                        b'$' => {
                            end = Some(j);
                            break;
                        }
                        _ => j += 1,
                    }
                }
                match end {
                    Some(e) if e > from && !b[from].is_ascii_whitespace() && !b[e - 1].is_ascii_whitespace() => {
                        out.push(Found { range: i..e + 1, tex: from..e, display: false });
                        i = e + 1;
                    }
                    _ => i += 1,
                }
            }
            _ => i += 1,
        }
    }
    out
}

/// `tex`, typeset.
pub fn typeset(tex: &str) -> Typeset {
    let mut p = Parser { s: tex.chars().collect(), i: 0, font: Font::Normal, text_mode: false, script: 0, env: 0 };
    let mut out = Out::default();
    p.seq(&mut out, false);
    out.finish()
}

/// The formulas in a Lean buffer's comments, typeset, and where each line starts.
#[derive(Default)]
pub struct InComments {
    /// The buffer these were found in.
    pub src: String,
    pub items: Vec<Placed>,
    pub starts: Vec<usize>,
}

/// A formula in a comment: its source with the delimiters, its line, where its comment ends,
/// and how it reads typeset.
pub struct Placed {
    /// Inline code (`` `…` ``), drawn in the code's font, rather than a formula.
    pub code: bool,
    pub range: Range<usize>,
    pub line: usize,
    pub comment_end: usize,
    pub ts: Typeset,
}

impl InComments {
    /// Only formulas on one line: a typeset one stands over its own source.
    pub fn of(src: &str, comments: &[Range<usize>]) -> Self {
        let mut starts = vec![0];
        starts.extend(src.match_indices('\n').map(|(i, _)| i + 1));
        let mut items = Vec::new();
        let line_of = |at: usize| starts.partition_point(|s| *s <= at) - 1;
        for c in comments {
            let body = &src[c.clone()];
            // Inline code first, as Markdown reads it: what is between backticks is not math. A
            // span that goes on over a line break is drawn line by line.
            let code = code_spans(body);
            for r in &code {
                let (mut a, b) = (c.start + r.start, c.start + r.end);
                while a < b {
                    let e = src[a..b].find('\n').map_or(b, |n| a + n);
                    let inner = src[a..e].trim_start_matches('`').trim_end_matches('`');
                    let inner = if e == b { inner } else { inner.trim_end() };
                    let inner = if a == c.start + r.start { inner } else { inner.trim_start() };
                    if !inner.is_empty() {
                        items.push(Placed { code: true, line: line_of(a), range: a..e, comment_end: c.end, ts: Typeset { text: inner.to_owned(), styles: vec![] } });
                    }
                    a = e + 1;
                }
            }
            for f in find(body) {
                if code.iter().any(|r| r.start < f.range.end && f.range.start < r.end) {
                    continue;
                }
                let range = c.start + f.range.start..c.start + f.range.end;
                if src[range.clone()].contains('\n') {
                    continue;
                }
                let ts = typeset(&src[c.start + f.tex.start..c.start + f.tex.end]);
                if ts.text.is_empty() {
                    continue;
                }
                items.push(Placed { code: false, line: line_of(range.start), range, comment_end: c.end, ts });
            }
        }
        items.sort_by_key(|it| it.range.start);
        InComments { src: src.to_owned(), items, starts }
    }

    /// The lines that have formulas, each with its formulas (indices into `items`, in order).
    pub fn lines(&self) -> Vec<(usize, Range<usize>)> {
        let mut out: Vec<(usize, Range<usize>)> = Vec::new();
        for (i, it) in self.items.iter().enumerate() {
            match out.last_mut() {
                Some((l, r)) if *l == it.line => r.end = i + 1,
                _ => out.push((it.line, i..i + 1)),
            }
        }
        out
    }

    /// Where line `line` ends, before its newline.
    pub fn line_end(&self, line: usize) -> usize {
        self.starts.get(line + 1).map(|s| s - 1).unwrap_or(self.src.len())
    }

    pub fn line_of(&self, offset: usize) -> usize {
        self.starts.partition_point(|s| *s <= offset).saturating_sub(1)
    }
}

/// Inline code in a comment: `` `…` `` (or ``` ``…`` ```, with as many backticks to close), not
/// across a blank line. Byte ranges of `s`, with the backticks.
fn code_spans(s: &str) -> Vec<Range<usize>> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'`' {
            i += 1;
            continue;
        }
        let n = b[i..].iter().take_while(|c| **c == b'`').count();
        let fence = &s[i..i + n];
        let from = i + n;
        let mut j = from;
        let mut end = None;
        while let Some(k) = s[j..].find(fence) {
            let at = j + k;
            let run = b[at..].iter().take_while(|c| **c == b'`').count();
            if run == n {
                end = Some(at);
                break;
            }
            j = at + run;
        }
        match end {
            Some(e) if e > from && !s[from..e].contains("\n\n") && !s[from..e].trim().is_empty() => {
                out.push(i..e + n);
                i = e + n;
            }
            _ => i = from,
        }
    }
    out
}

// ---------- the output ----------

const ITALIC: u8 = 1;
const BOLD: u8 = 2;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Class {
    Ord,
    Op,
    Bin,
    Rel,
    Open,
    Close,
    Punct,
}

#[derive(Default, Clone)]
struct Out {
    cells: Vec<(char, u8)>,
    last: Option<Class>,
    /// A space is owed before the next atom: after a relation, a binary operator, a comma; or,
    /// after an operator name, before anything but an opening bracket.
    owed: Option<Class>,
}

impl Out {
    fn push_str(&mut self, s: &str, flags: u8) {
        self.cells.extend(s.chars().map(|c| (c, flags)));
    }

    fn space(&mut self) {
        if self.cells.last().is_some_and(|(c, _)| !c.is_whitespace()) {
            self.cells.push((' ', 0));
        }
    }

    /// An atom of class `class`, with TeX's spacing around it (none inside a script).
    fn atom(&mut self, class: Class, s: &str, flags: u8, script: bool) {
        let class = if class == Class::Bin && matches!(self.last, None | Some(Class::Bin | Class::Rel | Class::Open | Class::Punct | Class::Op)) { Class::Ord } else { class };
        if !script {
            match self.owed.take() {
                Some(Class::Op) if class == Class::Open => {}
                Some(_) if class != Class::Close && class != Class::Punct => self.space(),
                _ => {}
            }
            if matches!(class, Class::Rel | Class::Bin) && self.last.is_some() {
                self.space();
            }
        }
        self.push_str(s, flags);
        self.last = Some(class);
        if !script && matches!(class, Class::Rel | Class::Bin | Class::Punct | Class::Op) {
            self.owed = Some(class);
        }
    }

    /// Another typeset piece, as one atom of class `class`.
    fn append(&mut self, other: Out, class: Class, script: bool) {
        if other.cells.is_empty() {
            return;
        }
        if !script {
            match self.owed.take() {
                Some(Class::Op) if class == Class::Open => {}
                Some(_) if class != Class::Close && class != Class::Punct => self.space(),
                _ => {}
            }
        }
        self.cells.extend(other.cells);
        self.last = Some(class);
        self.owed = other.owed;
    }

    fn text(&self) -> String {
        self.cells.iter().map(|(c, _)| c).collect()
    }

    /// Whether this reads as one thing without brackets: one symbol, or a run of letters and digits.
    fn simple(&self) -> bool {
        let base: Vec<char> = self.cells.iter().map(|(c, _)| *c).filter(|c| !is_combining(*c)).collect();
        base.len() <= 1 || base.iter().all(|c| c.is_alphanumeric()) && !base.iter().any(|c| c.is_whitespace())
    }

    fn finish(self) -> Typeset {
        let mut cells = self.cells;
        while cells.last().is_some_and(|(c, _)| c.is_whitespace()) {
            cells.pop();
        }
        let start = cells.iter().position(|(c, _)| !c.is_whitespace()).unwrap_or(cells.len());
        let mut text = String::new();
        let mut styles: Vec<(Range<usize>, Style)> = Vec::new();
        for &(c, f) in &cells[start..] {
            let at = text.len();
            text.push(c);
            let style = match f {
                ITALIC => Some(Style::Italic),
                BOLD => Some(Style::Bold),
                3 => Some(Style::BoldItalic),
                _ => None,
            };
            let Some(style) = style else { continue };
            match styles.last_mut() {
                Some((r, s)) if *s == style && r.end == at => r.end = text.len(),
                _ => styles.push((at..text.len(), style)),
            }
        }
        Typeset { text, styles }
    }
}

fn is_combining(c: char) -> bool {
    matches!(c as u32, 0x300..=0x36f | 0x20d0..=0x20ff)
}

// ---------- the parser ----------

#[derive(Clone, Copy, PartialEq)]
enum Font {
    Normal,
    Roman,
    Italic,
    Bold,
    BoldItalic,
    Bb,
    Cal,
    Frak,
}

struct Parser {
    s: Vec<char>,
    i: usize,
    font: Font,
    /// In `\text{…}`: spaces count and letters are upright.
    text_mode: bool,
    script: usize,
    env: usize,
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.s.get(self.i).copied()
    }

    fn skip_spaces(&mut self) {
        while self.peek().is_some_and(char::is_whitespace) {
            self.i += 1;
        }
    }

    /// Until the end, or the `}` that closes the group this is in (consumed).
    fn seq(&mut self, out: &mut Out, in_group: bool) {
        while let Some(c) = self.peek() {
            if c == '}' {
                self.i += 1;
                if in_group {
                    return;
                }
                continue;
            }
            self.item(out);
        }
    }

    /// A `{group}` or one token, typeset on its own with the current font.
    fn arg(&mut self) -> Out {
        if !self.text_mode {
            self.skip_spaces();
        }
        let mut out = Out::default();
        match self.peek() {
            Some('{') => {
                self.i += 1;
                let font = self.font;
                self.seq(&mut out, true);
                self.font = font;
            }
            Some(_) => self.item(&mut out),
            None => {}
        }
        out
    }

    /// An argument read as plain text: `\begin{pmatrix}`'s name, `\hspace{1em}`'s length.
    fn raw_arg(&mut self) -> String {
        self.skip_spaces();
        if self.peek() != Some('{') {
            return self.peek().map(|c| {
                self.i += 1;
                c.to_string()
            }).unwrap_or_default();
        }
        self.i += 1;
        let mut depth = 1;
        let mut s = String::new();
        while let Some(c) = self.peek() {
            self.i += 1;
            match c {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                _ => {}
            }
            s.push(c);
        }
        s
    }

    /// `[…]` after a command, if there is one.
    fn optional(&mut self) -> Option<Out> {
        self.skip_spaces();
        if self.peek() != Some('[') {
            return None;
        }
        self.i += 1;
        let mut out = Out::default();
        while let Some(c) = self.peek() {
            if c == ']' {
                self.i += 1;
                break;
            }
            self.item(&mut out);
        }
        Some(out)
    }

    /// An argument in a font: `\mathbb{R}`, `\text{if }`.
    fn in_font(&mut self, font: Font, text_mode: bool) -> Out {
        let (f, t) = (self.font, self.text_mode);
        self.font = font;
        self.text_mode = text_mode;
        let out = self.arg();
        self.font = f;
        self.text_mode = t;
        out
    }

    fn flags_of_letter(&self) -> u8 {
        match self.font {
            Font::Normal if !self.text_mode => ITALIC,
            Font::Italic => ITALIC,
            Font::Bold => BOLD,
            Font::BoldItalic => BOLD | ITALIC,
            _ => 0,
        }
    }

    fn item(&mut self, out: &mut Out) {
        let Some(c) = self.peek() else { return };
        self.i += 1;
        let script = self.script > 0;
        match c {
            c if c.is_whitespace() => {
                if self.text_mode {
                    out.space();
                }
            }
            '{' => {
                let font = self.font;
                let mut inner = Out::default();
                self.seq(&mut inner, true);
                self.font = font;
                out.append(inner, Class::Ord, script);
            }
            '^' | '_' => {
                self.script += 1;
                let arg = self.arg();
                self.script -= 1;
                attach(out, arg, c == '^');
            }
            '\'' => {
                let mut primes = 1;
                while self.peek() == Some('\'') {
                    self.i += 1;
                    primes += 1;
                }
                out.push_str(match primes {
                    1 => "′",
                    2 => "″",
                    _ => "‴",
                }, 0);
            }
            '\\' => self.command(out),
            '&' => out.space(),
            '~' => out.push_str(" ", 0),
            c if self.text_mode => out.push_str(&c.to_string(), self.flags_of_letter()),
            c if c.is_ascii_alphabetic() || c.is_ascii_digit() && matches!(self.font, Font::Bb) => {
                let mapped = restyle(c, self.font);
                let flags = if mapped == c { if c.is_ascii_digit() { self.flags_of_letter() & BOLD } else { self.flags_of_letter() } } else { 0 };
                out.atom(Class::Ord, &mapped.to_string(), flags, script);
            }
            c if c.is_ascii_digit() || c == '.' => out.atom(Class::Ord, &c.to_string(), self.flags_of_letter() & BOLD, script),
            '+' => out.atom(Class::Bin, "+", 0, script),
            '-' => out.atom(Class::Bin, "−", 0, script),
            '*' => out.atom(Class::Bin, "∗", 0, script),
            '=' | '<' | '>' | ':' => out.atom(Class::Rel, &c.to_string(), 0, script),
            ',' | ';' => out.atom(Class::Punct, &c.to_string(), 0, script),
            '(' | '[' => out.atom(Class::Open, &c.to_string(), 0, script),
            ')' | ']' => out.atom(Class::Close, &c.to_string(), 0, script),
            c => out.atom(Class::Ord, &c.to_string(), 0, script),
        }
    }

    fn command(&mut self, out: &mut Out) {
        let script = self.script > 0;
        let Some(first) = self.peek() else {
            out.push_str("\\", 0);
            return;
        };
        if !first.is_ascii_alphabetic() {
            self.i += 1;
            match first {
                '\\' => {
                    if self.env > 0 {
                        out.atom(Class::Punct, ";", 0, script);
                    } else {
                        out.space();
                    }
                    self.optional();
                }
                ',' | ':' | '>' => out.push_str("\u{2009}", 0),
                ';' => out.push_str(" ", 0),
                '!' | '/' => {}
                ' ' => out.push_str(" ", 0),
                '{' => out.atom(Class::Open, "{", 0, script),
                '}' => out.atom(Class::Close, "}", 0, script),
                '|' => out.atom(Class::Ord, "‖", 0, script),
                c => out.atom(Class::Ord, &c.to_string(), 0, script),
            }
            return;
        }
        let start = self.i;
        while self.peek().is_some_and(|c| c.is_ascii_alphabetic()) {
            self.i += 1;
        }
        let name: String = self.s[start..self.i].iter().collect();
        if self.peek() == Some('*') && name == "operatorname" {
            self.i += 1;
        }
        if self.text_mode {
            // In text a control word swallows the spaces after it, as in TeX.
            self.skip_spaces();
        }
        let name = name.as_str();

        if let Some((class, sym)) = symbol(name) {
            let flags = if class == Class::Ord && name.chars().next().is_some_and(|c| c.is_ascii_lowercase()) && is_greek(sym) && !matches!(self.font, Font::Roman) { self.flags_of_letter() } else { 0 };
            out.atom(class, sym, flags, script);
            return;
        }
        if let Some(op) = OP_NAMES.iter().find(|n| **n == name) {
            out.atom(Class::Op, op, 0, script);
            return;
        }
        match name {
            "mathbb" | "Bbb" | "mathds" | "bbold" => self.font_arg(out, Font::Bb),
            "mathcal" | "mathscr" => self.font_arg(out, Font::Cal),
            "mathfrak" => self.font_arg(out, Font::Frak),
            "mathbf" | "textbf" | "mathbfup" => self.font_arg(out, Font::Bold),
            "boldsymbol" | "bm" | "mathbfit" => self.font_arg(out, Font::BoldItalic),
            "mathrm" | "mathup" | "mathsf" | "mathtt" => self.font_arg(out, Font::Roman),
            "mathnormal" => self.font_arg(out, Font::Normal),
            "mathit" | "textit" | "emph" | "textsl" => self.font_arg(out, Font::Italic),
            "text" | "textrm" | "textup" | "textsf" | "texttt" | "mbox" | "hbox" | "textnormal" | "textmd" => {
                let inner = self.in_font(Font::Roman, true);
                out.append(inner, Class::Ord, script);
            }
            "operatorname" | "DeclareMathOperator" => {
                let inner = self.in_font(Font::Roman, false);
                let s = inner.text();
                out.atom(Class::Op, &s, 0, script);
            }
            // Font switches without braces, to the end of the group: `{\rm d}x`.
            "rm" | "sf" | "tt" | "upshape" => self.font = Font::Roman,
            "bf" | "bfseries" => self.font = Font::Bold,
            "it" | "itshape" => self.font = Font::Italic,
            "cal" => self.font = Font::Cal,
            "frac" | "dfrac" | "tfrac" | "cfrac" => {
                let a = self.arg();
                let b = self.arg();
                frac(out, a, b, script);
            }
            "binom" | "dbinom" | "tbinom" => {
                let a = self.arg();
                let b = self.arg();
                let mut s = Out::default();
                s.push_str("C(", 0);
                s.cells.extend(a.cells);
                s.push_str(", ", 0);
                s.cells.extend(b.cells);
                s.push_str(")", 0);
                out.append(s, Class::Ord, script);
            }
            "sqrt" => {
                let index = self.optional().map(|o| o.text());
                let a = self.arg();
                let root = match index.as_deref() {
                    Some("3") => "∛".to_string(),
                    Some("4") => "∜".to_string(),
                    Some(n) => match n.chars().map(sup).collect::<Option<String>>() {
                        Some(s) => format!("{s}√"),
                        None => format!("({n})√"),
                    },
                    None => "√".to_string(),
                };
                let mut s = Out::default();
                s.push_str(&root, 0);
                bracket(&mut s, a);
                out.append(s, Class::Ord, script);
            }
            "bar" | "overline" | "hat" | "widehat" | "tilde" | "widetilde" | "vec" | "overrightarrow" | "dot" | "ddot" | "check" | "breve" | "acute" | "grave" | "underline" | "mathring" => {
                let mark = match name {
                    "bar" => '\u{304}',
                    "overline" => '\u{305}',
                    "hat" | "widehat" => '\u{302}',
                    "tilde" | "widetilde" => '\u{303}',
                    "vec" | "overrightarrow" => '\u{20d7}',
                    "dot" => '\u{307}',
                    "ddot" => '\u{308}',
                    "check" => '\u{30c}',
                    "breve" => '\u{306}',
                    "acute" => '\u{301}',
                    "grave" => '\u{300}',
                    "underline" => '\u{332}',
                    _ => '\u{30a}',
                };
                let a = self.arg();
                let mut s = Out::default();
                for (c, f) in a.cells {
                    s.cells.push((c, f));
                    if !is_combining(c) && !c.is_whitespace() {
                        s.cells.push((mark, f));
                    }
                }
                out.append(s, Class::Ord, script);
            }
            "not" => {
                let mut s = Out::default();
                self.skip_spaces();
                self.item(&mut s);
                let class = s.last.unwrap_or(Class::Rel);
                let text = s.text().trim().to_string();
                let negated = match text.as_str() {
                    "=" => "≠".to_string(),
                    "∈" => "∉".to_string(),
                    "⊂" => "⊄".to_string(),
                    "⊆" => "⊈".to_string(),
                    "≅" => "≇".to_string(),
                    "∼" => "≁".to_string(),
                    "≡" => "≢".to_string(),
                    "∣" => "∤".to_string(),
                    t => format!("{t}\u{338}"),
                };
                out.atom(class, &negated, 0, script);
            }
            "overset" | "stackrel" | "underset" => {
                let over = self.arg();
                let base = self.arg();
                let class = base.last.unwrap_or(Class::Ord);
                let mut s = Out::default();
                s.cells.extend(base.cells);
                attach(&mut s, over, name != "underset");
                out.append(s, class, script);
            }
            "xrightarrow" | "xleftarrow" | "xmapsto" | "xhookrightarrow" | "xtwoheadrightarrow" => {
                let below = self.optional();
                let above = self.arg();
                let arrow = match name {
                    "xrightarrow" => "→",
                    "xleftarrow" => "←",
                    "xmapsto" => "↦",
                    "xhookrightarrow" => "↪",
                    _ => "↠",
                };
                let mut s = Out::default();
                s.push_str(arrow, 0);
                attach(&mut s, above, true);
                if let Some(b) = below {
                    attach(&mut s, b, false);
                }
                out.atom(Class::Rel, &s.text(), 0, script);
            }
            "overbrace" | "underbrace" | "boxed" | "displaystyle" | "textstyle" | "scriptstyle" | "mathop" | "mathord" | "mathrel" | "mathbin" | "mathopen" | "mathclose" | "mathpunct" | "ensuremath" | "smash" => {
                if !matches!(name, "displaystyle" | "textstyle" | "scriptstyle") {
                    let a = self.arg();
                    let class = match name {
                        "mathop" => Class::Op,
                        "mathrel" => Class::Rel,
                        "mathbin" => Class::Bin,
                        "mathopen" => Class::Open,
                        "mathclose" => Class::Close,
                        "mathpunct" => Class::Punct,
                        _ => Class::Ord,
                    };
                    if matches!(class, Class::Rel | Class::Bin) {
                        out.atom(class, &a.text(), 0, script);
                    } else {
                        out.append(a, class, script);
                    }
                }
            }
            "left" | "right" | "middle" | "big" | "Big" | "bigg" | "Bigg" | "bigl" | "bigr" | "Bigl" | "Bigr" | "biggl" | "biggr" | "Biggl" | "Biggr" | "bigm" | "Bigm" => {
                self.skip_spaces();
                if self.peek() == Some('.') {
                    self.i += 1;
                }
            }
            "limits" | "nolimits" | "nonumber" | "notag" | "relax" | "displaylimits" | "allowbreak" | "nobreak" | "centering" | "hfill" | "hline" => {}
            "label" | "phantom" | "vphantom" | "hphantom" | "color" => {
                self.raw_arg();
            }
            "tag" => {
                let t = self.raw_arg();
                out.space();
                out.push_str(&format!("({t})"), 0);
            }
            "textcolor" | "colorbox" => {
                self.raw_arg();
                let a = self.arg();
                out.append(a, Class::Ord, script);
            }
            "hspace" | "hskip" | "kern" | "mkern" | "mskip" | "vspace" => {
                if self.peek() == Some('{') || name.ends_with("space") {
                    self.raw_arg();
                }
                out.push_str(" ", 0);
            }
            "quad" => out.push_str("\u{2003}", 0),
            "qquad" => out.push_str("\u{2003}\u{2003}", 0),
            "thinspace" | "medspace" => out.push_str("\u{2009}", 0),
            "enspace" | "thickspace" | "space" | "nobreakspace" => out.push_str(" ", 0),
            "negthinspace" | "negmedspace" | "negthickspace" => {}
            "pmod" => {
                let a = self.arg();
                let mut s = Out::default();
                s.push_str(" (mod ", 0);
                s.cells.extend(a.cells);
                s.push_str(")", 0);
                out.append(s, Class::Ord, script);
            }
            "bmod" | "mod" => out.atom(Class::Bin, "mod", 0, script),
            "begin" => {
                let env = self.raw_arg();
                if env == "array" || env == "tabular" {
                    self.raw_arg();
                }
                self.env += 1;
                match env.trim_end_matches('*') {
                    "pmatrix" => out.atom(Class::Open, "(", 0, script),
                    "bmatrix" => out.atom(Class::Open, "[", 0, script),
                    "Bmatrix" | "cases" => out.atom(Class::Open, "{", 0, script),
                    "vmatrix" => out.atom(Class::Open, "|", 0, script),
                    "Vmatrix" => out.atom(Class::Open, "‖", 0, script),
                    _ => {}
                }
            }
            "end" => {
                let env = self.raw_arg();
                self.env = self.env.saturating_sub(1);
                match env.trim_end_matches('*') {
                    "pmatrix" => out.atom(Class::Close, ")", 0, script),
                    "bmatrix" => out.atom(Class::Close, "]", 0, script),
                    "Bmatrix" => out.atom(Class::Close, "}", 0, script),
                    "vmatrix" => out.atom(Class::Close, "|", 0, script),
                    "Vmatrix" => out.atom(Class::Close, "‖", 0, script),
                    _ => {}
                }
            }
            _ => out.atom(Class::Op, &format!("\\{name}"), 0, script),
        }
    }

    fn font_arg(&mut self, out: &mut Out, font: Font) {
        let script = self.script > 0;
        let inner = self.in_font(font, false);
        out.append(inner, Class::Ord, script);
    }
}

/// `arg` as a superscript (`up`) or a subscript of what `out` ends with.
fn attach(out: &mut Out, arg: Out, up: bool) {
    let text = arg.text();
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let map = if up { sup } else { sub };
    if let Some(s) = text.chars().map(map).collect::<Option<String>>() {
        out.push_str(&s, 0);
        return;
    }
    out.push_str(if up { "^" } else { "_" }, 0);
    let flags: Vec<(char, u8)> = arg.cells.into_iter().skip_while(|(c, _)| c.is_whitespace()).collect();
    let one = flags.iter().filter(|(c, _)| !is_combining(*c)).count() == 1;
    if !one {
        out.push_str("(", 0);
    }
    out.cells.extend(flags.into_iter().filter(|(c, _)| !c.is_whitespace() || !one));
    if !one {
        while out.cells.last().is_some_and(|(c, _)| c.is_whitespace()) {
            out.cells.pop();
        }
        out.push_str(")", 0);
    }
}

fn frac(out: &mut Out, a: Out, b: Out, script: bool) {
    let vulgar = match (a.text().as_str(), b.text().as_str()) {
        ("1", "2") => Some("½"),
        ("1", "3") => Some("⅓"),
        ("2", "3") => Some("⅔"),
        ("1", "4") => Some("¼"),
        ("3", "4") => Some("¾"),
        ("1", "5") => Some("⅕"),
        ("1", "6") => Some("⅙"),
        ("1", "8") => Some("⅛"),
        _ => None,
    };
    if let Some(v) = vulgar {
        out.atom(Class::Ord, v, 0, script);
        return;
    }
    let mut s = Out::default();
    bracket(&mut s, a);
    s.push_str("/", 0);
    bracket(&mut s, b);
    out.append(s, Class::Ord, script);
}

/// `a` after `s`, in brackets unless it is one thing.
fn bracket(s: &mut Out, a: Out) {
    let simple = a.simple();
    if !simple {
        s.push_str("(", 0);
    }
    let mut cells = a.cells;
    while cells.last().is_some_and(|(c, _)| c.is_whitespace()) {
        cells.pop();
    }
    s.cells.extend(cells.into_iter().skip_while(|(c, _)| c.is_whitespace()));
    if !simple {
        s.push_str(")", 0);
    }
}

fn is_greek(s: &str) -> bool {
    s.chars().all(|c| ('\u{3b1}'..='\u{3c9}').contains(&c) || matches!(c, 'ϵ' | 'ϑ' | 'ϖ' | 'ϱ' | 'ϕ' | 'ς'))
}

/// A letter or digit in a font: 𝔸, ℝ, 𝒞, 𝔤, 𝟙. Other fonts leave it as it is.
fn restyle(c: char, font: Font) -> char {
    let (upper, lower, digit, special): (u32, u32, Option<u32>, &[(char, char)]) = match font {
        Font::Bb => (0x1d538, 0x1d552, Some(0x1d7d8), &[('C', 'ℂ'), ('H', 'ℍ'), ('N', 'ℕ'), ('P', 'ℙ'), ('Q', 'ℚ'), ('R', 'ℝ'), ('Z', 'ℤ')]),
        Font::Cal => (0x1d49c, 0x1d4b6, None, &[('B', 'ℬ'), ('E', 'ℰ'), ('F', 'ℱ'), ('H', 'ℋ'), ('I', 'ℐ'), ('L', 'ℒ'), ('M', 'ℳ'), ('R', 'ℛ'), ('e', 'ℯ'), ('g', 'ℊ'), ('o', 'ℴ')]),
        Font::Frak => (0x1d504, 0x1d51e, None, &[('C', 'ℭ'), ('H', 'ℌ'), ('I', 'ℑ'), ('R', 'ℜ'), ('Z', 'ℨ')]),
        _ => return c,
    };
    if let Some((_, s)) = special.iter().find(|(k, _)| *k == c) {
        return *s;
    }
    let code = match c {
        'A'..='Z' => upper + (c as u32 - 'A' as u32),
        'a'..='z' => lower + (c as u32 - 'a' as u32),
        '0'..='9' => match digit {
            Some(d) => d + (c as u32 - '0' as u32),
            None => return c,
        },
        _ => return c,
    };
    char::from_u32(code).unwrap_or(c)
}

fn sup(c: char) -> Option<char> {
    Some(match c {
        '0' => '⁰',
        '1' => '¹',
        '2' => '²',
        '3' => '³',
        '4' => '⁴',
        '5' => '⁵',
        '6' => '⁶',
        '7' => '⁷',
        '8' => '⁸',
        '9' => '⁹',
        '+' => '⁺',
        '−' | '-' => '⁻',
        '=' => '⁼',
        '(' => '⁽',
        ')' => '⁾',
        'a' => 'ᵃ',
        'b' => 'ᵇ',
        'c' => 'ᶜ',
        'd' => 'ᵈ',
        'e' => 'ᵉ',
        'f' => 'ᶠ',
        'g' => 'ᵍ',
        'h' => 'ʰ',
        'i' => 'ⁱ',
        'j' => 'ʲ',
        'k' => 'ᵏ',
        'l' => 'ˡ',
        'm' => 'ᵐ',
        'n' => 'ⁿ',
        'o' => 'ᵒ',
        'p' => 'ᵖ',
        'r' => 'ʳ',
        's' => 'ˢ',
        't' => 'ᵗ',
        'u' => 'ᵘ',
        'v' => 'ᵛ',
        'w' => 'ʷ',
        'x' => 'ˣ',
        'y' => 'ʸ',
        'z' => 'ᶻ',
        'A' => 'ᴬ',
        'B' => 'ᴮ',
        'D' => 'ᴰ',
        'E' => 'ᴱ',
        'G' => 'ᴳ',
        'H' => 'ᴴ',
        'I' => 'ᴵ',
        'J' => 'ᴶ',
        'K' => 'ᴷ',
        'L' => 'ᴸ',
        'M' => 'ᴹ',
        'N' => 'ᴺ',
        'O' => 'ᴼ',
        'P' => 'ᴾ',
        'R' => 'ᴿ',
        'T' => 'ᵀ',
        'U' => 'ᵁ',
        'V' => 'ⱽ',
        'W' => 'ᵂ',
        'α' => 'ᵅ',
        'β' => 'ᵝ',
        'γ' => 'ᵞ',
        'δ' => 'ᵟ',
        'ε' | 'ϵ' => 'ᵋ',
        'θ' => 'ᶿ',
        'ι' => 'ᶥ',
        'φ' | 'ϕ' => 'ᵠ',
        'χ' => 'ᵡ',
        '∘' => '°',
        '′' | '″' | '‴' | '∗' | '*' | '†' | '‡' | '⊥' | '⊤' | '∨' | '∧' | '×' | '∼' | '~' | '♭' | '♯' => c,
        _ => return None,
    })
}

fn sub(c: char) -> Option<char> {
    Some(match c {
        '0' => '₀',
        '1' => '₁',
        '2' => '₂',
        '3' => '₃',
        '4' => '₄',
        '5' => '₅',
        '6' => '₆',
        '7' => '₇',
        '8' => '₈',
        '9' => '₉',
        '+' => '₊',
        '−' | '-' => '₋',
        '=' => '₌',
        '(' => '₍',
        ')' => '₎',
        'a' => 'ₐ',
        'e' => 'ₑ',
        'h' => 'ₕ',
        'i' => 'ᵢ',
        'j' => 'ⱼ',
        'k' => 'ₖ',
        'l' => 'ₗ',
        'm' => 'ₘ',
        'n' => 'ₙ',
        'o' => 'ₒ',
        'p' => 'ₚ',
        'r' => 'ᵣ',
        's' => 'ₛ',
        't' => 'ₜ',
        'u' => 'ᵤ',
        'v' => 'ᵥ',
        'x' => 'ₓ',
        'β' => 'ᵦ',
        'γ' => 'ᵧ',
        'ρ' => 'ᵨ',
        'φ' | 'ϕ' => 'ᵩ',
        'χ' => 'ᵪ',
        ',' => ',',
        _ => return None,
    })
}

const OP_NAMES: &[&str] = &[
    "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "coth", "log", "ln", "lg", "exp", "lim", "liminf", "limsup", "sup", "inf", "max", "min", "det", "dim", "ker", "deg", "hom", "arg", "gcd", "lcm", "Pr", "id", "im", "coker", "rank", "tr", "colim", "Hom", "End", "Aut", "Spec", "Ext", "Tor",
];

/// A command that is one symbol, with its class.
fn symbol(name: &str) -> Option<(Class, &'static str)> {
    use Class::*;
    Some(match name {
        // Greek
        "alpha" => (Ord, "α"),
        "beta" => (Ord, "β"),
        "gamma" => (Ord, "γ"),
        "delta" => (Ord, "δ"),
        "epsilon" => (Ord, "ϵ"),
        "varepsilon" => (Ord, "ε"),
        "zeta" => (Ord, "ζ"),
        "eta" => (Ord, "η"),
        "theta" => (Ord, "θ"),
        "vartheta" => (Ord, "ϑ"),
        "iota" => (Ord, "ι"),
        "kappa" => (Ord, "κ"),
        "lambda" => (Ord, "λ"),
        "mu" => (Ord, "μ"),
        "nu" => (Ord, "ν"),
        "xi" => (Ord, "ξ"),
        "omicron" => (Ord, "ο"),
        "pi" => (Ord, "π"),
        "varpi" => (Ord, "ϖ"),
        "rho" => (Ord, "ρ"),
        "varrho" => (Ord, "ϱ"),
        "sigma" => (Ord, "σ"),
        "varsigma" => (Ord, "ς"),
        "tau" => (Ord, "τ"),
        "upsilon" => (Ord, "υ"),
        "phi" => (Ord, "ϕ"),
        "varphi" => (Ord, "φ"),
        "chi" => (Ord, "χ"),
        "psi" => (Ord, "ψ"),
        "omega" => (Ord, "ω"),
        "Gamma" => (Ord, "Γ"),
        "Delta" => (Ord, "Δ"),
        "Theta" => (Ord, "Θ"),
        "Lambda" => (Ord, "Λ"),
        "Xi" => (Ord, "Ξ"),
        "Pi" => (Ord, "Π"),
        "Sigma" => (Ord, "Σ"),
        "Upsilon" => (Ord, "Υ"),
        "Phi" => (Ord, "Φ"),
        "Psi" => (Ord, "Ψ"),
        "Omega" => (Ord, "Ω"),
        // other ordinary symbols
        "infty" => (Ord, "∞"),
        "partial" => (Ord, "∂"),
        "nabla" => (Ord, "∇"),
        "emptyset" | "varnothing" => (Ord, "∅"),
        "ell" => (Ord, "ℓ"),
        "hbar" | "hslash" => (Ord, "ℏ"),
        "aleph" => (Ord, "ℵ"),
        "beth" => (Ord, "ℶ"),
        "forall" => (Ord, "∀"),
        "exists" => (Ord, "∃"),
        "nexists" => (Ord, "∄"),
        "neg" | "lnot" => (Ord, "¬"),
        "prime" => (Ord, "′"),
        "top" => (Ord, "⊤"),
        "bot" => (Ord, "⊥"),
        "angle" => (Ord, "∠"),
        "triangle" => (Ord, "△"),
        "Box" | "square" => (Ord, "□"),
        "blacksquare" | "qed" => (Ord, "■"),
        "Diamond" => (Ord, "◇"),
        "ldots" | "dots" | "dotsc" | "dotso" => (Ord, "…"),
        "cdots" | "dotsb" | "dotsm" => (Ord, "⋯"),
        "vdots" => (Ord, "⋮"),
        "ddots" => (Ord, "⋱"),
        "dagger" => (Ord, "†"),
        "ddagger" => (Ord, "‡"),
        "S" => (Ord, "§"),
        "P" => (Ord, "¶"),
        "checkmark" => (Ord, "✓"),
        "flat" => (Ord, "♭"),
        "sharp" => (Ord, "♯"),
        "natural" => (Ord, "♮"),
        "Re" => (Ord, "ℜ"),
        "Im" => (Ord, "ℑ"),
        "wp" => (Ord, "℘"),
        "imath" => (Ord, "ı"),
        "jmath" => (Ord, "ȷ"),
        "mho" => (Ord, "℧"),
        "surd" => (Ord, "√"),
        "backslash" => (Ord, "\\"),
        "vert" => (Ord, "|"),
        "Vert" => (Ord, "‖"),
        "degree" => (Ord, "°"),
        "circledast" => (Bin, "⊛"),
        // big operators
        "sum" => (Op, "∑"),
        "prod" => (Op, "∏"),
        "coprod" => (Op, "∐"),
        "int" => (Op, "∫"),
        "iint" => (Op, "∬"),
        "iiint" => (Op, "∭"),
        "oint" => (Op, "∮"),
        "bigcup" => (Op, "⋃"),
        "bigcap" => (Op, "⋂"),
        "bigoplus" => (Op, "⨁"),
        "bigotimes" => (Op, "⨂"),
        "bigodot" => (Op, "⨀"),
        "bigvee" => (Op, "⋁"),
        "bigwedge" => (Op, "⋀"),
        "bigsqcup" => (Op, "⨆"),
        "biguplus" => (Op, "⨄"),
        // binary operators
        "times" => (Bin, "×"),
        "cdot" => (Bin, "⋅"),
        "circ" => (Bin, "∘"),
        "bullet" => (Bin, "∙"),
        "otimes" => (Bin, "⊗"),
        "oplus" => (Bin, "⊕"),
        "ominus" => (Bin, "⊖"),
        "odot" => (Bin, "⊙"),
        "oslash" => (Bin, "⊘"),
        "pm" => (Bin, "±"),
        "mp" => (Bin, "∓"),
        "div" => (Bin, "÷"),
        "ast" => (Bin, "∗"),
        "star" => (Bin, "⋆"),
        "cup" => (Bin, "∪"),
        "cap" => (Bin, "∩"),
        "sqcup" => (Bin, "⊔"),
        "sqcap" => (Bin, "⊓"),
        "vee" | "lor" => (Bin, "∨"),
        "wedge" | "land" => (Bin, "∧"),
        "setminus" | "smallsetminus" => (Bin, "∖"),
        "wr" => (Bin, "≀"),
        "amalg" => (Bin, "⨿"),
        "ltimes" => (Bin, "⋉"),
        "rtimes" => (Bin, "⋊"),
        "triangleleft" => (Bin, "◁"),
        "triangleright" => (Bin, "▷"),
        "uplus" => (Bin, "⊎"),
        "boxtimes" => (Bin, "⊠"),
        "boxplus" => (Bin, "⊞"),
        "diamond" => (Bin, "⋄"),
        "bigtriangleup" => (Bin, "△"),
        "bigtriangledown" => (Bin, "▽"),
        "intercal" => (Bin, "⊺"),
        // relations and arrows
        "to" | "rightarrow" => (Rel, "→"),
        "gets" | "leftarrow" => (Rel, "←"),
        "longrightarrow" => (Rel, "⟶"),
        "longleftarrow" => (Rel, "⟵"),
        "leftrightarrow" => (Rel, "↔"),
        "longleftrightarrow" => (Rel, "⟷"),
        "Rightarrow" => (Rel, "⇒"),
        "Leftarrow" => (Rel, "⇐"),
        "Leftrightarrow" => (Rel, "⇔"),
        "Longrightarrow" | "implies" => (Rel, "⟹"),
        "Longleftarrow" | "impliedby" => (Rel, "⟸"),
        "Longleftrightarrow" | "iff" => (Rel, "⟺"),
        "mapsto" => (Rel, "↦"),
        "longmapsto" => (Rel, "⟼"),
        "hookrightarrow" | "into" => (Rel, "↪"),
        "hookleftarrow" => (Rel, "↩"),
        "twoheadrightarrow" | "onto" => (Rel, "↠"),
        "twoheadleftarrow" => (Rel, "↞"),
        "rightarrowtail" | "rightarrowtriangle" => (Rel, "↣"),
        "leftarrowtail" => (Rel, "↢"),
        "leftrightarrows" => (Rel, "⇆"),
        "rightleftarrows" => (Rel, "⇄"),
        "rightrightarrows" => (Rel, "⇉"),
        "leftleftarrows" => (Rel, "⇇"),
        "rightleftharpoons" => (Rel, "⇌"),
        "leftrightharpoons" => (Rel, "⇋"),
        "rightharpoonup" => (Rel, "⇀"),
        "rightharpoondown" => (Rel, "⇁"),
        "leftharpoonup" => (Rel, "↼"),
        "uparrow" => (Rel, "↑"),
        "downarrow" => (Rel, "↓"),
        "Uparrow" => (Rel, "⇑"),
        "Downarrow" => (Rel, "⇓"),
        "updownarrow" => (Rel, "↕"),
        "nearrow" => (Rel, "↗"),
        "searrow" => (Rel, "↘"),
        "swarrow" => (Rel, "↙"),
        "nwarrow" => (Rel, "↖"),
        "leadsto" | "rightsquigarrow" => (Rel, "⇝"),
        "circlearrowleft" => (Rel, "↺"),
        "circlearrowright" => (Rel, "↻"),
        "curvearrowright" => (Rel, "↷"),
        "curvearrowleft" => (Rel, "↶"),
        "dashrightarrow" => (Rel, "⇢"),
        "dashleftarrow" => (Rel, "⇠"),
        "Rrightarrow" => (Rel, "⇛"),
        "cong" => (Rel, "≅"),
        "ncong" => (Rel, "≇"),
        "simeq" => (Rel, "≃"),
        "sim" => (Rel, "∼"),
        "nsim" => (Rel, "≁"),
        "approx" => (Rel, "≈"),
        "equiv" => (Rel, "≡"),
        "neq" | "ne" => (Rel, "≠"),
        "leq" | "le" => (Rel, "≤"),
        "geq" | "ge" => (Rel, "≥"),
        "leqslant" => (Rel, "⩽"),
        "geqslant" => (Rel, "⩾"),
        "ll" => (Rel, "≪"),
        "gg" => (Rel, "≫"),
        "lesssim" => (Rel, "≲"),
        "gtrsim" => (Rel, "≳"),
        "prec" => (Rel, "≺"),
        "succ" => (Rel, "≻"),
        "preceq" => (Rel, "⪯"),
        "succeq" => (Rel, "⪰"),
        "in" => (Rel, "∈"),
        "notin" => (Rel, "∉"),
        "ni" | "owns" => (Rel, "∋"),
        "subset" => (Rel, "⊂"),
        "supset" => (Rel, "⊃"),
        "subseteq" => (Rel, "⊆"),
        "supseteq" => (Rel, "⊇"),
        "subsetneq" => (Rel, "⊊"),
        "supsetneq" => (Rel, "⊋"),
        "nsubseteq" => (Rel, "⊈"),
        "sqsubseteq" => (Rel, "⊑"),
        "sqsupseteq" => (Rel, "⊒"),
        "vdash" => (Rel, "⊢"),
        "dashv" => (Rel, "⊣"),
        "models" | "vDash" => (Rel, "⊨"),
        "Vdash" => (Rel, "⊩"),
        "mid" => (Rel, "∣"),
        "nmid" => (Rel, "∤"),
        "parallel" => (Rel, "∥"),
        "nparallel" => (Rel, "∦"),
        "perp" => (Rel, "⟂"),
        "propto" => (Rel, "∝"),
        "asymp" => (Rel, "≍"),
        "doteq" => (Rel, "≐"),
        "triangleq" => (Rel, "≜"),
        "coloneqq" | "coloneq" | "defeq" => (Rel, "≔"),
        "eqqcolon" | "eqcolon" => (Rel, "≕"),
        "bowtie" | "Join" => (Rel, "⋈"),
        "smile" => (Rel, "⌣"),
        "frown" => (Rel, "⌢"),
        "multimap" => (Rel, "⊸"),
        "lhd" => (Bin, "⊲"),
        "rhd" => (Bin, "⊳"),
        "unlhd" | "trianglelefteq" => (Rel, "⊴"),
        "unrhd" | "trianglerighteq" => (Rel, "⊵"),
        "colon" => (Punct, ":"),
        // brackets
        "langle" => (Open, "⟨"),
        "rangle" => (Close, "⟩"),
        "lfloor" => (Open, "⌊"),
        "rfloor" => (Close, "⌋"),
        "lceil" => (Open, "⌈"),
        "rceil" => (Close, "⌉"),
        "lvert" => (Open, "|"),
        "rvert" => (Close, "|"),
        "lVert" => (Open, "‖"),
        "rVert" => (Close, "‖"),
        "llbracket" => (Open, "⟦"),
        "rrbracket" => (Close, "⟧"),
        "lbrace" => (Open, "{"),
        "rbrace" => (Close, "}"),
        "lbrack" => (Open, "["),
        "rbrack" => (Close, "]"),
        "ulcorner" => (Open, "⌜"),
        "urcorner" => (Close, "⌝"),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> String {
        typeset(s).text
    }

    #[test]
    fn symbols_and_spacing() {
        assert_eq!(t(r"\mathbb{R} \cdot u"), "ℝ ⋅ u");
        assert_eq!(t(r"\pi : E \to B"), "π : E → B");
        assert_eq!(t(r"\pi^{-1}(U) \cong U \times F"), "π⁻¹(U) ≅ U × F");
        assert_eq!(t(r"w^2 = |w|^2 z"), "w² = |w|²z");
        assert_eq!(t(r"S^1 \times \mathbb{C}"), "S¹ × ℂ");
        assert_eq!(t(r"\mathrm{Free}(\{1\}) \cong \mathbb{Z}"), "Free({1}) ≅ ℤ");
        assert_eq!(t(r"\mathrm{Free}(\pi)\circ\mathrm{Free}(i)"), "Free(π) ∘ Free(i)");
        assert_eq!(t(r"(z, w) \mapsto (z, \mathrm{Re}(w \bar{s}(z)))"), "(z, w) ↦ (z, Re(ws\u{304}(z)))");
        assert_eq!(t(r"-u"), "−u");
        assert_eq!(t(r"a - b"), "a − b");
        assert_eq!(t(r"f\colon A \to B"), "f: A → B");
        assert_eq!(t(r"\sin x"), "sin x");
        assert_eq!(t(r"\sin(x)"), "sin(x)");
        assert_eq!(t(r"\mathrm{Free} : \mathbf{Type} \to \mathbf{Grp}"), "Free : Type → Grp");
    }

    #[test]
    fn scripts_fractions_roots() {
        assert_eq!(t(r"e^{2\pi i}"), "e^(2πi)");
        assert_eq!(t(r"x_i^2"), "xᵢ²");
        assert_eq!(t(r"U_\alpha"), "U_α");
        assert_eq!(t(r"C^{op}"), "Cᵒᵖ");
        assert_eq!(t(r"\frac{1}{2}"), "½");
        assert_eq!(t(r"\frac{n+1}{k}"), "(n + 1)/k");
        assert_eq!(t(r"\sqrt{2}"), "√2");
        assert_eq!(t(r"\sqrt{x+1}"), "√(x + 1)");
        assert_eq!(t(r"f'"), "f′");
        assert_eq!(t(r"\text{if } x > 0"), "if x > 0");
        assert_eq!(t(r"\mathcal{C}"), "𝒞");
        assert_eq!(t(r"\mathfrak{g}"), "𝔤");
        assert_eq!(t(r"\left( a \right.)"), "(a)");
        assert_eq!(t(r"\not\in"), "∉");
        assert_eq!(t(r"\unknown x"), "\\unknown x");
    }

    #[test]
    fn styles() {
        let ts = typeset(r"x + \mathbf{Grp}");
        assert_eq!(ts.text, "x + Grp");
        assert_eq!(ts.styles, vec![(0..1, Style::Italic), (4..7, Style::Bold)]);
        let ts = typeset(r"\mathrm{Free}(\pi)");
        assert_eq!(ts.styles, vec![(5..7, Style::Italic)]);
    }

    #[test]
    fn code_in_comments() {
        let src = "/-- the point `(ideal,\nproof)` and $x$ but not `$y$` -/";
        let m = InComments::of(src, &[0..src.len()]);
        let got: Vec<(bool, &str, usize)> = m.items.iter().map(|it| (it.code, it.ts.text.as_str(), it.line)).collect();
        assert_eq!(got, vec![(true, "(ideal,", 0), (true, "proof)", 1), (false, "x", 1), (true, "$y$", 1)]);
    }

    #[test]
    fn finding() {
        let s = "costs $5 and $10, but $x^2$ and $$\\int f$$ and \\(a\\) and \\$y$";
        let f = find(s);
        let got: Vec<&str> = f.iter().map(|m| &s[m.tex.clone()]).collect();
        assert_eq!(got, vec!["x^2", "\\int f", "a"]);
        assert!(f[1].display);
        assert!(find("a $ b $ c").is_empty());
    }
}
