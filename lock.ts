// One catpad server per data directory. Two would write the same project
// files and fight over the same port, so the first one claims DATA/server.lock
// and the others stand down: a second `run.sh`, the installed app while a
// development build runs on the same projects, or a second copy of the app's
// code started by its launcher.
//
// The lock names the process that holds it. A lock whose process is gone is
// stale and is taken over. A lock held by this same process means another
// copy of catpad's code in it (a second worker) already runs the server.
import { linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";

export type Claim = { ok: true } | { ok: false; pid: number; port: number | null; here: boolean };

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };

export function claim(data: string, port: number): Claim {
  mkdirSync(data, { recursive: true });
  const path = join(data, "server.lock");
  for (let attempt = 0; attempt < 3; attempt++) {
    // The lock is written whole to a file of this process's own, then linked
    // into place: link fails when the lock is there, so two starting at once
    // cannot both win, and nobody ever reads a lock that is half written.
    const mine = `${path}.${process.pid}`;
    try {
      writeFileSync(mine, JSON.stringify({ pid: process.pid, port, at: Date.now() }) + "\n");
      try { linkSync(mine, path); } finally { try { unlinkSync(mine); } catch {} }
      const release = () => {
        try { if (JSON.parse(readFileSync(path, "utf8")).pid === process.pid) unlinkSync(path); } catch {}
      };
      process.on("exit", release);
      return { ok: true };
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      let held: { pid?: number; port?: number } = {};
      try { held = JSON.parse(readFileSync(path, "utf8")); } catch {}
      if (typeof held.pid === "number" && (held.pid === process.pid || alive(held.pid)))
        return { ok: false, pid: held.pid, port: held.port ?? null, here: held.pid === process.pid };
      // Unreadable and new: a catpad from before this way of writing it, still writing. Not stale.
      if (typeof held.pid !== "number") { try { if (Date.now() - statSync(path).mtimeMs < 5000) return { ok: false, pid: -1, port: null, here: false }; } catch {} }
      try { unlinkSync(path); } catch {} // stale: its process is gone
    }
  }
  return { ok: false, pid: -1, port: null, here: false };
}
