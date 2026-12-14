//! The window: notes and the agent on the left, the Lean buffer in the
//! middle, the diagrams on the right, and the prompt that picks its own
//! template as you type.
//!
//! One entity, `Catpad`, holds what the server said and what is on screen.
//! The three text fields are gpui-component inputs, entities of their own,
//! so typing in them re-renders only them; `Catpad` re-renders when the
//! server says something or a state shown in the frame changes.

use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt;
use futures::channel::mpsc::UnboundedReceiver;
use gpui_kit::component::input::{
    Editor, EditorState, Input, InputEvent, InputState, Position, Textarea, TextareaState,
};
use gpui_kit::component::resizable::{h_resizable, resizable_panel, v_resizable};
use gpui_kit::base::input::{Diagnostic, DiagnosticSeverity};
use gpui_kit::component::ActiveTheme;
use gpui_kit::component::theme::Theme;
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::lsp::{LeanComplete, LeanHover, SharedWaiters};
use crate::model::{self, AgentInfo, Block, Branch, Commit, Diagram, LeanMsg, Pal, Pick, ProjectInfo, Span, Template};
use crate::net::{Net, NetEvent};

actions!(
    catpad,
    [
        OpenPalette,
        FocusNotes,
        FocusPrompt,
        FocusLean,
        FocusDiagrams,
        ToggleLeft,
        ToggleRight,
        StopAgent,
        ZoomIn,
        ZoomOut,
        ZoomReset,
        NextTemplate,
        PrevTemplate,
        PaletteUp,
        PaletteDown,
        PaletteClose,
        CloseOverlays,
        Quit,
    ]
);

pub fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("cmd-k", OpenPalette, None),
        KeyBinding::new("cmd-1", FocusNotes, None),
        KeyBinding::new("cmd-2", FocusPrompt, None),
        KeyBinding::new("cmd-3", FocusLean, None),
        KeyBinding::new("cmd-4", FocusDiagrams, None),
        KeyBinding::new("cmd-b", ToggleLeft, None),
        KeyBinding::new("cmd-shift-b", ToggleRight, None),
        KeyBinding::new("cmd-.", StopAgent, None),
        KeyBinding::new("cmd-=", ZoomIn, None),
        KeyBinding::new("cmd-+", ZoomIn, None),
        KeyBinding::new("cmd--", ZoomOut, None),
        KeyBinding::new("cmd-0", ZoomReset, None),
        KeyBinding::new("cmd-q", Quit, None),
        KeyBinding::new("escape", CloseOverlays, Some("Catpad")),
        // In the prompt: Tab and Shift+Tab pick the template, Escape stops the agent.
        KeyBinding::new("tab", NextTemplate, Some("PromptBox > Input")),
        KeyBinding::new("shift-tab", PrevTemplate, Some("PromptBox > Input")),
        KeyBinding::new("escape", StopAgent, Some("PromptBox > Input")),
        KeyBinding::new("cmd-.", StopAgent, Some("PromptBox > Input")),
        KeyBinding::new("ctrl-space", gpui_kit::component::input::ShowCompletions, Some("Input")),
        KeyBinding::new("up", PaletteUp, Some("Palette > Input")),
        KeyBinding::new("down", PaletteDown, Some("Palette > Input")),
        KeyBinding::new("ctrl-p", PaletteUp, Some("Palette > Input")),
        KeyBinding::new("ctrl-n", PaletteDown, Some("Palette > Input")),
        KeyBinding::new("escape", PaletteClose, Some("Palette > Input")),
    ]);
}

/// The canned requests behind the quick actions (QUICK in web/app.js).
const QUICK: [(&str, &str, &str); 3] = [
    (
        "formalize",
        "Formalize",
        "Formalize what is in the notes. State it in Lean 4 with Mathlib, in the buffer, and state it faithfully: the same quantifiers, the same domains, nothing stronger and nothing weaker than what is written. Where the notes are ambiguous (does a variable range over ℕ or ℤ? is F a sequence Mathlib already has?) choose the reading the notes most likely mean, and say which you chose. Use Mathlib's definitions where they exist. Define anything else as a `def` with a docstring. Keep what is already in the buffer unless it conflicts. Prove the statement if you can. If you cannot, leave `sorry` in the proof and say what is missing. Check the buffer until Lean accepts it. Then tell me in two or three sentences what the Lean statement says.",
    ),
    (
        "explore",
        "Explore",
        "Look for categorical structure in the notes. Treat the expression as the shadow of something more structured, and try readings: a universal property (a limit, a colimit, an adjunction, a representable functor), a naturality square, a factorisation through an intermediate object, a functor applied to a simpler identity, a symmetry or group action, an instance of a known relation. For each reading that fits, say in one or two sentences what the objects and arrows are and how well it fits. Be blunt about readings that only fit superficially. Then take the most promising one, define its objects and arrows in Lean in the buffer, and draw it with the `diagram` command, so that every object and arrow is a Lean term that typechecks and every `comm` cell is a proof. A small diagram that explains why the identity holds beats a big one that restates it. Check until Lean accepts the buffer and the diagram renders.",
    ),
    (
        "draw",
        "Draw",
        "Draw or redraw diagrams for what the Lean in the buffer says now. Use the `diagram` command: objects for the types, arrows for the functions, maps and morphisms that are actually defined, and a `comm` cell for each proved equation that says a square or a triangle commutes. Bind every item to a real Lean term, never a placeholder. Lay the objects out so arrows cross as little as possible, and put each diagram next to the declarations it pictures. Keep diagrams that are still right, fix the ones that are wrong or stale, and do not change the mathematics. Check until Lean accepts the buffer and every diagram renders.",
    ),
];

const CHECK_DEBOUNCE: Duration = Duration::from_millis(90);
const NOTES_DEBOUNCE: Duration = Duration::from_millis(400);
const ROUTE_THROTTLE: Duration = Duration::from_millis(50);
const GOAL_DEBOUNCE: Duration = Duration::from_millis(120);

#[derive(Clone, Copy, PartialEq, Debug)]
enum Link {
    Offline,
    Starting,
    Ready,
}

/// The editor and Lean (`sync` in web/app.js).
#[derive(Clone, Copy, PartialEq, Debug)]
enum Sync {
    Clean,
    Dirty,
    Checking,
    Stopped,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Part {
    Notes,
    Prompt,
    Lean,
    Diagrams,
}

#[derive(Clone, Debug)]
enum Entry {
    User { text: String, sel: Option<String> },
    Assistant { raw: String, live: bool },
    Tool { id: String, name: String, summary: String, result: String, state: ToolState },
    Error(String),
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum ToolState {
    Pending,
    Ok,
    Failed,
    Stopped,
}

#[derive(Default)]
struct Route {
    /// The id of the last `route` sent, and of the last reply shown.
    sent: u64,
    seen: u64,
    ready: Option<bool>,
    why: Option<String>,
    picks: Vec<Pick>,
    best: Option<String>,
    confidence: f64,
    ms: Option<f64>,
    tier: Option<String>,
    last_sent_at: Option<Instant>,
    timer: Option<Task<()>>,
}

impl Route {
    /// Nothing is typed any more: what the router said is gone, and an answer still on its way is not shown.
    fn clear(&mut self) {
        self.picks.clear();
        self.best = None;
        self.timer = None;
        self.seen = self.sent;
    }

    /// The server's answer to a `route`.
    fn take(&mut self, m: &Value) {
        let Some(id) = m.get("id").and_then(Value::as_u64) else { return };
        if id <= self.seen || id > self.sent {
            return; // stale, or from before the text was cleared
        }
        self.seen = id;
        let ready = m.get("ready").and_then(Value::as_bool).unwrap_or(false);
        self.ready = Some(ready);
        if !ready {
            self.why = m.get("why").and_then(Value::as_str).map(str::to_owned);
            self.picks.clear();
            self.best = None;
            return;
        }
        self.why = None;
        self.picks = serde_json::from_value(m["picks"].clone()).unwrap_or_default();
        self.best = m.get("best").and_then(Value::as_str).map(str::to_owned);
        self.confidence = m.get("confidence").and_then(Value::as_f64).unwrap_or(0.0);
        self.ms = m.get("ms").and_then(Value::as_f64);
        self.tier = m.get("tier").and_then(Value::as_str).map(str::to_owned);
    }
}

/// Who asks the router: the prompt (among all the templates), or the notes (among their buttons).
#[derive(Clone, Copy, PartialEq)]
enum Asker {
    Prompt,
    Notes,
}

#[derive(Clone, Debug)]
enum Cmd {
    Template(String),
    Quick(&'static str),
    Learn,
    StopAgent,
    NewConversation,
    Commit,
    ProjectNew,
    ProjectExample,
    ProjectOpen(String),
    ProjectRename,
    Checkout(String),
    ToggleLeft,
    ToggleRight,
    Zoom(i32),
    FoldAll(bool),
    Focus(Part),
    Projects,
    History,
    CheckNow,
}

#[derive(Clone, Copy, PartialEq)]
enum PaletteMode {
    Commands,
    Rename,
    Commit,
}

struct Palette {
    mode: PaletteMode,
    input: Entity<InputState>,
    items: Vec<(String, String, Cmd)>,
    shown: Vec<usize>,
    index: usize,
    _sub: Subscription,
}

#[derive(Clone, Copy, PartialEq)]
enum Overlay {
    None,
    Projects,
    History,
}

pub struct Catpad {
    net: Net,
    port: u16,
    spawned_server: bool,
    link: Link,
    lean_error: Option<String>,
    lean_note: Option<String>,
    sync: Sync,
    loaded: bool,
    seq: u64,
    sent: Option<String>,
    version: String,
    progress: Option<u32>,

    project: Option<ProjectInfo>,
    projects: Vec<ProjectInfo>,
    example: bool,
    head: Option<String>,
    branch: Option<String>,
    branches: Vec<Branch>,
    commits: Vec<Commit>,
    setup_missing: Vec<String>,

    messages: Vec<LeanMsg>,
    ms: u64,
    /// The server's `timings.total` of the last check: message in to answer out, ms.
    total_ms: Option<f64>,
    /// The messages on screen are a `lean-early`'s: provisional, Lean is still going.
    early: bool,
    diagrams: Vec<Diagram>,
    pictures: HashMap<(String, bool, String), Option<(Arc<Image>, f32, f32)>>,
    goals: Vec<String>,
    goal_id: u64,
    goal_task: Option<Task<()>>,
    last_cursor: usize,

    log: Vec<Entry>,
    busy: bool,
    pending: bool,
    agent: Option<AgentInfo>,
    log_scroll: ScrollHandle,

    templates: Vec<Template>,
    router: Option<Value>,
    route: Route,
    /// The same for the paragraph being typed in the notes: which of the buttons under them fits.
    notes_route: Route,
    manual: Option<String>,
    last_source: Option<&'static str>,

    notes: Entity<TextareaState>,
    editor: Entity<EditorState>,
    prompt: Entity<TextareaState>,
    diagrams_focus: FocusHandle,
    waiters: SharedWaiters,
    hl_dark: Rc<std::cell::Cell<bool>>,
    /// The math in the Lean comments, typeset, drawn over its source (render_middle).
    comment_math: Rc<crate::math::InComments>,

    check_task: Option<Task<()>>,
    notes_task: Option<Task<()>>,
    quiet: bool,
    show_left: bool,
    show_right: bool,
    palette: Option<Palette>,
    overlay: Overlay,
    toast: Option<(String, Instant)>,
    toast_task: Option<Task<()>>,
    flash: Option<(u32, u32, Instant)>,

    timing: bool,
    script_part: Part,
    t_edit: Option<Instant>,
    /// The keystroke behind the check in flight, and whether its lean-early came.
    t_key: Option<Instant>,
    early_seen: bool,
    t_sent: Option<Instant>,
    t_reply: Option<Instant>,
    _subs: Vec<Subscription>,
}

impl Catpad {
    pub fn new(
        net: Net,
        events: UnboundedReceiver<NetEvent>,
        port: u16,
        spawned_server: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        sync_theme(window, cx);

        let notes = cx.new(|cx| {
            TextareaState::new(window, cx).placeholder(
                "Paste an expression in any notation: Unicode, LaTeX, plain ASCII.\n\n  (-1)^c F(a) F(b-c) + ... = 0\n  hom(F A, B) ≅ hom(A, G B)\n\nThen ask the agent to formalize it, look for structure in it, or draw it.",
            )
        });
        let editor = cx.new(|cx| EditorState::new(window, cx).line_number(true).soft_wrap(true));
        let prompt = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 10)
                .submit_on_enter(true)
                .placeholder("Ask the agent. Enter sends with the lit template, Tab picks another, ⌘Enter sends plain.")
        });
        let hl_dark = Rc::new(std::cell::Cell::new(cx.theme().is_dark()));
        let d = hl_dark.clone();
        editor.update(cx, |e, cx| {
            e.set_highlighter_factory(Rc::new(move |_| Some(Box::new(crate::lean_hl::LeanHighlighter::new(d.clone())) as Box<_>)), cx)
        });
        let waiters: SharedWaiters = Default::default();
        let view = cx.entity().downgrade();
        editor.update(cx, |e, _| {
            let lsp = e.lsp_mut();
            lsp.hover_provider = Some(Rc::new(LeanHover { net: net.clone(), waiters: waiters.clone() }));
            lsp.completion_provider = Some(Rc::new(LeanComplete { net: net.clone(), waiters: waiters.clone(), view }));
        });

