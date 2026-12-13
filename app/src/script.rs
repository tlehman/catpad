//! A scripted session, for testing the window without a person at it:
//! `CATPAD_SCRIPT=file` runs one command per line, through the same paths a
//! keyboard takes (keystrokes go through the keymap; text goes through the
//! focused field's input handler, as the IME delivers it).
//!
//!   wait 500                  milliseconds
//!   focus notes|prompt|lean|diagrams
//!   type some text\n          into the focused field, one character every 30 ms
//!   paste some text           into the focused field, at once
//!   key cmd-k                 a keystroke, through the keymap
//!   lean-at 12 4              the caret to line 12 (1-based), character 4
//!   lean-end                  the caret to the end of the Lean buffer
//!   fold all|none|12          fold everything, nothing, or the region that starts on line 12
//!   until-clean 20000         wait until Lean has answered for what is in the editor
//!   until-idle 60000          wait until the agent's turn is over
//!   dump                      print what is on screen, in words, to stderr
//!   snap name                 save the frame as $CATPAD_SNAPSHOT_DIR/name.png (--features snapshot)
//!   quit
//!
//! Lines starting with # are comments.

use std::time::{Duration, Instant};

use gpui_kit::*;

use crate::app::{Catpad, Part};

pub fn start(path: String, window: &mut Window, cx: &mut Context<Catpad>) {
    let Ok(text) = std::fs::read_to_string(&path) else {
        eprintln!("script: cannot read {path}");
        return;
    };
    cx.spawn_in(window, async move |this, cx| {
        for raw in text.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let (cmd, arg) = line.split_once(' ').map(|(a, b)| (a, b.to_owned())).unwrap_or((line, String::new()));
            let arg = arg.replace("\\n", "\n");
            eprintln!("script: {line}");
            match cmd {
                "wait" => {
                    let ms = arg.parse().unwrap_or(500);
                    cx.background_executor().timer(Duration::from_millis(ms)).await;
                }
                "type" => {
                    for ch in arg.chars() {
                        let s = ch.to_string();
                        type_into(&this, &s, cx);
                        cx.background_executor().timer(Duration::from_millis(30)).await;
                    }
                }
                "paste" => {
                    type_into(&this, &arg, cx);
                }
                "focus" => {
                    let part = match arg.as_str() {
                        "notes" => Part::Notes,
                        "prompt" => Part::Prompt,
                        "lean" => Part::Lean,
                        _ => Part::Diagrams,
                    };
                    let _ = this.update_in(cx, |this, window, cx| this.script_focus(part, window, cx));
                }
                "key" => {
                    let a: &'static str = Box::leak(arg.clone().into_boxed_str());
                    let _ = cx.update(move |window, cx| {
                        let parsed = Keystroke::parse(a).ok();
                        if let Some(k) = parsed {
                            let handled = window.dispatch_keystroke(k, cx);
                            eprintln!("script: key {a} handled={handled}");
                        }
                    });
                }
                "lean-at" => {
                    let mut it = arg.split_whitespace().filter_map(|x| x.parse::<u32>().ok());
                    let (l, c) = (it.next().unwrap_or(1), it.next().unwrap_or(0));
                    let _ = this.update_in(cx, |this, window, cx| this.script_lean_at(l.saturating_sub(1), c, window, cx));
                }
                "fold" => {
                    let _ = this.update(cx, |this, cx| this.script_fold(&arg, cx));
                }
                "lean-end" => {
                    let _ = this.update_in(cx, |this, window, cx| this.script_lean_end(window, cx));
                }
                "until-clean" => {
                    let limit = Duration::from_millis(arg.parse().unwrap_or(20000));
                    let t0 = Instant::now();
                    loop {
                        let clean = this.update(cx, |this, cx| this.script_clean(cx)).unwrap_or(true);
                        if clean || t0.elapsed() > limit {
                            eprintln!("script: until-clean {} after {} ms", if clean { "ok" } else { "TIMED OUT" }, t0.elapsed().as_millis());
                            break;
                        }
                        cx.background_executor().timer(Duration::from_millis(5)).await;
                    }
                }
                "until-idle" => {
                    let limit = Duration::from_millis(arg.parse().unwrap_or(60000));
                    let t0 = Instant::now();
                    cx.background_executor().timer(Duration::from_millis(300)).await;
                    loop {
                        let idle = this.update(cx, |this, _| this.script_idle()).unwrap_or(true);
                        if idle || t0.elapsed() > limit {
                            eprintln!("script: until-idle {} after {} ms", if idle { "ok" } else { "TIMED OUT" }, t0.elapsed().as_millis());
                            break;
                        }
                        cx.background_executor().timer(Duration::from_millis(50)).await;
                    }
                }
                "dump" => {
                    let _ = this.update(cx, |this, cx| eprintln!("{}", this.script_dump(cx)));
                }
                "snap" => {
                    let _ = this.update_in(cx, |_, window, _| snap(&arg, window));
                }
                "quit" => {
                    let _ = this.update(cx, |_, cx| cx.quit());
                }
                _ => eprintln!("script: unknown command {cmd}"),
            }
        }
    })
    .detach();
}

fn type_into(this: &WeakEntity<Catpad>, text: &str, cx: &mut AsyncWindowContext) {
    let Ok(Some(target)) = this.update(cx, |this, _| this.script_target()) else { return };
    let _ = cx.update(|window, cx| target.type_text(text, window, cx));
}

#[cfg(feature = "snapshot")]
fn snap(name: &str, window: &mut Window) {
    let dir = std::env::var("CATPAD_SNAPSHOT_DIR").unwrap_or_else(|_| ".".into());
    let path = std::path::Path::new(&dir).join(format!("{name}.png"));
    window.refresh();
    match window.render_to_image() {
        Ok(img) => match img.save(&path) {
            Ok(()) => eprintln!("script: saved {}", path.display()),
            Err(e) => eprintln!("script: could not save {}: {e}", path.display()),
        },
        Err(e) => eprintln!("script: could not render the frame: {e}"),
    }
}

#[cfg(not(feature = "snapshot"))]
fn snap(_: &str, _: &mut Window) {
    eprintln!("script: snap needs `cargo build --features snapshot`");
}
