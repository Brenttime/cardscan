//! Server-sent-events fan-out for the lab harness (plan §5 C4).
//!
//! Mirrors `server.py`'s `subscribers: set[asyncio.Queue]` plus `broadcast()`:
//! every mutating endpoint pushes a small `{"kind": ..., "data": ...}` JSON
//! message that each connected SSE stream relays as a `data:` line. The exact
//! whitespace of the broadcast JSON is not part of the contract — the browser
//! client `JSON.parse`s it — so this port emits compact JSON where Python's
//! `json.dumps` would insert spaces.
//!
//! The Python server drops a message for a subscriber whose queue is already
//! 500 deep; the broadcast channel instead drops the oldest message for a slow
//! receiver (`RecvError::Lagged`). Both are bounded-backpressure behaviours and
//! neither is observable to the parity contract, which only checks that a live
//! subscriber receives the message.

use std::convert::Infallible;
use std::time::Duration;

use axum::body::Body;
use axum::body::Bytes;
use futures_util::stream::{self, StreamExt};
use tokio::sync::broadcast;
use serde_json::{json, Value};

/// How many in-flight messages a single subscriber may lag behind before the
/// channel starts discarding its oldest. A generous bound for a lab tool.
const CHANNEL_CAPACITY: usize = 512;

/// The 15-second idle interval between keep-alive comments, matching
/// `asyncio.wait_for(q.get(), 15)` in `server.py:api_stream`.
const PING_INTERVAL_SECS: u64 = 15;

/// Create the fan-out channel and return its sender. Receivers are handed out
/// per SSE connection; the sender lives for the lifetime of the service.
#[must_use]
pub fn channel() -> broadcast::Sender<String> {
    let (sender, _receiver) = broadcast::channel(CHANNEL_CAPACITY);
    sender
}

/// Build the SSE response body: an initial `: hi` comment, then one `data:`
/// line per broadcast, interleaved with a `: ping` comment whenever the channel
/// is idle for `PING_INTERVAL_SECS`. The stream ends when the receiver is
/// dropped (client disconnect) or the sender is gone.
///
/// The byte layout matches `server.py:api_stream` so an `EventSource` sees the
/// same greeting, payload and keep-alive framing.
pub fn sse_body(receiver: broadcast::Receiver<String>) -> Body {
    let greeting = stream::once(async { Ok::<Bytes, Infallible>(Bytes::from_static(b": hi\n\n")) });
    let events = futures_util::stream::unfold(receiver, |mut rx| async move {
        let line = tokio::select! {
            next = rx.recv() => match next {
                Ok(message) => Ok(Bytes::from(format!("data: {message}\n\n"))),
                // Sender dropped: close the stream cleanly.
                Err(_) => return None,
            },
            () = tokio::time::sleep(Duration::from_secs(PING_INTERVAL_SECS)) => {
                Ok(Bytes::from_static(b": ping\n\n"))
            }
        };
        Some((line, rx))
    });
    Body::from_stream(greeting.chain(events))
}

/// Broadcast one message to every connected SSE stream, mirroring
/// `server.py:broadcast`: a compact `{"kind": ..., "data": ...}` JSON object.
///
/// A send only fails when there are no receivers (or a receiver lagged behind
/// the channel bound); neither is an error worth surfacing in the lab, so the
/// result is ignored.
// Callers hand this an owned temporary (`json!({...})` or a freshly built
// event), so taking `Value` by value is the natural API; the small clone the
// lint would prefer is not worth threading a reference through every call.
#[allow(clippy::needless_pass_by_value)]
pub fn emit(sender: &broadcast::Sender<String>, kind: &str, data: Value) {
    let message = json!({ "kind": kind, "data": data }).to_string();
    let _ = sender.send(message);
}
