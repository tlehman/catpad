# Changelog

Every release of catpad, newest first. `scripts/release.ts` writes an entry when it cuts one; the release workflow attaches each platform's full build log and the files' SHA-256 sums to the GitHub release.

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