        let mut subs = Vec::new();
        subs.push(cx.subscribe_in(&editor, window, |this, _, ev: &InputEvent, window, cx| match ev {
            InputEvent::Change => this.on_code_change(window, cx),
            InputEvent::Focus => this.last_source = Some("lean"),
            _ => {}
        }));
        subs.push(cx.observe_in(&editor, window, |this, editor, _, cx| {
            let c = editor.read(cx).cursor();
            if c != this.last_cursor {
                this.last_cursor = c;
                this.ask_goal(cx);
            }
        }));
        subs.push(cx.subscribe_in(&notes, window, |this, _, ev: &InputEvent, _, cx| match ev {
            InputEvent::Change => this.on_notes_change(cx),
            InputEvent::Focus => this.last_source = Some("notes"),
            _ => {}
        }));
        subs.push(cx.subscribe_in(&prompt, window, |this, _, ev: &InputEvent, window, cx| match ev {
            InputEvent::Change => this.on_prompt_change(cx),
            InputEvent::PressEnter { secondary, shift } if !shift => this.submit(*secondary, window, cx),
            _ => {}
        }));
        subs.push(cx.observe_window_appearance(window, |this, window, cx| {
            sync_theme(window, cx);
            this.hl_dark.set(cx.theme().is_dark());
            this.editor.update(cx, |_, cx| cx.notify());
            this.pictures.clear();
            cx.notify();
        }));

        // The socket's events, on the main thread.
        cx.spawn_in(window, async move |this, cx| {
            let mut events = events;
            while let Some(ev) = events.next().await {
                if this.update_in(cx, |this, window, cx| this.on_net(ev, window, cx)).is_err() {
                    break;
                }
            }
        })
        .detach();

        // Start typing and it goes to the agent; ⌘3 is the Lean.
        prompt.update(cx, |p, cx| p.focus(window, cx));
        if let Ok(path) = std::env::var("CATPAD_SCRIPT") {
            crate::script::start(path, window, cx);
        }

        Catpad {
            net,
            port,
            spawned_server,
            link: Link::Offline,
            lean_error: None,
            lean_note: None,
            sync: Sync::Dirty,
            loaded: false,
            seq: 0,
            sent: None,
            version: String::new(),
            progress: None,
            project: None,
            projects: vec![],
            example: false,
            head: None,
            branch: None,
            branches: vec![],
            commits: vec![],
            setup_missing: vec![],
            messages: vec![],
            ms: 0,
            total_ms: None,
            early: false,
            diagrams: vec![],
            pictures: HashMap::new(),
            comment_math: Default::default(),
            goals: vec![],
            goal_id: 0,
            goal_task: None,
            last_cursor: 0,
            log: vec![],
            busy: false,
            pending: false,
            agent: None,
            log_scroll: ScrollHandle::new(),
            templates: vec![],
            router: None,
            route: Route::default(),
            notes_route: Route::default(),
            manual: None,
            last_source: None,
            notes,
            editor,
            prompt,
            diagrams_focus: cx.focus_handle(),
            waiters,
            hl_dark,
            check_task: None,
            notes_task: None,
            quiet: false,
            show_left: true,
            show_right: true,
            palette: None,
            overlay: Overlay::None,
            toast: None,
            toast_task: None,
            flash: None,
            timing: std::env::var("CATPAD_TIMING").is_ok_and(|v| v != "0"),
            script_part: Part::Prompt,
            t_edit: None,
            t_key: None,
            early_seen: false,
            t_sent: None,
            t_reply: None,
            _subs: subs,
        }
    }

    fn pal(&self, cx: &App) -> Pal {
        if cx.theme().is_dark() { Pal::DARK } else { Pal::LIGHT }
    }

    fn send(&self, v: Value) -> bool {
        self.net.send(v)
    }

    fn project_id(&self) -> Value {
        self.project.as_ref().map(|p| Value::String(p.id.clone())).unwrap_or(Value::Null)
    }

