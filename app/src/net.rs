//! The wire: one WebSocket to the server, kept open, on a thread of its own.
//!
//! The UI never blocks on the network. It hands JSON to `Net::send` (an
//! unbounded channel into a tokio runtime on a background thread), and gets
//! `NetEvent`s back on a futures channel that a GPUI task drains on the main
//! thread. When the socket drops, the thread connects again every 700 ms.
//! While Lean is not up yet, it asks `/api/status` once a second, as the page
//! does, and says when Lean is ready.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use futures::{SinkExt, StreamExt, channel::mpsc as fmpsc};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc as tmpsc;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest, http::HeaderValue};

#[derive(Debug)]
pub enum NetEvent {
    Connected,
    Disconnected,
    Msg(Value),
    /// What `/api/status` said while Lean was not ready.
    LeanStatus { ready: bool, error: Option<String>, note: Option<String> },
}

#[derive(Clone)]
pub struct Net {
    tx: tmpsc::UnboundedSender<String>,
    connected: Arc<AtomicBool>,
}

impl Net {
    /// Starts the thread. Events arrive on the returned receiver.
    pub fn start(port: u16) -> (Net, fmpsc::UnboundedReceiver<NetEvent>) {
        let (tx, rx) = tmpsc::unbounded_channel::<String>();
        let (ev_tx, ev_rx) = fmpsc::unbounded::<NetEvent>();
        let connected = Arc::new(AtomicBool::new(false));
        let c2 = connected.clone();
        std::thread::Builder::new()
            .name("catpad-net".into())
            .spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("tokio runtime");
                rt.block_on(run(port, rx, ev_tx, c2));
            })
            .expect("net thread");
        (Net { tx, connected }, ev_rx)
    }

    /// Sends a message if the socket is open; drops it otherwise (the page does the same).
    pub fn send(&self, v: Value) -> bool {
        if !self.connected.load(Ordering::Relaxed) {
            return false;
        }
        self.tx.send(v.to_string()).is_ok()
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }
}

async fn run(
    port: u16,
    mut out: tmpsc::UnboundedReceiver<String>,
    ev: fmpsc::UnboundedSender<NetEvent>,
    connected: Arc<AtomicBool>,
) {
    let polling = Arc::new(AtomicBool::new(false));
    loop {
        let url = format!("ws://127.0.0.1:{port}/ws");
        let mut req = url.into_client_request().expect("request");
        // The server takes the socket only from its own origin.
        req.headers_mut().insert(
            "Origin",
            HeaderValue::from_str(&format!("http://127.0.0.1:{port}")).unwrap(),
        );
        match tokio_tungstenite::connect_async(req).await {
            Ok((ws, _)) => {
                // Anything queued while the socket was down is about a page state that is gone.
                while out.try_recv().is_ok() {}
                connected.store(true, Ordering::Relaxed);
                let _ = ev.unbounded_send(NetEvent::Connected);
                let (mut sink, mut stream) = ws.split();
                loop {
                    tokio::select! {
                        m = stream.next() => match m {
                            Some(Ok(Message::Text(t))) => {
                                let Ok(v) = serde_json::from_str::<Value>(t.as_str()) else { continue };
                                if v.get("type").and_then(Value::as_str) == Some("status") {
                                    // Lean's state changed: ask until it is up, as the page does.
                                    if !polling.swap(true, Ordering::SeqCst) {
                                        tokio::spawn(poll_status(port, ev.clone(), polling.clone()));
                                    }
                                }
                                let _ = ev.unbounded_send(NetEvent::Msg(v));
                            }
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                            Some(Ok(_)) => {}
                        },
                        o = out.recv() => match o {
                            Some(s) => { if sink.send(Message::text(s)).await.is_err() { break; } }
                            None => return,
                        }
                    }
                }
                connected.store(false, Ordering::Relaxed);
                let _ = ev.unbounded_send(NetEvent::Disconnected);
            }
            Err(_) => {}
        }
        if ev.is_closed() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(700)).await;
    }
}

async fn poll_status(port: u16, ev: fmpsc::UnboundedSender<NetEvent>, polling: Arc<AtomicBool>) {
    loop {
        if let Some(v) = http_get_json(port, "/api/status").await {
            let ready = v.get("ready").and_then(Value::as_bool).unwrap_or(false);
            let error = v.get("error").and_then(Value::as_str).map(str::to_owned);
            let note = v.get("note").and_then(Value::as_str).map(str::to_owned);
            let done = ready || error.is_some();
            let _ = ev.unbounded_send(NetEvent::LeanStatus { ready, error, note });
            if done {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
    }
    polling.store(false, Ordering::SeqCst);
}

/// A plain HTTP/1.0 GET of a small JSON document on the loopback.
async fn http_get_json(port: u16, path: &str) -> Option<Value> {
    let fut = async {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        let req = format!("GET {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        s.write_all(req.as_bytes()).await.ok()?;
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).await.ok()?;
        let text = String::from_utf8_lossy(&buf);
        let body = text.split_once("\r\n\r\n")?.1;
        serde_json::from_str(body).ok()
    };
    tokio::time::timeout(Duration::from_secs(3), fut).await.ok().flatten()
}
