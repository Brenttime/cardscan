//! Feed raw scene reads to `proof::resolve`, `proof::resolve_regional` and
//! `proof::picker` and report what each policy decides.
//!
//! This is the Rust side of the B2 evidence: `experiments/identity/scene-b2.cjs`
//! runs the real browser scene path over a saved frame and records every raw
//! strip read; this tool takes those reads - never the expected printing IDs -
//! and asks what each policy makes of them, with the provenance the scene
//! actually had (region, frame, generation, attempt, band). `proof::resolve` is
//! the strict general engine; `proof::resolve_regional` is the control's
//! conservative paper rule ported from `frontend/src/scanlab/recovery.mjs`; and
//! `proof::picker` is the control's title picker ported from
//! `frontend/src/scanlab/regionRead.mjs`, which opens a choice - never a proof -
//! when the exact footer fails. All three are reported side by side so a
//! divergence is visible per region.
//!
//! Input is one strip per TSV line, nine tab-separated columns:
//!
//! ```text
//! region  frame  generation  attempt  layout  strip_id  kind  confidence  text
//! ```
//!
//! Output is one TSV line per request: the eleven general-policy columns first
//! (the original ten plus a candidate count), then seven regional-policy
//! columns, then four picker-policy columns so all three decisions sit on one
//! line:
//!
//! ```text
//! region layout kind reason title set collector scryfall_id strips blank
//!        candidates regional_kind regional_reason regional_title regional_set
//!        regional_collector regional_scryfall_id regional_candidates
//!        picker_kind picker_reason picker_title picker_candidates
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
    let dump = std::fs::read_to_string(&dump_path)
        .unwrap_or_else(|err| panic!("cannot read the catalog dump at {dump_path}: {err}"));
    let catalog = Catalog::parse(&dump).expect("catalog dump parse failed");
    let tsv = std::fs::read_to_string(&tsv_path)
        .unwrap_or_else(|err| panic!("cannot read the raw reads at {tsv_path}: {err}"));

    // Group strips by the request they belong to: one region, frame, generation
    // and attempt. A proof is exactly one such request's complete band set.
    // One request's identity: region, frame, generation, attempt.
    type Request = (String, String, u64, u32);
    let mut order: Vec<Request> = Vec::new();
    let mut groups: BTreeMap<Request, (String, Vec<RawStrip>)> = BTreeMap::new();
    for (lineno, line) in tsv.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(9, '\t').collect();
        if parts.len() < 9 {
            panic!(
                "line {} is not nine tab-separated columns: {line:?}",
                lineno + 1
            );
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
        let entry = groups
            .entry(key)
            .or_insert_with(|| (parts[4].to_owned(), Vec::new()));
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
        let regional = proof::resolve_regional(&catalog, layout, &evidence);
        let picked = proof::picker(&catalog, &evidence);
        println!(
            "{region}\t{layout_name}\t{gkind}\t{greason}\t{gtitle}\t{gset}\t{gcollector}\t{gscryfall}\t{strips}\t{blank}\t{gcandidates}\t{rkind}\t{rreason}\t{rtitle}\t{rset}\t{rcollector}\t{rscryfall}\t{rcandidates}\t{pkind}\t{preason}\t{ptitle}\t{pcandidates}",
            gkind = decision.kind(),
            greason = decision.reason_text(),
            gtitle = exact_title(&decision),
            gset = exact_set(&decision),
            gcollector = exact_collector(&decision),
            gscryfall = exact_scryfall(&decision),
            strips = evidence.len(),
            blank = blank,
            gcandidates = candidate_count(&decision),
            rkind = regional.kind(),
            rreason = regional.reason_text(),
            rtitle = exact_title(&regional),
            rset = exact_set(&regional),
            rcollector = exact_collector(&regional),
            rscryfall = exact_scryfall(&regional),
            rcandidates = candidate_count(&regional),
            pkind = picked.kind(),
            preason = picked.reason_text(),
            ptitle = choice_title(&picked),
            pcandidates = candidate_count(&picked),
        );
    }
}

/// How many printings the decision leaves the user to choose between: one for an
/// exact proof, the candidate list for a choice, none for a retry or a miss.
fn candidate_count(decision: &Decision) -> usize {
    match decision {
        Decision::Exact(_) => 1,
        Decision::Choice { candidates, .. } => candidates.len(),
        Decision::Retry { .. } | Decision::Miss { .. } => 0,
    }
}

/// The choice's title, or empty when the decision is not a choice.
fn choice_title(decision: &Decision) -> String {
    match decision {
        Decision::Choice { title, .. } => title.clone(),
        _ => String::new(),
    }
}

/// The exact proof's title, or empty when the decision is not an exact proof.
fn exact_title(decision: &Decision) -> String {
    match decision {
        Decision::Exact(proof) => proof.title().to_owned(),
        _ => String::new(),
    }
}

/// The exact proof's set code, or empty when the decision is not an exact proof.
fn exact_set(decision: &Decision) -> String {
    match decision {
        Decision::Exact(proof) => proof.set().to_owned(),
        _ => String::new(),
    }
}

/// The exact proof's collector number, or empty when not an exact proof.
fn exact_collector(decision: &Decision) -> String {
    match decision {
        Decision::Exact(proof) => proof.collector().to_owned(),
        _ => String::new(),
    }
}

/// The exact proof's Scryfall id, or empty when not an exact proof.
fn exact_scryfall(decision: &Decision) -> String {
    match decision {
        Decision::Exact(proof) => proof.scryfall_id().to_owned(),
        _ => String::new(),
    }
}
