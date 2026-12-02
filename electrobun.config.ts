// catpad as a desktop app (Electrobun 2). `bun run app` runs it from this
// checkout, `bun run build` packages it for this machine's platform, and the
// release workflow (.github/workflows/release.yml) does that on macOS,
// Linux and Windows for every tag.
//
// The main process (src/main/index.ts) runs server.ts and opens a window on
// it, so the page is the same page run.sh serves. Everything the server reads
// at run time is copied in under catpad/ in the app's resources.
//
// The kit (Lean, Mathlib and the diagram tools: kit.ts) is not part of this
// build, so the bundle an installed app updates to stays small. It goes into
// what people download: scripts/appimage.sh puts it in the AppImage, and on
// macOS the disk image is a second build with CATPAD_BUNDLE_KIT set to the
// kit's archive, which then sits in the app at catpad/kit/.
//
// Updates: release.baseUrl is where the app looks for
// stable-<os>-<arch>-update.json and the bundles it names. GitHub serves the
// newest release's assets at .../releases/latest/download/<file>, and the
// release workflow uploads exactly those files, so the app always finds the
// newest one.
import type { ElectrobunConfig } from "electrobun";
import { basename } from "path";
import pkg from "./package.json";

const kit = process.env.CATPAD_BUNDLE_KIT;

// Signing and notarizing need an Apple Developer ID (and, to notarize, an App
// Store Connect API key or an Apple ID). The release workflow sets these from
// the repository's secrets when it has them. Without them the app is signed
// ad hoc (scripts/postwrap.ts), so macOS lets it open after asking once.
const signed = !!process.env.ELECTROBUN_DEVELOPER_ID;
const notarize = signed && !!(process.env.ELECTROBUN_APPLEAPIKEY || process.env.ELECTROBUN_APPLEID);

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
      "lean/lake-manifest.json": "catpad/lean/lake-manifest.json",
      ...(kit ? { [kit]: `catpad/kit/${basename(kit)}` } : {}),
    },
    mac: {
      codesign: signed,
      notarize,
      icons: "icon.iconset", // scripts/icon.ts draws it
    },
    win: {
      // The system's WebView2 (in every Windows 10 and 11), so the download stays small.
      icon: "assets/icon-256.png", // Windows icons are 256 px at most
    },
    linux: {
      // Chromium (CEF) comes inside the app, so it runs on any distribution
      // without asking for WebKitGTK, which many desktops do not have.
      bundleCEF: true,
      defaultRenderer: "cef",
      icon: "assets/icon-512.png",
    },
  },
  scripts: {
    postWrap: "scripts/postwrap.ts",
  },
  release: {
    baseUrl: "https://github.com/tlehman/catpad/releases/latest/download",
    // A patch is a diff against the release before, and GitHub's latest/
    // download only serves the newest release's files, so the app takes the
    // whole bundle each time.
    generatePatch: false,
  },
} satisfies ElectrobunConfig;
