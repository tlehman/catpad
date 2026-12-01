// catpad as a desktop app (Electrobun 2). `bun run app` runs it from this
// checkout, `bun run build` packages it for this machine's platform, and the
// release workflow (.github/workflows/release.yml) does that on macOS and
// Linux for every tag.
//
// The main process (src/main/index.ts) runs server.ts and opens a window on
// it, so the page is the same page run.sh serves. Everything the server reads
// at run time is copied in under catpad/ in the app's resources.
//
// Updates: release.baseUrl is where the app looks for
// stable-<os>-<arch>-update.json and the bundles it names. GitHub serves the
// newest release's assets at .../releases/latest/download/<file>, and the
// release workflow uploads exactly those files, so the app always finds the
// newest one.
import type { ElectrobunConfig } from "electrobun";
import pkg from "./package.json";

const signed = !!process.env.ELECTROBUN_DEVELOPER_ID;

export default {
  app: {
    name: "catpad",
    identifier: "inc.functorial.catpad",
    version: pkg.version,
  },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/main/index.ts" },
    copy: {
      "package.json": "catpad/package.json",
      "web": "catpad/web",
      "examples": "catpad/examples",
      "agent": "catpad/agent",
      "lean/Prelude.lean": "catpad/lean/Prelude.lean",
      "lean/lakefile.toml": "catpad/lean/lakefile.toml",
      "lean/lean-toolchain": "catpad/lean/lean-toolchain",
    },
    mac: {
      // Signing and notarizing need an Apple Developer ID. Without one the app
      // is unsigned, and macOS asks once before the first launch.
      codesign: signed,
      notarize: signed && !!process.env.ELECTROBUN_APPLEID,
    },
    linux: {
      // GTK WebKit, as the distribution ships it.
      bundleCEF: false,
    },
  },
  release: {
    baseUrl: "https://github.com/tlehman/catpad/releases/latest/download",
    // A patch is a diff against the release before, and GitHub's latest/
    // download only serves the newest release's files, so the app takes the
    // whole bundle each time.
    generatePatch: false,
  },
} satisfies ElectrobunConfig;
