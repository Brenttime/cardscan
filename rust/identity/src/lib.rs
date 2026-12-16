//! Exact-printing identity for the Cardscan scanner.
//!
//! This crate owns one question: does the evidence in a set of OCR reads prove
//! exactly one physical MTG printing, and if so which? It deliberately owns
//! nothing else. Geometry, orientation, tracking, camera access, catalog
//! persistence, UI state and inference runtimes live in other lanes.
//!
//! # Responsibilities
//!
//! * [`decode`]: CTC label decoding of recognition logits, matching the
//!   in-browser control's `ctcDecode` exactly.
//! * [`index`]: the read-only printings catalog, its physical footer keys,
//!   set codes, title maps and derived ambiguity sets.
//! * [`text`]: title normalization, bounded fuzzy name matching and the
//!   targeted glyph-confusion retry.
//! * [`footer`]: set-code and collector-number reading from footer strips.
//! * [`title`]: the title cross-check rules, including short terminal titles.
//! * [`conflict`]: physical twins, multi-frame voting and conflict vetoes.
//! * [`proof`]: the proof policy itself, producing [`proof::Decision`].
//! * [`layout`]: the normalized upright strip bands requested per layout.
//! * [`batch`]: recognition tensor packing and compatible-shape batching.
//!
//! # Exclusions
//!
//! No filesystem, network, database, GPU, clock or camera dependency. The
//! catalog is handed in as text by the host (see [`index::Catalog::parse`]);
//! the optional `index-io` feature only adds a convenience reader for the
//! native replay harness. No `unsafe`, no global mutable state, no memoization
//! that could outlive one call: every entry point is a pure function of its
//! arguments, so a still card re-read on a later frame is re-proved rather
//! than remembered.
//!
//! # Proof invariant
//!
//! [`proof::VerifiedPrinting`] can only be built by its checked constructor
//! from evidence that names one physical footer and is corroborated by the
//! title. A manual selection, a catalog row, a `confidence` of 1.0 or a
//! title-only guess cannot produce one. See the [`proof`] module docs.
#![warn(clippy::pedantic)]
// Geometry in this crate is pixel and tensor shape: small, non-negative and
// bounded by a few thousand. The float-cast lints therefore fire on code that
// cannot lose anything, and the values they complain about are never in the
// proof path - a cast cannot choose a printing. Allowed once, here, with the
// reason stated, instead of buried in every geometry helper.
#![allow(clippy::cast_precision_loss)]
#![allow(clippy::cast_sign_loss)]
#![allow(clippy::cast_possible_truncation)]
#![allow(clippy::cast_possible_wrap)]

pub mod batch;
pub mod conflict;
pub mod decode;
pub mod error;
pub mod footer;
pub mod index;
pub mod layout;
pub mod proof;
pub mod text;
pub mod title;

pub use error::{IdentityError, Result};

/// Version of the catalog dump format [`index::Catalog::parse`] accepts.
///
/// Bumping this is a contract change: the host dump writer and this parser
/// must move together, and the reader rejects any other value.
pub const CATALOG_FORMAT: u32 = 1;
