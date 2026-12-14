//! A small Lean highlighter for the editor: comments, strings, numbers,
//! keywords, and the `diagram` DSL's words, in the page's colours.
//!
//! gpui-component paints diagnostics (the squiggles) only through a
//! highlighter, so the editor needs one even before it needs colours.

use std::cell::Cell;
use std::ops::Range;
use std::rc::Rc;
use std::sync::OnceLock;

use gpui_kit::component::input::{EditorState, FoldRange, HighlightStyleResolver, InputEdit, InputHighlighter, Rope};
use gpui_kit::{Context, FontStyle, HighlightStyle, SharedString, Window};
use regex::Regex;

use crate::model::Pal;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Comment,
    Str,
    Num,
    Kw,
    Dsl,
    Sorry,
}

pub struct LeanHighlighter {
    dark: Rc<Cell<bool>>,
    spans: Vec<(Range<usize>, Kind)>,
}

impl LeanHighlighter {
    pub fn new(dark: Rc<Cell<bool>>) -> Self {
        LeanHighlighter { dark, spans: vec![] }
    }
}

const KEYWORDS: &str = r"theorem|lemma|def|abbrev|instance|structure|class|inductive|where|by|fun|let|have|show|from|calc|match|with|if|then|else|do|namespace|section|end|variable|open|import|example|noncomputable|private|protected|universe|at|using|intro|intros|exact|apply|refine|rw|simp|simp_all|ring|omega|linarith|norm_num|induction|cases|rcases|obtain|constructor|ext|funext|aesop|decide|rfl|trivial|exact_mod_cast|field_simp|positivity|gcongr|use|specialize|unfold|change|conv|congr|generalizing|termination_by|deriving|mutual|set_option|attribute|in|forall|exists|Type|Prop|Sort";

fn token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(&format!(
            r#"(?s)(?P<block>/-.*?(?:-/|\z))|(?P<line>--[^\n]*)|(?P<str>r?"(?:[^"\\]|\\.)*"?)|(?P<sorry>\bsorry\b)|(?P<dsl>\b(?:diagram|obj|hom|cell|comm|tex|bend|swap|dashed)\b)|(?P<kw>\b(?:{KEYWORDS})\b)|(?P<num>\b\d+(?:\.\d+)?\b)"#
        ))
        .unwrap()
    })
}

fn tokenize(text: &str) -> Vec<(Range<usize>, Kind)> {
    token_re()
        .captures_iter(text)
        .filter_map(|c| {
            let (name, kind) = [
                ("block", Kind::Comment),
                ("line", Kind::Comment),
                ("str", Kind::Str),
                ("sorry", Kind::Sorry),
                ("dsl", Kind::Dsl),
                ("kw", Kind::Kw),
                ("num", Kind::Num),
            ]
            .into_iter()
            .find(|(n, _)| c.name(n).is_some())?;
            Some((c.name(name)?.range(), kind))
        })
        .collect()
}

/// The comments in `text`: `/- … -/` (docstrings too) and `-- …`.
pub fn comments(text: &str) -> Vec<Range<usize>> {
    tokenize(text).into_iter().filter(|(_, k)| *k == Kind::Comment).map(|(r, _)| r).collect()
}

/// The colour comments are drawn in.
pub fn comment_color(pal: &Pal) -> u32 {
    if pal.dark { 0x7d786d } else { 0x8a867c }
}

impl InputHighlighter for LeanHighlighter {
    fn language(&self) -> SharedString {
        "lean".into()
    }

    fn update(&mut self, _: Option<InputEdit>, text: &Rope, _: bool, _: &mut Window, _: &mut Context<EditorState>) {
        self.spans = tokenize(&text.to_string());
    }

    fn styles(&self, range: &Range<usize>, _: &dyn HighlightStyleResolver) -> Vec<(Range<usize>, HighlightStyle)> {
        let pal = if self.dark.get() { Pal::DARK } else { Pal::LIGHT };
        let com = comment_color(&pal);
        let (str_, num, dsl) = if pal.dark { (0x8fd3a5, 0xe0a070, 0xff8a5c) } else { (0x2a7a4b, 0xa0522d, 0xb4441b) };
        let mut out = Vec::new();
        let mut at = range.start;
        let start = self.spans.partition_point(|(r, _)| r.end <= range.start);
        for (r, k) in &self.spans[start..] {
            if r.start >= range.end {
                break;
            }
            let s = r.start.max(range.start);
            let e = r.end.min(range.end);
            if s > at {
                out.push((at..s, HighlightStyle::default()));
            }
            let style = match k {
                Kind::Comment => HighlightStyle { color: Some(pal.c(com)), font_style: Some(FontStyle::Italic), ..Default::default() },
                Kind::Str => HighlightStyle { color: Some(pal.c(str_)), ..Default::default() },
                Kind::Num => HighlightStyle { color: Some(pal.c(num)), ..Default::default() },
                Kind::Kw => HighlightStyle { color: Some(pal.c(pal.kw)), ..Default::default() },
                Kind::Dsl => HighlightStyle { color: Some(pal.c(dsl)), ..Default::default() },
                Kind::Sorry => HighlightStyle { color: Some(pal.c(pal.warn)), ..Default::default() },
            };
            out.push((s..e, style));
            at = e;
        }
        if at < range.end {
            out.push((at..range.end, HighlightStyle::default()));
        }
        out
    }

