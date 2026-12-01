// Cuts a release of catpad: the next semver version, its entry in
// CHANGELOG.md (the build log: every release, the day it was cut, the commit
// it was cut from, and the commits that went into it), a commit, and a tag.
// Pushing the tag starts .github/workflows/release.yml, which builds the
// macOS and Linux apps and publishes them as a GitHub release. The apps
// already out there find it and update themselves (update.ts).
//
//   bun run release patch        0.1.0 → 0.1.1
//   bun run release minor        0.1.0 → 0.2.0
//   bun run release major        0.1.0 → 1.0.0
//   bun run release 0.3.0-rc.1   exactly this (a pre-release: built and
//                                published, but no app updates to it)
//   ... --dry-run                say what would happen, change nothing
//
// Nothing is pushed. The last line says what to push.
import { spawnSync } from "bun";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const die = (msg: string): never => { console.error(`release: ${msg}`); process.exit(1); };
const bump = args.find((a) => !a.startsWith("--")) ?? die("say which: patch, minor, major, or a version such as 1.2.3. See the top of scripts/release.ts.");
const git = (...a: string[]) => {
  const p = spawnSync(["git", "-C", ROOT, ...a], { stdout: "pipe", stderr: "pipe" });
  return { ok: p.exitCode === 0, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
};

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const pkgPath = join(ROOT, "package.json");
const pkgText = readFileSync(pkgPath, "utf8");
const current: string = JSON.parse(pkgText).version;
const m = current.match(SEMVER) ?? die(`package.json's version ${current} is not semver`);
const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
const pre = !!m[4];
const next =
  bump === "major" ? `${maj + 1}.0.0`
  : bump === "minor" ? `${maj}.${min + 1}.0`
  // A patch after a pre-release is that release: 0.2.0-rc.1 → 0.2.0.
  : bump === "patch" ? (pre ? `${maj}.${min}.${pat}` : `${maj}.${min}.${pat + 1}`)
  : SEMVER.test(bump.replace(/^v/, "")) ? bump.replace(/^v/, "")
  : die(`${bump} is not patch, minor, major or a semver version`);
const tag = `v${next}`;

// The tree has to be what is released: committed, on main, and the tag new.
if (git("status", "--porcelain").out) die("the working tree has changes. Commit them first.");
const branch = git("rev-parse", "--abbrev-ref", "HEAD").out;
if (branch !== "main") die(`releases are cut from main, and this is ${branch}.`);
if (git("rev-parse", "-q", "--verify", `refs/tags/${tag}`).ok) die(`${tag} is already a tag.`);

// What went in: the commits since the last release's tag, or all of them for the first.
const last = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*");
const range = last.ok ? [`${last.out}..HEAD`] : [];
const commits = git("log", "--no-merges", "--format=%h\t%s", ...range).out.split("\n").filter(Boolean)
  .filter((l) => !/^\S+\tRelease v\d/.test(l));
const head = git("rev-parse", "--short", "HEAD").out;
const day = new Date().toISOString().slice(0, 10);

const entry = [
  `## ${tag} (${day})`,
  "",
  `Cut from \`${head}\`${last.ok ? `, ${commits.length} commit${commits.length === 1 ? "" : "s"} since ${last.out}` : ", the first release"}.`,
  "",
  ...(commits.length ? commits.map((l) => { const [h, s] = l.split("\t"); return `- ${s} (\`${h}\`)`; }) : ["- No changes but the version."]),
  "",
].join("\n");

const logPath = join(ROOT, "CHANGELOG.md");
let log = "";
try { log = readFileSync(logPath, "utf8"); } catch {}
const HEADER = "# Changelog\n\nEvery release of catpad, newest first. `scripts/release.ts` writes an entry when it cuts one; the release workflow attaches each platform's full build log and the files' SHA-256 sums to the GitHub release.\n\n";
const body = log.startsWith("# Changelog") ? log.slice(log.indexOf("\n## ") + 1 || log.length) : log;
const nextLog = HEADER + entry + "\n" + body.replace(/^\n+/, "");

console.log(`release: ${current} → ${next}${last.ok ? ` (last release ${last.out})` : ""}\n`);
console.log(entry);
if (dry) { console.log("release: dry run, nothing changed."); process.exit(0); }

writeFileSync(pkgPath, pkgText.replace(/("version":\s*")[^"]+(")/, `$1${next}$2`));
writeFileSync(logPath, nextLog);
const steps = [
  git("add", "package.json", "CHANGELOG.md"),
  git("commit", "-m", `Release ${tag}`),
  git("tag", "-a", tag, "-m", `catpad ${tag}`),
];
const bad = steps.find((s) => !s.ok);
if (bad) die(bad.err || bad.out);
console.log(`release: committed and tagged ${tag}. To build and publish it:\n\n  git push origin main ${tag}\n`);
