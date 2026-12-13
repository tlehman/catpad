# catpad

A category theory notepad. Paste what you have, in any notation, and get checked Lean 4 and drawn diagrams back.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="catpad with notes and the agent on the left, the Lean buffer in the middle and three checked diagrams on the right. The ⟳ of a commuting square is selected, and the theorem that proves it is lit up in the code.">
</picture>

Here the ⟳ in the first diagram was clicked. The theorem that makes the square commute, `sign_square`, lights up in the Lean buffer, and its statement shows under the diagrams.

catpad keeps four components in sync:

1. Notes: a freeform box for pasting expressions in any notation.
2. Agent: an LLM agent loop that reads the notes, writes Lean, fixes errors, and draws diagrams.
3. Lean: an editable Lean 4 + Mathlib buffer with the language server's hover docs, goal at cursor, and completion. Every edit is checked. Errors show inline, and you can fix them by hand or hand them to the agent. ⌘F (Ctrl+F) searches the buffer, and the handles in the gutter fold a theorem, a def, a diagram, a section or a comment down to its first line.
4. Diagrams: TikZ panels generated from a `diagram` DSL in the Lean buffer. They redraw whenever Lean finishes, and you can draw in them.

On the diagrams, each part is bound to a Lean term:

- Click an object, an arrow or a ⟳, and its definition lights up in the code.
- Put the cursor on a definition, and everything drawn from it lights up in the diagrams.
- Edit the code, and Lean checks it and TeX draws the diagrams again.
- ⌘K, or Ctrl+K, opens the command menu: everything catpad can be told to do in one list, with a field to narrow it down. The agent is there (AI Agent… chooses what runs it), the projects, the view, and the editor's options: word wrap, line numbers, typeset math in comments, and the messages at the end of lines. The options are kept from one visit to the next.
- Math in a comment, written `$inline$` or `$$display$$`, is typeset in place, and the line closes up around it. Put the caret on its line to see and edit its source.
- Draw in a diagram, and the lines of its `diagram` block are written in the code. See "Drawing".

## Install

catpad runs from this repository on macOS and Linux. `bun run start` starts it, and you open it in your browser:

```sh
git clone https://github.com/tlehman/catpad && cd catpad
bun run start      # http://127.0.0.1:8792/   (PORT changes it)
```

`bun run start` is `./run.sh`. It needs:

- bun
- tectonic
- pdftocairo (from poppler)
- elan and lake (Lean 4)
- A Lake project with built Mathlib (see "The Lean project")
- A sandbox for Lean: bubblewrap on Linux, `sandbox-exec` on macOS (built in)
- An agent backend, if you want the agent (see "The agent")

`run.sh` checks for each tool and prints how to install what is missing. The page says so too: "Set up…" lists what is missing, with the command for each.

To update, `git pull` and start it again.

### macOS (Homebrew)

```sh
brew install bun tectonic poppler elan-init
```

Then `bun run start`. The first run sets up Lean and Mathlib.

### Linux (Debian/Ubuntu)

```sh
sudo apt install poppler-utils bubblewrap curl
curl -fsSL https://bun.sh/install | bash
curl https://elan.lean-lang.org/elan-init.sh -sSf | sh
curl --proto '=https' --tlsv1.2 -fsSL https://drop-sh.fullyjustified.net | sh
```

The last line is tectonic's documented installer. It drops a `tectonic` binary in the current directory, so move it onto your `PATH`. Your distribution may also package it. Open a new shell afterwards so bun and elan are on your `PATH`. On Fedora use `dnf install poppler-utils bubblewrap`, and on Arch `pacman -S poppler bubblewrap`.

### Nix, on either OS

```sh
nix develop
bun run start
```

`flake.nix` provides bun, tectonic, poppler-utils and elan, plus bubblewrap on Linux. It supports aarch64-darwin, x86_64-darwin, x86_64-linux and aarch64-linux.

## The Lean project

`CATPAD_LEAN_DIR` points catpad at a Lake project with Mathlib, run with the `lake` on your `PATH`. The default is this repo's `lean/` directory, which has a `lakefile.toml` (package `catpad`, requiring Mathlib `v4.35.0`), a `lean-toolchain` for `leanprover/lean4:v4.35.0`, and the `lake-manifest.json` that locks the packages. `lean/Prelude.lean` lives there too. The server compiles it separately, so it is not a Lake target.

