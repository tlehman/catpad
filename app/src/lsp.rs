//! Hover and completion in the Lean editor: the editor's LSP hooks, answered
//! by the server's `hover` and `complete` messages (Lean's own, passed through).
//!
//! A request goes out with an id; the reply is matched to it by `Waiters`,
//! which the view feeds from the socket.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

use anyhow::Result;
use futures::channel::oneshot;
use gpui_kit::component::input::{CompletionProvider, HoverProvider, Rope, RopeExt};
use gpui_kit::{App, Task, WeakEntity, Window};
use lsp_types::{
    CompletionContext, CompletionItem, CompletionResponse, CompletionTextEdit, Hover, HoverContents,
    MarkupContent, MarkupKind, Position, Range, TextEdit,
};
use serde_json::{Value, json};

use crate::app::Catpad;
use crate::model::utf16_col;
use crate::net::Net;

#[derive(Default)]
pub struct Waiters {
    pub(crate) next: u64,
    waiting: HashMap<u64, oneshot::Sender<Value>>,
}

pub type SharedWaiters = Rc<RefCell<Waiters>>;

impl Waiters {
    fn add(&mut self) -> (u64, oneshot::Receiver<Value>) {
        self.next += 1;
        let (tx, rx) = oneshot::channel();
        self.waiting.insert(self.next, tx);
        // Only the newest few matter; older ones were superseded.
        if self.waiting.len() > 16 {
            let cut = self.next.saturating_sub(16);
            self.waiting.retain(|k, _| *k > cut);
        }
        (self.next, rx)
    }
    pub fn resolve(&mut self, id: u64, v: Value) {
        if let Some(tx) = self.waiting.remove(&id) {
            let _ = tx.send(v);
        }
    }
    pub fn clear(&mut self) {
        self.waiting.clear();
    }
}

/// Line, UTF-16 column, and the line's text, of a byte offset in the rope.
fn at(text: &Rope, offset: usize) -> (u32, u32, String, usize) {
    let p = text.offset_to_point(offset);
    let line = text.slice_line(p.row).to_string();
    (p.row as u32, utf16_col(&line, p.column), line, p.column)
}

pub struct LeanHover {
    pub net: Net,
    pub waiters: SharedWaiters,
}

impl HoverProvider for LeanHover {
    fn hover(&self, text: &Rope, offset: usize, _: &mut Window, cx: &mut App) -> Task<Result<Option<Hover>>> {
        let (line, ch, _, _) = at(text, offset);
        let (id, rx) = self.waiters.borrow_mut().add();
        if !self.net.send(json!({ "type": "hover", "id": id, "line": line, "ch": ch })) {
            return Task::ready(Ok(None));
        }
        let timer = cx.background_executor().timer(Duration::from_secs(8));
        cx.background_executor().spawn(async move {
            let v = futures::select! {
                v = futures::FutureExt::fuse(rx) => v.ok(),
                _ = futures::FutureExt::fuse(timer) => None,
            };
            let text = v
                .as_ref()
                .and_then(|v| v.get("hover"))
                .and_then(|h| h.get("text"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            Ok(text.map(|value| Hover {
                contents: HoverContents::Markup(MarkupContent { kind: MarkupKind::Markdown, value }),
                range: None,
            }))
        })
    }
}

pub struct LeanComplete {
    pub net: Net,
    pub waiters: SharedWaiters,
    pub view: WeakEntity<Catpad>,
}

fn is_ident(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '\'' || c == '!' || c == '?' || c == '.'
}

impl CompletionProvider for LeanComplete {
    fn completions(
        &self,
        text: &Rope,
        offset: usize,
        _: CompletionContext,
        _: &mut Window,
        cx: &mut App,
    ) -> Task<Result<CompletionResponse>> {
        let (line, ch, line_text, col) = at(text, offset);
        let before = &line_text[..col.min(line_text.len())];
        let word_start = before.char_indices().rev().take_while(|(_, c)| is_ident(*c)).last().map(|(i, _)| i).unwrap_or(col);
        let word = &before[word_start..];
        let prefix = word.rsplit('.').next().unwrap_or("").to_owned();
        let prefix_start_chars = before[..before.len() - prefix.len()].chars().count() as u32;
        let caret_chars = before.chars().count() as u32;
        // As the page: two characters of a name, or a dot after one.
        if prefix.chars().count() < 2 && !(word.ends_with('.') && word.len() > 1) {
            return Task::ready(Ok(CompletionResponse::Array(vec![])));
        }
        if !self.net.is_connected() {
            return Task::ready(Ok(CompletionResponse::Array(vec![])));
        }
        // Lean must have this text before it can complete in it: the check
        // goes out first, from a task (the editor is being updated now).
        let code = text.to_string();
        let (id, rx) = self.waiters.borrow_mut().add();
        let (view, net, want, waiters) = (self.view.clone(), self.net.clone(), prefix.clone(), self.waiters.clone());
        let want_dbg = prefix.clone();
        let timer = cx.background_executor().timer(Duration::from_secs(10));
        // As the page, a pause first (150 ms): a request superseded by the next
        // keystroke is never sent, and neither is the check it would need.
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(150)).await;
            if waiters.borrow().next != id {
                return Ok(CompletionResponse::Array(vec![]));
            }
            cx.update(|cx| {
                let _ = view.update(cx, |v, cx| v.check_text(code, cx));
                net.send(json!({ "type": "complete", "id": id, "line": line, "ch": ch, "prefix": want }));
            });
            let v = futures::select! {
                v = futures::FutureExt::fuse(rx) => v.ok(),
                _ = futures::FutureExt::fuse(timer) => None,
            };
            if std::env::var("CATPAD_TIMING").is_ok() {
                eprintln!("complete: id {id} prefix {want_dbg:?} → {} items", v.as_ref().and_then(|v| v.get("items")).and_then(Value::as_array).map(|a| a.len()).unwrap_or(0));
            }
            let range = Range {
                start: Position::new(line, prefix_start_chars),
                end: Position::new(line, caret_chars),
            };
            let items = v
                .as_ref()
                .and_then(|v| v.get("items"))
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .take(60)
                        .filter_map(|it| {
                            let label = it.get("label")?.as_str()?.to_owned();
                            if label == prefix {
                                return None;
                            }
                            Some(CompletionItem {
                                detail: it.get("detail").and_then(Value::as_str).map(str::to_owned),
                                text_edit: Some(CompletionTextEdit::Edit(TextEdit { range, new_text: label.clone() })),
                                label,
                                ..Default::default()
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(CompletionResponse::Array(items))
        })
    }

    fn is_completion_trigger(&self, offset: usize, new_text: &str, _: &mut App) -> bool {
        let _ = offset;
        // As the page: an identifier being typed, or a dot after one.
        new_text.chars().count() == 1 && new_text.chars().all(is_ident)
    }
}