    fn fold_ranges(&self, text: &Rope) -> Vec<FoldRange> {
        fold_ranges(&text.to_string())
    }
}

/// What the editor can fold in `src`. It keeps a fold's first and last line and hides what is
/// between, so a region that hides up to its last line ends on the line after it.
pub fn fold_ranges(src: &str) -> Vec<FoldRange> {
    let last = src.split('\n').count() - 1;
    fold_regions(src).into_iter().map(|(a, b)| (a, b.min(last))).filter(|&(a, b)| b > a + 1).map(|(a, b)| FoldRange::new(a, b)).collect()
}

/// What can be folded in `src` (foldRegions in web/app.js): `(head, end)` in lines, in order of
/// `head`, where `head` stays and the lines after it up to, but not with, `end` are hidden.
/// A region is a command that starts in the first column (a theorem, a def, a diagram, …) with
/// the lines that belong to it: the indented ones, and the few things Lean lets a command go on
/// with in the first column. A namespace, a section or a mutual block folds down to its `end`,
/// and a comment of several lines folds too.
pub fn fold_regions(src: &str) -> Vec<(usize, usize)> {
    static RE: OnceLock<(Regex, Regex, Regex)> = OnceLock::new();
    let (skip, open_re, more) = RE.get_or_init(|| {
        (
            Regex::new(r#"(?s)/-.*?(?:-/|\z)|--[^\n]*|"(?:\\.|[^"\\])*"?"#).unwrap(),
            Regex::new(r"^(?:@\[[^\]\n]*\]\s*)*(?:(?:noncomputable|public|private|meta)\s+)*(?:namespace|section|mutual)\b").unwrap(),
            Regex::new(r"^(?:\||where\b|termination_by\b|decreasing_by\b|deriving\b|[)\]}⟩])").unwrap(),
        )
    });
    let mut starts = vec![0];
    starts.extend(src.match_indices('\n').map(|(i, _)| i + 1));
    let n = starts.len();
    let line_of = |o: usize| starts.partition_point(|&s| s <= o) - 1;
    let mut out: Vec<(usize, usize)> = vec![];
    // Lines that start inside a comment or a string are nobody's first line.
    let mut inside = vec![false; n];
    for m in skip.find_iter(src) {
        if !m.as_str().contains('\n') {
            continue;
        }
        let a = line_of(m.start());
        let b = line_of(m.start() + m.as_str().trim_end().len().max(1) - 1);
        for l in a + 1..=line_of(m.end() - 1) {
            inside[l] = true;
        }
        if m.start() == starts[a] && m.as_str().starts_with("/-") && b > a {
            out.push((a, b + 1));
        }
    }
    let (mut open, mut last, mut prev): (Option<usize>, usize, usize) = (None, 0, 0);
    let mut stack: Vec<usize> = vec![]; // the namespaces, sections and mutual blocks that are open
    let close = |open: &mut Option<usize>, last: usize, out: &mut Vec<(usize, usize)>| {
        if let Some(h) = open.take() {
            if last > h {
                out.push((h, last + 1));
            }
        }
    };
    for l in 0..n {
        let line = &src[starts[l]..if l + 1 < n { starts[l + 1] - 1 } else { src.len() }];
        if !inside[l] {
            if line.trim().is_empty() {
                continue;
            }
            if !line.starts_with(char::is_whitespace) && !more.is_match(line) {
                close(&mut open, last, &mut out);
                if line.starts_with("--") || line.starts_with("/-") {
                } else if open_re.is_match(line) {
                    stack.push(l);
                } else if line == "end" || line.starts_with("end ") {
                    if let Some(h) = stack.pop() {
                        if prev > h {
                            out.push((h, l));
                        }
                    }
                } else {
                    open = Some(l);
                }
            }
        }
        if open.is_some() {
            last = l;
        }
        prev = l;
    }
    close(&mut open, last, &mut out);
    for h in stack {
        if prev > h {
            out.push((h, prev + 1));
        }
    }
    out.sort();
    out.dedup_by_key(|r| r.0);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn folds() {
        let src = "/-! # Title\n\nprose\n-/\nnamespace A\n\n/-- doc -/\ntheorem x : 1 = 1 := by\n  rfl\n\ndef f : Nat → Nat\n  | 0 => 1\n| n + 1 => n\nwhere g := 1\n\ndef one := 1\nend A\ndiagram \"d\" where\n  obj A\n  -- note\n  hom f : A ⟶ A";
        assert_eq!(fold_regions(src), vec![(0, 4), (4, 16), (7, 9), (10, 14), (17, 21)]);
        assert_eq!(fold_regions("def a := 1\ndef b := 2\n"), vec![]);
        assert_eq!(fold_regions("theorem t : True := by\n  /- a\nb -/\n  trivial\n"), vec![(0, 4)]);
    }

    #[test]
    fn tokens() {
        let t = tokenize("-- hi\ntheorem x : 1 = 1 := by\n  sorry\ndiagram \"d\"");
        assert_eq!(t[0].1 as u8, Kind::Comment as u8);
        assert!(t.iter().any(|(_, k)| *k == Kind::Sorry));
        assert!(t.iter().any(|(_, k)| *k == Kind::Dsl));
    }
}
