// Runs after Electrobun has made the app bundle and before it packs it into
// the disk image (electrobun.config.ts: scripts.postWrap).
//
// On macOS without a Developer ID, the bundle is signed ad hoc. An app with
// no signature at all, once downloaded, is refused as "damaged"; one signed
// ad hoc is an app "from an unidentified developer", which opens after the
// user says so once. With a Developer ID, Electrobun signs and notarizes it
// itself, and this does nothing.
import { spawnSync } from "bun";

const app = process.env.ELECTROBUN_WRAPPER_BUNDLE_PATH;
if (process.platform !== "darwin" || process.env.ELECTROBUN_DEVELOPER_ID || !app) process.exit(0);

const r = spawnSync(["codesign", "--force", "--deep", "--sign", "-", app], { stdout: "inherit", stderr: "inherit" });
if (r.exitCode !== 0) {
  console.error(`postwrap: ad hoc signing ${app} failed`);
  process.exit(1);
}
console.log(`postwrap: signed ${app} ad hoc (no Developer ID)`);
