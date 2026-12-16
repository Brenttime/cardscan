//! The cardscan-lab service entry point (plan §5 C4).
//!
//! A localhost-only Axum harness that reaches behavioural parity with
//! `server.py`'s cardscan API so the Python service can be retired once
//! rollback is rehearsed. Python stays the default until then; this binary is
//! never a production server and never binds beyond loopback unless
//! `SCANLAB_HOST` says otherwise.
//!
//! Configuration (all optional):
//! - `SCANLAB_ROOT` — repository root holding `snapshot/`, `static/`, `app/`
//!   and `workspace/`. Defaults to the working directory.
//! - `SCANLAB_HOST` — bind address. Defaults to `127.0.0.1` (localhost).
//! - `SCANLAB_PORT` — bind port. Defaults to `5300`, matching `server.py`.
//! - `SCANLAB_TLS` — set to `1` to serve HTTPS using `ROOT/certs/cert.pem` and
//!   `ROOT/certs/key.pem`, matching `server.py`'s optional TLS.

mod assets;
mod broadcast;
mod catalog;
mod routes;
mod runs;
mod tls;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use routes::{AppState, build_router};

/// Build the snapshot model/asset path map, mirroring `server.py:make_app`'s
/// `models` dict: the fixed `/models/cornelius.onnx` plus `/scan-assets/<name>`
/// for `manifest.json` and the manifest's `index`/`rec`/`dict` entries.
fn build_models(snapshot: &Path) -> HashMap<String, PathBuf> {
    let manifest_text = std::fs::read_to_string(snapshot.join("manifest.json"))
        .unwrap_or_else(|e| panic!("read snapshot manifest.json: {e}"));
    let manifest: Value = serde_json::from_str(&manifest_text)
        .unwrap_or_else(|e| panic!("parse snapshot manifest.json: {e}"));
    let field = |key: &str| {
        manifest
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("snapshot manifest.json missing '{key}'"))
            .to_owned()
    };
    let mut models = HashMap::new();
    models.insert("/models/cornelius.onnx".to_owned(), snapshot.join("cornelius.onnx"));
    for name in ["manifest.json", &field("index"), &field("rec"), &field("dict")] {
        models.insert(format!("/scan-assets/{name}"), snapshot.join(name));
    }
    models
}

/// Resolve the lab paths from the environment and open the read-only catalog.
///
/// # Panics
///
/// Panics when the snapshot catalog cannot be opened or the snapshot manifest is
/// unreadable; a lab harness without its catalog has nothing to serve, so
/// failing fast is the honest behaviour (this mirrors `server.py` crashing at
/// startup in the same situation).
fn state_from_env() -> AppState {
    let root = std::env::var("SCANLAB_ROOT").map_or_else(
        |_| std::env::current_dir().expect("current dir"),
        PathBuf::from,
    );
    let snapshot = root.join("snapshot");
    let catalog = Arc::new(
        catalog::Catalog::open_readonly(&snapshot.join("catalog.db"))
            .expect("open snapshot catalog"),
    );
    // server.py's make_app() creates RUNS up front; do the same so a first
    // run-start never races a missing directory.
    let workspace = root.join("workspace");
    let _ = std::fs::create_dir_all(workspace.join("runs"));
    let static_dir = root.join("static");
    let app_dir = root.join("app");
    let models = Arc::new(build_models(&snapshot));
    AppState {
        catalog,
        root,
        workspace,
        static_dir,
        app_dir,
        models,
        events: broadcast::channel(),
        build_lock: Arc::new(tokio::sync::Mutex::new(())),
    }
}

#[tokio::main]
async fn main() {
    let state = state_from_env();
    let root = state.root.clone();
    let app = build_router(state);

    let host = std::env::var("SCANLAB_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port: u16 = std::env::var("SCANLAB_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(5300);
    let addr = format!("{host}:{port}");
    let tls = std::env::var("SCANLAB_TLS").is_ok_and(|v| v == "1");

    if tls {
        let cert = root.join("certs").join("cert.pem");
        let key = root.join("certs").join("key.pem");
        let tcp = tokio::net::TcpListener::bind(&addr)
            .await
            .unwrap_or_else(|e| panic!("bind {addr}: {e}"));
        let config = tls::load_server_config(&cert, &key)
            .unwrap_or_else(|e| panic!("load TLS cert/key from {}: {e}", root.display()));
        eprintln!("cardscan-lab listening on https://{host}:{port}");
        axum::serve(tls::TlsListener::new(tcp, config), app)
            .await
            .expect("server error");
    } else {
        let listener = tokio::net::TcpListener::bind(&addr)
            .await
            .unwrap_or_else(|e| panic!("bind {addr}: {e}"));
        eprintln!("cardscan-lab listening on http://{addr}");
        axum::serve(listener, app).await.expect("server error");
    }
}