    fn say(&mut self, text: impl Into<String>, cx: &mut Context<Self>) {
        let text = text.into();
        if text.is_empty() {
            return;
        }
        self.toast = Some((text, Instant::now()));
        self.toast_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_secs(5)).await;
            let _ = this.update(cx, |this, cx| {
                this.toast = None;
                cx.notify();
            });
        }));
        cx.notify();
    }

    // ---------- the socket ----------

    fn on_net(&mut self, ev: NetEvent, window: &mut Window, cx: &mut Context<Self>) {
        match ev {
            NetEvent::Connected => {
                // Diagnostics as Lean publishes them, before the check is done.
                self.send(json!({ "type": "subscribe", "early": true }));
                self.link = Link::Starting;
                self.sync = Sync::Dirty;
            }
            NetEvent::Disconnected => {
                self.link = Link::Offline;
                self.sync = Sync::Dirty;
                self.busy = false;
                self.pending = false;
                self.agent = None;
                self.waiters.borrow_mut().clear();
                self.route = Route::default();
                self.notes_route = Route::default();
            }
            NetEvent::LeanStatus { ready, error, note } => {
                self.lean_error = error;
                self.lean_note = note;
                if ready && self.link == Link::Starting {
                    self.link = Link::Ready;
                    self.sync = Sync::Dirty;
                    self.check(cx);
                }
            }
            NetEvent::Msg(m) => self.on_msg(m, window, cx),
        }
        cx.notify();
    }

    fn on_msg(&mut self, m: Value, window: &mut Window, cx: &mut Context<Self>) {
        let ty = m.get("type").and_then(Value::as_str).unwrap_or("").to_owned();
        let s = |k: &str| m.get(k).and_then(Value::as_str).map(str::to_owned);
        match ty.as_str() {
            "status" => {
                // Lean's state changed: the net thread asks /api/status until it is up.
                if self.link == Link::Ready {
                    self.link = Link::Starting;
                }
            }
            "hover" | "complete" => {
                if let Some(id) = m.get("id").and_then(Value::as_u64) {
                    self.waiters.borrow_mut().resolve(id, m.clone());
                    return;
                }
            }
            "goal" => {
                if m.get("id").and_then(Value::as_u64) == Some(self.goal_id) {
                    self.goals = m
                        .get("goals")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(|g| g.as_str().map(str::to_owned)).collect())
                        .unwrap_or_default();
                }
            }
            "hello" => {
                self.version = s("version").unwrap_or_default();
                self.agent = serde_json::from_value(m["agent"].clone()).ok();
                let log = m.get("log").and_then(Value::as_array).cloned().unwrap_or_default();
                self.restore_log(&log, m.get("busy").and_then(Value::as_bool).unwrap_or(false));
                let notes = m["pad"]["notes"].as_str().unwrap_or("").to_owned();
                let code = m["pad"]["code"].as_str().unwrap_or("").to_owned();
                self.show_pad(notes, code, window, cx);
                // Ask for the templates in case the server sent them before we listened.
                self.send(json!({ "type": "templates" }));
            }
            "setup" => {
                self.setup_missing = m
                    .get("items")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter(|i| i["ok"] == Value::Bool(false) && i["optional"] != Value::Bool(true))
                            .filter_map(|i| i["name"].as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
            }
            "agent-info" => self.agent = serde_json::from_value(m["agent"].clone()).ok(),
            "projects" => {
                self.project = serde_json::from_value(m["current"].clone()).ok();
                self.projects = serde_json::from_value(m["projects"].clone()).unwrap_or_default();
                self.example = m["example"].as_bool().unwrap_or(false);
            }
            "project" => self.opened_project(&m, window, cx),
            "project-note" | "history-note" | "draw-note" => {
                if let Some(t) = s("text") {
                    self.say(t, cx);
                }
            }
            "project-file" => self.say("Export is in the web page for now.", cx),
            "agent" => {
                let ev = m["ev"].clone();
                self.agent_event(&ev);
            }
            "buffer" => {
                let code = s("code").unwrap_or_default();
                self.apply_buffer(code, true, window, cx);
            }
            "history" => {
                self.head = s("head");
                self.branch = s("branch");
                self.branches = serde_json::from_value(m["branches"].clone()).unwrap_or_default();
                let mut commits: Vec<Commit> = serde_json::from_value(m["commits"].clone()).unwrap_or_default();
                commits.sort_by(|a, b| b.at.total_cmp(&a.at));
                self.commits = commits;
            }
            "restore" => self.restore(&m, window, cx),
            "templates" => {
                self.templates = serde_json::from_value(m["items"].clone()).unwrap_or_default();
                self.router = m.get("router").cloned();
                let was = self.route.ready;
                if let Some(r) = &self.router {
                    let ready = r.get("ready").and_then(Value::as_bool);
                    let why = r.get("why").and_then(Value::as_str).map(str::to_owned);
                    self.notes_route.ready = ready;
                    self.notes_route.why = why.clone();
                    self.route.ready = ready;
                    self.route.why = why;
                }
                // The model came up while something was already typed: rank it now.
                if self.route.ready == Some(true) && was != Some(true) {
                    self.send_route(Asker::Prompt, cx);
                    self.send_route(Asker::Notes, cx);
                }
            }
            "route" => {
                let who = if m.get("of").and_then(Value::as_str) == Some("notes") { Asker::Notes } else { Asker::Prompt };
                self.route_of(who).take(&m);
            }
            _ => {}
        }
        // The rest are about one buffer: ours, numbered by seq.
        if m.get("seq").and_then(Value::as_u64) != Some(self.seq) {
            return;
        }
        match ty.as_str() {
            "progress" => self.progress = m["line"].as_u64().map(|l| l as u32),
            "lean-early" if self.sync == Sync::Checking => {
                self.messages = serde_json::from_value(m["messages"].clone()).unwrap_or_default();
                self.early = true;
                if self.timing && !self.early_seen {
                    if let (Some(s), Some(k)) = (self.t_sent, self.t_key) {
                        eprintln!(
                            "timing: first lean-early: {} ms after the check, {} ms after the keystroke ({} messages)",
                            s.elapsed().as_millis(),
                            k.elapsed().as_millis(),
                            self.messages.len()
                        );
                    }
                }
                self.early_seen = true;
                self.decorate(window, cx);
            }
            "lean" => self.on_lean(&m, window, cx),
            "svg" => {
                let i = m["index"].as_u64().unwrap_or(u64::MAX) as usize;
                let key = s("key");
                if let Some(dg) = self.diagrams.get_mut(i) {
                    if Some(&dg.key) == key.as_ref() {
                        dg.error = s("error");
                        dg.render = m.get("t").map(|t| {
                            let cache = t["cache"].as_str().unwrap_or("");
                            let ms = t["ms"].as_f64().map(|x| format!(" {x:.0} ms")).unwrap_or_default();
                            match cache {
                                "miss" => format!("TeX{ms}"),
                                "disk" => format!("cached{ms}"),
                                "mem" => "cached".to_owned(),
                                c => c.to_owned(),
                            }
                        });
                        if let Some(svg) = s("svg") {
                            dg.svg = Some(Arc::new(svg));
                            dg.svg_key = key;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn on_lean(&mut self, m: &Value, window: &mut Window, cx: &mut Context<Self>) {
        self.t_reply = Some(Instant::now());
        self.messages = serde_json::from_value(m["messages"].clone()).unwrap_or_default();
        self.ms = m["ms"].as_u64().unwrap_or(0);
        self.total_ms = m.get("timings").and_then(|t| t.get("total")).and_then(Value::as_f64);
        self.early = false;
        self.progress = None;
        // Keep the picture on screen until its replacement arrives.
        let old = std::mem::take(&mut self.diagrams);
        self.diagrams = m["diagrams"]
            .as_array()
            .map(|a| {
                a.iter()
                    .enumerate()
                    .map(|(i, v)| {
                        let mut d = Diagram::from_json(v);
                        if let Some(o) = old.get(i) {
                            d.svg = o.svg.clone();
                            d.svg_key = o.svg_key.clone();
                            d.render = o.render.clone();
                        }
                        d
                    })
                    .collect()
            })
            .unwrap_or_default();
        let current = self.editor.read(cx).value().to_string();
        if m["failed"].as_bool() == Some(true) {
            self.sync = Sync::Stopped;
        } else if self.sent.as_deref() == Some(current.as_str()) {
            self.sync = Sync::Clean;
        }
        self.decorate(window, cx);
        self.ask_goal(cx);
    }

    // ---------- the Lean buffer ----------

    fn code(&self, cx: &App) -> String {
        self.editor.read(cx).value().to_string()
    }

    fn on_code_change(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        // What can be folded, for the whole buffer: after an edit the editor asks only about the
        // lines that changed, and in Lean a line typed in the first column ends a region that
        // began far above it.
        let folds = crate::lean_hl::fold_ranges(&self.code(cx));
        self.editor.update(cx, |e, cx| e.apply_highlighter_fold_candidates(folds, cx));
        if self.quiet {
            return;
        }
        // A change event can trail a replace made in code (apply_buffer): Lean has that text.
        if matches!(self.sync, Sync::Checking | Sync::Clean) && self.sent.as_deref() == Some(self.code(cx).as_str()) {
            return;
        }
        self.t_edit = Some(Instant::now());
        let was = self.sync;
        self.sync = Sync::Dirty;
        self.check_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(CHECK_DEBOUNCE).await;
            let _ = this.update(cx, |this, cx| this.check(cx));
        }));
        if was != Sync::Dirty {
            cx.notify();
        }
    }

    /// Sends the editor's text to Lean, unless Lean has it.
    fn check(&mut self, cx: &mut Context<Self>) {
        let code = self.code(cx);
        self.check_text(code, cx);
    }

    /// Sends this text, which is the editor's (the completion provider has it
    /// as a rope while the editor is busy).
    pub fn check_text(&mut self, code: String, cx: &mut Context<Self>) {
        self.check_task = None;
        if !self.loaded || self.link != Link::Ready || !self.net.is_connected() || self.sync != Sync::Dirty {
            return;
        }
        if self.sent.as_deref() == Some(code.as_str()) && self.sync == Sync::Checking {
            return;
        }
        self.seq += 1;
        self.progress = None;
        self.sync = Sync::Checking;
        let now = Instant::now();
        if self.timing {
            if let Some(t) = self.t_edit {
                eprintln!("timing: last keystroke → check sent: {} ms", (now - t).as_millis());
            }
        }
        self.t_key = self.t_edit.take();
        self.early_seen = false;
        self.t_sent = Some(now);
        self.send(json!({ "type": "check", "seq": self.seq, "code": code, "project": self.project_id() }));
        self.sent = Some(code);
        cx.notify();
    }

    /// The buffer was written somewhere else (the agent, a drawing, a
    /// restore): in place, with the caret where it was in the text around it.
    fn apply_buffer(&mut self, code: String, flash: bool, window: &mut Window, cx: &mut Context<Self>) {
        let old = self.code(cx);
        if old == code {
            return;
        }
        let changed = model::changed_lines(&old, &code);
        self.quiet = true;
        self.editor.update(cx, |e, cx| {
            let caret = e.cursor();
            let scroll = e.scroll_offset();
            let to = model::map_caret(&old, &code, caret);
            e.replace_all(code.clone(), window, cx);
            e.set_selected_range(to..to, cx);
            e.set_scroll_offset(scroll, cx);
        });
        self.quiet = false;
        if flash {
            if let Some((a, b)) = changed {
                self.flash = Some((a, b, Instant::now()));
                cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(Duration::from_millis(1200)).await;
                    let _ = this.update(cx, |this, cx| {
                        this.flash = None;
                        cx.notify();
                    });
                })
                .detach();
            }
        }
        self.sync = Sync::Dirty;
        self.check(cx);
    }

    fn set_code(&mut self, code: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.quiet = true;
        self.editor.update(cx, |e, cx| e.set_value(code.to_owned(), window, cx));
        self.quiet = false;
    }

    /// Diagnostics into the editor: squiggles from Lean's ranges.
    fn decorate(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        let text = self.code(cx);
        let msgs = self.messages.clone();
        self.editor.update(cx, |e, cx| {
            let rope = e.text().clone();
            let Some(set) = e.diagnostics_mut() else { return };
            set.reset(&rope);
            for m in &msgs {
                let Some(line) = m.line else { continue };
                let (l0, c0) = model::utf16_to_chars(&text, line, m.ch.unwrap_or(0));
                let (l1, mut c1) = model::utf16_to_chars(&text, m.end_line.unwrap_or(line), m.end_ch.unwrap_or(m.ch.unwrap_or(0)));
                if (l1, c1) <= (l0, c0) {
                    c1 = c0 + 1;
                }
                let sev = match m.severity.as_str() {
                    "error" => DiagnosticSeverity::Error,
                    "warning" => DiagnosticSeverity::Warning,
                    "information" => DiagnosticSeverity::Info,
                    _ => DiagnosticSeverity::Hint,
                };
                set.push(
                    Diagnostic::new(Position::new(l0, c0)..Position::new(l1.max(l0), c1), m.text.clone())
                        .with_severity(sev)
                        .with_source("Lean"),
                );
            }
            cx.notify();
        });
    }

    fn ask_goal(&mut self, cx: &mut Context<Self>) {
        self.goal_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(GOAL_DEBOUNCE).await;
            let _ = this.update(cx, |this, cx| {
                if this.link != Link::Ready {
                    return;
                }
                let (text, caret) = {
                    let e = this.editor.read(cx);
                    (e.value().to_string(), e.cursor())
                };
                let (line, ch) = model::offset_to_lsp(&text, caret);
                this.goal_id += 1;
                this.send(json!({ "type": "goal", "id": this.goal_id, "line": line, "ch": ch }));
            });
        }));
    }

    fn goto_line(&mut self, line: u32, ch: u32, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.code(cx);
        let (l, c) = model::utf16_to_chars(&text, line, ch);
        self.editor.update(cx, |e, cx| {
            e.unfold_at(Position::new(l, c), cx);
            e.set_cursor_position(Position::new(l, c), window, cx)
        });
    }

    // ---------- the pad, as the server has it ----------

    fn show_pad(&mut self, notes: String, code: String, window: &mut Window, cx: &mut Context<Self>) {
        self.notes_task = None;
        self.notes.update(cx, |n, cx| {
            if n.value().as_ref() != notes {
                n.set_value(notes, window, cx)
            }
        });
        self.loaded = true;
        if self.code(cx) != code {
            self.set_code(&code, window, cx);
        }
        self.sync = Sync::Dirty;
        self.check(cx);
    }

    fn check_from(&mut self, check: &Value) {
        self.messages = serde_json::from_value(check["messages"].clone()).unwrap_or_default();
        self.ms = check["ms"].as_u64().unwrap_or(0);
        self.total_ms = None;
        self.early = false;
        self.diagrams = check["diagrams"].as_array().map(|a| a.iter().map(Diagram::from_json).collect()).unwrap_or_default();
    }

    fn opened_project(&mut self, m: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let notes = m["notes"].as_str().unwrap_or("").to_owned();
        self.notes_task = None;
        self.notes.update(cx, |n, cx| n.set_value(notes, window, cx));
        let log = m["log"].as_array().cloned().unwrap_or_default();
        self.restore_log(&log, false);
        if m["check"].is_object() {
            self.check_from(&m["check"]);
        } else {
            self.messages.clear();
            self.diagrams.clear();
        }
        let code = m["code"].as_str().unwrap_or("").to_owned();
        self.set_code(&code, window, cx);
        self.goals.clear();
        self.sync = Sync::Dirty;
        self.decorate(window, cx);
        self.check(cx);
    }

    fn restore(&mut self, m: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let notes = m["notes"].as_str().unwrap_or("").to_owned();
        self.notes.update(cx, |n, cx| n.set_value(notes, window, cx));
        self.push_notes(cx);
        let log = m["log"].as_array().cloned().unwrap_or_default();
        self.restore_log(&log, false);
        if m["check"].is_object() {
            self.check_from(&m["check"]);
        }
        let code = m["code"].as_str().unwrap_or("").to_owned();
        self.apply_buffer(code, false, window, cx);
        self.decorate(window, cx);
    }

    // ---------- notes ----------

    fn on_notes_change(&mut self, cx: &mut Context<Self>) {
        self.route_soon(Asker::Notes, cx);
        self.notes_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(NOTES_DEBOUNCE).await;
            let _ = this.update(cx, |this, cx| this.push_notes(cx));
        }));
    }

    fn push_notes(&mut self, cx: &mut Context<Self>) {
        self.notes_task = None;
        if !self.loaded {
            return;
        }
        let text = self.notes.read(cx).value().to_string();
        self.send(json!({ "type": "notes", "text": text, "project": self.project_id() }));
    }

    /// What is typed and not yet sent goes first, so the server commits what is on screen.
    fn flush(&mut self, cx: &mut Context<Self>) {
        if self.notes_task.is_some() {
            self.push_notes(cx);
        }
        if self.sync == Sync::Dirty {
            self.check(cx);
        }
    }

    // ---------- the agent ----------

    fn restore_log(&mut self, events: &[Value], working: bool) {
        self.log.clear();
        self.busy = false;
        self.pending = false;
        for ev in events {
            self.agent_event(ev);
        }
        if !working {
            self.settle();
        }
        self.busy = working;
        self.log_scroll.scroll_to_bottom();
    }

    fn settle(&mut self) {
        if let Some(Entry::Assistant { live, .. }) = self.log.last_mut() {
            *live = false;
        }
    }

    fn near_bottom(&self) -> bool {
        let off = self.log_scroll.offset().y;
        let max = self.log_scroll.max_offset().y;
        -off >= max - px(60.)
    }

    fn agent_event(&mut self, ev: &Value) {
        let stick = self.near_bottom();
        let s = |k: &str| ev.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
        match ev.get("kind").and_then(Value::as_str).unwrap_or("") {
            "user" => {
                self.settle();
                let sel = ev.get("selection").and_then(|x| {
                    let t = x.get("text")?.as_str()?;
                    let from = if x.get("from")?.as_str()? == "lean" { "Lean" } else { "notes" };
                    Some(format!("{from}: {t}"))
                });
                self.log.push(Entry::User { text: s("text"), sel });
            }
            "start" => {
                self.settle();
                self.pending = false;
                self.busy = true;
            }
            "text" => {
                let t = s("text");
                match self.log.last_mut() {
                    Some(Entry::Assistant { raw, live: true }) => raw.push_str(&t),
                    _ => self.log.push(Entry::Assistant { raw: t, live: true }),
                }
            }
            "tool" => {
                self.settle();
                self.log.push(Entry::Tool {
                    id: s("id"),
                    name: s("name"),
                    summary: s("summary"),
                    result: String::new(),
                    state: ToolState::Pending,
                });
            }
            "tool-result" => {
                let id = s("id");
                let ok = ev.get("ok").and_then(Value::as_bool).unwrap_or(false);
                for e in self.log.iter_mut().rev() {
                    if let Entry::Tool { id: i, result, state, .. } = e {
                        if *i == id {
                            *result = s("summary");
                            *state = if ok { ToolState::Ok } else { ToolState::Failed };
                            break;
                        }
                    }
                }
            }
            "error" => {
                self.settle();
                self.log.push(Entry::Error(s("text")));
                self.pending = false;
            }
            "done" => {
                self.settle();
                self.pending = false;
                self.busy = false;
                for e in self.log.iter_mut() {
                    if let Entry::Tool { state, .. } = e {
                        if *state == ToolState::Pending {
                            *state = ToolState::Stopped;
                        }
                    }
                }
            }
            "reset" => self.log.clear(),
            _ => {}
        }
        if stick {
            self.log_scroll.scroll_to_bottom();
        }
    }

    fn live(&self) -> bool {
        self.net.is_connected() && self.agent.as_ref().is_some_and(|a| a.backend != "none")
    }

    fn can_ask(&self) -> bool {
        self.live() && !self.busy && !self.pending
    }

    fn why_not(&self) -> &'static str {
        if !self.net.is_connected() {
            "Not connected to the server"
        } else if self.agent.is_none() {
            "Waiting for the server"
        } else if self.agent.as_ref().is_some_and(|a| a.backend == "none") {
            "No agent is connected (connect one in the web page's AI menu)"
        } else if self.busy || self.pending {
            "The agent is working"
        } else {
            ""
        }
    }

    /// The selection that goes along with a message: whichever of the notes
    /// and the Lean the user was last in, if something is selected there.
    fn attachment(&self, cx: &App) -> Option<Value> {
        let (from, text) = match self.last_source? {
            "notes" => ("notes", self.notes.read(cx).selected_value().to_string()),
            _ => ("lean", self.editor.read(cx).selected_value().to_string()),
        };
        if text.trim().is_empty() {
            return None;
        }
        Some(json!({ "from": from, "text": text }))
    }

    fn post(&mut self, mut m: Value, cx: &mut Context<Self>) -> bool {
        if !self.can_ask() {
            let why = self.why_not();
            self.say(why, cx);
            return false;
        }
        self.flush(cx);
        if let Some(sel) = self.attachment(cx) {
            m["selection"] = sel;
        }
        self.send(m);
        self.pending = true;
        self.log_scroll.scroll_to_bottom();
        cx.notify();
        true
    }

    fn quick(&mut self, name: &str, cx: &mut Context<Self>) {
        if let Some((_, _, text)) = QUICK.iter().find(|q| q.0 == name) {
            self.post(json!({ "type": "agent", "text": text }), cx);
        }
    }

    fn learn(&mut self, cx: &mut Context<Self>) {
        self.post(json!({ "type": "learn" }), cx);
    }

    fn stop_agent(&mut self, cx: &mut Context<Self>) {
        if self.busy || self.pending {
            self.send(json!({ "type": "agent-stop" }));
            self.say("Stopping the agent.", cx);
        }
    }

    // ---------- the prompt, and its template ----------

    /// The template Enter would send with: the one picked by hand, else the router's best.
    fn selected_template(&self) -> Option<String> {
        if let Some(m) = &self.manual {
            return Some(m.clone());
        }
        if self.route.ready == Some(true) {
            return self.route.best.clone().filter(|b| self.templates.iter().any(|t| &t.name == b));
        }
        None
    }

    fn on_prompt_change(&mut self, cx: &mut Context<Self>) {
        if self.prompt.read(cx).value().trim().is_empty() {
            // Cleared: the hand-picked template is let go.
            self.manual = None;
        }
        self.route_soon(Asker::Prompt, cx);
    }

    fn route_of(&mut self, who: Asker) -> &mut Route {
        match who {
            Asker::Prompt => &mut self.route,
            Asker::Notes => &mut self.notes_route,
        }
    }

    /// What the router is asked about: the prompt, or the paragraph of the notes the caret is in.
    fn route_text(&self, who: Asker, cx: &App) -> String {
        match who {
            Asker::Prompt => self.prompt.read(cx).value().to_string(),
            Asker::Notes => {
                let n = self.notes.read(cx);
                let text = n.value().to_string();
                model::paragraph_at(&text, n.cursor()).to_owned()
            }
        }
    }

    /// Something was typed: ask the router, at most every ROUTE_THROTTLE.
    fn route_soon(&mut self, who: Asker, cx: &mut Context<Self>) {
        if self.route_text(who, cx).trim().is_empty() {
            self.route_of(who).clear();
            cx.notify();
            return;
        }
        let r = self.route_of(who);
        if r.timer.is_some() {
            return; // the throttle sends the newest text when it fires
        }
        let wait = r.last_sent_at.map(|t| ROUTE_THROTTLE.saturating_sub(t.elapsed())).unwrap_or(Duration::ZERO);
        if wait.is_zero() {
            self.send_route(who, cx);
        } else {
            let timer = cx.spawn(async move |this, cx| {
                cx.background_executor().timer(wait).await;
                let _ = this.update(cx, |this, cx| {
                    this.route_of(who).timer = None;
                    this.send_route(who, cx);
                });
            });
            self.route_of(who).timer = Some(timer);
        }
    }

    fn send_route(&mut self, who: Asker, cx: &mut Context<Self>) {
        let text = self.route_text(who, cx);
        if text.trim().is_empty() {
            return;
        }
        let r = self.route_of(who);
        r.sent += 1;
        r.last_sent_at = Some(Instant::now());
        let mut m = json!({ "type": "route", "id": r.sent, "text": text });
        match who {
            Asker::Prompt => {
                if let Some(sel) = self.attachment(cx) {
                    m["selection"] = sel;
                }
            }
            Asker::Notes => {
                m["of"] = "notes".into();
                m["only"] = QUICK.iter().map(|q| q.0).chain(["learn"]).collect();
            }
        }
        self.send(m);
    }

    fn cycle_template(&mut self, step: isize, cx: &mut Context<Self>) {
        let n = self.templates.len() as isize;
        if n == 0 {
            return;
        }
        let cur = self.selected_template().and_then(|s| self.templates.iter().position(|t| t.name == s));
        let next = match cur {
            Some(i) => (i as isize + step).rem_euclid(n),
            None if step > 0 => 0,
            None => n - 1,
        };
        self.manual = Some(self.templates[next as usize].name.clone());
        cx.notify();
    }

    fn submit(&mut self, plain: bool, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.prompt.read(cx).value().to_string();
        // The Enter that sends can leave its newline behind it.
        let text = text.strip_suffix('\n').unwrap_or(&text).to_owned();
        if text.trim().is_empty() {
            return;
        }
        let mut m = json!({ "type": "agent", "text": text });
        if !plain {
            if let Some(t) = self.selected_template() {
                m["template"] = Value::String(t);
            }
        }
        if self.post(m, cx) {
            self.prompt.update(cx, |p, cx| p.set_value("", window, cx));
            self.manual = None;
            self.route.clear();
        }
    }

    // ---------- projects and history ----------

    fn project_cmd(&mut self, m: Value, cx: &mut Context<Self>) {
        if self.busy {
            return self.say("The agent is working. Stop it first, or wait.", cx);
        }
        if !self.net.is_connected() {
            return self.say("Not connected to the server.", cx);
        }
        self.flush(cx);
        self.send(m);
        self.overlay = Overlay::None;
        cx.notify();
    }

    fn checkout(&mut self, id: String, cx: &mut Context<Self>) {
        if self.busy {
            return self.say("The agent is working. Stop it first, or wait.", cx);
        }
        self.flush(cx);
        self.send(json!({ "type": "checkout", "id": id }));
        self.overlay = Overlay::None;
        cx.notify();
    }

    // ---------- the size of the text ----------

    /// ⌘+ and ⌘−: a step bigger or smaller. 0: back to the size it comes with.
    fn zoom(&mut self, by: i32, window: &mut Window, cx: &mut Context<Self>) {
        let step = if by == 0 { 0 } else { (zoom_step() + by).clamp(ZOOM_MIN, ZOOM_MAX) };
        set_zoom_step(step);
        if let Some(path) = zoom_file() {
            let _ = std::fs::create_dir_all(path.parent().unwrap_or(&path));
            let _ = std::fs::write(&path, step.to_string());
        }
        apply_theme(window, cx);
        cx.refresh_windows();
    }

    // ---------- focus ----------

    fn focus(&mut self, part: Part, window: &mut Window, cx: &mut Context<Self>) {
        self.palette = None;
        match part {
            Part::Notes => {
                self.show_left = true;
                self.notes.update(cx, |n, cx| n.focus(window, cx));
            }
            Part::Prompt => {
                self.show_left = true;
                self.prompt.update(cx, |n, cx| n.focus(window, cx));
            }
            Part::Lean => self.editor.update(cx, |n, cx| n.focus(window, cx)),
            Part::Diagrams => {
                self.show_right = true;
                window.focus(&self.diagrams_focus, cx);
            }
        }
        cx.notify();
    }

    // ---------- the palette ----------

    fn commands(&self) -> Vec<(String, String, Cmd)> {
        let mut out: Vec<(String, String, Cmd)> = Vec::new();
        for t in &self.templates {
            out.push((format!("Template: {}", t.label), t.hint.clone(), Cmd::Template(t.name.clone())));
        }
        for (name, label, _) in QUICK {
            out.push((format!("Agent: {label}"), "a quick action on the notes and the buffer".into(), Cmd::Quick(name)));
        }
        out.push(("Agent: Learn".into(), "a lesson on the notes or the selection".into(), Cmd::Learn));
        out.push(("Agent: Stop".into(), "Esc in the prompt, ⌘.".into(), Cmd::StopAgent));
        out.push(("Agent: New conversation".into(), "forget this conversation".into(), Cmd::NewConversation));
        out.push(("History: Commit…".into(), "commit the pad with a message".into(), Cmd::Commit));
        out.push(("History: Show".into(), "the commits, to go back to one".into(), Cmd::History));
        for c in self.commits.iter().take(12) {
            out.push((format!("Go to commit: {}", first_line(&c.message, 60)), format!("{} · {} · {}", c.branch, c.kind, model::ago(c.at)), Cmd::Checkout(c.id.clone())));
        }
        out.push(("Project: New".into(), "an empty pad; this one is saved first".into(), Cmd::ProjectNew));
        out.push(("Project: Open example".into(), "the Fibonacci identity that is a Plücker relation".into(), Cmd::ProjectExample));
        out.push(("Project: Rename…".into(), self.project.as_ref().map(|p| p.name.clone()).unwrap_or_default(), Cmd::ProjectRename));
        out.push(("Project: Show all".into(), String::new(), Cmd::Projects));
        for p in &self.projects {
            if Some(&p.id) != self.project.as_ref().map(|c| &c.id) {
                out.push((format!("Open project: {}", p.name), model::ago(p.updated), Cmd::ProjectOpen(p.id.clone())));
            }
        }
        out.push(("View: Toggle notes and agent".into(), "⌘B".into(), Cmd::ToggleLeft));
        out.push(("View: Toggle diagrams".into(), "⌘⇧B".into(), Cmd::ToggleRight));
        out.push(("View: Bigger text".into(), "⌘+".into(), Cmd::Zoom(1)));
        out.push(("View: Smaller text".into(), "⌘−".into(), Cmd::Zoom(-1)));
        out.push(("View: Text at its own size".into(), "⌘0".into(), Cmd::Zoom(0)));
        out.push(("Lean: Fold everything".into(), "theorems, defs, diagrams, sections, comments".into(), Cmd::FoldAll(true)));
        out.push(("Lean: Unfold everything".into(), "".into(), Cmd::FoldAll(false)));
        out.push(("Focus: Notes".into(), "⌘1".into(), Cmd::Focus(Part::Notes)));
        out.push(("Focus: Prompt".into(), "⌘2".into(), Cmd::Focus(Part::Prompt)));
        out.push(("Focus: Lean".into(), "⌘3".into(), Cmd::Focus(Part::Lean)));
        out.push(("Focus: Diagrams".into(), "⌘4".into(), Cmd::Focus(Part::Diagrams)));
        out.push(("Lean: Check now".into(), String::new(), Cmd::CheckNow));
        out
    }

    fn open_palette(&mut self, mode: PaletteMode, window: &mut Window, cx: &mut Context<Self>) {
        let placeholder = match mode {
            PaletteMode::Commands => "Find a command: templates, the agent, projects, history, view…",
            PaletteMode::Rename => "The project's new name, then Enter",
            PaletteMode::Commit => "A message for the commit, then Enter",
        };
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        if mode == PaletteMode::Rename {
            if let Some(p) = &self.project {
                let name = p.name.clone();
                input.update(cx, |i, cx| i.set_value(name, window, cx));
            }
        }
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, window, cx| match ev {
            InputEvent::Change => {
                this.filter_palette(cx);
                cx.notify();
            }
            InputEvent::PressEnter { .. } => this.accept_palette(window, cx),
            _ => {}
        });
        input.update(cx, |i, cx| i.focus(window, cx));
        let items = if mode == PaletteMode::Commands { self.commands() } else { vec![] };
        let shown = (0..items.len()).collect();
        self.palette = Some(Palette { mode, input, items, shown, index: 0, _sub: sub });
        self.overlay = Overlay::None;
        cx.notify();
    }

    fn filter_palette(&mut self, cx: &mut Context<Self>) {
        let Some(p) = &mut self.palette else { return };
        let q = p.input.read(cx).value().to_string();
        let mut scored: Vec<(i32, usize)> = p
            .items
            .iter()
            .enumerate()
            .filter_map(|(i, (label, hint, _))| model::fuzzy(&q, label).or_else(|| model::fuzzy(&q, hint).map(|s| s - 30)).map(|s| (s, i)))
            .collect();
        if !q.is_empty() {
            scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        }
        p.shown = scored.into_iter().map(|(_, i)| i).collect();
        p.index = 0;
    }

    fn accept_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(p) = self.palette.take() else { return };
        let value = p.input.read(cx).value().to_string();
        match p.mode {
            PaletteMode::Rename => {
                let v = value.trim();
                if !v.is_empty() {
                    self.send(json!({ "type": "project-rename", "name": v }));
                }
            }
            PaletteMode::Commit => {
                self.flush(cx);
                self.send(json!({ "type": "commit", "message": value.trim() }));
            }
            PaletteMode::Commands => {
                if let Some(&i) = p.shown.get(p.index) {
                    let cmd = p.items[i].2.clone();
                    let keeps_focus = matches!(cmd, Cmd::Focus(_) | Cmd::Template(_));
                    self.run(cmd, window, cx);
                    if keeps_focus || self.palette.is_some() {
                        cx.notify();
                        return;
                    }
                }
            }
        }
        // The palette's field is gone: the keyboard goes back to the prompt.
        self.prompt.update(cx, |p, cx| p.focus(window, cx));
        cx.notify();
    }

    fn run(&mut self, cmd: Cmd, window: &mut Window, cx: &mut Context<Self>) {
        match cmd {
            Cmd::Template(name) => {
                self.manual = Some(name);
                self.focus(Part::Prompt, window, cx);
            }
            Cmd::Quick(q) => self.quick(q, cx),
            Cmd::Learn => self.learn(cx),
            Cmd::StopAgent => self.stop_agent(cx),
            Cmd::NewConversation => {
                self.send(json!({ "type": "agent-reset" }));
            }
            Cmd::Commit => self.open_palette(PaletteMode::Commit, window, cx),
            Cmd::ProjectRename => self.open_palette(PaletteMode::Rename, window, cx),
            Cmd::ProjectNew => self.project_cmd(json!({ "type": "project-new" }), cx),
            Cmd::ProjectExample => self.project_cmd(json!({ "type": "project-example" }), cx),
            Cmd::ProjectOpen(id) => self.project_cmd(json!({ "type": "project-open", "id": id }), cx),
            Cmd::Checkout(id) => self.checkout(id, cx),
            Cmd::ToggleLeft => self.show_left = !self.show_left,
            Cmd::Zoom(by) => self.zoom(by, window, cx),
            Cmd::FoldAll(fold) => self.editor.update(cx, |e, cx| if fold { e.fold_all(cx) } else { e.unfold_all(cx) }),
            Cmd::ToggleRight => self.show_right = !self.show_right,
            Cmd::Focus(p) => self.focus(p, window, cx),
            Cmd::Projects => self.overlay = Overlay::Projects,
            Cmd::History => self.overlay = Overlay::History,
            Cmd::CheckNow => {
                self.sync = Sync::Dirty;
                self.sent = None;
                self.check(cx);
            }
        }
        cx.notify();
    }

    // ---------- rendering ----------

    fn status(&self) -> (String, u32) {
        match self.link {
            Link::Offline => {
                if self.spawned_server && let Some(status) = crate::server::exited() {
                    (format!("the server this app started stopped ({status}); see its output in the terminal"), 2)
                } else if self.spawned_server && self.version.is_empty() {
                    (format!("starting the server on :{}", self.port), 1)
                } else {
                    ("server is gone, retrying".into(), 2)
                }
            }
            Link::Starting => match &self.lean_error {
                Some(e) => (format!("Lean did not start: {}", first_line(e, 80)), 2),
                None => (self.lean_note.clone().unwrap_or_else(|| "Lean is starting".into()), 1),
            },
            Link::Ready => match self.sync {
                Sync::Stopped => ("Lean stopped".into(), 2),
                Sync::Checking => (
                    {
                        let errors = self.messages.iter().filter(|m| m.severity == "error").count();
                        let so_far = if self.early && errors > 0 { format!(" · {errors} error{} so far", if errors > 1 { "s" } else { "" }) } else { String::new() };
                        match self.progress {
                            Some(l) => format!("checking · line {}{so_far}", l + 1),
                            None => format!("checking{so_far}"),
                        }
                    },
                    1,
                ),
                Sync::Dirty | Sync::Clean => {
                    let errors = self.messages.iter().filter(|m| m.severity == "error").count();
                    let t = self.total_ms.unwrap_or(self.ms as f64);
                    let ms = if t < 1000.0 { format!("{t:.0} ms") } else { format!("{:.1} s", t / 1000.0) };
                    if errors > 0 {
                        (format!("{errors} error{} · {ms}", if errors > 1 { "s" } else { "" }), 2)
                    } else {
                        let open = self.diagrams.iter().flat_map(|d| d.states.iter()).filter(|s| matches!(s.as_str(), "hole" | "open" | "loose")).count();
                        if open > 0 {
                            (format!("checked in {ms} · {open} unproved or unbound"), 1)
                        } else {
                            (format!("checked in {ms}"), 0)
                        }
                    }
                }
            },
        }
    }

    fn picture(&mut self, i: usize, pal: &Pal) -> Option<(Arc<Image>, f32, f32)> {
        let d = self.diagrams.get(i)?;
        let svg = d.svg.clone()?;
        let k = (d.svg_key.clone().unwrap_or_default(), pal.dark, d.states.join(","));
        if let Some(p) = self.pictures.get(&k) {
            return p.clone();
        }
        let p = model::themed_svg(&svg, &d.states, pal);
        if self.pictures.len() > 200 {
            self.pictures.clear();
        }
        self.pictures.insert(k, p.clone());
        p
    }
}

