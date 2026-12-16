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
//! - `server.py` registers a single GET-only catch-all `/{tail:.*}`, so any
//!   non-GET request to a non-API path answers **405**. The `fallback` below
//!   reproduces that, then dispatches static / model / app files.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::{to_bytes, Body};
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use tokio::sync::broadcast;

use crate::broadcast as sse;
use crate::{assets, catalog::Catalog, runs, runs::RunsError};

/// Shared handler state: the read-only catalog, the lab workspace and the
/// serving roots, as `server.py`'s module globals (`WS`, `STATIC`, `APP`,
/// `SNAP`, `models`, `subscribers`).
#[derive(Clone)]
pub struct AppState {
    /// The snapshot catalog, opened read-only and shared across workers.
    pub catalog: Arc<Catalog>,
    /// The repository root (`ROOT`), used to locate `build.sh`.
    pub root: PathBuf,
    /// The lab workspace (holds `runs/` and `active`), as `server.py`'s `WS`.
    pub workspace: PathBuf,
    /// The static lab harness directory (`static/`).
    pub static_dir: PathBuf,
    /// The built scanner app directory (`app/`).
    pub app_dir: PathBuf,
    /// Exact model/asset path -> snapshot file, as `server.py`'s `models` map.
    pub models: Arc<HashMap<String, PathBuf>>,
    /// The SSE fan-out channel, as `server.py`'s `subscribers` set.
    pub events: broadcast::Sender<String>,
    /// Serialises rebuilds, as `server.py`'s `build_lock`.
    pub build_lock: Arc<tokio::sync::Mutex<()>>,
}

/// The exact 404 body `server.py:lookup` returns for an unknown printing.
const MISSING_PRINTING: &str = "Printing missing from lab snapshot";

/// Mirror of `server.py`'s `client_max_size=16 * 1024 * 1024`.
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// The snapshot handler's own `12_000_000` byte cap.
const SNAPSHOT_MAX_BYTES: usize = 12_000_000;

/// Header `server.py:api_stream` sets to stop intermediaries buffering SSE.
const X_ACCEL_BUFFERING: header::HeaderName = header::HeaderName::from_static("x-accel-buffering");

/// Build the router with every route the parity contract covers. Exposed as a
/// function so the test harness can mount the same routes without binding a
/// socket. Anything not matched here falls through to `fallback`, which serves
/// the lab static files, the snapshot models and the built scanner app.
pub fn build_router(shared: AppState) -> axum::Router {
    use axum::routing::{get, post, put};
    axum::Router::new()
        .route("/lab", get(redirect_lab))
        .route("/lab/api/state", get(state))
        .route("/lab/api/stream", get(stream))
        .route("/lab/api/chat", get(chat))
        .route("/lab/api/run/start", post(run_start))
        .route("/lab/api/run/stop", post(run_stop))
        .route("/lab/api/run/{rid}", get(run_get))
        .route("/lab/api/run/{rid}/expected", put(expected))
        .route("/lab/api/event", post(event))
        .route("/lab/api/snapshot", post(snapshot))
        .route("/lab/api/build", post(build))
        .route("/lab/api/run/{rid}/frames/{fname}", get(frame_file))
        .route("/api/cardscan/telemetry", post(telemetry))
        .route("/api/cardscan/cards", post(cards))
        .route("/api/cardscan/choices", post(choices))
        .route("/api/search", get(search))
        .fallback(fallback)
        .with_state(shared)
}

/// `GET /lab/api/state` — the active run and the most recent 50 runs.
pub async fn state(State(s): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "active": runs::active_run(&s.workspace),
        "runs": runs::list_runs(&s.workspace, 50),
    }))
}

/// `GET /lab/api/stream` — the server-sent-events feed. Mirrors
/// `server.py:api_stream`: `text/event-stream`, `no-cache`, no buffering, an
/// initial `: hi` greeting, then `data:` lines and 15-second `: ping`
/// keep-alives.
pub async fn stream(State(s): State<AppState>) -> Response {
    let receiver = s.events.subscribe();
    let mut response = Response::new(sse::sse_body(receiver));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
        .headers_mut()
        .insert(X_ACCEL_BUFFERING, HeaderValue::from_static("no"));
    response
}

/// `GET /lab/api/chat` — the most recent 200 global chat events.
pub async fn chat(State(s): State<AppState>) -> impl IntoResponse {
    Json(Value::Array(runs::read_chat(&s.workspace)))
}