On the first run, `run.sh` sees that `$CATPAD_LEAN_DIR/.lake/packages/mathlib` is missing and runs `lake update` there. Mathlib's post-update hook downloads its prebuilt cache. That is several GB, so expect it to take a while. It happens once, and it prints what it is doing.

If you already have a built Mathlib project on the same Lean version, set `CATPAD_LEAN_DIR` to it and skip the download.

**To move to a newer Lean and Mathlib**, change the version in `lean/lean-toolchain` and `lean/lakefile.toml`, and run `lake update` in `lean/` to lock the packages again.

## The agent

The agent reads the notes, edits the Lean buffer, reads Lean's errors, and fixes them. The prompt that tells it how to keep the four components in sync and how to use the DSL is `agent/prompt.md`. Editing that file is the way to change the agent's behaviour.

### Connect your agent

**You pick what runs the agent, and catpad does the wiring.** Open AI → Connect Your Agent (the AI menu in the page, or "Connect…" above the conversation). catpad looks at the machine first: which of Claude Code and Codex are installed and signed in, and which local model servers answer on their usual ports. Each choice says whether it is ready, and if it is not, the command that makes it so, with a button that copies it.

- Claude Code: Anthropic's agent, run headless with your Claude account. It gets catpad's tools and nothing else: no shell, no file access, none of your own settings, hooks or MCP servers.
- Codex: OpenAI's agent, run headless (`codex exec`) with your ChatGPT account or OpenAI key. It reaches catpad's tools through the same MCP endpoint, approved in advance, and runs without your own Codex configuration. Codex always has a shell. catpad runs it read-only in an empty directory, so it can read files and cannot change them.
- Local model: any OpenAI-compatible server. catpad finds Ollama (11434), LM Studio (1234), llama.cpp (8080), vLLM (8000) and Jan (1337) by itself, and lists their models. Any other URL works too. The model needs tool calling support.
- Functorial Agent: Functorial's hosted agent, an OpenAI-compatible endpoint (`https://agent.functorial.inc/v1`, or `CATPAD_FUNCTORIAL_URL`) that takes your Functorial API key. Your notes and Lean go to Functorial's servers with each message.
- No agent: notes, Lean and diagrams still work, and you write the Lean yourself.

Test asks the choice whether it would work, without connecting it. Connect switches at once, with no restart, and the conversation carries over: the new agent is told it with your next message. The choice is kept in `agent.json` in the data directory, readable by you alone, with any key you gave. The page is only ever told whether a key is saved.

Without a choice in the dialog, the environment decides. `CATPAD_AGENT` picks `claude`, `codex`, `openai`, `functorial` or `none`. Without it, catpad uses `openai` if `CATPAD_LLM_URL` is set, otherwise Claude Code if it is on your `PATH`, otherwise Codex if that is, otherwise none. `CATPAD_AGENT_MODEL` picks Claude Code's or Codex's model. `CATPAD_LLM_URL`, `CATPAD_LLM_MODEL` and `CATPAD_LLM_KEY` set up a local server, and `CATPAD_FUNCTORIAL_URL` and `CATPAD_FUNCTORIAL_KEY` the Functorial Agent.

Going back in the history gives the agent the context it had then. Claude Code resumes its session at that message. Codex can only resume a thread at its end, so after going back it starts a new thread and is told the conversation up to there, as a local model is.

### Example: Ollama

This is an example. Pick any model that supports tool calling. Once Ollama is running, the dialog finds it, so the variables below are only for setting it up without the dialog.

```sh
ollama pull qwen3:14b
export CATPAD_LLM_URL=http://127.0.0.1:11434/v1
export CATPAD_LLM_MODEL=qwen3:14b
export CATPAD_LLM_KEY=ollama    # optional, some servers want any non-empty value
./run.sh
```

You can put the three variables in `.env` instead. See `.env.example`.

### Links into the code