// ---------- what a script (script.rs) reaches ----------

pub enum ScriptTarget {
    Line(Entity<InputState>),
    Area(Entity<TextareaState>),
    Code(Entity<EditorState>),
}

impl ScriptTarget {
    /// Text through the field's input handler, as the IME delivers typing.
    pub fn type_text(&self, text: &str, window: &mut Window, cx: &mut App) {
        use gpui_kit::EntityInputHandler as _;
        match self {
            ScriptTarget::Line(e) => e.update(cx, |s, cx| s.replace_text_in_range(None, text, window, cx)),
            ScriptTarget::Area(e) => e.update(cx, |s, cx| s.replace_text_in_range(None, text, window, cx)),
            ScriptTarget::Code(e) => e.update(cx, |s, cx| s.replace_text_in_range(None, text, window, cx)),
        }
    }
}

impl Catpad {
    pub fn script_focus(&mut self, part: Part, window: &mut Window, cx: &mut Context<Self>) {
        self.script_part = part;
        self.focus(part, window, cx);
    }

    /// The field a script types into: the palette's, else the focused part's.
    pub fn script_target(&self) -> Option<ScriptTarget> {
        if let Some(p) = &self.palette {
            return Some(ScriptTarget::Line(p.input.clone()));
        }
        match self.script_part {
            Part::Notes => Some(ScriptTarget::Area(self.notes.clone())),
            Part::Prompt => Some(ScriptTarget::Area(self.prompt.clone())),
            Part::Lean => Some(ScriptTarget::Code(self.editor.clone())),
            Part::Diagrams => None,
        }
    }

