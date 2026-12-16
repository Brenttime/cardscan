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
//! - It is a **boundary**, not an engine: it locates nothing, decodes nothing
//!   and proves no printing. Vision (A) and identity (B) are separate crates
//!   linked at integration; their dispatch functions return `unsupported` here
//!   until they are wired, so the host keeps the validated JS baseline by
//!   default.
//! - It must stay `wasm32`-clean and free of `unsafe`. The native Axum lab
//!   service never becomes a transitive dependency of this crate.
//!
//! ## Layout
//!
//! - [`ids`] — typed identifier newtypes (epoch, frame, region, track, ...).
//! - [`outcome`] — the six failure codes and the boundary envelope.
//! - [`frame`] — RGBA8 frame metadata validation with checked arithmetic.
//! - [`abi`] — the engine ABI descriptor and capability detection.
//! - `wasm` — the wasm-bindgen export surface (wasm32 only, cfg-gated).

pub mod abi;
pub mod frame;
pub mod ids;
pub mod outcome;

#[cfg(target_arch = "wasm32")]
pub mod wasm;
