//! The cardscan-lab service entry point (plan §5 C4).
//!
//! A localhost-only Axum harness that reaches behavioural parity with
//! `server.py`'s cardscan API so the Python service can be retired once
//! rollback is rehearsed. Python stays the default until then; this binary is
//! never a production server and never binds beyond loopback unless
//! `SCANLAB_HOST` says otherwise.
//!
//! Configuration (all optional):
//! - `SCANLAB_ROOT` — repository root holding `snapshot/` and `workspace/`.
//!   Defaults to the working directory.
//! - `SCANLAB_HOST` — bind address. Defaults to `127.0.0.1` (localhost).
//! - `SCANLAB_PORT` — bind port. Defaults to `5300`, matching `server.py`.

mod catalog;
mod routes;
mod runs;

use std::sync::Arc;

use axum::routing::{get, post};
use axum::Router;

use routes::AppState;

/// Build the router with every route the parity contract covers. Exposed as a
/// function so the test harness can mount the same routes without binding a
/// socket.
pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/lab/api/state", get(routes::state))
        .route("/api/search", get(routes::search))
        .route("/api/cardscan/telemetry", post(routes::telemetry))
        .route("/api/cardscan/cards", post(routes::cards))
        .route("/api/cardscan/choices", post(routes::choices))
        .with_state(state)
}

/// Resolve the lab paths from the environment and open the read-only catalog.
///
/// # Panics
///
/// Panics when `SCANLAB_ROOT/snapshot/catalog.db` cannot be opened; a lab
/// harness without its catalog has nothing to serve, so failing fast is the
/// honest behaviour.
fn state_from_env() -> AppState {
    let root = std::env::var("SCANLAB_ROOT").map_or_else(
        |_| std::env::current_dir().expect("current dir"),
        std::path::PathBuf::from,
    );
    let catalog_path = root.join("snapshot").join("catalog.db");
    let catalog =
        Arc::new(catalog::Catalog::open_readonly(&catalog_path).expect("open snapshot catalog"));
    AppState {
        catalog,
        workspace: root.join("workspace"),
    }
}

#[tokio::main]
async fn main() {
    let app = build_router(state_from_env());
    let host = std::env::var("SCANLAB_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let port: u16 = std::env::var("SCANLAB_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(5300);
    let addr = format!("{host}:{port}");
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| panic!("bind {addr}: {e}"));
    eprintln!("cardscan-lab listening on http://{addr}");
    axum::serve(listener, app).await.expect("server error");
}
