// Runs catpad's first-start setup (setup.ts) on a clean machine, the way the
// app does it, and checks that what it installed works: elan answers, and
// tectonic and pdftocairo draw a diagram into an SVG. The release workflow
// runs it on each platform, so a release whose setup is broken is never
// published. Mathlib (several GB) is left out: it is `lake update`, which
// elan's own tests cover.
//
//   CATPAD_DATA=$(mktemp -d) bun scripts/setup-check.ts
import { spawnSync } from "bun";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

if (!process.env.CATPAD_DATA) {
  console.error("setup-check: set CATPAD_DATA to an empty directory, so this does not touch your own catpad");
  process.exit(2);
}
const { install, requirements } = await import("../setup");

const show = () => console.log(requirements().map((r) => `  ${r.ok ? "✓" : r.optional ? "-" : "✗"} ${r.id}: ${r.name}`).join("\n"));
console.log("before:"); show();
for (const id of ["lean", "draw"]) {
  const t = Date.now();
  const err = await install(id, (line) => console.log(`  [${id}] ${line}`));
  if (err) { console.error(`setup-check: ${id}: ${err}`); process.exit(1); }
  console.log(`setup-check: ${id} installed in ${((Date.now() - t) / 1000).toFixed(0)} s`);
}
console.log("after:"); show();

const ok = (cmd: string[], cwd?: string) => {
  const bin = Bun.which(cmd[0], { PATH: process.env.PATH });
  if (!bin) { console.error(`setup-check: ${cmd[0]} is not on PATH`); process.exit(1); }
  const r = spawnSync([bin, ...cmd.slice(1)], { cwd, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  if (r.exitCode !== 0) { console.error(`setup-check: ${cmd.join(" ")} failed (exit ${r.exitCode}):\n${out}`); process.exit(1); }
  return out;
};
console.log(ok(["elan", "--version"]).trim());
console.log(ok(["tectonic", "--version"]).trim());
const dir = mkdtempSync(join(tmpdir(), "catpad-check-"));
writeFileSync(join(dir, "d.tex"), "\\documentclass[tikz,border=8pt]{standalone}\n\\usepackage{amsmath,amssymb}\n\\usetikzlibrary{cd}\n\\begin{document}\n\\begin{tikzcd} A \\arrow[r, \"f\"] \\arrow[d] & B \\arrow[d, \"g\"] \\\\ C \\arrow[r] & D \\end{tikzcd}\n\\end{document}\n");
ok(["tectonic", "--reruns", "0", "--chatter", "minimal", "d.tex"], dir);
ok(["pdftocairo", "-svg", "d.pdf", "d.svg"], dir);
const svg = readFileSync(join(dir, "d.svg"), "utf8");
if (!svg.includes("<svg")) { console.error("setup-check: pdftocairo made no SVG"); process.exit(1); }
console.log(`setup-check: a diagram drew (${svg.length} bytes of SVG). Setup works on ${process.platform}-${process.arch}.`);
