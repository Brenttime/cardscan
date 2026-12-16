//! The lab workspace: run lifecycle, event/telemetry persistence and the
//! `workspace/` layout readers (plan §5 C4).
//!
//! These are direct ports of the `server.py` filesystem helpers (`active_run`,
//! `append`, `read_jsonl`, `event`, `api_run_start/stop`, `api_expected`,
//! `api_snapshot`, `tee_telemetry`). They perform small, bounded file I/O on
//! the loopback lab workspace and never touch anything outside `workspace/`.
//!
//! Parity notes:
//! - Run ids use the **local** clock stamp (`%Y%m%d-%H%M%S-`) exactly like
//!   `datetime.now().strftime(...)`; event/telemetry stamps use **UTC**
//!   (`datetime.now(timezone.utc).isoformat(timespec="milliseconds")`), which
//!   renders as `...+00:00`, not `Z`.
//! - JSONL lines are compact (`separators=(",", ":")`), matching `append`.
//! - Timestamps in two servers answering the same request differ by the wall
//!   clock between them; the parity contract compares structure, not instants.

use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

/// Why a workspace operation failed.
#[derive(Debug)]
pub enum RunsError {
    /// A filesystem error (read, write, create).
    Io(io::Error),
    /// A stored JSON document could not be parsed.
    Json(serde_json::Error),
    /// The run id is invalid or the run directory does not exist (HTTP 404).
    NotFound,
}

impl fmt::Display for RunsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(e) => write!(f, "workspace io error: {e}"),
            Self::Json(e) => write!(f, "stored JSON invalid: {e}"),
            Self::NotFound => "run not found".to_owned().fmt(f),
        }
    }
}

impl std::error::Error for RunsError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(e) => Some(e),
            Self::Json(e) => Some(e),
            Self::NotFound => None,
        }
    }
}

impl From<io::Error> for RunsError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

impl From<serde_json::Error> for RunsError {
    fn from(e: serde_json::Error) -> Self {
        Self::Json(e)
    }
}

/// A run as returned by `GET /lab/api/run/{rid}`.
#[derive(Debug)]
pub struct RunView {
    /// Parsed `meta.json`.
    pub meta: Value,
    /// Parsed `telemetry.jsonl` rows, in file order.
    pub telemetry: Vec<Value>,
    /// Parsed `events.jsonl` rows, in file order.
    pub events: Vec<Value>,
    /// The `expected.txt` contents, or empty when absent.
    pub expected: String,
}

/// Current UTC timestamp, `2026-12-16T02:47:37.123+00:00`, matching
/// `server.py:now_iso`.
#[must_use]
pub fn now_iso() -> String {
    chrono::Utc::now()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, false)
}

/// Local-clock run-id prefix `YYYYMMDD-HHMMSS-`, matching
/// `datetime.now().strftime("%Y%m%d-%H%M%S-")`.
#[must_use]
pub fn run_id_stamp() -> String {
    chrono::Local::now().format("%Y%m%d-%H%M%S-").to_string()
}

/// `RUN_ID = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")`.
#[must_use]
pub fn run_id_valid(rid: &str) -> bool {
    let count = rid.chars().count();
    (1..=80).contains(&count)
        && rid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// The id of the currently active run, or `None`.
///
/// Matches `active_run()`: read `workspace/active`, trim, accept only when
/// `workspace/runs/<id>` is a directory.
#[must_use]
pub fn active_run(workspace: &Path) -> Option<String> {
    let runs = workspace.join("runs");
    let raw = std::fs::read_to_string(workspace.join("active")).ok()?;
    let rid = raw.trim();
    if rid.is_empty() {
        return None;
    }
    if runs.join(rid).is_dir() {
        Some(rid.to_owned())
    } else {
        None
    }
}

/// List runs newest-first, each `{ "id": name, ...meta }`, capped at `limit`.
///
/// Mirrors `api_state()`: entries sorted by path in reverse, `meta.json` merged
/// when present (its keys win, as in Python's `{id, **meta}`).
#[must_use]
pub fn list_runs(workspace: &Path, limit: usize) -> Vec<Value> {
    let runs = workspace.join("runs");
    let Ok(read) = std::fs::read_dir(&runs) else {
        return Vec::new();
    };
    let mut names: Vec<String> = Vec::new();
    for entry in read.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            names.push(name.to_owned());
        }
    }
    names.sort();
    names.reverse();

    let mut out = Vec::new();
    for name in names.into_iter().take(limit) {
        let mut obj = Map::new();
        obj.insert("id".to_owned(), Value::String(name.clone()));
        let meta_path = runs.join(&name).join("meta.json");
        if let Ok(text) = std::fs::read_to_string(&meta_path) {
            if let Ok(Value::Object(meta)) = serde_json::from_str::<Value>(&text) {
                for (k, v) in meta {
                    obj.insert(k, v);
                }
            }
        }
        out.push(Value::Object(obj));
    }
    out
}

