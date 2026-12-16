//! Feed raw scene reads to `proof::resolve` and report what the engine decides.
//!
//! This is the Rust side of the B2 evidence: `experiments/identity/scene-b2.cjs`
//! runs the real browser scene path over a saved frame and records every raw
//! strip read; this tool takes those reads - never the expected printing IDs -
//! and asks the same `proof::resolve` the oracle tests use what it makes of
//! them, with the provenance the scene actually had (region, frame, generation,
//! attempt, band).
//!
//! Input is one strip per TSV line, nine tab-separated columns:
//!
//! ```text
//! region  frame  generation  attempt  layout  strip_id  kind  confidence  text
//! ```
//!
//! A strip whose decode is empty is not evidence and is skipped; the count of
//! skipped strips is reported so a half-read band is visible, not hidden.
//!
//! Run with the catalog dump the oracle uses:
//!
//! ```text
//! CARDSCAN_IDENTITY_DUMP=/path/catalog.dump \
//!     cargo run --release --example resolve_reads -- /path/reads.tsv
//! ```
#![allow(clippy::print_stdout)]

use std::collections::BTreeMap;

use cardscan_identity::index::Catalog;
use cardscan_identity::layout::{Layout, StripKind};
use cardscan_identity::proof::{self, Decision, Evidence, StripRef};

/// One raw strip as the scene recorded it.
struct RawStrip {
    id: String,
    kind: StripKind,
    confidence: f32,
    text: String,
}

fn parse_kind(name: &str) -> StripKind {
    match name {
        "title" => StripKind::Title,
        "set" => StripKind::SetCode,
        "collector" => StripKind::Collector,
        other => panic!("unknown strip kind '{other}'"),
    }
}

fn main() {
    let dump_path = std::env::var("CARDSCAN_IDENTITY_DUMP").unwrap_or_else(|_| {
        panic!("CARDSCAN_IDENTITY_DUMP must point at the catalog dump; build it with experiments/identity/dump-catalog.mjs")
    });
    let tsv_path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| panic!("usage: resolve_reads <reads.tsv>"));
    let dump = std::fs::read_to_string(&dump_path).unwrap_or_else(|err| {
        panic!("cannot read the catalog dump at {dump_path}: {err}")
    });
    let catalog = Catalog::parse(&dump).expect("catalog dump parse failed");
    let tsv = std::fs::read_to_string(&tsv_path).unwrap_or_else(|err| {
        panic!("cannot read the raw reads at {tsv_path}: {err}")
    });

    // Group strips by the request they belong to: one region, frame, generation
    // and attempt. A proof is exactly one such request's complete band set.
    let mut order: Vec<(String, String, u64, u32)> = Vec::new();
    let mut groups: BTreeMap<(String, String, u64, u32), (String, Vec<RawStrip>)> = BTreeMap::new();
    for (lineno, line) in tsv.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(9, '\t').collect();
        if parts.len() < 9 {
            panic!("line {} is not nine tab-separated columns: {line:?}", lineno + 1);
        }
        let key = (
            parts[0].to_owned(),
            parts[1].to_owned(),
            parts[2].parse().expect("generation must be a u64"),
            parts[3].parse().expect("attempt must be a u32"),
        );
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        let entry = groups.entry(key).or_insert_with(|| (parts[4].to_owned(), Vec::new()));
        entry.1.push(RawStrip {
            id: parts[5].to_owned(),
            kind: parse_kind(parts[6]),
            confidence: parts[7].parse().expect("confidence must be a float"),
            text: parts[8].to_owned(),
        });
    }

    for key in &order {
        let (region, frame, generation, attempt) = key;
        let (layout_name, strips) = &groups[key];
        let layout = Layout::from_name(layout_name).unwrap_or_else(|err| {
            panic!("region {region} has unknown layout '{layout_name}': {err}")
        });
        let mut evidence: Vec<Evidence> = Vec::new();
        let mut blank = 0usize;
        for strip in strips {
            // A strip that decoded to nothing is not evidence. Count it so an
            // incomplete band set is visible instead of silently dropped.
            if strip.text.is_empty() {
                blank += 1;
                continue;
            }
            let source = StripRef::try_new(region, frame, *generation, *attempt, &strip.id)
                .unwrap_or_else(|err| panic!("region {region} strip {}: {err}", strip.id));
            match Evidence::new(source, strip.kind, &strip.text, strip.confidence) {
                Ok(ev) => evidence.push(ev),
                Err(err) => {
                    blank += 1;
                    eprintln!("region {region} strip {} rejected: {err}", strip.id);
                }
            }
        }
        let decision = proof::resolve(&catalog, layout, &evidence);
        let (title, set, collector, scryfall) = match &decision {
            Decision::Exact(proof) => (
                proof.title().to_owned(),
                proof.set().to_owned(),
                proof.collector().to_owned(),
                proof.scryfall_id().to_owned(),
            ),
            _ => (String::new(), String::new(), String::new(), String::new()),
        };
        println!(
            "{region}\t{layout_name}\t{}\t{}\t{title}\t{set}\t{collector}\t{scryfall}\t{}\t{blank}",
            decision.kind(),
            decision.reason_text(),
            evidence.len(),
        );
    }
}