When the agent names a place in the buffer ("line 12", "lines 18-23", "at 12:4"), in its text, in a tool call's summary or in your own message, that place is a link. Point at it and those lines light up in the editor. Click it and the caret goes there and the lines flash. The line numbers are the gutter's, as the agent sees them in `read_pad`.

### Bring your own agent

The server exposes its tools as an MCP server at `http://127.0.0.1:8792/mcp`: `read_pad`, `write_lean`, `edit_lean`, `goal_at` and `hover_at`. The catpad prompt is sent as the MCP instructions. Some clients, Claude Code among them, cut long instructions short, so for the full prompt point your agent at `agent/prompt.md` as well. For example:

```sh
claude mcp add --transport http catpad http://127.0.0.1:8792/mcp
```

## Configuration

All optional. `.env.example` lists them with their defaults, and `run.sh` loads `.env` if it exists.

- `PORT`: the port, default 8792
- `CATPAD_LEAN_DIR`: a Lake project with Mathlib. `run.sh` sets it to `./lean`
- `CATPAD_PROJECTS`: where the projects are kept, default `~/catpad` (see "Projects")
- `CATPAD_DATA`: where catpad keeps its own files (see "Projects")
- `CATPAD_AUTO_SETUP`: `1` makes the server run `lake update` itself when the Lean project has no Mathlib. `run.sh` does that before it starts the server
- `CATPAD_SANDBOX`: `0` turns the Lean sandbox off
- `CATPAD_AGENT`, `CATPAD_AGENT_MODEL`, `CATPAD_LLM_URL`, `CATPAD_LLM_MODEL`, `CATPAD_LLM_KEY`, `CATPAD_FUNCTORIAL_URL`, `CATPAD_FUNCTORIAL_KEY`: the agent, as above. A choice made in Connect Your Agent wins over these
- `CATPAD_DEBUG`: `1` logs what the language server reports
- `LEAN_TIMEOUT_MS`: how long one Lean check may take, default 60000
- `CATPAD_DRY_RUN`: `1` makes `run.sh` run its checks, print what it would start, and exit

Nothing is built or cached in this directory. The compiled prelude and the rendered diagrams go to `~/.cache/catpad`, and the projects to `~/catpad`.

## Drawing

You can start from the picture. Draw the shape first, then make the Lean agree with it.

The tools are above the diagrams:

- New diagram: an empty `diagram` block at the end of the buffer.
- Object: click an empty place in a diagram.
- Arrow: drag from one object to another. Back onto the same object makes a loop.
- 2-cell: drag from one arrow to another. The two arrows get names if they had none.
- Commutes: click inside a cell to put a ⟳ there.
- Select: click to select, drag an object or a ⟳ to move it. Escape comes back to this tool, and Delete takes out what is selected, with whatever is drawn on it.

What you draw is not bound to anything yet. It appears as a dashed box or a dotted arrow labelled `?`, and as a line with no `:= term` in the code. The inspector under the diagrams shows the selected item's fields: its term, name, label, bend, dashes. Fill the term in there, or type it in the code. They are the same text.

Drawing never changes a picture directly. Each stroke is sent to the server as an operation, the server writes it into the buffer as a line of the `diagram` command, Lean checks the buffer, and the picture comes back the way every picture does. So the buffer stays the one thing that is stored, and a drawing is checked by the same Lean as typing. `draw.ts` has the operations.

### The states of an item

Lean puts every item in one state, and the picture shows it:

| state | meaning | in the picture |
| --- | --- | --- |
| `ok` | bound to a term that fits where it is drawn | ink |
| `loose` | bound, and it fits, but what the picture says with it is not proved. The page calls it "unproved" | dim amber |
| `hole` | drawn, with no term yet | amber, dashed or dotted, `?` |
| `open` | bound, and nothing contradicts it, but one of its ends is a hole | dim amber |
| `mismatch` | bound to a term that does not fit | red, and the end it does not fit at lights up when you select it |
| `error` | the term does not elaborate, or it names something missing | red |

A `hole` or a `loose` item is a warning in the buffer, a `mismatch` or an `error` is an error. One item failing does not stop the rest of the diagram from being checked and drawn.

A diagram is `checked` when every item is `ok`, a `sketch` when some are holes, open or loose, and in `clash` when something does not fit. The card's header says which. A sketch is a fine thing to keep around: it is a drawing whose mathematics is not all there yet, and it says so.

