# Changelog

Every release of catpad, newest first. `scripts/release.ts` writes an entry when it cuts one; the release workflow attaches each platform's full build log and the files' SHA-256 sums to the GitHub release.

## v0.2.0 (2026-12-01)

Cut from `d425a19`, 8 commits since v0.1.0.

- Smoke test on Windows: start the installed app as its shortcut does (`de14497`)
- Windows: one-line PowerShell installer; smoke test unpacks the zip as it does (`82025f7`)
- Smoke test on Windows: run the installer from the Setup zip, as a user does (`5ccabed`)
- Windows icon at 256 px; Windows' own tar for zips; smoke test keeps its display while the installer hands over (`42dce06`)
- Release: Windows build; first start installs Lean and the diagram tools by itself; Linux starts once (`2b46661`)
- App: record each start of its code; smoke test prints it (`a81ecee`)
- App: a second copy in the same process takes over when the first is gone (`1a91711`)
- One server per data directory; atomic writes never share a temporary file (`4f06068`)

## v0.1.0 (2026-12-01)

Cut from `dc0f5c7`, the first release.

- Smoke test: diagnostics never fail the run (`dc0f5c7`)
- Smoke test: show what is listening (`2de71de`)
- Linux: AppRun installs the app where it updates itself, then starts it; bubblewrap in setup (`ac26bde`)
- Smoke test: wait for the server, not the launcher; README: install from the release (`6c668c9`)
- Release: build Linux on Ubuntu 24.04 (the launcher needs glibc 2.36); one-line installer (`88f944b`)
- Release: start each packaged app and check catpad answers before publishing (`443b90e`)
- Set up catpad on first start; macOS runner; AppImage only on Linux (`e632440`)
- View menu with zoom, app icon, signed and packaged releases (`2547b00`)
- Projects, line links, menus, agent connection, desktop app, releases (`ae923ad`)
- Add GitHub Pages workflow (`b64d562`)
- add feedback that agent is working (`c4fd979`)
- UX improvements (`cf1ae65`)
- Add diagram drawing and type tetris Lean/Agent resolution (`1f86ce7`)
- Add DAG view for history (`7daceda`)
- initial commit (`43dd95d`)

