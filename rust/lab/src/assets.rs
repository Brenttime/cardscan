//! Static, app and model file serving with the exact MIME and isolation/cache
//! headers `server.py` emits (plan §5 C4).
//!
//! `server.py` serves three families of files, each with its own header rules:
//! - the lab harness (`static/`) via `lab_static`: `Cache-Control: no-cache`
//!   plus the COOP/COEP/CORP isolation set;
//! - the built scanner app (`app/`) via `scanner_files`/`serve_app`: the
//!   isolation set plus `public, max-age=31536000, immutable` for anything under
//!   `assets/`, else `no-cache`;
//! - the snapshot models (`snapshot/`) via `model`/`serve_app`: the isolation
//!   set plus `no-cache` (their parent directory is not `assets`).
//!
//! The COEP value is UA-dependent: WebKit-family browsers (Safari, `CriOS`,
//! `FxiOS`) get `require-corp` because they lack `credentialless`; every other
//! browser gets `credentialless`. The content types mirror aiohttp's
//! `guess_file_type` (Python `mimetypes` plus its additional compression types,
//! falling back to `application/octet-stream`).

use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::IntoResponse;

pub const COOP: HeaderName = HeaderName::from_static("cross-origin-opener-policy");
pub const COEP: HeaderName = HeaderName::from_static("cross-origin-embedder-policy");
pub const CORP: HeaderName = HeaderName::from_static("cross-origin-resource-policy");

/// `Cache-Control` for fingerprinted app assets under `assets/`.
pub const IMMUTABLE_CACHE: &str = "public, max-age=31536000, immutable";
/// `Cache-Control` for everything else the lab serves.
pub const NO_CACHE: &str = "no-cache";

/// Guess the `Content-Type` from the file extension, matching aiohttp's
/// `guess_file_type` for the asset set this service serves. Unknown or absent
/// extensions fall back to `application/octet-stream`.
#[must_use]
pub fn content_type_for(path: &Path) -> &'static str {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    match ext {
        "html" | "htm" => "text/html",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "txt" => "text/plain",
        "wasm" => "application/wasm",
        "gz" => "application/gzip",
        "ico" => "image/vnd.microsoft.icon",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "br" => "application/x-brotli",
        // .onnx, .map and anything else are not in the type map.
        _ => "application/octet-stream",
    }
}

/// The COOP/COEP/CORP isolation set for a request, with the UA-dependent COEP.
#[must_use]
pub fn isolation_headers(user_agent: &str) -> [(HeaderName, &'static str); 3] {
    let webkit = (user_agent.contains("AppleWebKit") && !user_agent.contains("Chrome/"))
        || user_agent.contains("CriOS")
        || user_agent.contains("FxiOS");
    let coep = if webkit { "require-corp" } else { "credentialless" };
    [(COOP, "same-origin"), (COEP, coep), (CORP, "same-origin")]
}

/// Resolve `rel` under `root`, rejecting traversal and anything that is not a
/// regular file inside `root`. Mirrors the `resolve()` + prefix + `is_file()`
/// guard in `lab_static`/`app_file`.
///
/// Returns the canonicalized path, or `None` when it escapes `root`, does not
/// exist, or is not a file.
#[must_use]
pub fn resolve_confined(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.is_empty() {
        return None;
    }
    let resolved_root = root.canonicalize().ok()?;
    let resolved = root.join(rel).canonicalize().ok()?;
    if !resolved.starts_with(&resolved_root) || !resolved.is_file() {
        return None;
    }
    Some(resolved)
}

/// Map a request path to the app file to serve, applying `app_file`'s rewrite
/// of the entry points to `scanlab.html`. Returns `None` for a path that
/// resolves to nothing.
#[must_use]
pub fn app_rel(path: &str) -> String {
    if matches!(path, "/" | "/index.html" | "/scanlab.html") {
        "scanlab.html".to_owned()
    } else {
        path.trim_start_matches('/').to_owned()
    }
}

/// Build the 200 file response: guessed content type, the isolation headers and
/// the given `Cache-Control`, with the body loaded into memory.
#[must_use]
pub fn file_response(file: &Path, bytes: Vec<u8>, cache_control: &str, user_agent: &str) -> axum::response::Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(content_type_for(file)),
    );
    if let Ok(value) = HeaderValue::from_str(cache_control) {
        headers.insert(header::CACHE_CONTROL, value);
    }
    if let Ok(value) = HeaderValue::from_str(&bytes.len().to_string()) {
        headers.insert(header::CONTENT_LENGTH, value);
    }
    for (name, value) in isolation_headers(user_agent) {
        if let Ok(value) = HeaderValue::from_str(value) {
            headers.insert(name, value);
        }
    }
    (StatusCode::OK, headers, Body::from(bytes)).into_response()
}

/// The `Cache-Control` value `serve_app` chooses from the parent directory:
/// fingerprinted files under `assets/` are immutable, everything else is
/// `no-cache`.
#[must_use]
pub fn cache_control_for(file: &Path) -> &'static str {
    let parent_is_assets = file
        .parent()
        .and_then(|p| p.file_name())
        .is_some_and(|name| name == "assets");
    if parent_is_assets {
        IMMUTABLE_CACHE
    } else {
        NO_CACHE
    }
}
