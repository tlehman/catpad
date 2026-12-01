// One catpad server per data directory. Two would write the same project
// files and fight over the same port, so the first one claims DATA/server.lock
// and the others stand down: a second `run.sh`, the installed app while a
// development build runs on the same projects, or a second copy of the app's
// code started by its launcher.
//
// The lock names the process that holds it. A lock whose process is gone is
// stale and is taken over. A lock held by this same process means another
// copy of catpad's code in it (a second worker) already runs the server.
import { mkdirSync, openSync, readFileSync, unlinkSync, writeSync, closeSync } from "fs";
import { join } from "path";

export type Claim = { ok: true } | { ok: false; pid: number; port: number | null; here: boolean };

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };

export function claim(data: string, port: number): Claim {
  mkdirSync(data, { recursive: true });
  const path = join(data, "server.lock");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // wx: created by this call or not at all, so two starting at once cannot both win.
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, port, at: Date.now() }) + "\n");
      closeSync(fd);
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
      try { unlinkSync(path); } catch {} // stale: its process is gone
    }
  }
  return { ok: false, pid: -1, port: null, here: false };
}