/// `GET /lab` — redirect to the trailing-slash lab index, matching
/// `web.HTTPFound("/lab/")` (a **302**, not axum's default 303).
pub async fn redirect_lab() -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::FOUND;
    response
        .headers_mut()
        .insert(header::LOCATION, HeaderValue::from_static("/lab/"));
    response
}

/// `POST /lab/api/run/start` — begin a run. Mirrors `server.py:api_run_start`.
pub async fn run_start(State(s): State<AppState>, req: Request) -> Response {
    let Some(body) = read_body(req).await else {
        // `await req.json()` on an unreadable/oversized body is unhandled.
        return internal_error();
    };
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return internal_error(),
    };
    if !parsed.is_object() {
        // `body.get(...)` on a non-dict raises AttributeError in Python.
        return internal_error();
    }
    let name = parsed.get("name").and_then(Value::as_str);
    let goal = parsed.get("goal").and_then(Value::as_str).unwrap_or("");
    let expected = parsed.get("expected").and_then(Value::as_str).unwrap_or("");
    let by = parsed.get("by").and_then(Value::as_str).unwrap_or("brent");

    let Ok(rid) = runs::start_run(&s.workspace, name, goal, expected) else {
        return internal_error();
    };

    let mut fields = Map::new();
    fields.insert("run".to_owned(), Value::String(rid.clone()));
    fields.insert("by".to_owned(), Value::String(by.to_owned()));
    let ev = runs::build_event("run-start", &fields);
    if runs::append_event(&s.workspace, Some(rid.as_str()), &ev).is_err() {
        return internal_error();
    }
    sse::emit(&s.events, "event", ev);
    sse::emit(&s.events, "state", json!({ "active": rid.clone() }));
    Json(json!({ "id": rid })).into_response()
}

/// `POST /lab/api/run/stop` — end the active run. Mirrors
/// `server.py:api_run_stop`.
pub async fn run_stop(State(s): State<AppState>) -> Response {
    let Ok(rid) = runs::stop_run(&s.workspace) else {
        return internal_error();
    };
    if let Some(rid) = &rid {
        let mut fields = Map::new();
        fields.insert("run".to_owned(), Value::String(rid.clone()));
        let ev = runs::build_event("run-stop", &fields);
        let _ = runs::append_event(&s.workspace, Some(rid.as_str()), &ev);
        sse::emit(&s.events, "event", ev);
    }
    sse::emit(&s.events, "state", json!({ "active": Value::Null }));
    Json(json!({ "stopped": rid })).into_response()
}

/// `GET /lab/api/run/{rid}` — one run with its metadata, telemetry, events and
/// expected list. Mirrors `server.py:api_run_get`.
pub async fn run_get(State(s): State<AppState>, Path(rid): Path<String>) -> Response {
    let view = match runs::read_run(&s.workspace, &rid) {
        Ok(view) => view,
        Err(RunsError::NotFound) => return not_found(),
        Err(_) => return internal_error(),
    };
    Json(json!({
        "id": rid,
        "meta": view.meta,
        "telemetry": view.telemetry,
        "events": view.events,
        "expected": view.expected,
    }))
    .into_response()
}

/// `PUT /lab/api/run/{rid}/expected` — replace a run's expected list. Mirrors
/// `server.py:api_expected` (validates the run before reading the body, then
/// broadcasts but does not append an event).
pub async fn expected(State(s): State<AppState>, Path(rid): Path<String>, req: Request) -> Response {
    if let Err(e) = runs::run_dir(&s.workspace, &rid) {
        return match e {
            RunsError::NotFound => not_found(),
            _ => internal_error(),
        };
    }
    let Some(body) = read_body(req).await else {
        return internal_error();
    };
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return internal_error(),
    };
    let text = parsed.get("text").and_then(Value::as_str).unwrap_or("");
    if runs::set_expected(&s.workspace, &rid, text).is_err() {
        return internal_error();
    }
    sse::emit(&s.events, "expected", json!({ "run": rid, "text": text }));
    Json(json!({ "ok": true })).into_response()
}