/// `re.sub(r"[^A-Za-z0-9_-]+", "-", name).strip("-")[:40] or "run"`.
#[must_use]
pub fn sanitize_run_name(raw: &str) -> String {
    let mut out = String::new();
    let mut in_run = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    let trimmed = out.trim_matches('-');
    let truncated: String = trimmed.chars().take(40).collect();
    if truncated.is_empty() {
        "run".to_owned()
    } else {
        truncated
    }
}

/// Resolve a run directory, or `RunsError::NotFound` when the id is invalid or
/// the directory is absent (the `api_run_get`/`api_expected`/frame guard).
///
/// # Errors
///
/// [`RunsError::NotFound`] when `rid` fails [`run_id_valid`] or `runs/<rid>` is
/// not a directory.
pub fn run_dir(workspace: &Path, rid: &str) -> Result<PathBuf, RunsError> {
    let dir = workspace.join("runs").join(rid);
    if !run_id_valid(rid) || !dir.is_dir() {
        return Err(RunsError::NotFound);
    }
    Ok(dir)
}

/// Create a run: `runs/<rid>/{frames}`, `meta.json`, `expected.txt`, and point
/// `workspace/active` at it. Returns the new run id.
///
/// `name_raw` is the caller-supplied `name` (may be absent); the id uses the
/// sanitized form while `meta.name` keeps the original when non-empty, exactly
/// as `api_run_start` does.
///
/// # Errors
///
/// Propagates filesystem and JSON errors from creating the run tree.
pub fn start_run(
    workspace: &Path,
    name_raw: Option<&str>,
    goal: &str,
    expected: &str,
) -> Result<String, RunsError> {
    let runs = workspace.join("runs");
    std::fs::create_dir_all(&runs)?;
    let base = name_raw.filter(|s| !s.is_empty()).unwrap_or("run");
    let sanitized = sanitize_run_name(base);
    let meta_name = name_raw
        .filter(|s| !s.is_empty())
        .unwrap_or(sanitized.as_str())
        .to_owned();
    let rid = format!("{}{}", run_id_stamp(), sanitized);
    let dir = runs.join(&rid);
    std::fs::create_dir_all(dir.join("frames"))?;
    let meta = json!({
        "name": meta_name,
        "started": now_iso(),
        "ended": Value::Null,
        "goal": goal,
    });
    std::fs::write(dir.join("meta.json"), serde_json::to_string(&meta)?)?;
    std::fs::write(dir.join("expected.txt"), expected)?;
    std::fs::write(workspace.join("active"), rid.as_bytes())?;
    Ok(rid)
}

/// End the active run: stamp `meta.ended`, clear `workspace/active`, and return
/// the id that was stopped (or `None` when nothing was active).
///
/// # Errors
///
/// Propagates filesystem/JSON errors when stamping the active run's metadata.
pub fn stop_run(workspace: &Path) -> Result<Option<String>, RunsError> {
    let rid = active_run(workspace);
    if let Some(rid) = &rid {
        let meta_path = workspace.join("runs").join(rid).join("meta.json");
        let text = std::fs::read_to_string(&meta_path)?;
        let mut meta: Value = serde_json::from_str(&text)?;
        if let Value::Object(map) = &mut meta {
            map.insert("ended".to_owned(), Value::String(now_iso()));
        }
        std::fs::write(&meta_path, serde_json::to_string(&meta)?)?;
    }
    std::fs::write(workspace.join("active"), b"")?;
    Ok(rid)
}

/// Overwrite `runs/<rid>/expected.txt`.
///
/// # Errors
///
/// [`RunsError::NotFound`] for an invalid/absent run; I/O or JSON otherwise.
pub fn set_expected(workspace: &Path, rid: &str, text: &str) -> Result<(), RunsError> {
    let dir = run_dir(workspace, rid)?;
    std::fs::write(dir.join("expected.txt"), text)?;
    Ok(())
}

/// Read a run's `meta.json`, telemetry, events and expected list.
///
/// # Errors
///
/// [`RunsError::NotFound`] for an invalid/absent run; I/O or JSON when the run
/// metadata cannot be read.
pub fn read_run(workspace: &Path, rid: &str) -> Result<RunView, RunsError> {
    let dir = run_dir(workspace, rid)?;
    let meta_text = std::fs::read_to_string(dir.join("meta.json"))?;
    let meta: Value = serde_json::from_str(&meta_text)?;
    let telemetry = read_jsonl(&dir.join("telemetry.jsonl"));
    let events = read_jsonl(&dir.join("events.jsonl"));
    let expected = std::fs::read_to_string(dir.join("expected.txt")).unwrap_or_default();
    Ok(RunView {
        meta,
        telemetry,
        events,
        expected,
    })
}

