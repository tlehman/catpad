//! The server, when nobody runs it: `./run.sh` in the repository, started by
//! the app and stopped with it.

use std::net::{SocketAddr, TcpStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

static CHILD: Mutex<Option<Child>> = Mutex::new(None);

/// Whether something listens on the port.
pub fn listening(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

/// The repository: `CATPAD_ROOT`, else the first ancestor of the executable
/// (or of this crate's source) that has `run.sh` and `server.ts`.
pub fn root() -> Option<PathBuf> {
    let is_root = |p: &Path| p.join("run.sh").is_file() && p.join("server.ts").is_file();
    if let Ok(r) = std::env::var("CATPAD_ROOT") {
        let p = PathBuf::from(r);
        if is_root(&p) {
            return Some(p);
        }
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        starts.push(exe);
    }
    starts.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    for s in starts {
        for a in s.ancestors() {
            if is_root(a) {
                return Some(a.to_path_buf());
            }
        }
    }
    None
}

/// Starts `./run.sh` with PORT set, in a process group of its own so that
/// stopping it stops bun and Lean too. Its output goes to this process's.
pub fn spawn(root: &Path, port: u16) -> std::io::Result<u32> {
    let child = Command::new(root.join("run.sh"))
        .current_dir(root)
        .env("PORT", port.to_string())
        .stdin(Stdio::null())
        .process_group(0)
        .spawn()?;
    let pid = child.id();
    *CHILD.lock().unwrap() = Some(child);
    Ok(pid)
}

/// Whether the server this app started has exited by itself (run.sh failed,
/// or another catpad has the data directory), with its exit status.
pub fn exited() -> Option<String> {
    let mut c = CHILD.lock().ok()?;
    let child = c.as_mut()?;
    match child.try_wait() {
        Ok(Some(status)) => Some(status.to_string()),
        _ => None,
    }
}

/// Stops the server this app started, if it did. Others are left alone.
pub fn stop() {
    let Some(mut child) = CHILD.lock().ok().and_then(|mut c| c.take()) else { return };
    let pgid = child.id() as i32;
    unsafe {
        libc::kill(-pgid, libc::SIGTERM);
    }
    for _ in 0..30 {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    unsafe {
        libc::kill(-pgid, libc::SIGKILL);
    }
    let _ = child.wait();
}