    pub fn script_lean_at(&mut self, line: u32, ch: u32, window: &mut Window, cx: &mut Context<Self>) {
        self.editor.update(cx, |e, cx| {
            e.unfold_at(Position::new(line, ch), cx);
            e.set_cursor_position(Position::new(line, ch), window, cx)
        });
        self.script_part = Part::Lean;
    }

    /// `fold all`, `fold none`, or `fold 12`: the region that starts on line 12 (1-based).
    pub fn script_fold(&mut self, arg: &str, cx: &mut Context<Self>) {
        self.editor.update(cx, |e, cx| match arg {
            "all" => e.fold_all(cx),
            "none" => e.unfold_all(cx),
            n => {
                let ok = n.parse::<usize>().is_ok_and(|n| e.set_folded(n.saturating_sub(1), true, cx));
                eprintln!("script: fold {n}: {}", if ok { "folded" } else { "nothing to fold there" });
            }
        });
        let c: Vec<String> = self.editor.read(cx).fold_candidates().iter().take(8).map(|f| format!("{}-{}", f.start_line + 1, f.end_line + 1)).collect();
        eprintln!("script: fold candidates {} {c:?}", self.editor.read(cx).fold_candidates().len());
    }

    pub fn script_lean_end(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let n = self.code(cx).len();
        self.editor.update(cx, |e, cx| {
            e.set_selected_range(n..n, cx);
            e.focus(window, cx);
        });
        self.script_part = Part::Lean;
    }

    pub fn script_idle(&self) -> bool {
        !self.busy && !self.pending
    }

    pub fn script_clean(&self, _: &App) -> bool {
        self.sync == Sync::Clean
    }

    pub fn script_dump(&self, cx: &App) -> String {
        let (status, _) = self.status();
        let diagrams: Vec<String> = self
            .diagrams
            .iter()
            .map(|d| format!("{:?} [{}] {}", d.title, d.state(), if d.svg.is_some() { if d.stale() { "stale picture" } else { "picture" } } else { "no picture" }))
            .collect();
        let picks: Vec<String> = self.route.picks.iter().take(3).map(|p| format!("{} {:.2}", p.name, p.p)).collect();
        let n = &self.notes_route;
        let notes_picks: Vec<String> = n.picks.iter().take(4).map(|p| format!("{} {:.2}", p.name, p.p)).collect();
        eprintln!("dump: notes route: sent={} seen={} ready={:?} best={:?} picks={notes_picks:?} ms={:?} about={:?}", n.sent, n.seen, n.ready, n.best, n.ms, self.route_text(Asker::Notes, cx));
        format!(
            "dump: link={:?} sync={:?} status={status:?} seq={} project={:?}\n  messages={} (errors {}) diagrams={diagrams:?}\n  log entries={} busy={} pending={} agent={:?}\n  templates={} route: sent={} seen={} ready={:?} best={:?} picks={picks:?} ms={:?} manual={:?} selected={:?}\n  prompt={:?} goals={:?}",
            self.link,
            self.sync,
            self.seq,
            self.project.as_ref().map(|p| &p.name),
            self.messages.len(),
            self.messages.iter().filter(|m| m.severity == "error").count(),
            self.log.len(),
            self.busy,
            self.pending,
            self.agent.as_ref().map(|a| &a.label),
            self.templates.len(),
            self.route.sent,
            self.route.seen,
            self.route.ready,
            self.route.best,
            self.route.ms,
            self.manual,
            self.selected_template(),
            self.prompt.read(cx).value().to_string(),
            self.goals,
        )
    }
}

fn first_line(s: &str, n: usize) -> String {
    let l = s.lines().next().unwrap_or("");
    if l.chars().count() > n { format!("{}…", l.chars().take(n).collect::<String>()) } else { l.to_owned() }
}

/// The system's appearance, or CATPAD_THEME=light|dark.
fn sync_theme(window: &mut Window, cx: &mut App) {
    match std::env::var("CATPAD_THEME").as_deref() {
        Ok("light") => Theme::change(gpui_kit::component::theme::ThemeMode::Light, Some(window), cx),
        Ok("dark") => Theme::change(gpui_kit::component::theme::ThemeMode::Dark, Some(window), cx),
        _ => Theme::sync_system_appearance(Some(window), cx),
    }
    apply_theme(window, cx);
}

fn apply_theme(_: &mut Window, cx: &mut App) {
    let pal = if Theme::global(cx).is_dark() { Pal::DARK } else { Pal::LIGHT };
    let t = Theme::global_mut(cx);
    t.background = pal.c(pal.panel);
    t.foreground = pal.c(pal.ink);
    t.border = pal.c(pal.line);
    t.input = pal.c(pal.line);
    t.muted_foreground = pal.c(pal.dim);
    t.caret = pal.c(pal.cur);
    t.selection = pal.a(pal.cur, 0x40);
    t.ring = pal.c(pal.cur);
    t.mono_font_size = fs(13.5);
    t.font_size = fs(15.);
}

// The size of the text: every size in the window goes through `fs`. They are the page's sizes
// and one bigger, times the zoom (⌘+ ⌘− ⌘0), which is kept between runs.

const ZOOM_MIN: i32 = -4;
const ZOOM_MAX: i32 = 12;

thread_local! {
    static ZOOM_STEP: std::cell::Cell<i32> = const { std::cell::Cell::new(0) };
}

fn zoom_step() -> i32 {
    ZOOM_STEP.with(|z| z.get())
}

fn set_zoom_step(step: i32) {
    ZOOM_STEP.with(|z| z.set(step.clamp(ZOOM_MIN, ZOOM_MAX)));
}

/// A text size, from the page's.
fn fs(size: f32) -> Pixels {
    px(((size + 1.) * 1.1f32.powi(zoom_step()) * 2.).round() / 2.)
}

/// Where the zoom is kept: in catpad's data directory, as the server has it (paths.ts).
fn zoom_file() -> Option<std::path::PathBuf> {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(std::path::PathBuf::from);
    let dir = var("CATPAD_DATA").or_else(|| {
        let home = var("HOME")?;
        Some(if cfg!(target_os = "macos") { home.join("Library/Application Support/catpad") } else { var("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local/share")).join("catpad") })
    })?;
    Some(dir.join("zoom"))
}

/// The zoom of the last run. Before the window is opened.
pub fn load_zoom() {
    if let Some(step) = zoom_file().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| s.trim().parse().ok()) {
        set_zoom_step(step);
    }
}

// Small pieces of the frame.

fn button(id: impl Into<ElementId>, label: impl Into<SharedString>, pal: &Pal, enabled: bool) -> Stateful<Div> {
    let pal = *pal;
    div()
        .id(id)
        .px(px(9.))
        .py(px(2.))
        .rounded(px(6.))
        .border_1()
        .border_color(pal.c(pal.line))
        .text_color(pal.c(pal.dim))
        .text_size(fs(12.5))
        .when(enabled, |d| d.cursor_pointer().hover(move |s| s.text_color(pal.c(pal.ink)).border_color(pal.c(pal.dim))))
        .when(!enabled, |d| d.opacity(0.45))
        .child(label.into())
}

fn pill(text: impl Into<SharedString>, color: Hsla, pal: &Pal) -> Div {
    let _ = pal;
    div().px(px(9.)).py(px(1.)).rounded_full().border_1().border_color(color).text_color(color).text_size(fs(12.)).whitespace_nowrap().child(text.into())
}

fn pane_head(label: &'static str, note: impl Into<SharedString>, pal: &Pal) -> Div {
    div()
        .flex()
        .items_center()
        .gap_2()
        .px(px(12.))
        .py(px(6.))
        .border_b_1()
        .border_color(pal.c(pal.line))
        .child(div().text_size(fs(11.)).font_weight(FontWeight::BOLD).text_color(pal.c(pal.dim)).child(label))
        .child(div().text_size(fs(12.)).text_color(pal.c(pal.dim)).overflow_hidden().whitespace_nowrap().text_ellipsis().child(note.into()))
}

/// Markdown-ish text: paragraphs, headings, items and fenced code, with code spans and bold.
fn rich(raw: &str, pal: &Pal, mono: &SharedString) -> Div {
    let mut col = div().flex().flex_col().gap(px(6.));
    for b in model::blocks(raw) {
        col = col.child(match b {
            Block::Code(c) => div()
                .px(px(8.))
                .py(px(6.))
                .rounded(px(6.))
                .bg(pal.a(pal.dim, 0x1c))
                .font_family(mono.clone())
                .text_size(fs(12.))
                .child(c),
            Block::Heading(h) => div().font_weight(FontWeight::BOLD).child(inline_text(&h, pal, mono)),
            Block::Item(t) => div().flex().gap(px(6.)).child(div().text_color(pal.c(pal.dim)).child("•")).child(div().flex_1().min_w_0().child(inline_text(&t, pal, mono))),
            // A paragraph that is one displayed formula stands on its own line, centred.
            Block::Para(p) if crate::math::find(p.trim()).first().is_some_and(|m| m.display && m.range == (0..p.trim().len())) => {
                div().flex().justify_center().py(px(2.)).child(inline_text(p.trim(), pal, mono))
            }
            Block::Para(p) => div().child(inline_text(&p, pal, mono)),
        });
    }
    col
}

