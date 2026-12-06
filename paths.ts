// Where catpad's files are, kept apart so a `git pull` never touches what the
// user made:
//
//   ROOT  what comes with catpad: web/, examples/, agent/*.md, lean/Prelude.lean.
//         The repository.
//   DATA  what catpad keeps for itself: its settings and the agent's choice.
//         CATPAD_DATA, or the platform's place for application data.
//   PROJECTS  what the user makes: the projects and their histories, where
//         the user can find them. CATPAD_PROJECTS, or ~/catpad. With
//         CATPAD_DATA set and CATPAD_PROJECTS not, DATA/projects: whoever
//         moves catpad's data somewhere of their own gets all of it there.
//         Not ~/Documents: a synced Documents folder is no place for a
//         database that is being written.
import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export const ROOT = import.meta.dir;

function dataDir(): string {
  if (process.env.CATPAD_DATA) return process.env.CATPAD_DATA;
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "catpad");
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "catpad");
}
export const DATA = dataDir();
export const PROJECTS = process.env.CATPAD_PROJECTS || (process.env.CATPAD_DATA ? join(DATA, "projects") : join(homedir(), "catpad"));

// catpad's version, semver, from package.json.
export const VERSION: string = (() => {
  try { return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? "0.0.0"; } catch { return "0.0.0"; }
})();
