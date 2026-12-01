// Where catpad's files are. Two kinds, kept apart so the app can be replaced
// by an update without touching what the user made:
//
//   ROOT  what ships with catpad: web/, examples/, agent/*.md, lean/Prelude.lean.
//         The repository when run from source, the app's resources in the app
//         (the main process sets CATPAD_ROOT).
//   DATA  what the user makes: the projects and their histories.
//         CATPAD_DATA, or the platform's place for application data.
import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export const ROOT = process.env.CATPAD_ROOT || import.meta.dir;

function dataDir(): string {
  if (process.env.CATPAD_DATA) return process.env.CATPAD_DATA;
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "catpad");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "catpad");
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "catpad");
}
export const DATA = dataDir();

// catpad's version, semver, from package.json (which `scripts/release.ts` bumps).
export const VERSION: string = (() => {
  try { return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? "0.0.0"; } catch { return "0.0.0"; }
})();

// Whether this is the desktop app (the main process says so) or a source checkout run by run.sh.
export const IN_APP = process.env.CATPAD_APP === "1";
