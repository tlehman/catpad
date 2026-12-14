//! What the server sends, read into plain Rust, and the pure functions the
//! view needs: positions (Lean counts UTF-16 units, the editor characters),
//! the states of a diagram (web/machine.js), the colours of a picture, a light
//! markdown, and a fuzzy match for the palette.

use std::sync::{Arc, OnceLock};

use gpui_kit::{Hsla, Image, ImageFormat, rgb, rgba};
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;

// ---------- the colours of web/style.css ----------

#[derive(Clone, Copy)]
pub struct Pal {
    pub dark: bool,
    pub bg: u32,
    pub panel: u32,
    pub ink: u32,
    pub dim: u32,
    pub line: u32,
    pub accent: u32,
    pub cur: u32,
    pub bad: u32,
    pub good: u32,
    pub warn: u32,
    pub open: u32,
    pub kw: u32,
}

impl Pal {
    pub const LIGHT: Pal = Pal {
        dark: false,
        bg: 0xfbfaf7,
        panel: 0xffffff,
        ink: 0x1d1c1a,
        dim: 0x6f6b63,
        line: 0xe2ded5,
        accent: 0xb4441b,
        cur: 0x1f6feb,
        bad: 0xc62828,
        good: 0x2e7d32,
        warn: 0xa66a00,
        open: 0x8a6d2f,
        kw: 0x8b3fb0,
    };
    pub const DARK: Pal = Pal {
        dark: true,
        bg: 0x171614,
        panel: 0x1f1e1b,
        ink: 0xece8df,
        dim: 0x9a958a,
        line: 0x34322d,
        accent: 0xff8a5c,
        cur: 0x6cb0ff,
        bad: 0xff6b6b,
        good: 0x7ccf82,
        warn: 0xe5b454,
        open: 0xb8a26e,
        kw: 0xd39bf0,
    };
    pub fn c(&self, hex: u32) -> Hsla {
        rgb(hex).into()
    }
    /// The colour with an alpha, 0..=255.
    pub fn a(&self, hex: u32, alpha: u8) -> Hsla {
        rgba((hex << 8) | alpha as u32).into()
    }
}

// ---------- the wire's shapes ----------

