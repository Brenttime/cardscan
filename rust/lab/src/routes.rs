//! The HTTP routes of the lab harness (plan §5 C4), each a port of a
//! `server.py` handler. The goal is behavioural parity: the same status codes,
//! the same JSON shapes and the same validation limits, so the scanner cannot
//! tell which service answered.
//!
//! Parity notes:
//! - Card documents are the stored `cards.data` JSON, re-emitted untouched.
//! - Key order inside objects is not part of the contract; comparisons are
//!   structural. (`serde_json::Map` sorts keys; Python preserves insertion
//!   order.)
//! - The 400 rejection bodies are not consumed by the scanner; only the status
//!   code is contract-relevant there.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::to_bytes;
use axum::extract::{Query, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use crate::{catalog::Catalog, runs};

/// Shared handler state: the read-only catalog and the lab workspace directory.
#[derive(Clone)]
pub struct AppState {
    /// The snapshot catalog, opened read-only and shared across workers.
    pub catalog: Arc<Catalog>,
    /// The lab workspace (holds `runs/` and `active`), as `server.py`'s `WS`.
    pub workspace: PathBuf,
}

/// The exact 404 body `server.py:lookup` returns for an unknown printing.
const MISSING_PRINTING: &str = "Printing missing from lab snapshot";

/// Mirror of `server.py`'s `client_max_size=16 * 1024 * 1024`.
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// `GET /lab/api/state` — the active run and the most recent 50 runs.
pub async fn state(State(s): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "active": runs::active_run(&s.workspace),
        "runs": runs::list_runs(&s.workspace, 50),
    }))
}

/// `GET /api/search?name=` — up to 250 cards whose name matches exactly, as a
/// bare JSON array. An absent `name` searches for the empty string, matching
/// `server.py:search`'s `req.query.get('name', '')`.
pub async fn search(
    State(s): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let name = params.get("name").cloned().unwrap_or_default();
    match s.catalog.search_by_name(&name) {
        Ok(cards) => Json(Value::Array(cards)).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "catalog error").into_response(),
    }
}

/// `POST /api/cardscan/telemetry` — accept a telemetry batch. Valid when the
/// body is a JSON object whose `records` is a list of objects; anything else is
/// a 400. A valid batch answers `{"ok": true}`.
pub async fn telemetry(req: Request) -> Response {
    let Some(body) = read_body(req).await else {
        return (StatusCode::BAD_REQUEST, "").into_response();
    };
    let valid = serde_json::from_slice::<Value>(&body).is_ok_and(|v| {
        v.is_object()
            && v.get("records")
                .and_then(Value::as_array)
                .is_some_and(|records| records.iter().all(Value::is_object))
    });
    if valid {
        (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
    } else {
        (StatusCode::BAD_REQUEST, "").into_response()
    }
}

/// `POST /api/cardscan/cards` — resolve a batch of scan results to stored card
/// documents by Scryfall id.
pub async fn cards(State(s): State<AppState>, req: Request) -> Response {
    let Some(body) = read_body(req).await else {
        return (StatusCode::BAD_REQUEST, "").into_response();
    };
    lookup(&s, &body, false)
}

/// `POST /api/cardscan/choices` — resolve a batch of bare Scryfall ids to
/// stored card documents.
pub async fn choices(State(s): State<AppState>, req: Request) -> Response {
    let Some(body) = read_body(req).await else {
        return (StatusCode::BAD_REQUEST, "").into_response();
    };
    lookup(&s, &body, true)
}

/// Read the request body up to the size cap, or `None` when it is absent or
/// oversized (both of which `server.py` rejects with a 400).
async fn read_body(req: Request) -> Option<axum::body::Bytes> {
    to_bytes(req.into_body(), MAX_BODY_BYTES).await.ok()
}

/// The shared `lookup` behind `/cards` and `/choices`, mirroring
/// `server.py:lookup`. `choices` selects the `ids`/`cards` variant; otherwise
/// the `results`/`scryfallId` variant is used.
fn lookup(s: &AppState, body: &[u8], choices: bool) -> Response {
    // Parity note: `server.py:lookup` parses the body with `await req.json()`,
    // which raises an unhandled `json.JSONDecodeError` on a malformed body and
    // so answers **500**, not 400. The port mirrors that exactly; only the
    // status code is contract-relevant here (aiohttp's 500 body is its default
    // error page). Telemetry, by contrast, catches the error and answers 400.
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "").into_response(),
    };
    let items_key = if choices { "ids" } else { "results" };
    let items = match parsed.get(items_key).and_then(Value::as_array) {
        Some(items) if items.len() <= 250 => items,
        _ => return (StatusCode::BAD_REQUEST, "").into_response(),
    };

    let mut results = Vec::with_capacity(items.len());
    for item in items {
        // choices: the item IS the id; cards: the id is item.scryfallId.
        let uid: &str = if choices {
            match item.as_str() {
                Some(u) => u,
                None => return (StatusCode::BAD_REQUEST, "").into_response(),
            }
        } else {
            match item.get("scryfallId").and_then(Value::as_str) {
                Some(u) => u,
                None => return (StatusCode::BAD_REQUEST, "").into_response(),
            }
        };
        match s.catalog.card_by_id(uid) {
            Ok(None) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "ok": false, "error": MISSING_PRINTING })),
                )
                    .into_response();
            }
            Ok(Some(card)) => {
                if choices {
                    results.push(card);
                } else {
                    results.push(json!({
                        "ok": true,
                        "number": item.get("number").cloned().unwrap_or(Value::Null),
                        "card": card,
                        "scryfallId": uid,
                    }));
                }
            }
            Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "catalog error").into_response(),
        }
    }

    let results_key = if choices { "cards" } else { "results" };
    (
        StatusCode::OK,
        Json(json!({ "ok": true, results_key: results })),
    )
        .into_response()
}
