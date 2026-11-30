# catpad

A category theory notepad. Paste what you have, in any notation, and get checked Lean 4 and drawn diagrams back.

catpad keeps four components in sync:

1. Notes: a freeform box for pasting expressions in any notation.
2. Agent: an LLM agent loop that reads the notes, writes Lean, fixes errors, and draws diagrams.
3. Lean: an editable Lean 4 + Mathlib buffer with the language server's hover docs, goal at cursor, and completion. Every edit is checked. Errors show inline, and you can fix them by hand or hand them to the agent.
4. Diagrams: TikZ panels generated from a `diagram` DSL in the Lean buffer. They redraw whenever Lean finishes.

On the diagrams, each part is bound to a Lean term:

- Click an object, an arrow or a ⟳, and its definition lights up in the code.
- Put the cursor on a definition, and everything drawn from it lights up in the diagrams.
- Edit the code, and Lean checks it and TeX draws the diagrams again.
- Math in a comment, written `$inline$` or `$$display$$`, is typeset in place. Put the caret in it to see and edit its source.
- Drag an object or a ⟳, and its `at (row, column)` is rewritten in the code.

```sh
./run.sh        # http://127.0.0.1:8792/   (PORT changes it)
```

## Requirements

- bun
- tectonic
- pdftocairo (from poppler)
- elan and lake (Lean 4)
- A Lake project with built Mathlib (see "The Lean project")
- A sandbox for Lean: bubblewrap on Linux, `sandbox-exec` on macOS (built in)
- An agent backend, if you want the agent (see "The agent")

`run.sh` checks for each tool and prints how to install what is missing.

## Install

### macOS (Homebrew)

```sh
brew install bun tectonic poppler elan-init
```

Then `./run.sh`. The first run sets up Lean and Mathlib.

### Linux (Debian/Ubuntu)

```sh
sudo apt install poppler-utils bubblewrap curl
curl -fsSL https://bun.sh/install | bash
curl https://elan.lean-lang.org/elan-init.sh -sSf | sh
curl --proto '=https' --tlsv1.2 -fsSL https://drop-sh.fullyjustified.net | sh
```

The last line is tectonic's documented installer. It drops a `tectonic` binary in the current directory, so move it onto your `PATH`. Your distribution may also package it. Open a new shell afterwards so bun and elan are on your `PATH`.

### Nix, on either OS

```sh
nix develop
./run.sh
```

`flake.nix` provides bun, tectonic, poppler-utils and elan, plus bubblewrap on Linux. It supports aarch64-darwin, x86_64-darwin, x86_64-linux and aarch64-linux.

## The Lean project

`CATPAD_LEAN_DIR` points at a Lake project with Mathlib. The default is this repo's `lean/` directory, which has a `lakefile.toml` (package `catpad`, requiring Mathlib `v4.35.0`) and a `lean-toolchain` for `leanprover/lean4:v4.35.0`. `lean/Prelude.lean` lives there too. The server compiles it separately, so it is not a Lake target.

On the first run, `run.sh` sees that `$CATPAD_LEAN_DIR/.lake/packages/mathlib` is missing and runs `lake update` there. Mathlib's post-update hook downloads its prebuilt cache. That is several GB, so expect it to take a while. It happens once, and it prints what it is doing.

If you already have a built Mathlib project on the same Lean version, set `CATPAD_LEAN_DIR` to it and skip the download.

## The agent

The agent reads the notes, edits the Lean buffer, reads Lean's errors, and fixes them. The prompt that tells it how to keep the four components in sync and how to use the DSL is `agent/prompt.md`. Editing that file is the way to change the agent's behaviour.

`CATPAD_AGENT` picks the backend: `claude`, `openai` or `none`. The default is `openai` if `CATPAD_LLM_URL` is set, otherwise `claude` if the Claude Code CLI is on your `PATH`, otherwise `none`.

- `claude`: Claude Code in headless mode, restricted to catpad's own tools. `CATPAD_AGENT_MODEL` optionally picks the model.
- `openai`: any OpenAI-compatible local server (Ollama, LM Studio, llama.cpp). Set `CATPAD_LLM_URL` (for example `http://127.0.0.1:11434/v1`), `CATPAD_LLM_MODEL`, and optionally `CATPAD_LLM_KEY`. The model needs tool calling support.
- `none`: no agent. Notes, Lean and diagrams still work, and you write the Lean yourself.

### Example: Ollama

This is an example. Pick any model that supports tool calling.

```sh
ollama pull qwen3:14b
export CATPAD_LLM_URL=http://127.0.0.1:11434/v1
export CATPAD_LLM_MODEL=qwen3:14b
export CATPAD_LLM_KEY=ollama    # optional, some servers want any non-empty value
./run.sh
```

You can put the three variables in `.env` instead. See `.env.example`.

### Bring your own agent

The server exposes its tools as an MCP server at `http://127.0.0.1:8792/mcp`: `read_pad`, `write_lean`, `edit_lean`, `goal_at` and `hover_at`. The catpad prompt is sent as the MCP instructions. Some clients, Claude Code among them, cut long instructions short, so for the full prompt point your agent at `agent/prompt.md` as well. For example:

```sh
claude mcp add --transport http catpad http://127.0.0.1:8792/mcp
```