When an object is a hole and a bound arrow ends at it, the inspector says what the arrow needs it to be, and one click binds it.

### Asking the agent

"Ask the agent" on a diagram that is not checked, or on one item in the inspector, hands the drawing over. The request is `agent/resolve.md`, filled in with the diagram's source, every item's line and state, what the arrows say about the holes, and what you drew since the agent's last turn. It tells the agent that the drawing is the specification: it may add or change the `:= term` of items that do not check and the Lean above the diagram, and it may not move, rename, re-route or delete what you drew. If what you drew cannot be true, it says so and leaves the hole. Edit that file to change the request.

## Templates and the router

A template is a canned request: `agent/templates/<name>.md`, a small frontmatter and the body that is sent to the agent. There are seven: **formalize**, **explore**, **draw** (the three quick actions of the page, with room for what you typed), **fix** (repair what Lean reports), **prove** (fill a `sorry`, finish a proof), **ask** (answer a question, without editing unless asked) and **learn** (the lesson of `agent/learn.md`, with what you typed as the topic).

```
---
name: fix
label: Fix
key: x
hint: Repair what Lean reports as errors
when: fix the errors Lean reports, or make the code compile
---
...the request. {{input}} is what the user typed.
```

`name`, `label`, `key` and `hint` are what a client shows. `when` is the text the router's model reads for this candidate. The files are read every time, so editing one changes the next request. A template with no `{{input}}` gets nothing of what was typed; an empty input takes the `<typed>` block out.

