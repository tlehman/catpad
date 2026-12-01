// catpad's history: commits of the whole pad, in a local SQLite database.
//
// It is git's model, cut down to one document. A commit is a snapshot of the
// four things the page shows, taken together so that they agree with each
// other: the notes, the Lean buffer, the agent's conversation, and what Lean
// and TeX made of the buffer (its messages and its diagrams, SVG included).
// Every part is stored once, under the hash of its text, so a hundred commits
// that share their notes share one row. A commit names its parent, so the
// commits are a tree, and nothing in it is ever deleted.
//
// A branch is a name for a line of commits and points at its newest one, the
// tip. HEAD is the commit the pad was last saved as or restored to, and
// BRANCH is the branch a new commit goes on. Restoring a tip puts the pad on
// that branch again. Restoring a commit that is no branch's tip leaves it on
// none (git's detached HEAD), and the next commit starts a new branch there.
//
// A commit also keeps the agent backend's own state at that moment (for
// Claude Code, a session and the last message in it), so that a restore can
// give the agent exactly the context it had then and no more.
//
//   objects(hash, body)                                      the parts, by content
//   commits(id, parent, at, kind, message, branch, notes, code, log, checked, agent)
//   branches(name, tip, at)
//   refs(name, commit_id)                                    HEAD, BRANCH
import { Database } from "bun:sqlite";
import { createHash } from "crypto";

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 20);

// What Lean and TeX made of a buffer: derived from `code`, kept so that a
// restored commit shows its diagrams at once and not after a check.
export interface Check { ms: number; failed: boolean; messages: unknown[]; diagrams: { svg?: string; [k: string]: unknown }[] }
export interface Tree { notes: string; code: string; log: unknown[]; check: Check | null; agent: unknown }
// Who made a commit: the user typing (`edit`), the user drawing in the diagram
// pane (`diagram`), the agent's turn (`agent`), or the user pressing Commit (`manual`).
export type Kind = "edit" | "diagram" | "agent" | "manual";
export interface Commit { id: string; parent: string | null; at: number; kind: Kind; message: string; branch: string }
export interface Branch { name: string; tip: string; at: number }

interface Row extends Commit { notes: string; code: string; log: string; checked: string | null; agent: string | null }

