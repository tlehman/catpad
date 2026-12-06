# Changelog

Every release of catpad, newest first.

## v0.3.0 (2026-12-05)

catpad now runs from source on macOS and Linux, and there are no packaged builds.

- Removed: the Electrobun desktop app, the macOS disk image, the Linux AppImage, the Windows installer, the one-line installers, signing, the kit (bundled Lean, Mathlib and diagram tools) and the self-updater. The Linux AppImage needed WebKitGTK and ayatana-appindicator from the system, though it said it needed nothing. That is gone with it.
- Install: clone the repository and run `bun run start`. `run.sh` checks for bun, tectonic, poppler, elan and bubblewrap, and says how to install what is missing. Update with `git pull`.
- "Set up…" in the page lists what is missing, with the command that installs each.
- Learn: the agent builds a lesson with exercises for you to solve, and tutors you through Lean's errors (`agent/learn.md`).
- The command menu (⌘K, Ctrl+K), and math in comments typed in place.
- Diagrams: a `loose` item state, for a bound item whose equation Lean has not proved.

## v0.2.1 (2026-12-01)

Cut from `87b7c93`, 2 commits since v0.2.0.

- Lean editor: find in the buffer (⌘F, Ctrl+F) and folding of theorems, defs, diagrams, sections and comments (`87b7c93`)
  - Find: ⌘F on macOS, Ctrl+F elsewhere, opens a find bar over the editor, starting from the selection. Enter and Shift+Enter (or ⌘G, F3) step through the matches, and Escape closes it with the match selected.
  - Find: match case and regular expression toggles, a count of the matches, and the editor's `\name` abbreviations in what is typed, so `\to` finds →.
  - Find: it looks through folded text too, and going to a match there opens its fold.
  - Folding: a handle in the gutter for every command that starts in the first column and has lines under it (theorem, def, example, instance, structure, diagram, …), for a namespace, section or mutual block down to its `end`, and for a comment of several lines.
  - Folding: ⌥⌘[ and ⌥⌘] (Ctrl+Shift+[ and ]) fold and unfold what the caret is in, Alt-click on a handle does every region at once, and a click on a fold's "⋯ n lines" opens it.
  - Folding: a fold's first line can still be edited, copy and cut take what it hides along, an error inside it shows on its first line, and the agent's rewrites leave the folds they do not reach shut.
  - Folding: folds are steps of the undo history, so undo and redo go through them in order.
  - Menus: Find… and Find Next in Edit, Fold All and Unfold All in View.
- Release: the tag check runs in bash on Windows too (`900a28c`)

## v0.2.0 (2026-12-01)

Cut from `d425a19`, 8 commits since v0.1.0.

- Smoke test on Windows: start the installed app as its shortcut does (`de14497`)
- Windows: one-line PowerShell installer; smoke test unpacks the zip as it does (`82025f7`)
- Smoke test on Windows: run the installer from the Setup zip, as a user does (`5ccabed`)
- Windows icon at 256 px; Windows' own tar for zips; smoke test keeps its display while the installer hands over (`42dce06`)
- Release: Windows build; first start installs Lean and the diagram tools by itself; Linux starts once (`2b46661`)
- App: record each start of its code; smoke test prints it (`a81ecee`)
- App: a second copy in the same process takes over when the first is gone (`1a91711`)
- One server per data directory; atomic writes never share a temporary file (`4f06068`)

## v0.1.0 (2026-12-01)

Cut from `dc0f5c7`, the first release.

- Smoke test: diagnostics never fail the run (`dc0f5c7`)
- Smoke test: show what is listening (`2de71de`)
- Linux: AppRun installs the app where it updates itself, then starts it; bubblewrap in setup (`ac26bde`)
- Smoke test: wait for the server, not the launcher; README: install from the release (`6c668c9`)
- Release: build Linux on Ubuntu 24.04 (the launcher needs glibc 2.36); one-line installer (`88f944b`)
- Release: start each packaged app and check catpad answers before publishing (`443b90e`)
- Set up catpad on first start; macOS runner; AppImage only on Linux (`e632440`)
- View menu with zoom, app icon, signed and packaged releases (`2547b00`)
- Projects, line links, menus, agent connection, desktop app, releases (`ae923ad`)
- Add GitHub Pages workflow (`b64d562`)
- add feedback that agent is working (`c4fd979`)
- UX improvements (`cf1ae65`)
- Add diagram drawing and type tetris Lean/Agent resolution (`1f86ce7`)
- Add DAG view for history (`7daceda`)
- initial commit (`43dd95d`)

