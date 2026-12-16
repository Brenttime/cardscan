#![forbid(unsafe_code)]
//! # cardscan-bridge
//!
//! The frozen JS <-> WASM boundary between the Cardscan host and its engines
//! (platform lane, C). This crate owns the typed contracts described by
//! `contracts/v1/engine.d.ts`: identifier newtypes, the `Outcome` envelope,
//! frame layout validation and the engine ABI handshake.
//!
//! ## Responsibility and exclusions
//!
//! - It is a **boundary, not an engine**: detection (A) and proof (B) live in
//!   the linked crates; this crate wires them behind the frozen v1 surface and
//!   never interprets their results itself. The host keeps the validated JS
//!   baseline by default and opts each engine role in explicitly.
//! - It must stay `wasm32`-clean and free of `unsafe`. The native Axum lab
//!   service never becomes a transitive dependency of this crate.
//!
//! ## Layout
//!
//! - [`ids`] — typed identifier newtypes (epoch, frame, region, track, ...).
//! - [`outcome`] — the six failure codes and the boundary envelope.
//! - [`frame`] — RGBA8 frame metadata validation with checked arithmetic.
//! - [`abi`] — the engine ABI descriptor and capability detection.
//! - [`engine`] — the vision (A) and identity (B) wiring behind one boundary.
//! - `wasm` — the wasm-bindgen export surface (wasm32 only, cfg-gated).

pub mod abi;
pub mod engine;
pub mod frame;
pub mod ids;
pub mod outcome;

#[cfg(target_arch = "wasm32")]
pub mod wasm;
