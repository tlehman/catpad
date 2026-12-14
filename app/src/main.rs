//! catpad, natively: a GPUI window on the catpad server's WebSocket.
//!
//!   catpad [--port N]       PORT also works; default 8792
//!
//! If nothing listens on the port, the app starts `./run.sh` from the
//! repository (CATPAD_ROOT, or found from the executable's path) and stops it
//! again on quit.

mod app;
mod lean_hl;
mod lsp;
mod math;
mod model;
mod net;
mod script;
mod server;

use gpui_kit::*;

fn port() -> u16 {
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--port" {
            if let Some(p) = args.next().and_then(|p| p.parse().ok()) {
                return p;
            }
        } else if let Some(p) = a.strip_prefix("--port=").and_then(|p| p.parse().ok()) {
            return p;
        }
    }
    std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8792)
}

fn main() {
    let port = port();
    let mut spawned = false;
    if !server::listening(port) {
        match server::root() {
            Some(root) => match server::spawn(&root, port) {
                Ok(pid) => {
                    eprintln!("catpad: nothing on :{port}, started {}/run.sh (pid {pid})", root.display());
                    spawned = true;
                }
                Err(e) => eprintln!("catpad: could not start {}/run.sh: {e}", root.display()),
            },
            None => eprintln!("catpad: nothing on :{port}, and no repository found to start the server from (set CATPAD_ROOT)"),
        }
    }
    // However the process ends, a server it started goes with it.
    for sig in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        unsafe {
            libc::signal(sig, on_signal as *const () as libc::sighandler_t);
        }
    }

    let (net, events) = net::Net::start(port);

    gpui_kit::application().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        app::load_zoom();
        dock_icon();
        app::bind_keys(cx);
        cx.on_app_quit(|_| async { server::stop() }).detach();
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let bounds = Bounds::centered(None, size(px(1500.), px(940.)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions { title: Some("catpad".into()), ..Default::default() }),
            ..Default::default()
        };
        gpui_kit::open_window(options, cx, move |window, cx| {
            cx.new(|cx| app::Catpad::new(net, events, port, spawned, window, cx))
        })
        .detach_and_log_err(cx);
        cx.activate(true);
    });
    server::stop();
}

/// The app is a bare executable, with no bundle to take an icon from: give the Dock catpad's.
#[cfg(target_os = "macos")]
#[allow(unexpected_cfgs)] // objc's macros ask about a feature of their own
fn dock_icon() {
    use objc::runtime::Object;
    use objc::{class, msg_send, sel, sel_impl};
    static PNG: &[u8] = include_bytes!("../assets/icon.png");
    unsafe {
        let data: *mut Object = msg_send![class!(NSData), dataWithBytes: PNG.as_ptr() as *const std::ffi::c_void length: PNG.len()];
        let image: *mut Object = msg_send![class!(NSImage), alloc];
        let image: *mut Object = msg_send![image, initWithData: data];
        if image.is_null() {
            return;
        }
        let app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
        let _: () = msg_send![app, setApplicationIconImage: image];
    }
}

#[cfg(not(target_os = "macos"))]
fn dock_icon() {}

extern "C" fn on_signal(_: libc::c_int) {
    server::stop();
    std::process::exit(0);
}