/// `POST /lab/api/event` — markers, notes and chat. Mirrors
/// `server.py:api_event`.
pub async fn event(State(s): State<AppState>, req: Request) -> Response {
    let Some(body) = read_body(req).await else {
        return internal_error();
    };
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return internal_error(),
    };
    if !parsed.is_object() {
        return internal_error();
    }
    let kind = parsed.get("kind").and_then(Value::as_str).unwrap_or("note");
    if !matches!(kind, "note" | "marker" | "chat") {
        // `web.HTTPBadRequest(text="kind")`.
        return (StatusCode::BAD_REQUEST, "kind").into_response();
    }
    let by = parsed.get("by").and_then(Value::as_str).unwrap_or("brent");
    let text = parsed
        .get("text")
        .and_then(Value::as_str)
        .map_or_else(String::new, |t| t.chars().take(4000).collect());
    let label = parsed.get("label").cloned().unwrap_or(Value::Null);

    let rid = runs::active_run(&s.workspace);
    let mut fields = Map::new();
    fields.insert("by".to_owned(), Value::String(by.to_owned()));
    fields.insert("text".to_owned(), Value::String(text));
    fields.insert("label".to_owned(), label);
    let ev = runs::build_event(kind, &fields);

    // `event()` appends to the run's events.jsonl only when a run is active,
    // and always broadcasts; a global event is also appended to chat.jsonl.
    if let Some(rid) = &rid {
        if runs::append_event(&s.workspace, Some(rid.as_str()), &ev).is_err() {
            return internal_error();
        }
    } else if runs::append_global_chat(&s.workspace, &ev).is_err() {
        return internal_error();
    }
    sse::emit(&s.events, "event", ev.clone());
    Json(ev).into_response()
}

/// `POST /lab/api/snapshot` — store a JPEG grabbed from the scanner video.
/// Mirrors `server.py:api_snapshot`.
pub async fn snapshot(
    State(s): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    let Some(rid) = runs::active_run(&s.workspace) else {
        return (StatusCode::CONFLICT, Json(json!({ "error": "no active run" }))).into_response();
    };
    let Some(body) = read_body(req).await else {
        // Over `client_max_size` (or unreadable): aiohttp answers 413.
        return (StatusCode::PAYLOAD_TOO_LARGE, "").into_response();
    };
    if body.len() > SNAPSHOT_MAX_BYTES {
        return (StatusCode::PAYLOAD_TOO_LARGE, "").into_response();
    }
    let Ok(fname) = runs::save_snapshot(&s.workspace, &rid, &body) else {
        return internal_error();
    };
    let auto = params.get("auto").is_some_and(|a| a == "1");
    let mut fields = Map::new();
    fields.insert("file".to_owned(), Value::String(fname.clone()));
    fields.insert("auto".to_owned(), Value::Bool(auto));
    fields.insert(
        "w".to_owned(),
        params.get("w").cloned().map_or(Value::Null, Value::String),
    );
    fields.insert(
        "h".to_owned(),
        params.get("h").cloned().map_or(Value::Null, Value::String),
    );
    let ev = runs::build_event("snapshot", &fields);
    if runs::append_event(&s.workspace, Some(rid.as_str()), &ev).is_err() {
        return internal_error();
    }
    sse::emit(&s.events, "event", ev.clone());
    Json(ev).into_response()
}

/// `GET /lab/api/run/{rid}/frames/{fname}` — serve a stored snapshot frame.
/// Mirrors `server.py:api_frame_file` (no isolation headers here).
pub async fn frame_file(State(s): State<AppState>, Path(params): Path<(String, String)>) -> Response {
    let (rid, fname) = params;
    let Some(file) = runs::frame_path(&s.workspace, &rid, &fname) else {
        return not_found();
    };
    match tokio::fs::read(&file).await {
        Ok(bytes) => {
            let length = bytes.len();
            let mut response = Response::new(Body::from(bytes));
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(assets::content_type_for(&file)),
            );
            if let Ok(value) = HeaderValue::from_str(&length.to_string()) {
                response.headers_mut().insert(header::CONTENT_LENGTH, value);
            }
            response
        }
        Err(_) => not_found(),
    }
}

/// `POST /lab/api/build` — controlled rebuild from this checkout. Mirrors
/// `server.py:api_build`: refuse with 409 when a build is already running,
/// otherwise run `ROOT/build.sh`, capture the tail of its output, record an
/// event and broadcast the build state.
pub async fn build(State(s): State<AppState>) -> Response {
    let Ok(_guard) = s.build_lock.try_lock() else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "ok": false, "log": "build already running" })),
        )
            .into_response();
    };
    sse::emit(&s.events, "build", json!({ "state": "running" }));

    let script = s.root.join("build.sh");
    let (ok, log) = match tokio::process::Command::new(&script).output().await {
        Ok(output) => {
            // server.py merges stderr into stdout and keeps the last 6000 chars.
            let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
            text.push_str(&String::from_utf8_lossy(&output.stderr));
            let take: String = text.chars().rev().take(6000).collect();
            let log: String = take.chars().rev().collect();
            (output.status.success(), log)
        }
        Err(_) => (false, String::new()),
    };

    let trimmed = log.trim();
    let last_line = if trimmed.is_empty() {
        String::new()
    } else {
        trimmed.lines().next_back().unwrap_or("").to_owned()
    };
    let mut fields = Map::new();
    fields.insert("ok".to_owned(), Value::Bool(ok));
    fields.insert("text".to_owned(), Value::String(last_line));
    let ev = runs::build_event("build", &fields);
    let _ = runs::append_event(&s.workspace, runs::active_run(&s.workspace).as_deref(), &ev);
    sse::emit(&s.events, "event", ev);
    sse::emit(
        &s.events,
        "build",
        json!({ "state": "done", "ok": ok, "log": log.clone() }),
    );
    Json(json!({ "ok": ok, "log": log })).into_response()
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

