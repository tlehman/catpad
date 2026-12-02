// catpad's desktop app. It runs the same server `./run.sh` starts (server.ts)
// in its own process, and opens a window on it. Everything catpad ships with
// (web/, examples/, agent/, lean/) is copied into the app's resources by
// electrobun.config.ts, and CATPAD_ROOT points the server there.
//
// What the app adds to the server:
//
//   - a PATH a Finder- or desktop-launched app does not have: the login
//     shell's, so claude and the other agents are found (Lean and the diagram
//     tools need no PATH: they come with the app, as the kit)
//   - DATA/config.env, read like run.sh reads .env (CATPAD_LEAN_DIR, the agent)
//   - a free port, so a source checkout running on 8792 does not get in the way
//   - the Updater (update.ts takes it as globalThis.catpadUpdater)
//   - a file dialog and "show in folder" (globalThis.catpadHost), which a page
//     in a webview does not do well by itself
//
// The server reads its environment when it is first imported, so it is
// imported (dynamically) only after all of that is set.
import { ApplicationMenu, BrowserWindow, PATHS, Updater, Utils } from "electrobun/main";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { delimiter, join, resolve } from "path";
import { isMainThread as firstThread, threadId as firstThreadId } from "worker_threads";

// Every start of this code, one line in DATA/starts.log: which process, which
// thread, when. It is what tells a second start apart from a restart.
function noteStart(what: string) {
  const data = process.env.CATPAD_DATA
    || (process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "catpad")
      : process.platform === "win32" ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "catpad")
      : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "catpad"));
  try {
    mkdirSync(data, { recursive: true });
    appendFileSync(join(data, "starts.log"), `${new Date().toISOString()} pid ${process.pid} ppid ${process.ppid} ${firstThread ? "main thread" : `worker ${firstThreadId}`} ${what} ${Bun.main}\n`);
  } catch {}
}
noteStart("loaded");

process.env.CATPAD_ROOT = resolve(PATHS.VIEWS_FOLDER, "..", "catpad");
process.env.CATPAD_APP = "1";

// ---------- PATH ----------

async function loginShellPath(): Promise<string[]> {
  // Windows apps get the user's PATH from the system, as a terminal does.
  if (process.platform === "win32") return [];
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  try {
    const p = Bun.spawn([shell, "-ilc", 'printf "\\n__PATH__%s\\n" "$PATH"'], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => p.kill(), 4000);
    const out = await new Response(p.stdout).text();
    clearTimeout(timer);
    return out.match(/__PATH__(.*)/)?.[1]?.split(":") ?? [];
  } catch {
    return [];
  }
}

const home = homedir();
const usual = [
  join(home, ".elan/bin"), join(home, ".bun/bin"), join(home, ".local/bin"), join(home, ".cargo/bin"),
  "/opt/homebrew/bin", "/usr/local/bin", join(home, ".nix-profile/bin"), "/nix/var/nix/profiles/default/bin", "/run/current-system/sw/bin",
  "/usr/bin", "/bin", "/usr/sbin", "/sbin",
];
process.env.PATH = [...new Set([...(await loginShellPath()), ...(process.env.PATH ?? "").split(delimiter), ...usual])].filter((d) => d && existsSync(d)).join(delimiter);

// ---------- DATA/config.env ----------

const { DATA } = await import("../../paths");
const configFile = join(DATA, "config.env");
if (existsSync(configFile)) {
  for (const line of readFileSync(configFile, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] == null) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
}

// ---------- a port ----------

function freePort(from: number): number {
  for (let port = from; port < from + 100; port++) {
    try {
      Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() }).stop(true);
      return port;
    } catch {}
  }
  return 0;
}
process.env.PORT ||= String(freePort(8792));

// ---------- what the server borrows from the app ----------

(globalThis as any).catpadUpdater = {
  async check() {
    const r = await Updater.checkForUpdate();
    return { available: r.updateAvailable, version: r.version, error: r.error || undefined };
  },
  async download(progress: (percent: number) => void) {
    Updater.onStatusChange((e) => { if (e.details?.progress != null) progress(e.details.progress); });
    try { await Updater.downloadUpdate(); } finally { Updater.onStatusChange(null); }
    const info = Updater.updateInfo();
    if (!info.updateReady) throw new Error(info.error || "the update did not download");
  },
  apply: () => Updater.applyUpdate(),
};

(globalThis as any).catpadHost = {
  async openFile(): Promise<string | null> {
    const [path] = await Utils.openFileDialog({ startingFolder: join(home, "Downloads"), allowedFileTypes: "*", canChooseFiles: true, canChooseDirectory: false, allowsMultipleSelection: false });
    return path || null;
  },
  reveal: (path: string) => Utils.showItemInFolder(path),
  openUrl: (url: string) => Utils.openExternal(url),
};

// ---------- the server, and the window ----------

