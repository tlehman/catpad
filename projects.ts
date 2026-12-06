// catpad's projects. A project is one pad: its name, its notes and its Lean
// buffer, plus the history of how they got there.
//
// On disk, under PROJECTS/<id>/ (paths.ts: ~/catpad unless told otherwise):
//
//   project.catpad   the project file: what the pad is now (see ProjectFile)
//   history.db       its commits (history.ts)
//
// and DATA/state.json says which project was open last.
//
// A `.catpad` file is the same JSON as project.catpad, so a project leaves
// catpad as one file (Export) and comes back as one (Import, or the example).
// The history stays behind: it is the project's working memory, not its
// content.
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";

export const FORMAT = "catpad-project";
export const FORMAT_VERSION = 1;

// What a .catpad file holds.
export interface ProjectFile { format: typeof FORMAT; version: number; name: string; notes: string; code: string }
export interface ProjectInfo { id: string; name: string; updated: number }

const clean = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, 80);

// The parts of a .catpad file's text, or why it is not one.
export function parseProject(text: string): { name: string; notes: string; code: string } | { error: string } {
  let j: any;
  try { j = JSON.parse(text); } catch { return { error: "This is not a catpad project file: it is not JSON." }; }
  if (j?.format !== FORMAT) return { error: `This is not a catpad project file: it has no "format": "${FORMAT}".` };
  if (typeof j.version !== "number" || j.version > FORMAT_VERSION) return { error: `This project file is version ${j.version}, and this catpad reads up to version ${FORMAT_VERSION}. Update catpad to open it.` };
  if (typeof j.notes !== "string" || typeof j.code !== "string") return { error: "This project file has no notes or no code." };
  return { name: clean(String(j.name ?? "")) || "Untitled", notes: j.notes, code: j.code };
}

export function serializeProject(p: { name: string; notes: string; code: string }): string {
  const file: ProjectFile = { format: FORMAT, version: FORMAT_VERSION, name: p.name, notes: p.notes, code: p.code };
  return JSON.stringify(file, null, 2) + "\n";
}

// Writes `path` whole or not at all: a crash mid-write leaves the old file.
// The temporary file is this write's own, so two writers never share one.
function writeAtomic(path: string, text: string) {
  const part = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
  writeFileSync(part, text);
  renameSync(part, path);
}

export class Projects {
  private statePath: string;

  // `data` is where catpad keeps its own files, `dir` where the projects are.
  constructor(private data: string, private dir = join(data, "projects")) {
    this.statePath = join(data, "state.json");
    this.moveIn(join(data, "projects"));
    mkdirSync(this.dir, { recursive: true });
  }

  // The projects used to be in DATA/projects. They move to where they are
  // kept now, once: only while nothing is there yet, so nothing is ever
  // written over. If the move fails they stay where they were, and so does
  // catpad.
  private moveIn(old: string) {
    if (old === this.dir || !existsSync(old) || !readdirSync(old).length) return;
    if (existsSync(this.dir) && readdirSync(this.dir).length) {
      console.error(`projects: ${old} still holds projects from an older catpad, and ${this.dir} has projects too. Using ${this.dir}; move the old ones in by hand if you want them.`);
      return;
    }
    try {
      mkdirSync(dirname(this.dir), { recursive: true });
      try { rmSync(this.dir, { recursive: true, force: true }); renameSync(old, this.dir); }
      catch { cpSync(old, this.dir, { recursive: true }); rmSync(old, { recursive: true, force: true }); } // another volume
      console.log(`projects: moved from ${old} to ${this.dir}`);
    } catch (e: any) {
      console.error(`projects: could not move ${old} to ${this.dir} (${e?.message ?? e}). Staying in ${old}.`);
      this.dir = old;
    }
  }

  get where() { return this.dir; }
  private path(id: string) { return join(this.dir, id); }
  private file(id: string) { return join(this.path(id), "project.catpad"); }
  dbPath(id: string) { return join(this.path(id), "history.db"); }
  exists(id: string) { return /^[a-z0-9-]+$/.test(id) && existsSync(this.file(id)); }

  list(): ProjectInfo[] {
    const out: ProjectInfo[] = [];
    for (const id of readdirSync(this.dir)) {
      if (!this.exists(id)) continue;
      try {
        const p = parseProject(readFileSync(this.file(id), "utf8"));
        if ("error" in p) continue;
        out.push({ id, name: p.name, updated: statSync(this.file(id)).mtimeMs });
      } catch {}
    }
    return out.sort((a, b) => b.updated - a.updated);
  }

  get current(): string | null {
    try {
      const id = JSON.parse(readFileSync(this.statePath, "utf8")).current;
      return typeof id === "string" && this.exists(id) ? id : null;
    } catch { return null; }
  }
  set current(id: string | null) {
    writeAtomic(this.statePath, JSON.stringify({ current: id }) + "\n");
  }

  // A name nobody has yet: "Untitled", "Untitled 2", ...
  freshName(base = "Untitled"): string {
    const taken = new Set(this.list().map((p) => p.name));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
  }

  create(p: { name: string; notes: string; code: string }): ProjectInfo {
    const name = clean(p.name) || this.freshName();
    const slug = name.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "project";
    let id = slug;
    for (let n = 2; existsSync(this.path(id)); n++) id = `${slug}-${n}`;
    mkdirSync(this.path(id), { recursive: true });
    writeAtomic(this.file(id), serializeProject({ name, notes: p.notes, code: p.code }));
    return { id, name, updated: Date.now() };
  }

  read(id: string): { name: string; notes: string; code: string } {
    const p = parseProject(readFileSync(this.file(id), "utf8"));
    if ("error" in p) throw new Error(`${this.file(id)}: ${p.error}`);
    return p;
  }

  // Saves what the pad is now. Only when it changed, so the file's time says when the project was last worked on.
  write(id: string, p: { name?: string; notes: string; code: string }) {
    if (!this.exists(id)) return;
    const was = this.read(id);
    const text = serializeProject({ name: p.name ?? was.name, notes: p.notes, code: p.code });
    if (text !== serializeProject(was)) writeAtomic(this.file(id), text);
  }

  rename(id: string, name: string): string | null {
    name = clean(name);
    if (!name) return "A project needs a name.";
    if (!this.exists(id)) return "That project is gone.";
    const p = this.read(id);
    writeAtomic(this.file(id), serializeProject({ ...p, name }));
    return null;
  }

  // Before there were projects, the one pad's history was catpad.db next to
  // server.ts. It becomes a project of its own, once. VACUUM INTO copies it
  // with whatever is still in its write-ahead log.
  adoptLegacy(db: string): ProjectInfo | null {
    if (!existsSync(db) || this.list().length) return null;
    const p = this.create({ name: "catpad", notes: "", code: "" });
    try {
      const src = new Database(db, { readonly: true });
      src.exec(`VACUUM INTO '${this.dbPath(p.id).replace(/'/g, "''")}'`);
      src.close();
    } catch (e: any) {
      console.error(`projects: could not copy the history in ${db}: ${e?.message ?? e}`);
    }
    return p;
  }
}