/// Parse a JSON-lines file, skipping malformed lines; empty when absent.
#[must_use]
pub fn read_jsonl(path: &Path) -> Vec<Value> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect()
}

/// Append one compact JSON object plus newline to `path`, creating it if needed.
fn append_jsonl(path: &Path, value: &Value) -> Result<(), RunsError> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    let line = serde_json::to_string(value)?;
    writeln!(file, "{line}")?;
    Ok(())
}

/// Build the event object `{ "t": now, "kind": kind, ...fields }`.
#[must_use]
pub fn build_event(kind: &str, fields: &Map<String, Value>) -> Value {
    let mut obj = Map::new();
    obj.insert("t".to_owned(), Value::String(now_iso()));
    obj.insert("kind".to_owned(), Value::String(kind.to_owned()));
    for (k, v) in fields {
        obj.insert(k.clone(), v.clone());
    }
    Value::Object(obj)
}

/// Append an event to the active run's `events.jsonl` (no-op without a run).
///
/// # Errors
///
/// I/O errors while appending.
pub fn append_event(workspace: &Path, rid: Option<&str>, ev: &Value) -> Result<(), RunsError> {
    if let Some(rid) = rid {
        let dir = workspace.join("runs").join(rid);
        if dir.is_dir() {
            append_jsonl(&dir.join("events.jsonl"), ev)?;
        }
    }
    Ok(())
}

/// Append an event to the global `workspace/chat.jsonl` (used when no run is
/// active).
///
/// # Errors
///
/// I/O errors while appending.
pub fn append_global_chat(workspace: &Path, ev: &Value) -> Result<(), RunsError> {
    append_jsonl(&workspace.join("chat.jsonl"), ev)
}

/// Read the last 200 global chat events.
#[must_use]
pub fn read_chat(workspace: &Path) -> Vec<Value> {
    let all = read_jsonl(&workspace.join("chat.jsonl"));
    let start = all.len().saturating_sub(200);
    all[start..].to_vec()
}

/// Persist a telemetry batch for the active run and return the broadcast rows.
///
/// Mirrors `tee_telemetry`: parse the body, take `session`/`platform`/`device`
/// plus a fresh `rx` stamp as the base, merge each record over the base, append
/// the merged row to the run's `telemetry.jsonl`, and hand the rows back for
/// SSE broadcast. A malformed body is ignored (the handler already rejected it).
///
/// # Errors
///
/// I/O errors while appending telemetry rows.
pub fn tee_telemetry(workspace: &Path, body: &[u8]) -> Result<Vec<Value>, RunsError> {
    let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
        return Ok(Vec::new());
    };
    let Some(obj) = parsed.as_object() else {
        return Ok(Vec::new());
    };
    let rid = active_run(workspace);
    let base = json!({
        "session": obj.get("session").cloned().unwrap_or(Value::Null),
        "platform": obj.get("platform").cloned().unwrap_or(Value::Null),
        "device": obj.get("device").cloned().unwrap_or(Value::Null),
        "rx": now_iso(),
    });
    let mut rows = Vec::new();
    if let Some(records) = obj.get("records").and_then(Value::as_array) {
        for rec in records {
            let mut row = base.clone();
            if let (Value::Object(base_map), Value::Object(rec_map)) = (&mut row, rec) {
                for (k, v) in rec_map {
                    base_map.insert(k.clone(), v.clone());
                }
            }
            if let Some(rid) = &rid {
                let path = workspace.join("runs").join(rid).join("telemetry.jsonl");
                append_jsonl(&path, &row)?;
            }
            rows.push(row);
        }
    }
    Ok(rows)
}

/// Write a snapshot JPEG into the active run's `frames/` and return its file
/// name `snap-<millis>.jpg`.
///
/// # Errors
///
/// [`RunsError::NotFound`] for an invalid/absent run; I/O otherwise.
pub fn save_snapshot(workspace: &Path, rid: &str, data: &[u8]) -> Result<String, RunsError> {
    let dir = run_dir(workspace, rid)?;
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
    let fname = format!("snap-{millis}.jpg");
    std::fs::create_dir_all(dir.join("frames"))?;
    std::fs::write(dir.join("frames").join(&fname), data)?;
    Ok(fname)
}

/// Resolve a validated frame file path, or `None` when the id/name is invalid or
/// the file is absent (the `api_frame_file` guard).
#[must_use]
pub fn frame_path(workspace: &Path, rid: &str, fname: &str) -> Option<PathBuf> {
    if !run_id_valid(rid) || !run_id_valid(fname) {
        return None;
    }
    let path = workspace.join("runs").join(rid).join("frames").join(fname);
    path.is_file().then_some(path)
}