## Configuration

All optional. `.env.example` lists them with their defaults, and `run.sh` loads `.env` if it exists.

- `PORT`: the port, default 8792
- `CATPAD_LEAN_DIR`: the Lake project with Mathlib, default `./lean`
- `CATPAD_SANDBOX`: `0` turns the Lean sandbox off
- `CATPAD_AGENT`, `CATPAD_AGENT_MODEL`, `CATPAD_LLM_URL`, `CATPAD_LLM_MODEL`, `CATPAD_LLM_KEY`: the agent, as above
- `CATPAD_DEBUG`: `1` logs what the language server reports
- `LEAN_TIMEOUT_MS`: how long one Lean check may take, default 60000
- `CATPAD_DRY_RUN`: `1` makes `run.sh` run its checks, print what it would start, and exit

Nothing is built or cached in this directory. The compiled prelude and the rendered diagrams go to `~/.cache/catpad`.

## The diagram command

```lean
diagram "The sign: n steps scale the bracket by (-1)^n"
  obj A at (0, 0) := V × V            -- an object: a name, a (row, column), a Lean term
  obj C at (1, 0) := ℤ
  hom A C swap := det                 -- an arrow, checked: det must go from V × V to ℤ
  comm at (0.5, 0.5) := sign_square n -- a cell: a proof, drawn as ⟳
```

Options go before `:=`: `tex r"\Lambda^2 V"` (the label, instead of the pretty-printed term), `bend 30`, `swap` (label on the other side), `dashed`. Inside a `section`, the terms can use its `variable`s.

`hom A B := f` reads a source and target off the type of `f` (a function, anything with a `FunLike` instance, a morphism `X ⟶ Y`, a functor `C ⥤ D`) and compares them with the terms bound to `A` and `B`. An arrow that doesn't fit is an error in the code and red in the diagram.

`comm` only checks that its term is a proof. It shows the statement. It does not check that the statement is about the arrows around it.

## How it works

- `lean/Prelude.lean` defines `diagram`. It elaborates every term and reports one JSON diagnostic per diagram: for each item its pretty-printed term and type, the source range of the term, and the range of the declaration behind it. The server compiles it once to a module, `Diagram`.
- `server.ts` runs `lean --server` and keeps the buffer as one document in it, behind a hidden first line `import Mathlib import Diagram`. On each edit Lean re-elaborates from the change down. The server turns each diagram's JSON into TikZ and runs tectonic and pdftocairo to get an SVG. Item k is drawn in the colour (1, 2, k+3), so the colour of an SVG element says which item it draws. The server replaces it with `data-k="k"`. Hover, the goal at the cursor and completion (as you type, or Ctrl+Space) are the language server's, passed through.
- `agent.ts` runs the agent loop and the MCP endpoint on top of the same Lean session.
- `history.ts` keeps the commits in SQLite, through Bun's built-in `bun:sqlite`.
- `web/` is the page: plain JavaScript, no build.

## Security

- The server listens on 127.0.0.1 only.
- Its WebSocket only accepts its own page.
- The MCP endpoint refuses browser-originated requests.
- Lean is sandboxed, because `#eval` in the buffer can run IO. The sandbox has no network and cannot write outside its temp directory. On Linux (bubblewrap) it sees only `/usr`, the toolchain, the Lean project and the prelude. On macOS (`sandbox-exec`) it cannot read file contents under your home directory apart from those, but file names there and system files such as `/etc/hosts` stay readable. `CATPAD_SANDBOX=0` turns it off.

## Your data

The notes and the buffer live in the browser's local storage. "Reset to example" loads `examples/fib-plucker.lean` and `examples/fib-plucker.txt`.

## History

The pad keeps a history in a local SQLite database, `catpad.db` next to `server.ts` (`CATPAD_DB` to put it elsewhere). It works like git, for one document. A commit is a snapshot of the notes, the Lean buffer, the agent's conversation and the diagrams, taken together, so the four always agree with each other.

- The pad commits itself when the agent finishes a turn, and when you have edited and then stopped for 20 seconds. Your edits are committed apart from the agent's: once before its turn starts, and once when it ends.
- "History" in the header draws the commits as the tree they are: newest at the top, a lane for each branch, a line from every commit to its parent. Write a message and press Commit to make one yourself. If nothing has changed since the last commit, that commit gets your message.
- Click a commit to go there: the notes, the buffer, the conversation and the diagrams all go back at once. Whatever was not committed is committed first, so going back loses nothing.
- Going back and then changing something starts a new branch from there (`branch-2`, `branch-3`, and so on). The branch you left stays. The branches are listed above the tree: click one to go to its tip, and use ✎ to rename the one you are on.
- The agent goes back too. Each commit keeps the agent's own state at that moment, and going to a commit gives the agent exactly the context it had then: what was said later is not in it. With Claude Code that is the session, resumed at the commit's last message in a copy of its own (`--resume-session-at`, `--fork-session`). With an OpenAI-compatible server it is the message list. If the state cannot be used (Claude Code deletes old sessions), the agent starts afresh and is given the restored conversation as text.

Parts are stored once, by the hash of their content (`history.ts` has the schema), so commits that share their notes or a diagram's SVG share the row.

## License

MIT. See `LICENSE`.