/// `POST /api/cardscan/telemetry` — accept a telemetry batch, tee it into the
/// active run and fan it out over SSE. Mirrors `server.py:telemetry`.
pub async fn telemetry(State(s): State<AppState>, req: Request) -> Response {
    let Some(body) = read_body(req).await else {
        return (StatusCode::BAD_REQUEST, "").into_response();
    };
    let valid = serde_json::from_slice::<Value>(&body).is_ok_and(|v| {
        v.is_object()
            && v.get("records")
                .and_then(Value::as_array)
                .is_some_and(|records| records.iter().all(Value::is_object))
    });
    if !valid {
        return (StatusCode::BAD_REQUEST, "").into_response();
    }
    // `tee_telemetry` appends each merged row to the active run and broadcasts
    // it; a malformed body never reaches here (already rejected above).
    if let Ok(rows) = runs::tee_telemetry(&s.workspace, &body) {
        for row in rows {
            sse::emit(&s.events, "telemetry", row);
        }
    }
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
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

/// The catch-all: any request that matched no API route. Mirrors
/// `server.py`'s `/{tail:.*}` GET-only catch-all — a non-GET answers 405 — then
/// dispatches the lab static files, the snapshot models and the built app.
pub async fn fallback(State(s): State<AppState>, req: Request) -> Response {
    if *req.method() != Method::GET {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let path = req.uri().path().to_owned();
    let user_agent = req
        .headers()
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();

    if path == "/lab" || path == "/lab/" || path.starts_with("/lab/") {
        let rel = path.strip_prefix("/lab/").unwrap_or("");
        let rel = if rel.is_empty() { "index.html" } else { rel };
        return serve_lab_static(&s, rel, &user_agent).await;
    }
    if let Some(file) = s.models.get(&path) {
        return serve_snapshot_file(file, &user_agent).await;
    }
    serve_scanner_app(&s, &path, &user_agent).await
}

/// Serve a file from `static/` with `no-cache` and the isolation headers, as
/// `server.py:lab_static`.
async fn serve_lab_static(s: &AppState, rel: &str, user_agent: &str) -> Response {
    match assets::resolve_confined(&s.static_dir, rel) {
        Some(file) => match tokio::fs::read(&file).await {
            Ok(bytes) => assets::file_response(&file, bytes, assets::NO_CACHE, user_agent),
            Err(_) => not_found(),
        },
        None => not_found(),
    }
}

/// Serve a snapshot model/asset with `serve_app`'s cache rules.
async fn serve_snapshot_file(file: &std::path::Path, user_agent: &str) -> Response {
    match tokio::fs::read(file).await {
        Ok(bytes) => {
            let cache = assets::cache_control_for(file);
            assets::file_response(file, bytes, cache, user_agent)
        }
        Err(_) => not_found(),
    }
}

/// Serve the built scanner app for a path, as `server.py:scanner_files`.
async fn serve_scanner_app(s: &AppState, path: &str, user_agent: &str) -> Response {
    let rel = assets::app_rel(path);
    match assets::resolve_confined(&s.app_dir, &rel) {
        Some(file) => match tokio::fs::read(&file).await {
            Ok(bytes) => {
                let cache = assets::cache_control_for(&file);
                assets::file_response(&file, bytes, cache, user_agent)
            }
            Err(_) => not_found(),
        },
        None => not_found(),
    }
}

/// Read the request body up to the size cap, or `None` when it is absent or
/// oversized (both of which `server.py` rejects).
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
        Err(_) => return internal_error(),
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

/// The 404 response for a missing run or file.
fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

/// The 500 response for an unhandled server-side failure, matching aiohttp's
/// default 500 for an escaped exception.
fn internal_error() -> Response {
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}