# catpad, native

A GPUI window for catpad: the notes and the agent on the left, the Lean buffer in the middle, the diagrams on the right. It replaces the browser page and talks to the same server (`server.ts`) over the same WebSocket, `/ws`.

Built on GPUI through gpui-kit 0.13.0 (gpui-component 0.13.0 on gpui-pre 0.3.16), pinned exactly in `Cargo.toml`.

## Build and run

```sh
cd app
cargo build --release
./target/release/catpad            # the server on 127.0.0.1:8792
./target/release/catpad --port 8801   # or PORT=8801
```

The first build of GPUI takes several minutes.

If nothing listens on the port, the app starts `./run.sh` from the repository with `PORT` set, and stops it (its whole process group: bun and Lean) when the app quits. The repository is `CATPAD_ROOT`, or the first directory above the executable (or above this crate) that has `run.sh` and `server.ts`. The server's own variables (`CATPAD_DATA`, `.env`, …) are passed through. A server that was already running is left alone.

macOS is what it has been run on. GPUI also runs on Linux; that has not been tried.

## Keys

| key | what |
| --- | --- |
| ⌘K | the command palette: templates, the agent, projects, history, view, focus |
| ⌘1 ⌘2 ⌘3 ⌘4 | focus the notes, the prompt, the Lean, the diagrams |
| ⌘B, ⌘⇧B | hide or show the notes and agent, the diagrams |
| ⌘+ ⌘− ⌘0 | bigger text, smaller text, the size it comes with (kept between runs, in the data directory's `zoom`) |
| ⌘. | stop the agent |
| Esc | in the prompt: stop the agent. Elsewhere: close the palette or panel, else stop the agent |
| in the prompt: Enter | send, with the template that is lit |
| in the prompt: Tab, ⇧Tab | pick another template by hand (it sticks until the prompt is cleared) |
| in the prompt: ⌘Enter | send plain, with no template |
| in the prompt: ⇧Enter | a new line |
| in the palette: ↑ ↓ Enter Esc | move, run, close |
| in the Lean: Ctrl+Space or typing a name | completion |

The window starts with the prompt focused, so typing goes to the agent.

## The prompt picks its template

As you type in the prompt, the app sends `{type:"route", id, text, selection?}` at most every 50 ms. The server answers with the templates' probabilities, and the chip of the best one lights up, with a bar for each template's share and the router's milliseconds under the prompt. Enter sends `{type:"agent", text, template}` with the lit template; a template chosen with Tab, a click or the palette wins over the router until the prompt is cleared. With no router (no `templates` message, or `ready:false`) and no choice by hand, Enter sends plain.

## The notes light their button

Typing in the notes asks the router too, about the paragraph the caret is in (`{type:"route", id, text, of:"notes", only:["formalize","explore","draw","learn"]}`, at most every 50 ms). The button under the notes that fits best lights up, with the router's confidence and milliseconds beside it; when nothing fits (a note to self, a shopping list), none does. Nothing is sent to the agent until you press a button.

## What else it does

- Lean: every edit is sent as `check` after 90 ms (the page waits 250). With `{type:"subscribe", early:true}` the server sends Lean's diagnostics as they are published (`lean-early`); they show at once, as provisional, and the final `lean` replaces them. Errors and warnings are squiggles in the editor and a list under it (click a line to go there); the goal at the caret is a strip under the editor; hovering a name shows Lean's hover; typing a name completes it. A buffer the agent or a restore wrote is applied in place, keeping the caret where it was in the text around it. A small Lean highlighter colours comments, strings, keywords, numbers, `sorry` and the `diagram` DSL. A theorem, a def, a diagram, a namespace or section and a comment of several lines fold: the chevron shows beside the line number under the pointer, on the caret's line and on a folded line, and ⌘K has "Lean: Fold everything" and "Lean: Unfold everything".
- Diagrams: each diagram is a card with its title (click: the code), its state (checked, sketch, clash) and what its picture cost (`cached`, `TeX 840 ms`). The SVG's `currentColor` and `var(--panel)` are replaced by the theme's colours, per item state (holes amber, unproved dim amber, mismatches red), before GPUI rasterises it.
- The agent: the conversation streams in, with paragraphs, lists, code spans, bold and fenced code. Formalize, Explore, Draw and Learn are under the notes.
- Notes are sent 400 ms after typing stops.
- Projects (the name in the header): new, the example, rename, open another. History (in the header): the commits, newest first, and the branches; click one to go there. Commit… asks for a message.
- Light and dark follow the system. `CATPAD_THEME=light` or `dark` forces one.

## Not here yet

- The drawing tools (object, arrow, 2-cell, commutes, select), clicking an item in a picture, the inspector, and the links between items and code. The diagrams are pictures.
- Find, typeset math in comments, line links in the agent's text, the history tree drawing, project import/export, Connect Your Agent, Set up….

## Testing it without a person

`CATPAD_TIMING=1` prints the loop's times: last keystroke → `check` sent, check → first `lean-early`, check → `lean`, and keystroke → final diagnostics on screen.

`CATPAD_SCRIPT=file` runs a script of keystrokes and checks through the real keymap and input handlers (see `src/script.rs` for the commands). Built with `--features snapshot`, its `snap name` saves the frame as `$CATPAD_SNAPSHOT_DIR/name.png` through GPUI's own renderer, which needs no screen-recording permission:

```sh
cargo build --features snapshot
printf 'until-clean 60000\nsnap start\nfocus prompt\ntype draw the square\nwait 200\ndump\nsnap routed\nquit\n' > /tmp/s
CATPAD_SCRIPT=/tmp/s CATPAD_SNAPSHOT_DIR=/tmp ./target/debug/catpad --port 8801
```

`cargo test` runs the unit tests of the pure parts (positions, caret mapping, markdown, fuzzy match, the highlighter).