fn inline_text(s: &str, pal: &Pal, _mono: &SharedString) -> StyledText {
    let (text, spans) = model::inline(s);
    let hl: Vec<(std::ops::Range<usize>, HighlightStyle)> = spans
        .into_iter()
        .map(|(r, k)| {
            let style = match k {
                Span::Code => HighlightStyle {
                    color: Some(pal.c(pal.kw)),
                    background_color: Some(pal.a(pal.dim, 0x22)),
                    ..Default::default()
                },
                Span::Bold => HighlightStyle { font_weight: Some(FontWeight::BOLD), ..Default::default() },
                Span::Italic => HighlightStyle { font_style: Some(FontStyle::Italic), ..Default::default() },
                Span::BoldItalic => HighlightStyle { font_weight: Some(FontWeight::BOLD), font_style: Some(FontStyle::Italic), ..Default::default() },
            };
            (r, style)
        })
        .collect();
    StyledText::new(text).with_highlights(hl)
}

impl Render for Catpad {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.timing {
            if let (Some(s), Some(r)) = (self.t_sent, self.t_reply.take()) {
                eprintln!(
                    "timing: check sent → lean reply {} ms, reply → frame {} ms (server's check: {} ms, total {:?} ms){}",
                    (r - s).as_millis(),
                    r.elapsed().as_millis(),
                    self.ms,
                    self.total_ms,
                    self.t_key.take().map(|k| format!("; last keystroke → final diagnostics on screen {} ms", k.elapsed().as_millis())).unwrap_or_default()
                );
            }
        }
        let pal = self.pal(cx);
        let mono: SharedString = cx.theme().mono_font_family.clone();
        // The math in the comments, again whenever the buffer is not the one it was found in:
        // an edit, the agent's change, a project opened (which sends no change event).
        let code = self.editor.read(cx).value();
        if self.comment_math.src.as_str() != code.as_ref() as &str {
            let code = code.to_string();
            self.comment_math = Rc::new(crate::math::InComments::of(&code, &crate::lean_hl::comments(&code)));
        }