**The router** (`router.ts`) is for clients that want the right template to light up while you type, as a native app does. It asks a small local decision model, [Jev](https://github.com/feder-cr/jev) (jevos-v4, 0.9B, MIT), one yes/no question per template about the text, with what the editor knows in front (does Lean report errors, is there a diagram, a `sorry`, a selection, are the notes empty). The answers are combined with that state: `fix` cannot win when Lean reports no errors, `prove` needs a `sorry` or an error, `draw` is likelier when there is no diagram yet, and a text with no question in it is less likely an `ask`. When nothing is confident enough, the best is `null`: send a plain message.

The wire (WebSocket, as the page's):

- `{type:"templates"}` answers `{type:"templates", items:[{name,label,key,hint}], router:{ready, model?, why?}}`, and is sent when a socket opens.
- `{type:"route", id, text, selection?}` answers `{type:"route", id, ready:true, ms, picks:[{name,label,p}], best, confidence, tier?}` (`picks` sorted by `p`, summing to 1; `best` is a name or `null`), or `{..., ready:false, why}`. Only the asker is told. An older text that a newer one overtook is not answered. With `only: [names]` the ranking is among those templates, and `of: "..."` is echoed in the answer and keeps its own "newest text": the native app sends the paragraph being typed in the notes with `of: "notes"` and `only` the four requests that have a button under the notes.
- `{type:"agent", text, template?, selection?}` with a `template` sends that template's request with `text` as its input, and the conversation shows `[Label] text`. An unknown name is an error to the sender. `learn` goes through the `learn` flow with `text` as the topic.
- `POST /api/route` with `{"text": "...", "only"?: [...]}` gives the same JSON, for `curl` (local only, like `/mcp`).

Setup: with `llama-server` (llama.cpp) on `PATH`, catpad starts it itself the first time something is typed (`-hf feder-cr/jev:Q4_K_M`, on a free port of 127.0.0.1, 8 slots; the first start downloads the model, about 620 MB) and stops it when it exits. To use one you started, set `CATPAD_JEV_URL`; give it `-np 8` or more, because the templates are asked in parallel and each one has a slot of its own (with `-np 2` a ranking takes twice as long). Without either, the router says why and how to fix it, and nothing else changes.

| | |
|---|---|
| `CATPAD_JEV_URL` | A llama-server that serves the Jev model. |
| `CATPAD_JEV=0` | No router. |
| `CATPAD_JEV_MODEL` | The `-hf` repo (and quant) to start. Default `feder-cr/jev:Q4_K_M`. |
| `CATPAD_JEV_TIER=1` | Experimental. Also report a `tier` (`fast`, `standard` or `deep`) for how much thinking the request needs. It only reports. Its judgments are weak (see `bench/`). |

Add a template: write `agent/templates/<name>.md` with the frontmatter above. Put `examples:` there too if you like (they are not shown to the model by default, they are for you). Then run the benchmark, because a new `when` text changes what the others win.

The benchmark: `bench/cases.ts` has labelled texts (pastes, half-typed requests, questions, error messages, topics, other languages, junk), each with the template that should win or `none`, and the editor's state. Two fifths of it is held out: tune on `dev`, look at `test` once.

```sh
CATPAD_JEV_URL=http://127.0.0.1:8017 bun bench/route.ts                 # dev: accuracy, per template, confusion, prefixes
CATPAD_JEV_URL=http://127.0.0.1:8017 bun bench/route.ts --split test    # held out
CATPAD_JEV_URL=... bun bench/route.ts --typing 1                        # latency per keystroke
CATPAD_JEV_URL=... bun bench/route.ts --fit 1 --errors 1                # refit biases and threshold on dev, list its errors
```

## Learning

Formalize, Explore and Draw have the agent do the work. **Learn** has you do it. Write what you want to understand in the notes (a name like "the product of two sets", an identity, a paragraph out of a paper), or select part of the notes or the Lean, and press Learn.

The agent builds a lesson in the buffer: a setting that compiles, one worked example, and then three to six exercises that do not compile, each under a comment `-- EXERCISE n: ...`. A definition has `_` where its body goes, and Lean answers with the type that is wanted. A proof stops at `done`, and Lean prints the goal that is left. The diagram at the end is a sketch: some of its items have no `:= term`, and at most one arrow is bound to the wrong map, for you to find. Before it takes the answers out, the agent checks the finished lesson, so every red line can be solved. That finished version is on screen for a few seconds while Lean checks it. Look away if you mind.

From then on the errors are the exercises, Lean is the examiner, and the agent is the tutor. Ask it for a hint and it reads the error with you, then names the idea, then works a neighbouring example. It gives the answer only when you ask for the answer. The lesson is done when Lean reports no errors and the diagram is `checked`.

The request is `agent/learn.md`, filled in with the topic and what the buffer holds. Edit that file to change how lessons are built and how the tutor behaves.

## The diagram command

```lean
diagram "The sign: n steps scale the bracket by (-1)^n"
  obj A at (0, 0) := V × V            -- an object: a name, a (row, column), a Lean term
  obj C at (1, 0) := ℤ
  hom A C swap := det                 -- an arrow, checked: det must go from V × V to ℤ
  comm at (0.5, 0.5) := sign_square n -- a cell: a proof, drawn as ⟳
```

Options go before `:=`: `tex r"\Lambda^2 V"` (the label, instead of the pretty-printed term), `bend 30`, `swap` (label on the other side), `dashed`. Inside a `section`, the terms can use its `variable`s.

The `:= term` is optional on every item. Without it the item is drawn and not bound, which is how a drawing starts:

```lean
diagram "A sketch"
  obj C at (0, 0) := C
  obj D at (0, 1.5) := D
  hom F : C D bend 40 := F            -- a named arrow
  hom G : C D bend -40 swap           -- drawn, not bound yet
  cell F G := η                       -- a 2-cell between two named arrows
```

`hom A B := f` reads a source and target off the type of `f` (a function, anything with a `FunLike` instance, a morphism `X ⟶ Y`, an isomorphism `X ≅ Y`, a functor `C ⥤ D`, an equivalence `C ≌ D`) and compares them with the terms bound to `A` and `B`. An arrow that doesn't fit is an error in the code and red in the diagram.

`cell F G := η` does the same one level up. It reads a source and target off the type of `η` (a natural transformation or any 2-morphism `F ⟶ G`, a natural isomorphism `F ≅ G`, an equation `f = g`) and compares them with the terms bound to the arrows named `F` and `G`.

### Categories and commuting cells

**A picture can look like a category and not be one.** A `CategoryStruct` gives a type `𝟙` and `≫` and promises nothing about them. Subtraction on ℤ is a fine `comp`, and it is not associative. So `diagram` asks where each `⟶` arrow's composition comes from. With a `Category` instance (or a `Bicategory`) behind it the arrow is `ok`. With a bare `CategoryStruct`, Lean tries to prove the three laws by itself: `id_comp`, `comp_id` and `assoc`, by `aesop_cat` and then `simp`, `ring`, `omega` and `grind` on the unfolded definitions. If they all go through, the arrow is `ok`. If not it is `loose`: drawn, warned about, with the laws that did not go through named, and the diagram stays a sketch until someone proves them. For subtraction that is `id_comp` and `assoc`, and nobody will. Arrows of a bare `Quiver` do not compose and are `ok`.

`comm` is checked the same way. It is `ok` when its proof concludes in an equation whose two sides are composites (`≫`, `∘`, `⋙`, or a bundled map's own `.comp`) of the terms the drawn arrows are bound to, coercions such as `e.toMonoidHom` aside, along two paths with the same start and the same end. Select the ⟳ and the two paths light up. A proof of something else is `loose`, and a proof of `≠` is a `mismatch`. The proof may take hypotheses, and a side that is only a hypothesis reads as "any such arrow", which is how a uniqueness cell is stated. The position of the ⟳ is drawing: Lean does not check that it sits inside the cell its paths bound.

## How it works

- `lean/Prelude.lean` defines `diagram`. It elaborates every term on its own and reports one JSON diagnostic per diagram: for each item its state and the reason for it, its pretty-printed term and type, the source ranges of the item and of its term, and the range of the declaration behind it. The server compiles it once to a module, `Diagram`.
- `server.ts` runs `lean --server` and keeps the buffer as one document in it, behind a hidden first line `import Mathlib import Diagram`. On each edit Lean re-elaborates from the change down. The server turns each diagram's JSON into TikZ and runs tectonic and pdftocairo to get an SVG. Item k is drawn in the colour (1, 2, k+3), so the colour of an SVG element says which item it draws. The server replaces it with `data-k="k"`. Hover, the goal at the cursor and completion (as you type, or Ctrl+Space) are the language server's, passed through.
- `draw.ts` is the way back from a picture to the buffer: it carries out a drawing operation on what Lean reported and prints it as lines of the DSL.
- `agent.ts` runs the agent loop and the MCP endpoint on top of the same Lean session.
- `history.ts` keeps the commits in SQLite, through Bun's built-in `bun:sqlite`.
- `projects.ts` keeps the projects and reads and writes `.catpad` files. `paths.ts` says where catpad's own files are and where the user's go.
- `setup.ts` says what catpad needs on the machine, for the page's "Set up…".
- `web/` is the page: plain JavaScript, no build. `web/machine.js` is read by the server too.

### Both directions

Information runs along one line, through the same stations both ways:

```
notes ─▶ agent ─▶ buffer ─▶ Lean ─▶ spec ─▶ TikZ ─▶ picture      left to right
agent ◀─ report ◀─ states ◀─ Lean ◀─ buffer ◀─ op ◀─ picture     right to left
```

Left to right is derivation: each station is computed from the one before it and from nothing else. Right to left is editing: a drawing operation is carried out on the spec, printed into the buffer, and from there it runs left to right again. Nothing is changed in the middle of the line. Whoever changes the buffer (you typing, you drawing, the agent, a restore) goes through one function in `server.ts`, `setCode`, which is where the pages, the agent's view of the buffer and the history hear of it.

### The states

Everything that can be in more than one condition has its states named, with the moves between them, either as a table (`machine` in `web/machine.js`) or as one function that derives the state from the facts. `web/machine.js` starts with the list:

| what | states | where |
| --- | --- | --- |
| an item of a diagram | ok, loose, open, hole, mismatch, error | `lean/Prelude.lean` |
| a diagram | empty, checked, sketch, clash | `diagramState` |
| Lean, the process | stopped, starting, ready, failed | `server.ts` |
| Lean, the document | closed, elaborating, elaborated | `server.ts` |
| the check of the pad | down, checking, rendering, settled | `server.ts`, `padCheck` |
| what the agent knows of the buffer | first, restored, same, typed, drawn | `server.ts`, `agentView` |
| a turn of the agent | idle, running, stopping | `agent.ts` |
| the page and the server | offline, starting, ready | `app.js`, `link` |
| the editor and Lean | clean, dirty, checking, stopped | `app.js`, `sync` |
| a diagram's picture | fresh, stale, broken | `app.js`, `cardState` |
| the drawing tool | move, obj, hom, cell, comm | `app.js`, `tool` |
| the pointer on a diagram | idle, armed, moving, linking | `app.js`, `gesture` |

Two of these gate drawing. A diagram can be drawn in only when the editor and Lean are `clean` and its picture is `fresh`, because a drawing is written into the source ranges Lean reported, and those are ranges of the text it checked. And nobody draws while the agent's turn is `running`.

## Security

- The server listens on 127.0.0.1 only.
- Its WebSocket only accepts its own page.
- The MCP endpoint refuses browser-originated requests.
- Lean is sandboxed, because `#eval` in the buffer can run IO. The sandbox has no network and cannot write outside its temp directory. On Linux (bubblewrap) it sees only `/usr`, the toolchain, the Lean project and the prelude. On macOS (`sandbox-exec`) it cannot read file contents under your home directory apart from those, but file names there and system files such as `/etc/hosts` stay readable. `CATPAD_SANDBOX=0` turns it off.

## Projects

**A project is one pad**: a name, the notes, the Lean buffer, and the history of how they got there. The project's name is the button next to the version in the header. It opens the list of projects and these:

- New project: an empty pad, opened at once. The project you leave is committed and saved first, so switching loses nothing.
- Open example: a copy of `examples/fib-plucker.catpad`, the Fibonacci identity that is a Plücker relation. The first time catpad starts, this is the project it opens.
- Import: a `.catpad` file, opened as a new project.
- Export: the project as a `.catpad` file, into your downloads.
- Name: rename the project.

A `.catpad` file is JSON, small enough to read:

```json
{ "format": "catpad-project", "version": 1, "name": "…", "notes": "…", "code": "…" }
```

It is the project's content. The history stays behind: it is the project's working memory, and it does not travel.

The server keeps the projects, not the browser. They live in `~/catpad`, or `CATPAD_PROJECTS`, where you can find them, back them up and put them under git. Projects from a catpad that kept them in its data directory move there on the first start. Each project is a folder there with its file, `project.catpad`, written a moment after every change, and its history, `history.db`. `state.json` says which project was open last. A `catpad.db` from before there were projects becomes a project named `catpad`, once.

## History

Each project keeps a history in its own SQLite database. It works like git, for one document. A commit is a snapshot of the notes, the Lean buffer, the agent's conversation and the diagrams, taken together, so the four always agree with each other.

- The pad commits itself when the agent finishes a turn, when you draw in a diagram, and when you have typed and then stopped for 20 seconds. Your edits are committed apart from the agent's: once before its turn starts, and once when it ends.
- A stroke in a diagram is a commit of its own, made as soon as Lean and TeX have drawn it, with a message that says what was drawn: `Draw in “The sign”: add arrow A → B`. Strokes faster than Lean share a commit. In the tree these commits are dashed circles.
- "History" in the header draws the commits as the tree they are: newest at the top, a lane for each branch, a line from every commit to its parent. Write a message and press Commit to make one yourself. If nothing has changed since the last commit, that commit gets your message.
- Click a commit to go there: the notes, the buffer, the conversation and the diagrams all go back at once. Whatever was not committed is committed first, so going back loses nothing.
- Going back and then changing something starts a new branch from there (`branch-2`, `branch-3`, and so on). The branch you left stays. The branches are listed above the tree: click one to go to its tip, and use ✎ to rename the one you are on.
- The agent goes back too. Each commit keeps the agent's own state at that moment, and going to a commit gives the agent exactly the context it had then: what was said later is not in it. With Claude Code that is the session, resumed at the commit's last message in a copy of its own (`--resume-session-at`, `--fork-session`). With an OpenAI-compatible server it is the message list. If the state cannot be used (Claude Code deletes old sessions), the agent starts afresh and is given the restored conversation as text.

Parts are stored once, by the hash of their content (`history.ts` has the schema), so commits that share their notes or a diagram's SVG share the row.

## License

MIT. See `LICENSE`.
