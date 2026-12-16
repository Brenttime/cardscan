//! The runs directory reader for `/lab/api/state` (plan §5 C4).
//!
//! Mirrors `server.py:api_state` and `server.py:active_run`: the active run is
//! the id named in `workspace/active` when that id is also a directory under
//! `workspace/runs`, and the run list is every entry of `workspace/runs` in
//! reverse name order, each merged with its optional `meta.json`, capped at 50.

use std::path::Path;

use serde_json::{Map, Value};

/// The id of the currently active run, or `None` when no run is active.
///
/// Matches `active_run()`: read `workspace/active`, trim it, and accept it only
/// when `workspace/runs/<id>` is a directory.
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

/// List runs newest-first (reverse name order), each `{ "id": name, ...meta }`,
/// capped at `limit`. A missing or unreadable runs directory yields `[]`.
///
/// Mirrors `api_state()`: entries are sorted by path in reverse, `meta.json` is
/// merged when present (its keys win, exactly as Python's `{id, **meta}`), and
/// the result is truncated to the most recent `limit`.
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
    // Reverse lexicographic by full path, as sorted(..., reverse=True) does.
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
                    obj.insert(k, v); // meta keys win, matching the Python spread
                }
            }
        }
        out.push(Value::Object(obj));
    }
    out
}