        div()
            .id("catpad")
            .key_context("Catpad")
            .size_full()
            .relative()
            .flex()
            .flex_col()
            .bg(pal.c(pal.bg))
            .text_color(pal.c(pal.ink))
            .text_size(fs(14.))
            .on_action(cx.listener(|this, _: &OpenPalette, window, cx| {
                if this.palette.is_some() {
                    this.palette = None;
                    cx.notify();
                } else {
                    this.open_palette(PaletteMode::Commands, window, cx)
                }
            }))
            .on_action(cx.listener(|this, _: &FocusNotes, w, cx| this.focus(Part::Notes, w, cx)))
            .on_action(cx.listener(|this, _: &ZoomIn, w, cx| this.zoom(1, w, cx)))
            .on_action(cx.listener(|this, _: &ZoomOut, w, cx| this.zoom(-1, w, cx)))
            .on_action(cx.listener(|this, _: &ZoomReset, w, cx| this.zoom(0, w, cx)))
            .on_action(cx.listener(|this, _: &FocusPrompt, w, cx| this.focus(Part::Prompt, w, cx)))
            .on_action(cx.listener(|this, _: &FocusLean, w, cx| this.focus(Part::Lean, w, cx)))
            .on_action(cx.listener(|this, _: &FocusDiagrams, w, cx| this.focus(Part::Diagrams, w, cx)))
            .on_action(cx.listener(|this, _: &ToggleLeft, _, cx| {
                this.show_left = !this.show_left;
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleRight, _, cx| {
                this.show_right = !this.show_right;
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &StopAgent, _, cx| this.stop_agent(cx)))
            .on_action(cx.listener(|this, _: &NextTemplate, _, cx| this.cycle_template(1, cx)))
            .on_action(cx.listener(|this, _: &PrevTemplate, _, cx| this.cycle_template(-1, cx)))
            .on_action(cx.listener(|this, _: &PaletteUp, _, cx| {
                if let Some(p) = &mut this.palette {
                    p.index = p.index.saturating_sub(1);
                    cx.notify();
                }
            }))
            .on_action(cx.listener(|this, _: &PaletteDown, _, cx| {
                if let Some(p) = &mut this.palette {
                    if p.index + 1 < p.shown.len() {
                        p.index += 1;
                    }
                    cx.notify();
                }
            }))
            .on_action(cx.listener(|this, _: &PaletteClose, w, cx| {
                this.palette = None;
                this.focus(Part::Prompt, w, cx);
            }))
            .on_action(cx.listener(|this, _: &CloseOverlays, _, cx| {
                if this.palette.is_some() || this.overlay != Overlay::None {
                    this.palette = None;
                    this.overlay = Overlay::None;
                } else {
                    this.stop_agent(cx);
                }
                cx.notify();
            }))
            .on_action(cx.listener(|_, _: &Quit, _, cx| cx.quit()))
            .child(self.render_header(&pal, cx))
            .child(
                div().flex_1().min_h_0().child(
                    h_resizable("columns")
                        .child(resizable_panel().size(px(400.)).visible(self.show_left).child(self.render_left(&pal, &mono, window, cx)))
                        .child(resizable_panel().size(px(620.)).child(self.render_middle(&pal, &mono, cx)))
                        .child(resizable_panel().size(px(480.)).visible(self.show_right).child(self.render_right(&pal, cx))),
                ),
            )
            .when(self.overlay != Overlay::None, |d| d.child(self.render_overlay(&pal, cx)))
            .when(self.palette.is_some(), |d| d.child(self.render_palette(&pal, cx)))
            .when_some(self.toast.clone(), |d, (t, _)| {
                d.child(
                    div()
                        .absolute()
                        .bottom(px(16.))
                        .left_0()
                        .right_0()
                        .flex()
                        .justify_center()
                        .child(div().px_3().py_2().rounded(px(8.)).bg(pal.c(pal.panel)).border_1().border_color(pal.c(pal.line)).shadow_md().text_size(fs(13.)).child(t)),
                )
            })
    }
}

impl Catpad {
    fn render_header(&self, pal: &Pal, cx: &mut Context<Self>) -> impl IntoElement {
        let (status, level) = self.status();
        let color = match level {
            0 => pal.c(pal.good),
            1 => pal.c(pal.warn),
            _ => pal.c(pal.bad),
        };
        let backend = match (&self.agent, self.net.is_connected()) {
            (_, false) => "disconnected".to_owned(),
            (None, _) => "connecting".to_owned(),
            (Some(a), _) if a.backend == "none" => "no agent".to_owned(),
            (Some(a), _) => a.label.clone(),
        };
        let link = if self.net.is_connected() { ("connected", pal.c(pal.good)) } else { ("offline", pal.c(pal.bad)) };
        div()
            .flex()
            .items_center()
            .gap(px(10.))
            .px(px(14.))
            .h(px(40.))
            .flex_none()
            .border_b_1()
            .border_color(pal.c(pal.line))
            .child(
                button("collapse", if self.show_left { "◂ Notes" } else { "▸ Notes" }, pal, true).on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.show_left = !this.show_left;
                    cx.notify();
                })),
            )
            .child(div().font_weight(FontWeight::BOLD).text_size(fs(15.)).child("catpad"))
            .child(div().text_color(pal.c(pal.dim)).text_size(fs(12.)).child(if self.version.is_empty() { String::new() } else { format!("v{}", self.version) }))
            .child(
                button("project-btn", format!("{} ▾", self.project.as_ref().map(|p| p.name.as_str()).unwrap_or("Project")), pal, true).on_click(cx.listener(
                    |this, _: &ClickEvent, _, cx| {
                        this.overlay = if this.overlay == Overlay::Projects { Overlay::None } else { Overlay::Projects };
                        cx.notify();
                    },
                )),
            )
            .child(div().flex_1())
            .when(!self.setup_missing.is_empty(), |d| d.child(pill(format!("missing: {}", self.setup_missing.join(", ")), pal.c(pal.warn), pal)))
            .when(self.busy || self.pending, |d| d.child(pill("agent working", pal.c(pal.cur), pal)))
            .child(div().text_size(fs(12.)).text_color(pal.c(pal.dim)).child(format!("agent: {backend}")))
            .child(
                button("history-btn", format!("History{}", self.branch.as_ref().map(|b| format!(" · {b}")).unwrap_or_default()), pal, true).on_click(cx.listener(
                    |this, _: &ClickEvent, _, cx| {
                        this.overlay = if this.overlay == Overlay::History { Overlay::None } else { Overlay::History };
                        cx.notify();
                    },
                )),
            )
            .child(button("palette-btn", "⌘K", pal, true).on_click(cx.listener(|this, _: &ClickEvent, window, cx| this.open_palette(PaletteMode::Commands, window, cx))))
            .child(pill(status, color, pal))
            .child(div().flex().items_center().gap(px(5.)).text_size(fs(11.)).text_color(pal.c(pal.dim)).child(div().size(px(7.)).rounded_full().bg(link.1)).child(link.0))
    }

    fn render_left(&mut self, pal: &Pal, mono: &SharedString, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let can = self.can_ask();
        // The button the router finds fits the paragraph being typed in the notes.
        let fits = self.notes_route.best.clone().filter(|_| self.notes_route.ready == Some(true));
        let lit = |b: Stateful<Div>, name: &str| {
            let on = fits.as_deref() == Some(name);
            b.when(on, |d| d.border_color(pal.c(pal.accent)).text_color(pal.c(pal.accent)).bg(pal.a(pal.accent, 0x1c)))
        };
        let fits_note = match (&fits, self.notes_route.ms) {
            (Some(_), Some(ms)) => format!("fits · {:.0}% · {ms:.0} ms", self.notes_route.confidence * 100.0),
            _ => String::new(),
        };
        let notes = div()
            .size_full()
            .flex()
            .flex_col()
            .bg(pal.c(pal.panel))
            .child(pane_head("NOTES", "any notation, the agent reads it", pal))
            .child(div().flex_1().min_h_0().p(px(4.)).child(Textarea::new(&self.notes).appearance(false).h_full().font_family(mono.clone()).text_size(fs(13.5))))
            .child({
                let mut row = div().flex().gap(px(6.)).px(px(12.)).py(px(7.)).border_t_1().border_color(pal.c(pal.line));
                for (name, label, _) in QUICK {
                    row = row.child(lit(button(name, label, pal, can), name).on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.quick(name, cx))));
                }
                row.child(lit(button("learn", "Learn", pal, can), "learn").on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.learn(cx))))
                    .child(div().flex_1().min_w_0().text_size(fs(11.)).text_color(pal.c(pal.dim)).overflow_hidden().whitespace_nowrap().text_ellipsis().child(fits_note))
            });

        let agent = div()
            .size_full()
            .flex()
            .flex_col()
            .bg(pal.c(pal.panel))
            .child(
                pane_head(
                    "AGENT",
                    self.agent.as_ref().map(|a| format!("{}{}", a.label, a.model.as_ref().map(|m| format!(" · {m}")).unwrap_or_default())).unwrap_or_default(),
                    pal,
                )
                .child(div().flex_1())
                .child(button("new-chat", "New conversation", pal, self.live()).on_click(cx.listener(|this, _: &ClickEvent, _, _| {
                    this.send(json!({ "type": "agent-reset" }));
                }))),
            )
            .child(self.render_log(pal, mono, cx))
            .when(self.busy || self.pending, |d| {
                d.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .px(px(12.))
                        .py(px(4.))
                        .text_size(fs(12.))
                        .text_color(pal.c(pal.cur))
                        // Blinks once a second, as the page's does (style.css, `blink`).
                        .child(div().size(px(7.)).rounded_full().bg(pal.c(pal.cur)).with_animation("working-dot", Animation::new(Duration::from_secs(1)).repeat(), |d, t| {
                            d.opacity(0.575 + 0.425 * (t * std::f32::consts::TAU).cos())
                        }))
                        .child("Agent is working · Esc stops it"),
                )
            })
            .child(self.render_composer(pal, mono, cx));

        v_resizable("left").child(resizable_panel().size(px(260.)).child(notes)).child(resizable_panel().child(agent))
    }

    fn render_log(&self, pal: &Pal, mono: &SharedString, _: &mut Context<Self>) -> impl IntoElement {
        let mut col = div().flex().flex_col().gap(px(10.)).px(px(12.)).py(px(10.));
        if self.log.is_empty() {
            let hint = match &self.agent {
                Some(a) if a.backend == "none" => a.hint.clone().unwrap_or_else(|| "No agent is connected.".into()),
                _ => "Nothing said yet. Paste something in the notes and press Formalize, Explore or Draw, or type below: the template lights up as you type.".into(),
            };
            col = col.child(div().text_color(pal.c(pal.dim)).text_size(fs(13.)).child(hint));
        }
        for (i, e) in self.log.iter().enumerate() {
            col = col.child(match e {
                Entry::User { text, sel } => div()
                    .id(("u", i))
                    .px(px(10.))
                    .py(px(7.))
                    .rounded(px(8.))
                    .bg(pal.a(pal.cur, 0x14))
                    .text_size(fs(13.5))
                    .child(text.clone())
                    .when_some(sel.clone(), |d, s| d.child(div().mt_1().text_size(fs(11.5)).text_color(pal.c(pal.dim)).child(first_line(&s, 90)))),
                Entry::Assistant { raw, live } => div()
                    .id(("a", i))
                    .text_size(fs(13.5))
                    .when(*live, |d| d.border_l_2().border_color(pal.c(pal.cur)).pl(px(8.)))
                    .child(rich(raw, pal, mono)),
                Entry::Tool { name, summary, result, state, .. } => {
                    let (dot, c) = match state {
                        ToolState::Pending => ("◌", pal.c(pal.cur)),
                        ToolState::Ok => ("●", pal.c(pal.good)),
                        ToolState::Failed => ("●", pal.c(pal.bad)),
                        ToolState::Stopped => ("○", pal.c(pal.dim)),
                    };
                    div()
                        .id(("t", i))
                        .flex()
                        .gap(px(6.))
                        .text_size(fs(12.))
                        .font_family(mono.clone())
                        .text_color(pal.c(pal.dim))
                        .child(div().text_color(c).child(dot))
                        .child(div().text_color(pal.c(pal.ink)).child(name.clone()))
                        .child(div().flex_1().min_w_0().overflow_hidden().child(if result.is_empty() { first_line(summary, 120) } else { format!("{} → {}", first_line(summary, 70), first_line(result, 70)) }))
                }
                Entry::Error(t) => div().id(("e", i)).text_size(fs(13.)).text_color(pal.c(pal.bad)).child(t.clone()),
            });
        }
        div().id("log").flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.log_scroll).child(col)
    }

    fn render_composer(&self, pal: &Pal, mono: &SharedString, cx: &mut Context<Self>) -> impl IntoElement {
        let _ = mono;
        let selected = self.selected_template();
        let have_picks = self.route.ready == Some(true) && !self.route.picks.is_empty();
        let mut chips = div().flex().flex_wrap().gap(px(5.));
        for t in &self.templates {
            let p = self.route.picks.iter().find(|x| x.name == t.name).map(|x| x.p).unwrap_or(0.0);
            let on = selected.as_deref() == Some(t.name.as_str());
            let manual = self.manual.as_deref() == Some(t.name.as_str());
            let name = t.name.clone();
            let accent = pal.c(pal.accent);
            let chip = div()
                .id(SharedString::from(format!("chip-{}", t.name)))
                .relative()
                .overflow_hidden()
                .px(px(8.))
                .py(px(2.))
                .rounded(px(999.))
                .border_1()
                .text_size(fs(12.))
                .cursor_pointer()
                .border_color(if on { accent } else { pal.c(pal.line) })
                .text_color(if on { accent } else { pal.c(pal.dim) })
                .when(on, |d| d.bg(pal.a(pal.accent, if manual { 0x30 } else { 0x1c })))
                .when(have_picks && !on, |d| d.opacity(0.55 + 0.45 * p as f32))
                .child(
                    div()
                        .flex()
                        .gap(px(4.))
                        .items_center()
                        .child(t.label.clone())
                        .when(!t.key.is_empty(), |d| d.child(div().text_size(fs(10.)).opacity(0.6).child(t.key.clone())))
                        .when(manual, |d| d.child(div().text_size(fs(10.)).child("✓"))),
                )
                .when(have_picks, |d| {
                    d.child(div().absolute().bottom_0().left_0().h(px(2.)).w(relative(p as f32)).bg(accent))
                })
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.manual = if this.manual.as_deref() == Some(name.as_str()) { None } else { Some(name.clone()) };
                    this.focus(Part::Prompt, window, cx);
                }))
                .tooltip({
                    let hint: SharedString = if t.hint.is_empty() { t.label.clone().into() } else { t.hint.clone().into() };
                    move |w, cx| gpui_kit::component::tooltip::Tooltip::new(hint.clone()).build(w, cx)
                });
            chips = chips.child(chip);
        }
        let route_note = match (self.route.ready, &self.route.why) {
            _ if self.templates.is_empty() => "plain prompt (the server sends no templates)".to_owned(),
            (Some(false), Some(why)) => format!("router off: {}", first_line(why, 60)),
            (Some(false), None) => "router off".into(),
            _ => match (self.route.ms, &self.manual) {
                (_, Some(_)) => "picked by hand · Tab cycles".into(),
                (Some(ms), _) if have_picks => format!(
                    "{} · {:.0}% · {ms:.0} ms{}",
                    selected.clone().unwrap_or_else(|| "no template".into()),
                    self.route.confidence * 100.0,
                    self.route.tier.as_ref().map(|t| format!(" · {t}")).unwrap_or_default()
                ),
                _ => "type, and a template lights up · Tab picks one".into(),
            },
        };
        let can = self.can_ask();
        div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .px(px(12.))
            .py(px(8.))
            .border_t_1()
            .border_color(pal.c(pal.line))
            .when(!self.templates.is_empty(), |d| d.child(chips))
            .child(
                div()
                    .key_context("PromptBox")
                    .rounded(px(8.))
                    .border_1()
                    .border_color(pal.c(pal.line))
                    .bg(pal.c(pal.bg))
                    .child(Textarea::new(&self.prompt).appearance(false).text_size(fs(13.5))),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(div().flex_1().text_size(fs(11.)).text_color(pal.c(pal.dim)).overflow_hidden().whitespace_nowrap().text_ellipsis().child(route_note))
                    .when(self.busy || self.pending, |d| {
                        d.child(button("stop", "Stop", pal, true).on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.stop_agent(cx))))
                    })
                    .child(
                        button("send", if selected.is_some() { "Send ↵" } else { "Send" }, pal, can)
                            .border_color(if can { pal.c(pal.accent) } else { pal.c(pal.line) })
                            .text_color(if can { pal.c(pal.accent) } else { pal.c(pal.dim) })
                            .on_click(cx.listener(|this, _: &ClickEvent, window, cx| this.submit(false, window, cx))),
                    ),
            )
    }

    fn render_middle(&self, pal: &Pal, mono: &SharedString, cx: &mut Context<Self>) -> impl IntoElement {
        let errors = self.messages.iter().filter(|m| m.severity == "error").count();
        let warnings = self.messages.iter().filter(|m| m.severity == "warning").count();
        let mut list = div().flex().flex_col();
        for (i, m) in self.messages.iter().enumerate() {
            let c = match m.severity.as_str() {
                "error" => pal.c(pal.bad),
                "warning" => pal.c(pal.warn),
                _ => pal.c(pal.dim),
            };
            let (line, ch) = (m.line, m.ch.unwrap_or(0));
            list = list.child(
                div()
                    .id(("msg", i))
                    .flex()
                    .gap(px(10.))
                    .px(px(12.))
                    .py(px(4.))
                    .border_b_1()
                    .border_color(pal.a(pal.line, 0x80))
                    .cursor_pointer()
                    .hover(|s| s.bg(pal.a(pal.cur, 0x10)))
                    .child(div().w(px(58.)).flex_none().text_color(c).text_size(fs(12.)).child(line.map(|l| format!("line {}", l + 1)).unwrap_or_default()))
                    .child(div().flex_1().min_w_0().font_family(mono.clone()).text_size(fs(12.)).text_color(if m.severity == "information" { pal.c(pal.dim) } else { pal.c(pal.ink) }).child(m.text.trim().to_owned()))
                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                        if let Some(l) = line {
                            this.goto_line(l, ch, window, cx);
                        }
                    })),
            );
        }
        let flash = self.flash.map(|(a, b, _)| format!("the agent changed lines {}–{}", a + 1, b + 1));
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(pal.c(pal.panel))
            .border_l_1()
            .border_r_1()
            .border_color(pal.c(pal.line))
            .child(
                pane_head("LEAN", "checked as you type", pal)
                    .child(div().flex_1())
                    .when_some(flash, |d, f| d.child(div().text_size(fs(11.)).text_color(pal.c(pal.cur)).child(f)))
                    .when(errors > 0, |d| d.child(pill(format!("{errors} error{}", if errors > 1 { "s" } else { "" }), pal.c(pal.bad), pal)))
                    .when(warnings > 0, |d| d.child(pill(format!("{warnings} warning{}", if warnings > 1 { "s" } else { "" }), pal.c(pal.warn), pal))),
            )
            .child(div().flex_1().min_h_0().relative().child(Editor::new(&self.editor).appearance(false).h_full()).child(self.comment_math_layer(pal, mono, cx)))
            .when(!self.goals.is_empty(), |d| {
                let mut g = div()
                    .id("goal")
                    .max_h(px(180.))
                    .overflow_y_scroll()
                    .px(px(12.))
                    .py(px(6.))
                    .border_t_1()
                    .border_color(pal.c(pal.line))
                    .bg(pal.a(pal.cur, 0x0c))
                    .child(div().text_size(fs(11.)).text_color(pal.c(pal.dim)).child(if self.goals.len() > 1 { format!("{} goals at the cursor", self.goals.len()) } else { "Goal at the cursor".into() }));
                for goal in &self.goals {
                    g = g.child(div().font_family(mono.clone()).text_size(fs(12.)).child(goal.clone()));
                }
                d.child(g)
            })
            .when(!self.messages.is_empty(), |d| d.child(div().id("messages").max_h(px(200.)).overflow_y_scroll().border_t_1().border_color(pal.c(pal.line)).child(list)))
    }

    /// The math in the Lean comments, typeset over its source, as the page does it. Each row the
    /// editor shows with a formula on it is drawn again from its first formula on: the formulas
    /// typeset, the comment's text between and after them in the editor's own font, on the
    /// panel's colour over the source. So the text closes up behind a formula, and the row ends
    /// short, as text that wraps does. The editor wraps the source and this keeps its rows. A
    /// line the selection touches shows its source, to be edited. The layer takes no clicks: a
    /// click on a formula puts the caret in its source.
    fn comment_math_layer(&self, pal: &Pal, mono: &SharedString, cx: &App) -> impl IntoElement {
        let editor = self.editor.clone();
        let math = self.comment_math.clone();
        let bg = pal.c(pal.panel);
        let color = pal.c(crate::lean_hl::comment_color(pal));
        let ink = pal.c(pal.ink);
        let code_bg = pal.a(pal.dim, 0x30);
        let code_size = cx.theme().mono_font_size;
        let mono = mono.clone();
        let family: SharedString = if cfg!(target_os = "macos") { "STIX Two Text".into() } else { mono.clone() };
        canvas(
            move |_, window, cx| {
                if math.items.is_empty() {
                    return None;
                }
                let st = editor.read(cx);
                let (Some(tb), Some(gutter)) = (st.text_bounds(), st.text_origin_offset()) else { return None };
                if st.value().as_ref() as &str != math.src.as_str() {
                    return None;
                }
                let clip = Bounds::from_corners(point(tb.origin.x + gutter, tb.origin.y), tb.bottom_right());
                let sel = st.selected_range();
                let selected = math.line_of(sel.start)..=math.line_of(sel.end);
                let dm = st.display_map();
                let src = math.src.as_str();
                let run = |len: usize, family: &SharedString, weight: FontWeight, style: FontStyle| TextRun {
                    len,
                    font: Font { weight, style, ..font(family.clone()) },
                    color,
                    background_color: None,
                    underline: None,
                    strikethrough: None,
                };
                let code_run = |len: usize| TextRun {
                    len,
                    font: font(mono.clone()),
                    color: ink,
                    background_color: Some(code_bg),
                    underline: None,
                    strikethrough: None,
                };
                let at = |offset: usize| st.range_to_bounds(&(offset..offset));
                let mut out = Vec::new();
                for (line, items) in math.lines() {
                    if selected.contains(&line) {
                        continue;
                    }
                    let Some(rows) = dm.buffer_line_to_display_row_range(line) else { continue };
                    let (line_start, line_end) = (math.starts[line], math.line_end(line));
                    let mut row_starts: Vec<usize> = rows.clone().map(|r| dm.display_row_column_to_offset(r, 0).clamp(line_start, line_end)).collect();
                    row_starts[0] = line_start;
                    // A formula whose source runs over a wrap is drawn where it starts if it fits
                    // there, and otherwise at the start of the next row, as a word that does not fit.
                    let math_size = code_size * 1.15;
                    let mut moved: Vec<usize> = Vec::new();
                    for (k, &rs) in row_starts.iter().enumerate() {
                        let re = row_starts.get(k + 1).copied().unwrap_or(line_end);
                        for i in items.clone() {
                            let it = &math.items[i];
                            if it.range.start >= rs && it.range.start < re && it.range.end > re {
                                let t: SharedString = it.ts.text.clone().into();
                                let w = if it.code {
                                    window.text_system().shape_line(t.clone(), code_size, &[code_run(t.len())], None).width
                                } else {
                                    window.text_system().shape_line(t.clone(), math_size, &[run(t.len(), &family, FontWeight::NORMAL, FontStyle::Italic)], None).width
                                };
                                if at(it.range.start).is_some_and(|b| b.origin.x + w > clip.right()) {
                                    moved.push(i);
                                }
                            }
                        }
                    }
                    for (k, &rs) in row_starts.iter().enumerate() {
                        let re = row_starts.get(k + 1).copied().unwrap_or(line_end);
                        let here: Vec<(usize, &crate::math::Placed)> = items.clone().map(|i| (i, &math.items[i])).filter(|(_, it)| it.range.start < re && it.range.end > rs).collect();
                        let Some((_, first)) = here.first() else { continue };
                        let from = first.range.start.max(rs);
                        let upto = re.min(here.last().map(|(_, it)| it.comment_end).unwrap_or(re));
                        // The row's top and the x where `from` is. A row that starts inside a
                        // formula begins at a wrap, which counts as the next row's start: check.
                        let Some(b0) = at(from) else { continue };
                        if from == rs && k > 0 {
                            let next = src[rs..].chars().next().map_or(rs, |c| rs + c.len_utf8());
                            if at(next).is_none_or(|b| (b.origin.y - b0.origin.y).abs() > px(1.)) {
                                continue;
                            }
                        }
                        let right = if upto < re { at(upto).map_or(clip.right(), |b| b.origin.x) } else { clip.right() };
                        // The row again: formulas typeset, the text between them as it was.
                        let mut text = String::new();
                        let mut runs = Vec::new();
                        let plain = |text: &mut String, runs: &mut Vec<TextRun>, t: &str| {
                            if !t.is_empty() {
                                text.push_str(t);
                                runs.push(run(t.len(), &mono, FontWeight::NORMAL, FontStyle::Italic));
                            }
                        };
                        let mut cursor = from;
                        for &(i, it) in &here {
                            let starts_here = it.range.start >= rs;
                            let moved_here = moved.contains(&i);
                            // Drawn on this row: one that starts here and was not moved on, or one
                            // moved here from the row before.
                            let prev = row_starts[k.saturating_sub(1)];
                            if starts_here && !moved_here || !starts_here && moved_here && it.range.start >= prev {
                                if starts_here {
                                    plain(&mut text, &mut runs, &src[cursor.min(it.range.start)..it.range.start]);
                                }
                                let mut done = 0;
                                if it.code {
                                    runs.push(code_run(it.ts.text.len()));
                                    done = it.ts.text.len();
                                }
                                for (r, sty) in &it.ts.styles {
                                    if r.start > done {
                                        runs.push(run(r.start - done, &family, FontWeight::NORMAL, FontStyle::Normal));
                                    }
                                    let (w, s) = match sty {
                                        crate::math::Style::Italic => (FontWeight::NORMAL, FontStyle::Italic),
                                        crate::math::Style::Bold => (FontWeight::BOLD, FontStyle::Normal),
                                        crate::math::Style::BoldItalic => (FontWeight::BOLD, FontStyle::Italic),
                                    };
                                    runs.push(run(r.end - r.start, &family, w, s));
                                    done = r.end;
                                }
                                if it.ts.text.len() > done {
                                    runs.push(run(it.ts.text.len() - done, &family, FontWeight::NORMAL, FontStyle::Normal));
                                }
                                text.push_str(&it.ts.text);
                            } else if starts_here {
                                plain(&mut text, &mut runs, &src[cursor.min(it.range.start)..it.range.start]);
                            }
                            cursor = it.range.end;
                        }
                        if cursor < upto {
                            plain(&mut text, &mut runs, &src[cursor..upto]);
                        }
                        // The math's font is set a little larger (math_size): STIX is small beside the code.
                        let mut sized = Vec::new();
                        let mut i = 0;
                        for r in &runs {
                            sized.push((i..i + r.len, r.font.family == family && family != mono));
                            i += r.len;
                        }
                        let shaped = if sized.iter().any(|(_, m)| *m) {
                            // One line, two sizes: shape each piece and paint them side by side.
                            let mut pieces = Vec::new();
                            let mut x = px(0.);
                            for ((range, is_math), r) in sized.into_iter().zip(runs.iter()) {
                                let size = if is_math { math_size } else { code_size };
                                let l = window.text_system().shape_line(text[range].to_string().into(), size, std::slice::from_ref(r), None);
                                let w = l.width;
                                pieces.push((x, l));
                                x += w;
                            }
                            pieces
                        } else {
                            vec![(px(0.), window.text_system().shape_line(text.into(), code_size, &runs, None))]
                        };
                        let cover = Bounds::from_corners(b0.origin, point(right.max(b0.origin.x), b0.bottom()));
                        out.push((cover, shaped));
                    }
                }
                Some((clip, out))
            },
            move |_, layout, window, cx| {
                let Some((clip, rows)) = layout else { return };
                window.with_content_mask(Some(ContentMask { bounds: clip }), |window| {
                    for (cover, pieces) in rows {
                        window.paint_quad(fill(cover, bg));
                        for (dx, line) in pieces {
                            let _ = line.paint_background(cover.origin + point(dx, px(0.)), cover.size.height, TextAlign::Left, None, window, cx);
                            let _ = line.paint(cover.origin + point(dx, px(0.)), cover.size.height, TextAlign::Left, None, window, cx);
                        }
                    }
                });
            },
        )
        .absolute()
        .top_0()
        .left_0()
        .size_full()
    }

    fn render_right(&mut self, pal: &Pal, cx: &mut Context<Self>) -> impl IntoElement {
        let mut col = div().flex().flex_col().gap(px(12.)).p(px(12.));
        if self.diagrams.is_empty() {
            col = col.child(div().text_color(pal.c(pal.dim)).text_size(fs(13.)).child(if self.link == Link::Ready {
                "No diagram in this buffer yet. Write one with the `diagram` command, or press Draw."
            } else {
                "Waiting for Lean."
            }));
        }
        for i in 0..self.diagrams.len() {
            let pic = self.picture(i, pal);
            let d = &self.diagrams[i];
            let state = d.state();
            let sc = match state {
                "checked" => pal.c(pal.good),
                "sketch" => pal.c(pal.warn),
                "clash" => pal.c(pal.bad),
                _ => pal.c(pal.dim),
            };
            let line = d.line;
            let stale = d.stale();
            let body = match (&pic, &d.error) {
                (_, Some(e)) if pic.is_none() || !stale => div().p(px(10.)).text_color(pal.c(pal.bad)).text_size(fs(12.)).child(e.clone()),
                (Some((img_src, w, h)), _) => div().flex().justify_center().p(px(14.)).when(stale, |d| d.opacity(0.45)).child(
                    img(ImageSource::Image(img_src.clone())).max_w_full().w(px(*w)).aspect_ratio(*w / *h).object_fit(ObjectFit::Contain),
                ),
                (None, _) => div().p(px(14.)).text_color(pal.c(pal.dim)).text_size(fs(12.)).child("TeX is drawing this…"),
            };
            col = col.child(
                div()
                    .id(("card", i))
                    .rounded(px(10.))
                    .border_1()
                    .border_color(pal.c(pal.line))
                    .bg(pal.c(pal.panel))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .px(px(12.))
                            .py(px(7.))
                            .border_b_1()
                            .border_color(pal.c(pal.line))
                            .child(
                                div()
                                    .id(("title", i))
                                    .flex_1()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_size(fs(13.))
                                    .cursor_pointer()
                                    .child(d.title.clone())
                                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                                        if let Some(l) = line {
                                            this.goto_line(l, 0, window, cx);
                                        }
                                    })),
                            )
                            .when_some(d.render.clone(), |el, r| el.child(div().text_size(fs(10.5)).text_color(pal.c(pal.dim)).child(r)))
                            .child(pill(state, sc, pal)),
                    )
                    .child(body),
            );
        }
        div()
            .size_full()
            .flex()
            .flex_col()
            .track_focus(&self.diagrams_focus)
            .child(pane_head("DIAGRAMS", "drawn by TeX when Lean finishes · drawing tools: web page", pal))
            .child(div().id("diagrams").flex_1().min_h_0().overflow_y_scroll().child(col))
    }

    fn render_overlay(&self, pal: &Pal, cx: &mut Context<Self>) -> impl IntoElement {
        let mut panel = div()
            .id("overlay-panel")
            .absolute()
            .top(px(44.))
            .w(px(420.))
            .max_h(px(560.))
            .overflow_y_scroll()
            .rounded(px(10.))
            .border_1()
            .border_color(pal.c(pal.line))
            .bg(pal.c(pal.panel))
            .shadow_lg()
            .p(px(8.))
            .flex()
            .flex_col()
            .gap(px(2.))
            .occlude();
        let row = |id: ElementId, a: String, b: String, on: bool| {
            div()
                .id(id)
                .flex()
                .gap(px(8.))
                .px(px(8.))
                .py(px(5.))
                .rounded(px(6.))
                .cursor_pointer()
                .when(on, |d| d.bg(pal.a(pal.accent, 0x1c)))
                .hover(|s| s.bg(pal.a(pal.cur, 0x14)))
                .child(div().flex_1().overflow_hidden().whitespace_nowrap().text_ellipsis().text_size(fs(13.)).child(a))
                .child(div().text_size(fs(11.)).text_color(pal.c(pal.dim)).child(b))
        };
        match self.overlay {
            Overlay::Projects => {
                panel = panel.left(px(150.));
                panel = panel.child(
                    div()
                        .flex()
                        .gap(px(6.))
                        .pb(px(6.))
                        .child(button("p-new", "New project", pal, true).on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.project_cmd(json!({ "type": "project-new" }), cx))))
                        .when(self.example, |d| {
                            d.child(button("p-ex", "Open example", pal, true).on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.project_cmd(json!({ "type": "project-example" }), cx))))
                        })
                        .child(button("p-rename", "Rename…", pal, true).on_click(cx.listener(|this, _: &ClickEvent, window, cx| this.open_palette(PaletteMode::Rename, window, cx)))),
                );
                for p in &self.projects {
                    let on = self.project.as_ref().is_some_and(|c| c.id == p.id);
                    let id = p.id.clone();
                    panel = panel.child(
                        row(ElementId::Name(format!("proj-{}", p.id).into()), p.name.clone(), if on { "open now".into() } else { model::ago(p.updated) }, on)
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                if this.project.as_ref().map(|c| &c.id) != Some(&id) {
                                    this.project_cmd(json!({ "type": "project-open", "id": id }), cx);
                                }
                            })),
                    );
                }
            }
            Overlay::History => {
                panel = panel.right(px(150.));
                panel = panel.child(
                    div()
                        .flex()
                        .gap(px(6.))
                        .pb(px(6.))
                        .items_center()
                        .child(div().flex_1().text_size(fs(12.)).text_color(pal.c(pal.dim)).child(format!("branch {}", self.branch.clone().unwrap_or_default())))
                        .child(button("h-commit", "Commit…", pal, true).on_click(cx.listener(|this, _: &ClickEvent, window, cx| this.open_palette(PaletteMode::Commit, window, cx)))),
                );
                if self.branches.len() > 1 {
                    let mut bs = div().flex().flex_wrap().gap(px(4.)).pb(px(6.));
                    for b in &self.branches {
                        let tip = b.tip.clone();
                        let on = self.branch.as_ref() == Some(&b.name);
                        bs = bs.child(
                            button(ElementId::Name(format!("br-{}", b.name).into()), b.name.clone(), pal, true)
                                .when(on, |d| d.border_color(pal.c(pal.accent)).text_color(pal.c(pal.accent)))
                                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.checkout(tip.clone(), cx))),
                        );
                    }
                    panel = panel.child(bs);
                }
                for c in self.commits.iter().take(200) {
                    let on = self.head.as_ref() == Some(&c.id);
                    let id = c.id.clone();
                    let msg = if c.message.is_empty() { c.kind.clone() } else { first_line(&c.message, 70) };
                    panel = panel.child(
                        row(ElementId::Name(format!("c-{}", c.id).into()), msg, format!("{} · {}", c.branch, model::ago(c.at)), on)
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.checkout(id.clone(), cx))),
                    );
                }
                if self.commits.is_empty() {
                    panel = panel.child(div().text_color(pal.c(pal.dim)).text_size(fs(12.)).child("No commits yet."));
                }
            }
            Overlay::None => {}
        }
        div()
            .id("overlay")
            .absolute()
            .inset_0()
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _: &MouseDownEvent, _, cx| {
                this.overlay = Overlay::None;
                cx.notify();
            }))
            .child(panel.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation()))
    }

    fn render_palette(&self, pal: &Pal, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette.as_ref().unwrap();
        let mut list = div().id("palette-list").flex().flex_col().max_h(px(420.)).overflow_y_scroll();
        for (row, &i) in p.shown.iter().enumerate().take(80) {
            let (label, hint, _) = &p.items[i];
            let on = row == p.index;
            list = list.child(
                div()
                    .id(("pi", row))
                    .flex()
                    .gap(px(10.))
                    .px(px(10.))
                    .py(px(5.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .when(on, |d| d.bg(pal.a(pal.accent, 0x22)))
                    .hover(|s| s.bg(pal.a(pal.cur, 0x14)))
                    .child(div().flex_1().text_size(fs(13.)).child(label.clone()))
                    .child(div().text_size(fs(11.)).text_color(pal.c(pal.dim)).overflow_hidden().whitespace_nowrap().text_ellipsis().max_w(px(220.)).child(hint.clone()))
                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                        if let Some(p) = &mut this.palette {
                            p.index = row;
                        }
                        this.accept_palette(window, cx);
                    })),
            );
        }
        let title = match p.mode {
            PaletteMode::Commands => "Commands",
            PaletteMode::Rename => "Rename the project",
            PaletteMode::Commit => "Commit the pad",
        };
        div()
            .id("palette-scrim")
            .absolute()
            .inset_0()
            .flex()
            .justify_center()
            .items_start()
            .bg(pal.a(0x000000, 0x40))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _: &MouseDownEvent, _, cx| {
                this.palette = None;
                cx.notify();
            }))
            .child(
                div()
                    .id("palette")
                    .key_context("Palette")
                    .mt(px(70.))
                    .w(px(560.))
                    .h_auto()
                    .max_h(px(520.))
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .p(px(8.))
                    .rounded(px(12.))
                    .border_1()
                    .border_color(pal.c(pal.line))
                    .bg(pal.c(pal.panel))
                    .shadow_lg()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(div().text_size(fs(11.)).text_color(pal.c(pal.dim)).px(px(4.)).child(title))
                    .child(Input::new(&p.input))
                    .when(p.mode == PaletteMode::Commands, |d| d.child(list)),
            )
    }
}