#[derive(Clone, Debug, Deserialize)]
pub struct LeanMsg {
    pub severity: String,
    pub text: String,
    pub line: Option<u32>,
    pub ch: Option<u32>,
    #[serde(rename = "endLine")]
    pub end_line: Option<u32>,
    #[serde(rename = "endCh")]
    pub end_ch: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ProjectInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub updated: f64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Commit {
    pub id: String,
    #[allow(dead_code)]
    pub parent: Option<String>,
    pub at: f64,
    pub kind: String,
    pub message: String,
    pub branch: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Branch {
    pub name: String,
    pub tip: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct AgentInfo {
    pub backend: String,
    pub label: String,
    pub model: Option<String>,
    pub hint: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Template {
    pub name: String,
    pub label: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub hint: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Pick {
    pub name: String,
    #[allow(dead_code)]
    pub label: String,
    pub p: f64,
}

/// One diagram: what Lean said about it, and its picture when TeX has drawn it.
#[derive(Clone)]
pub struct Diagram {
    pub title: String,
    pub key: String,
    /// The state of each item, by its index k (the `data-k` of the SVG).
    pub states: Vec<String>,
    /// The diagram's first line in the buffer, 0-based.
    pub line: Option<u32>,
    pub svg: Option<Arc<String>>,
    pub svg_key: Option<String>,
    pub error: Option<String>,
    /// What the picture cost: "disk 2 ms", "TeX 840 ms" (the svg message's `t`).
    pub render: Option<String>,
}

pub fn state_of(it: &Value) -> String {
    if let Some(s) = it.get("state").and_then(Value::as_str) {
        return s.to_owned();
    }
    if it.get("ok").and_then(Value::as_bool) == Some(false) { "mismatch".into() } else { "ok".into() }
}

impl Diagram {
    pub fn from_json(v: &Value) -> Diagram {
        let states = v
            .get("items")
            .and_then(Value::as_array)
            .map(|a| a.iter().map(state_of).collect())
            .unwrap_or_default();
        let svg = v.get("svg").and_then(Value::as_str).map(|s| Arc::new(s.to_owned()));
        let key = v.get("key").and_then(Value::as_str).unwrap_or("").to_owned();
        Diagram {
            title: v.get("title").and_then(Value::as_str).unwrap_or("").to_owned(),
            svg_key: svg.as_ref().map(|_| key.clone()),
            key,
            states,
            line: v.get("range").and_then(|r| r.get("line")).and_then(Value::as_u64).map(|l| l as u32),
            svg,
            error: v.get("error").and_then(Value::as_str).map(str::to_owned),
            render: None,
        }
    }

    /// empty | checked | sketch | clash, as `diagramState` in web/machine.js.
    pub fn state(&self) -> &'static str {
        if self.states.is_empty() {
            return "empty";
        }
        let has = |s: &str| self.states.iter().any(|x| x == s);
        if has("mismatch") || has("error") {
            "clash"
        } else if has("hole") || has("open") || has("loose") {
            "sketch"
        } else {
            "checked"
        }
    }

    /// The picture is about another text than the one Lean last answered for.
    pub fn stale(&self) -> bool {
        self.svg.is_some() && self.svg_key.as_deref() != Some(self.key.as_str())
    }
}

// ---------- the picture ----------

/// Pixels per TeX point. The page uses 2.3 CSS px; a card here is narrower.
pub const SVG_SCALE: f32 = 1.9;

fn re(cell: &'static OnceLock<Regex>, pat: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pat).unwrap())
}

/// The server's SVG uses `currentColor` and `var(--panel)` for the page's CSS
/// to colour. GPUI rasterises it with resvg, which has no CSS variables and
/// no `.s-hole` classes, so the colours go in here: ink, or the colour of
/// the state of the item an element draws (its `data-k`), and the card's
/// background for the gap of a double arrow. Also gives the root a size in
/// pixels. Returns the image and its size.
pub fn themed_svg(svg: &str, states: &[String], pal: &Pal) -> Option<(Arc<Image>, f32, f32)> {
    static TAG: OnceLock<Regex> = OnceLock::new();
    static K: OnceLock<Regex> = OnceLock::new();
    static SIZE: OnceLock<Regex> = OnceLock::new();
    let hex = |c: u32| format!("#{c:06x}");
    let colour_of = |k: Option<usize>| -> String {
        let st = k.and_then(|k| states.get(k)).map(String::as_str).unwrap_or("ok");
        hex(match st {
            "hole" => pal.warn,
            "open" | "loose" => pal.open,
            "mismatch" | "error" => pal.bad,
            _ => pal.ink,
        })
    };
    let k_re = re(&K, r#"data-k="(\d+)""#);
    let out = re(&TAG, r"<(?:g|path|use|rect|circle|polygon)\b[^>]*>").replace_all(svg, |c: &regex::Captures| {
        let tag = &c[0];
        if !tag.contains("currentColor") && !tag.contains("var(--panel") {
            return tag.to_owned();
        }
        let k = k_re.captures(tag).and_then(|m| m[1].parse::<usize>().ok());
        tag.replace("currentColor", &colour_of(k)).replace("var(--panel, white)", &hex(pal.panel))
    });
    let caps = re(&SIZE, r#"data-w="([\d.]+)" data-h="([\d.]+)""#).captures(&out)?;
    let w: f32 = caps[1].parse().ok()?;
    let h: f32 = caps[2].parse().ok()?;
    let (pw, ph) = (w * SVG_SCALE, h * SVG_SCALE);
    let sized = out.replacen(&caps[0].to_owned(), &format!(r#"width="{pw}" height="{ph}""#), 1);
    // Anything outside an item that still says currentColor (none should) is ink.
    let sized = sized.replace("currentColor", &hex(pal.ink));
    Some((Arc::new(Image::from_bytes(ImageFormat::Svg, sized.into_bytes())), pw, ph))
}

// ---------- positions ----------

/// The (line, character) the editor wants for Lean's (line, UTF-16 unit).
pub fn utf16_to_chars(text: &str, line: u32, ch16: u32) -> (u32, u32) {
    let Some(l) = text.split('\n').nth(line as usize) else {
        let n = text.split('\n').count().saturating_sub(1) as u32;
        return (n, text.split('\n').last().map(|l| l.chars().count() as u32).unwrap_or(0));
    };
    let mut units = 0u32;
    let mut chars = 0u32;
    for c in l.chars() {
        if units >= ch16 {
            break;
        }
        units += c.len_utf16() as u32;
        chars += 1;
    }
    (line, chars)
}

/// The (line, UTF-16 column) of a byte offset of one line's text.
pub fn utf16_col(line_text: &str, byte_col: usize) -> u32 {
    let b = byte_col.min(line_text.len());
    let b = (0..=b).rev().find(|i| line_text.is_char_boundary(*i)).unwrap_or(0);
    line_text[..b].encode_utf16().count() as u32
}

/// Line and UTF-16 column of a byte offset in the whole text.
pub fn offset_to_lsp(text: &str, offset: usize) -> (u32, u32) {
    let offset = offset.min(text.len());
    let before = &text[..offset];
    let line = before.matches('\n').count() as u32;
    let start = before.rfind('\n').map(|i| i + 1).unwrap_or(0);
    (line, utf16_col(&text[start..], offset - start))
}

/// Where the caret should be after `old` became `new`: the same place in
/// the text around it. Unchanged text before the caret keeps it where it was.
pub fn map_caret(old: &str, new: &str, caret: usize) -> usize {
    let pre = old.bytes().zip(new.bytes()).take_while(|(a, b)| a == b).count();
    let max_suf = old.len().min(new.len()) - pre;
    let suf = old.bytes().rev().zip(new.bytes().rev()).take(max_suf).take_while(|(a, b)| a == b).count();
    let mut out = if caret <= pre {
        caret
    } else if caret >= old.len() - suf {
        caret + new.len() - old.len()
    } else {
        new.len() - suf
    };
    out = out.min(new.len());
    while !new.is_char_boundary(out) {
        out -= 1;
    }
    out
}

/// The paragraph the caret (a byte offset) is in: its lines up to a blank line on either side.
/// On a blank line it is the paragraph before, which is what was just written, else the one after.
pub fn paragraph_at(text: &str, at: usize) -> &str {
    let mut lines: Vec<(usize, usize)> = vec![];
    let mut start = 0;
    for l in text.split('\n') {
        lines.push((start, start + l.len()));
        start += l.len() + 1;
    }
    let blank = |i: usize| text[lines[i].0..lines[i].1].trim().is_empty();
    let at = at.min(text.len());
    let mut i = lines.iter().position(|&(_, e)| at <= e).unwrap_or(lines.len() - 1);
    if blank(i) {
        match (0..i).rev().find(|&j| !blank(j)).or_else(|| (i..lines.len()).find(|&j| !blank(j))) {
            Some(j) => i = j,
            None => return "",
        }
    }
    let (mut a, mut b) = (i, i);
    while a > 0 && !blank(a - 1) {
        a -= 1;
    }
    while b + 1 < lines.len() && !blank(b + 1) {
        b += 1;
    }
    text[lines[a].0..lines[b].1].trim()
}

/// The first and last changed line of `new` against `old`, 0-based, for a flash.
pub fn changed_lines(old: &str, new: &str) -> Option<(u32, u32)> {
    if old == new {
        return None;
    }
    let pre = old.bytes().zip(new.bytes()).take_while(|(a, b)| a == b).count();
    let max_suf = old.len().min(new.len()) - pre;
    let suf = old.bytes().rev().zip(new.bytes().rev()).take(max_suf).take_while(|(a, b)| a == b).count();
    let from = new[..pre.min(new.len())].matches('\n').count() as u32;
    let end = (new.len() - suf).max(pre).min(new.len());
    let mut e = end;
    while !new.is_char_boundary(e) {
        e -= 1;
    }
    let to = new[..e].matches('\n').count() as u32;
    Some((from, to.max(from)))
}

// ---------- markdown, light ----------

#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Para(String),
    Heading(String),
    Item(String),
    Code(String),
}

/// Paragraphs, headings, list items and fenced code. An unclosed fence, as in
/// a reply still streaming in, is code to the end.
pub fn blocks(src: &str) -> Vec<Block> {
    let mut out = Vec::new();
    for (i, part) in src.split("```").enumerate() {
        if i % 2 == 1 {
            let body = match part.find('\n') {
                Some(n) if part[..n].chars().all(|c| c.is_ascii_alphanumeric()) => &part[n + 1..],
                _ => part,
            };
            out.push(Block::Code(body.trim_end_matches('\n').to_owned()));
            continue;
        }
        let mut para: Vec<&str> = Vec::new();
        let flush = |para: &mut Vec<&str>, out: &mut Vec<Block>| {
            if !para.is_empty() {
                out.push(Block::Para(para.join("\n")));
                para.clear();
            }
        };
        for line in part.split('\n') {
            let t = line.trim_start();
            if t.is_empty() {
                flush(&mut para, &mut out);
            } else if t.starts_with('#') && t.trim_start_matches('#').starts_with(' ') {
                flush(&mut para, &mut out);
                out.push(Block::Heading(t.trim_start_matches('#').trim().to_owned()));
            } else if let Some(rest) = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")).or_else(|| t.strip_prefix("• ")) {
                flush(&mut para, &mut out);
                out.push(Block::Item(rest.to_owned()));
            } else if t.split_once(". ").is_some_and(|(n, _)| !n.is_empty() && n.len() < 3 && n.chars().all(|c| c.is_ascii_digit())) {
                flush(&mut para, &mut out);
                out.push(Block::Item(t.to_owned()));
            } else {
                para.push(line);
            }
        }
        flush(&mut para, &mut out);
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Span {
    Code,
    Bold,
    Italic,
    BoldItalic,
}

/// Inline code spans, bold, and math (typeset, math.rs), with the markers taken out. Byte ranges
/// of the returned text, in order and not overlapping. `\$` is a dollar.
pub fn inline(s: &str) -> (String, Vec<(std::ops::Range<usize>, Span)>) {
    let mut text = String::with_capacity(s.len());
    let mut spans = Vec::new();
    inline_into(s, false, &mut text, &mut spans);
    (text, spans)
}

fn inline_into(s: &str, bold: bool, text: &mut String, spans: &mut Vec<(std::ops::Range<usize>, Span)>) {
    let plain = |text: &mut String, spans: &mut Vec<(std::ops::Range<usize>, Span)>, t: &str| {
        if t.is_empty() {
            return;
        }
        let at = text.len();
        text.push_str(&t.replace("\\$", "$"));
        if bold {
            spans.push((at..text.len(), Span::Bold));
        }
    };
    let mut rest = s;
    while !rest.is_empty() {
        let code = rest.find('`').map(|i| (i, 0));
        let strong = if bold { None } else { rest.find("**").map(|i| (i, 1)) };
        let math = crate::math::find(rest).into_iter().next();
        let next = [code, strong, math.as_ref().map(|m| (m.range.start, 2))].into_iter().flatten().min_by_key(|(i, k)| (*i, *k));
        let Some((at, kind)) = next else {
            plain(text, spans, rest);
            break;
        };
        if kind == 2 {
            let m = math.unwrap();
            plain(text, spans, &rest[..at]);
            let ts = crate::math::typeset(&rest[m.tex.clone()]);
            let base = text.len();
            text.push_str(&ts.text);
            let mut upto = base;
            for (r, st) in ts.styles {
                let r = base + r.start..base + r.end;
                if bold && r.start > upto {
                    spans.push((upto..r.start, Span::Bold));
                }
                let span = match st {
                    crate::math::Style::Italic if bold => Span::BoldItalic,
                    crate::math::Style::Italic => Span::Italic,
                    crate::math::Style::Bold => Span::Bold,
                    crate::math::Style::BoldItalic => Span::BoldItalic,
                };
                upto = r.end;
                spans.push((r, span));
            }
            if bold && text.len() > upto {
                spans.push((upto..text.len(), Span::Bold));
            }
            rest = &rest[m.range.end..];
            continue;
        }
        let marker = if kind == 0 { "`" } else { "**" };
        let after = &rest[at + marker.len()..];
        let Some(end) = after.find(marker).filter(|e| *e > 0 && !after[..*e].contains('\n')) else {
            plain(text, spans, &rest[..at + marker.len()]);
            rest = after;
            continue;
        };
        plain(text, spans, &rest[..at]);
        if kind == 0 {
            let start = text.len();
            text.push_str(&after[..end]);
            spans.push((start..text.len(), Span::Code));
        } else {
            inline_into(&after[..end], true, text, spans);
        }
        rest = &after[end + marker.len()..];
    }
}

// ---------- fuzzy ----------

/// A subsequence match, scored: higher is better, None when it does not match.
pub fn fuzzy(query: &str, text: &str) -> Option<i32> {
    if query.is_empty() {
        return Some(0);
    }
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let mut score = 0;
    let mut ti = 0;
    let mut last: Option<usize> = None;
    for qc in query.to_lowercase().chars().filter(|c| !c.is_whitespace()) {
        let mut found = None;
        while ti < t.len() {
            if t[ti] == qc {
                found = Some(ti);
                ti += 1;
                break;
            }
            ti += 1;
        }
        let i = found?;
        score += 10;
        if i == 0 || !t[i - 1].is_alphanumeric() {
            score += 8;
        }
        if last.is_some_and(|l| l + 1 == i) {
            score += 6;
        }
        last = Some(i);
    }
    Some(score - t.len() as i32 / 8)
}

pub fn ago(ms: f64) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(ms);
    let s = ((now - ms) / 1000.0).max(0.0);
    if s < 45.0 {
        "just now".into()
    } else if s < 3600.0 {
        format!("{} min ago", (s / 60.0).round())
    } else if s < 86400.0 {
        format!("{} h ago", (s / 3600.0).round())
    } else {
        format!("{} d ago", (s / 86400.0).round())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paragraph() {
        let t = "first one\nstill it\n\n  \nsecond ∘ here\n\n";
        assert_eq!(paragraph_at(t, 3), "first one\nstill it");
        assert_eq!(paragraph_at(t, t.find("here").unwrap()), "second ∘ here");
        assert_eq!(paragraph_at(t, t.find("∘").unwrap() + 1), "second ∘ here");
        assert_eq!(paragraph_at(t, 19), "first one\nstill it");
        assert_eq!(paragraph_at(t, t.len()), "second ∘ here");
        assert_eq!(paragraph_at(t, 999), "second ∘ here");
        assert_eq!(paragraph_at("\n\nlater", 0), "later");
        assert_eq!(paragraph_at(" \n", 1), "");
        assert_eq!(paragraph_at("", 0), "");
    }

    #[test]
    fn utf16() {
        let t = "a\n𝟙 ⟶ x";
        assert_eq!(utf16_to_chars(t, 1, 3), (1, 2));
        assert_eq!(offset_to_lsp(t, t.find("x").unwrap()), (1, 5));
    }

    #[test]
    fn caret() {
        assert_eq!(map_caret("abcdef", "abXYcdef", 5), 7);
        assert_eq!(map_caret("abcdef", "abXYcdef", 1), 1);
        assert_eq!(changed_lines("a\nb\nc", "a\nB\nc"), Some((1, 1)));
    }

    #[test]
    fn md() {
        assert_eq!(blocks("hi\n\n```lean\nx\n```\n- a"), vec![Block::Para("hi".into()), Block::Code("x".into()), Block::Item("a".into())]);
        let (t, s) = inline("use `f` and **g**");
        assert_eq!(t, "use f and g");
        assert_eq!(s.len(), 2);
    }

    #[test]
    fn fz() {
        assert!(fuzzy("nc", "New conversation").is_some());
        assert!(fuzzy("zz", "New conversation").is_none());
    }
}