// How many lines went in and came out, counting lines as a bag: cheap, and right about what a reader wants to know.
function lineStat(a: string, b: string): string {
  const bag = new Map<string, number>();
  for (const l of a.split("\n")) bag.set(l, (bag.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of b.split("\n")) {
    const n = bag.get(l) ?? 0;
    if (n > 0) bag.set(l, n - 1); else added++;
  }
  let removed = 0;
  for (const n of bag.values()) removed += n;
  return `+${added} −${removed}`;
}

export class History {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS objects (hash TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS commits (
        id TEXT PRIMARY KEY, parent TEXT, at INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL,
        notes TEXT NOT NULL, code TEXT NOT NULL, log TEXT NOT NULL, checked TEXT);
      CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, commit_id TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS branches (name TEXT PRIMARY KEY, tip TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
    `);
    // A database from before there were branches: its commits are all on main.
    const cols = new Set((this.db.query("PRAGMA table_info(commits)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("branch")) this.db.exec("ALTER TABLE commits ADD COLUMN branch TEXT NOT NULL DEFAULT 'main'");
    if (!cols.has("agent")) this.db.exec("ALTER TABLE commits ADD COLUMN agent TEXT");
    if (this.head && !this.branches().length) {
      this.db.query("INSERT INTO branches (name, tip, at) VALUES ('main', ?, ?)").run(this.head, Date.now());
      this.setRef("BRANCH", "main");
    }
  }

  close() { this.db.close(); }

  private ref(name: string): string | null {
    return (this.db.query("SELECT commit_id FROM refs WHERE name = ?").get(name) as { commit_id: string } | null)?.commit_id ?? null;
  }
  private setRef(name: string, value: string | null) {
    if (value == null) this.db.query("DELETE FROM refs WHERE name = ?").run(name);
    else this.db.query("INSERT INTO refs (name, commit_id) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET commit_id = excluded.commit_id").run(name, value);
  }

  private put(body: string): string {
    const hash = sha(body);
    this.db.query("INSERT OR IGNORE INTO objects (hash, body) VALUES (?, ?)").run(hash, body);
    return hash;
  }
  private body(hash: string): string {
    return (this.db.query("SELECT body FROM objects WHERE hash = ?").get(hash) as { body: string } | null)?.body ?? "";
  }
  private row(id: string | null): Row | null {
    return id ? (this.db.query("SELECT * FROM commits WHERE id = ?").get(id) as Row | null) : null;
  }

  // A diagram's SVG is most of a check's bytes and rarely changes, so it is an object of its own.
  private putCheck(c: Check | null): string | null {
    if (!c) return null;
    return this.put(JSON.stringify({ ...c, diagrams: c.diagrams.map((d) => (d.svg ? { ...d, svg: this.put(d.svg) } : d)) }));
  }
  private getCheck(hash: string | null): Check | null {
    if (!hash) return null;
    try {
      const c = JSON.parse(this.body(hash)) as Check;
      return { ...c, diagrams: c.diagrams.map((d) => (d.svg ? { ...d, svg: this.body(d.svg) } : d)) };
    } catch { return null; }
  }

  get head(): string | null { return this.ref("HEAD"); }
  // The branch the next commit goes on, or null when HEAD is no branch's tip.
  get branch(): string | null { return this.ref("BRANCH"); }
  // In the order they were started, which is the order of their lanes in the picture.
  branches(): Branch[] {
    return this.db.query("SELECT name, tip, at FROM branches ORDER BY at, name").all() as Branch[];
  }

  // Moves HEAD to a commit. On a branch's tip the pad is on that branch again.
  // Anywhere else it is on none, and the next commit starts a branch from here.
  checkout(id: string) {
    this.db.transaction(() => {
      const own = this.row(id)?.branch;
      const at = this.branches().filter((b) => b.tip === id);
      this.setRef("HEAD", id);
      this.setRef("BRANCH", (at.find((b) => b.name === own) ?? at[0])?.name ?? null);
    })();
  }

  private freshBranch(): string {
    const taken = new Set(this.branches().map((b) => b.name));
    if (!taken.has("main")) return "main";
    for (let n = taken.size + 1; ; n++) if (!taken.has(`branch-${n}`)) return `branch-${n}`;
  }

  // Returns why not, or null when the branch has its new name.
  renameBranch(from: string, to: string): string | null {
    to = to.trim().replace(/\s+/g, "-").slice(0, 40);
    if (!to) return "A branch needs a name.";
    if (to === from) return null;
    const all = this.branches();
    if (!all.some((b) => b.name === from)) return `There is no branch named ${from}.`;
    if (all.some((b) => b.name === to)) return `There is already a branch named ${to}.`;
    this.db.transaction(() => {
      this.db.query("UPDATE branches SET name = ? WHERE name = ?").run(to, from);
      this.db.query("UPDATE commits SET branch = ? WHERE branch = ?").run(to, from);
      if (this.branch === from) this.setRef("BRANCH", to);
    })();
    return null;
  }

  // Saves `tree` on top of HEAD and moves HEAD to it: on HEAD's branch if HEAD
  // is its tip, and otherwise on a new branch that starts here. Returns null
  // when there is nothing to commit: the notes, the buffer and the
  // conversation are HEAD's. The check and the agent's state follow from
  // those, so alone they are not a change: they are filled in on HEAD.
  commit(tree: Tree, kind: Kind, message?: string): Commit | null {
    return this.db.transaction(() => {
      const parent = this.row(this.head);
      const notes = this.put(tree.notes), code = this.put(tree.code), log = this.put(JSON.stringify(tree.log));
      const checked = this.putCheck(tree.check);
      const agent = tree.agent == null ? null : this.put(JSON.stringify(tree.agent));
      if (parent && parent.notes === notes && parent.code === code && parent.log === log) {
        if (checked && checked !== parent.checked) this.db.query("UPDATE commits SET checked = ? WHERE id = ?").run(checked, parent.id);
        if (agent && agent !== parent.agent) this.db.query("UPDATE commits SET agent = ? WHERE id = ?").run(agent, parent.id);
        return null;
      }
      const at = Date.now();
      const said = message?.trim() || this.describe(parent, { notes, code, log }, tree);
      const on = this.branches().find((b) => b.name === this.branch);
      const branch = parent && on && on.tip === parent.id ? on.name : this.freshBranch();
      const c: Commit = { id: sha([parent?.id ?? "", notes, code, log, at].join("\n")), parent: parent?.id ?? null, at, kind, message: said, branch };
      this.db.query("INSERT INTO commits (id, parent, at, kind, message, branch, notes, code, log, checked, agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(c.id, c.parent, c.at, c.kind, c.message, branch, notes, code, log, checked, agent);
      this.db.query("INSERT INTO branches (name, tip, at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET tip = excluded.tip").run(branch, c.id, at);
      this.setRef("HEAD", c.id);
      this.setRef("BRANCH", branch);
      return c;
    })();
  }

  // Gives a commit the message its author meant for it. The pad commits
  // itself, so by the time someone writes a message the commit may exist.
  rename(id: string, message: string) {
    this.db.query("UPDATE commits SET message = ?, kind = 'manual' WHERE id = ?").run(message.trim(), id);
  }

  // A commit message for a commit nobody wrote one for: which parts changed.
  private describe(parent: Row | null, h: { notes: string; code: string; log: string }, tree: Tree): string {
    if (!parent) return "Start";
    const parts: string[] = [];
    if (h.code !== parent.code) parts.push(`Lean (${lineStat(this.body(parent.code), tree.code)})`);
    if (h.notes !== parent.notes) parts.push("notes");
    if (h.log !== parent.log) parts.push(tree.log.length ? "conversation" : "new conversation");
    return "Edit " + parts.join(", ");
  }

  get(id: string): (Commit & Tree) | null {
    const r = this.row(id);
    if (!r) return null;
    let log: unknown[] = [];
    try { log = JSON.parse(this.body(r.log)); } catch {}
    let agent: unknown = null;
    try { if (r.agent) agent = JSON.parse(this.body(r.agent)); } catch {}
    return { id: r.id, parent: r.parent, at: r.at, kind: r.kind, message: r.message, branch: r.branch, notes: this.body(r.notes), code: this.body(r.code), log, check: this.getCheck(r.checked), agent };
  }

  // The commits of every branch, newest first.
  list(limit = 500): Commit[] {
    return this.db.query("SELECT id, parent, at, kind, message, branch FROM commits ORDER BY at DESC, rowid DESC LIMIT ?").all(limit) as Commit[];
  }
}
