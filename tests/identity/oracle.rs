//! The oracle ceiling over the whole catalog.
//!
//! This is the acceptance gate for the proof policy. It hands the resolver the
//! evidence a *perfect* recognizer would produce for every printing in the
//! snapshot and checks the one property that matters: the resolver never names
//! a printing the evidence does not name.
//!
//! Two layers are checked, because they answer different questions:
//!
//! * every printing goes through the physical-key layer
//!   ([`cardscan_identity::conflict::resolve_footer`] plus
//!   [`VerifiedPrinting::proven`]). A perfect read must prove that printing or
//!   abstain, and must never prove a different one.
//! * a sample goes through the whole end-to-end path, title matching and all,
//!   because that path is O(catalog) per read and the full sweep of it is a
//!   different measurement from the one this file makes.
//!
//! Run with:
//!
//! ```text
//! CARDSCAN_IDENTITY_DUMP=/path/to/catalog.dump cargo test --test oracle --release
//! ```
//!
//! The tests skip when the dump is absent, so a checkout without the private
//! snapshot still builds and tests.

use std::collections::BTreeMap;

use cardscan_identity::conflict;
use cardscan_identity::footer::SetCodeView;
use cardscan_identity::index::Catalog;
use cardscan_identity::layout::{Layout, StripKind};
use cardscan_identity::proof::{self, Decision, Evidence, VerifiedPrinting};

/// Reads the catalog dump named by `CARDSCAN_IDENTITY_DUMP`.
fn catalog() -> Option<Catalog> {
    let path = std::env::var("CARDSCAN_IDENTITY_DUMP").ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    Catalog::parse(&text).ok()
}

/// The first title that lists each printing.
fn titles_of(catalog: &Catalog) -> BTreeMap<usize, String> {
    let mut out: BTreeMap<usize, String> = BTreeMap::new();
    for title in catalog.titles() {
        for printing in catalog.by_title(title) {
            out.entry(*printing as usize).or_insert_with(|| (*title).to_owned());
        }
    }
    out
}

#[test]
fn a_perfect_read_never_proves_a_different_printing() {
    let Some(catalog) = catalog() else {
        eprintln!("skipped: CARDSCAN_IDENTITY_DUMP is not set");
        return;
    };
    let titles = titles_of(&catalog);
    let total = catalog.printings().len();
    let mut proved = 0usize;
    let mut abstained = 0usize;
    let mut wrong: Vec<String> = Vec::new();
    let mut shared = 0usize;
    for printing in 0..total {
        let Some(key) = catalog.physical_key_of(printing) else {
            continue;
        };
        let title = titles.get(&printing).map(String::as_str).unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let codes = [key.set.clone()];
        let totals = [(key.number.clone(), 0i64)];
        let resolved = conflict::resolve_footer(&catalog, title, &codes, &totals);
        let Some(index) = resolved else {
            if conflict::is_collision(&catalog, title, printing) {
                shared += 1;
            }
            abstained += 1;
            continue;
        };
        if index != printing {
            wrong.push(format!("printed {printing} but resolved {index}"));
            continue;
        }
        match VerifiedPrinting::proven(&catalog, printing, &key.set, &key.number, title) {
            Ok(verified) => {
                if verified.printing_index() != printing {
                    wrong.push(format!("proved {printing} as {}", verified.printing_index()));
                    continue;
                }
                proved += 1;
            }
            Err(_) => abstained += 1,
        }
    }
    assert!(
        wrong.is_empty(),
        "the resolver named a different printing {} times, e.g. {:?}",
        wrong.len(),
        &wrong[..wrong.len().min(5)]
    );
    eprintln!(
        "oracle ceiling over {total} printings: proved {proved}, abstained {abstained} \
         (of which {shared} are reprint sheets sharing a footer), wrong exacts {}",
        wrong.len()
    );
    assert!(proved > 0, "no printing could be proved at all");
}

#[test]
fn the_end_to_end_path_proves_a_sample_without_drifting() {
    let Some(catalog) = catalog() else {
        eprintln!("skipped: CARDSCAN_IDENTITY_DUMP is not set");
        return;
    };
    let titles = titles_of(&catalog);
    let total = catalog.printings().len();
    let mut checked = 0usize;
    let mut exacts = 0usize;
    let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut printing = 0usize;
    while checked < 200 && printing < total {
        let Some(key) = catalog.physical_key_of(printing) else {
            printing += 1;
            continue;
        };
        let Some(title) = titles.get(&printing) else {
            printing += 1;
            continue;
        };
        printing += 1;
        checked += 1;
        let evidence = vec![
            Evidence::new("a", "f1", StripKind::Title, title, 0.97).expect("valid"),
            Evidence::new("b", "f1", StripKind::Title, title, 0.97).expect("valid"),
            Evidence::new("a", "f1", StripKind::SetCode, &key.set, 0.97).expect("valid"),
            Evidence::new("a", "f1", StripKind::Collector, &key.number, 0.97).expect("valid"),
            Evidence::new("b", "f1", StripKind::SetCode, &key.set, 0.97).expect("valid"),
            Evidence::new("b", "f1", StripKind::Collector, &key.number, 0.97).expect("valid"),
        ];
        let decision = proof::resolve(&catalog, Layout::Paper, &evidence);
        *counts.entry(decision.kind()).or_default() += 1;
        if let Decision::Exact(proved) = &decision {
            if proved.printing_index() != printing - 1 {
                panic!(
                    "printing {} resolved to {}",
                    printing - 1,
                    proved.printing_index()
                );
            }
            exacts += 1;
        }
    }
    eprintln!("end-to-end sample of {checked} printings: {counts:?}, exacts {exacts}");
    assert!(checked > 0);
}

#[test]
fn the_set_code_view_scopes_digit_codes_without_a_title() {
    let Some(catalog) = catalog() else {
        eprintln!("skipped: CARDSCAN_IDENTITY_DUMP is not set");
        return;
    };
    let view = SetCodeView::new(&catalog);
    // A five digit run is a padded collector number, never a set code.
    assert!(!view.is_set_code_run("00895093"));
    assert_eq!(view.numbers("00895093"), vec!["5093".to_owned()]);
    // A code with a language tail is still a code field.
    // Every set the catalog carries is a code field, with or without a tail.
    if let Some(code) = catalog.sets().first() {
        assert!(view.is_set_code_run(code), "{code}");
        assert!(view.is_set_code_run(&format!("{code}en")), "{code}en");
    }
}