// One server per data directory (lock.ts). A copy that finds the lock taken
// stands down: quietly when it is another copy of this code in this same
// process, with a word to the user when catpad is already open.
const { claim } = await import("../../lock");
const { isMainThread, threadId } = await import("worker_threads");
let claimed = claim(DATA, Number(process.env.PORT));
// Held by this same process: Electrobun has started this code a second time
// (on Linux it sometimes does, in a fresh worker). Whether the first copy is
// still there is what decides: if its server answers, this copy stands down;
// if it does not within a few seconds, the first copy is gone and this one
// takes over.
if (!claimed.ok && claimed.here) {
  const answers = async () => {
    if (!claimed.ok && claimed.port) try { return (await fetch(`http://127.0.0.1:${claimed.port}/api/status`, { signal: AbortSignal.timeout(1000) })).ok; } catch {}
    return false;
  };
  let alive = false;
  for (let i = 0; i < 8 && !alive; i++) { alive = await answers(); if (!alive) await Bun.sleep(1000); }
  if (!alive) {
    try { (await import("fs")).unlinkSync(join(DATA, "server.lock")); } catch {}
    claimed = claim(DATA, Number(process.env.PORT));
  }
}
console.log(`catpad: pid ${process.pid}, ${isMainThread ? "main thread" : `worker ${threadId}`}, ${claimed.ok ? "runs the server" : "stands down"}`);
noteStart(claimed.ok ? "runs the server" : `stands down (lock: pid ${claimed.pid})`);
if (!claimed.ok) {
  if (!claimed.here) {
    await Utils.showMessageBox({
      type: "info",
      title: "catpad is already open",
      message: "catpad is already open.",
      detail: `Another catpad (process ${claimed.pid}) is working on the projects in ${DATA}. Use its window, or quit it first.`,
    });
    Utils.quit();
  }
  await new Promise(() => {}); // nothing more for this copy to do
}

const server = await import("../../server");

// ---------- the menu bar ----------
//
// An item with an `action` is a command for the page in the app's window
// (server.ts `command`, app.js `run`); the page does it the way its own
// buttons do. An item with a `role` is the system's: Edit's roles are what
// make copy and paste work in the webview at all. Accelerators are keys with
// Command. The browser and Linux get the same File and AI menus in the page.
const menu = (label: string, submenu: any[]) => ({ label, submenu });
const item = (label: string, action: string, accelerator?: string) => ({ label, action, ...(accelerator && { accelerator }) });
const line = { type: "separator" } as const;
ApplicationMenu.setApplicationMenu([
  menu("catpad", [{ role: "about" }, line, { role: "hide" }, { role: "hideOthers" }, { role: "showAll" }, line, { role: "quit" }]),
  menu("File", [
    item("New Project", "project-new", "n"),
    item("Open Example", "project-example"),
    item("Import Project…", "project-import", "o"),
    item("Export Project…", "project-export", "e"),
    line,
    item("Projects…", "projects-open", "p"),
    item("History…", "history-open", "y"),
    line,
    { role: "close" },
  ]),
  menu("Edit", [{ role: "undo" }, { role: "redo" }, line, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "delete" }, { role: "selectAll" }, line, item("Find…", "find", "f"), item("Find Next", "find-next", "g")]),
  menu("AI", [
    item("Connect Your Agent…", "agent-connect", "k"),
    line,
    item("Formalize the Notes", "quick-formalize"),
    item("Explore the Notes", "quick-explore"),
    item("Draw the Lean", "quick-draw"),
    line,
    item("Stop the Agent", "agent-stop"),
    item("New Conversation", "agent-new"),
  ]),
  menu("View", [
    item("Zoom In", "zoom-in", "="),
    item("Zoom Out", "zoom-out", "-"),
    item("Actual Size", "zoom-reset", "0"),
    line,
    item("Show or Hide the Notes", "notes-toggle", "b"),
    item("Fold All", "fold-all"),
    item("Unfold All", "unfold-all"),
    line,
    { role: "toggleFullScreen" },
  ]),
  menu("Window", [{ role: "minimize" }, { role: "zoom" }, line, { role: "bringAllToFront" }]),
]);
ApplicationMenu.on("application-menu-clicked", (e: any) => {
  const action = e?.data?.action;
  if (typeof action !== "string" || !action) return;
  if (action.startsWith("zoom-")) zoom(action.slice(5) as "in" | "out" | "reset");
  else server.command(action);
});

// ---------- the window ----------

const win = new BrowserWindow({
  title: "catpad",
  // `window=app`: this page gets the menu bar's commands, and does without menus of its own.
  url: `http://127.0.0.1:${process.env.PORT}/?window=app`,
  frame: { width: 1480, height: 920, x: 80, y: 60 },
});

// ---------- zoom ----------
//
// View → Zoom In, Zoom Out, Actual Size: the webview's own page zoom, as
// Safari's ⌘+ and ⌘−. The text and everything around it grow together and
// the page lays itself out again, so the editor's lines, the gutter and the
// diagrams' hit areas stay where they are drawn. The steps are Safari's, and
// the level is kept for the next start in DATA/window.json.
const STEPS = [0.5, 0.67, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3];
const windowFile = join(DATA, "window.json");
let level = 1;
try { const z = JSON.parse(readFileSync(windowFile, "utf8")).zoom; if (STEPS.includes(z)) level = z; } catch {}

function zoom(step: "in" | "out" | "reset") {
  const i = STEPS.indexOf(level);
  level = step === "reset" ? 1 : STEPS[Math.max(0, Math.min(STEPS.length - 1, i + (step === "in" ? 1 : -1)))];
  win.setPageZoom(level);
  try { writeFileSync(windowFile, JSON.stringify({ zoom: level }) + "\n"); } catch {}
}
// The page asks too (⌘+ with Shift, which the menu's ⌘= does not catch, and
// the app on Linux, which has no menu bar): server.ts `zoom` → here.
(globalThis as any).catpadHost.zoom = zoom;
if (level !== 1) win.setPageZoom(level);
