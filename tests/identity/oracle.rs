//! The oracle gate over the whole catalog, and the physical formats it rests on.
//!
//! Three questions, each with its own test:
//!
//! * does the resolver ever name a printing the evidence does not name, and
//!   does the accounting close over every printing in the snapshot (the full
//!   sweep, [`oracle_accounting_closes`]);
//! * does the end-to-end path - title matching, footer reading, proof policy -
//!   actually produce exacts, and where does it stop otherwise
//!   ([`the_end_to_end_path_proves_exact_printings`]);
//! * do the physical title and footer formats this engine claims to read behave
//!   as claimed on formats that are known good, independent of the snapshot
//!   ([`known_physical_formats_behave_as_claimed`]).
//!
//! The gate fails when the catalog dump is absent. A silent skip is how the
//! previous handoff came to report a passing suite over a catalog it never
//! read, so the dump is a hard requirement and the message says how to build
//! it:
//!
//! ```text
//! node experiments/identity/dump-catalog.mjs snapshot/scan-index.<hash>.json.gz \
//!     /tmp/catalog.dump
//! CARDSCAN_IDENTITY_DUMP=/tmp/catalog.dump \
//!     cargo test --manifest-path rust/identity/Cargo.toml --release
//! ```

use std::collections::BTreeMap;

use cardscan_identity::conflict;
use cardscan_identity::footer::{self, SetCodeView};
use cardscan_identity::index::Catalog;
use cardscan_identity::layout::{strips_for, Layout, StripKind};
use cardscan_identity::proof::{
    self, Decision, Evidence, EvidenceFault, EvidenceSet, StripRef, VerifiedPrinting,
};

/// Where the catalog dump lives.
const DUMP_ENV: &str = "CARDSCAN_IDENTITY_DUMP";

/// The catalog, or a failure that says exactly what to do about it.
fn catalog() -> Catalog {
    let path = std::env::var(DUMP_ENV).unwrap_or_else(|_| {
        panic!(
            "{DUMP_ENV} is not set: this gate reads the whole snapshot and will not \
             skip. Build the dump from the immutable snapshot with \
             `node experiments/identity/dump-catalog.mjs \
             snapshot/scan-index.<hash>.json.gz <out.dump>` and set {DUMP_ENV}."
        )
    });
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|err| panic!("cannot read the catalog dump at {path}: {err}"));
    Catalog::parse(&text)
        .unwrap_or_else(|err| panic!("{path} is not a catalog this build reads: {err}"))
}

/// The first title that lists each printing.
fn titles_of(catalog: &Catalog) -> BTreeMap<usize, String> {
    let mut out: BTreeMap<usize, String> = BTreeMap::new();
    for title in catalog.titles() {
        for printing in catalog.by_title(title) {
            out.entry(*printing as usize)
                .or_insert_with(|| (*title).to_owned());
        }
    }
    out
}

/// The six strips one region's proof reads, for a perfect recognizer.
///
/// The text is what a flawless read of that band would produce: the canonical
/// title, the set code as printed, and the collector number as printed.
#[allow(clippy::too_many_arguments)]
fn perfect_evidence(
    layout: Layout,
    region: &str,
    frame: &str,
    generation: u64,
    attempt: u32,
    title: &str,
    set: &str,
    number: &str,
    visible: Option<f32>,
) -> Vec<Evidence> {
    strips_for(layout, region)
        .iter()
        .map(|request| {
            let text = match request.kind {
                StripKind::Title => title,
                StripKind::SetCode => set,
                StripKind::Collector => number,
            };
            let source =
                StripRef::try_new(region, frame, generation, attempt, &request.id).expect("id");
            // A card face's own footer needs no visibility claim; a rail or an
            // inset band does, and the caller decides how much of it shows.
            let visible = if request.source.name() == "card" {
                None
            } else {
                visible
            };
            Evidence::with_visibility(source, request.kind, text, 0.97, visible)
                .expect("valid evidence")
        })
        .collect()
}

/// The physical-key layer over the whole snapshot: what a perfect footer read
/// could prove, and what it could not, with every printing accounted for.
#[test]
fn oracle_accounting_closes() {
    let catalog = catalog();
    let titles = titles_of(&catalog);
    let total = catalog.printings().len();
    let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let bump = |counts: &mut BTreeMap<&'static str, usize>, name: &'static str| {
        *counts.entry(name).or_default() += 1;
    };
    let mut wrong: Vec<String> = Vec::new();
    for printing in 0..total {
        let Some(key) = catalog.physical_key_of(printing) else {
            bump(&mut counts, "no physical footer in the snapshot");
            continue;
        };
        let Some(title) = titles.get(&printing) else {
            bump(&mut counts, "no title row names this printing");
            continue;
        };
        if title.is_empty() {
            bump(&mut counts, "an empty title row names this printing");
            continue;
        }
        let codes = [key.set.clone()];
        let totals = [(key.number.clone(), 0i64)];
        let resolved = conflict::resolve_footer(&catalog, title, &codes, &totals);
        let Some(index) = resolved else {
            if conflict::is_collision(&catalog, title, printing) {
                bump(&mut counts, "abstained: printings share one footer");
            } else {
                bump(
                    &mut counts,
                    "abstained: footer names no printing of the title",
                );
            }
            continue;
        };
        if index != printing {
            wrong.push(format!("printed {printing} but resolved {index}"));
            continue;
        }
        match VerifiedPrinting::proven(&catalog, printing, &key.set, &key.number, title) {
            Ok(verified) => {
                if verified.printing_index() != printing {
                    wrong.push(format!(
                        "proved {printing} as {}",
                        verified.printing_index()
                    ));
                    continue;
                }
                bump(&mut counts, "proved");
            }
            Err(_) => bump(
                &mut counts,
                "refused: the proof policy rejected a named footer",
            ),
        }
    }
    let accounted: usize = counts.values().sum();
    assert!(
        wrong.is_empty(),
        "the resolver named a different printing {} times, e.g. {:?}",
        wrong.len(),
        &wrong[..wrong.len().min(5)]
    );
    assert_eq!(
        accounted, total,
        "the accounting lost printings: {counts:?} over {total}"
    );
    let proved = *counts.get("proved").unwrap_or(&0);
    assert!(proved > 0, "no printing could be proved at all: {counts:?}");
    eprintln!("oracle accounting over {total} printings: {counts:?}");
}

/// The end-to-end path over a sample drawn across the whole catalog.
///
/// The first handoff sampled the first 200 printings in index order, which is
/// a run of basic lands, and asserted only that it had looked at something.
/// This sample strides the catalog, requires exacts, and names the reason for
/// every printing that did not become one.
#[test]
fn the_end_to_end_path_proves_exact_printings() {
    const SAMPLE: usize = 200;
    let catalog = catalog();
    let titles = titles_of(&catalog);
    let total = catalog.printings().len();
    let stride = (total / SAMPLE).max(1);
    let mut checked = 0usize;
    let mut exacts = 0usize;
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut lost: BTreeMap<String, usize> = BTreeMap::new();
    let mut lost_samples: Vec<String> = Vec::new();
    let mut wrong: Vec<String> = Vec::new();
    let mut printing = 0usize;
    while printing < total && checked < SAMPLE {
        let Some(title) = titles.get(&printing).filter(|title| !title.is_empty()) else {
            printing += stride;
            continue;
        };
        let Some(key) = catalog.physical_key_of(printing) else {
            printing += stride;
            continue;
        };
        let title = title.clone();
        // The collector strip is read off the card, so it carries the number
        // as printed (`key.raw`), not the normalized form the index stores.
        let evidence = perfect_evidence(
            Layout::Paper,
            "r1",
            "f1",
            0,
            0,
            &title,
            &key.set,
            &key.raw,
            None,
        );
        let decision = proof::resolve(&catalog, Layout::Paper, &evidence);
        let name = format!("{}:{}", decision.kind(), decision.reason_text());
        *counts.entry(name.clone()).or_default() += 1;
        match &decision {
            Decision::Exact(proved) => {
                if proved.printing_index() != printing {
                    wrong.push(format!(
                        "printing {printing} proved as {}",
                        proved.printing_index()
                    ));
                } else {
                    exacts += 1;
                }
            }
            // The physical-key layer resolved this one; the end-to-end path
            // did not. Every such loss has to carry a reason this test names.
            _ => {
                let codes = [key.set.clone()];
                let totals = [(key.number.clone(), 0i64)];
                if conflict::resolve_footer(&catalog, &title, &codes, &totals).is_some() {
                    *lost.entry(name).or_default() += 1;
                    if lost_samples.len() < 12 {
                        lost_samples.push(format!(
                            "{title:?} {}/{} ({})",
                            key.set,
                            key.number,
                            decision.reason_text()
                        ));
                    }
                }
            }
        }
        checked += 1;
        printing += stride;
    }
    assert!(checked > 0, "the sample covered nothing");
    assert!(
        wrong.is_empty(),
        "a printing resolved to another printing: {wrong:?}"
    );
    assert!(
        exacts > 0,
        "the end-to-end path proved no printing at all over {checked} sampled: \
         {counts:?}. A gate that only counts what it looked at is not a gate."
    );
    let lost_total: usize = lost.values().sum();
    eprintln!(
        "end-to-end sample of {checked} printings across {total}: exacts {exacts}, \
         decisions {counts:?}, losses the footer layer would have proved {lost:?} \
         ({lost_total})"
    );
    if !lost_samples.is_empty() {
        eprintln!("lost exacts: {:?}", lost_samples);
    }
}

/// A perfect read of a rail or an inset still has to have its band confirmed.
#[test]
fn a_nonpaper_layout_proves_only_with_a_confirmed_band() {
    let catalog = catalog();
    let titles = titles_of(&catalog);
    let printing = (0..catalog.printings().len())
        .find(|index| {
            catalog.physical_key_of(*index).is_some()
                && titles.get(index).is_some_and(|title| {
                    catalog.by_title(title).len() == 1
                        && !conflict::is_collision(&catalog, title, *index)
                })
        })
        .expect("a provable printing");
    let title = titles.get(&printing).expect("title").clone();
    let key = catalog.physical_key_of(printing).expect("key");
    for (layout, name) in [(Layout::Stack, "rail"), (Layout::Inset, "inset")] {
        let unconfirmed = perfect_evidence(
            layout,
            "r1",
            "f1",
            0,
            0,
            &title,
            &key.set,
            &key.number,
            None,
        );
        let decision = proof::resolve(&catalog, layout, &unconfirmed);
        assert_eq!(
            decision.kind(),
            "retry",
            "{name} footer with no visibility claim must be re-read, got {decision:?}"
        );
        assert_eq!(
            decision.reason_text(),
            "the sampler has not confirmed this layout's footer band"
        );
        let half = perfect_evidence(
            layout,
            "r1",
            "f1",
            0,
            0,
            &title,
            &key.set,
            &key.number,
            Some(0.5),
        );
        assert_eq!(
            proof::resolve(&catalog, layout, &half).reason_text(),
            "the sampler has not confirmed this layout's footer band"
        );
        let full = perfect_evidence(
            layout,
            "r1",
            "f1",
            0,
            0,
            &title,
            &key.set,
            &key.number,
            Some(1.0),
        );
        match proof::resolve(&catalog, layout, &full) {
            Decision::Exact(proved) => assert_eq!(proved.printing_index(), printing),
            other => panic!(
                "{name} band proved nothing: {} ({})",
                other.kind(),
                other.reason_text()
            ),
        }
    }
}

/// Evidence from two requests is never one proof, whatever the decoder said.
#[test]
fn mixed_regions_frames_and_generations_are_refused() {
    let catalog = Catalog::parse(&fixture()).expect("fixture");
    let base = perfect_evidence(
        Layout::Paper,
        "r1",
        "f1",
        0,
        0,
        "morbid opportunist",
        "m21",
        "80",
        None,
    );
    let mut cases: Vec<(Vec<Evidence>, EvidenceFault)> = Vec::new();
    // A second region in the same batch.
    let mut mixed = base.clone();
    mixed.push(
        perfect_evidence(
            Layout::Paper,
            "r2",
            "f1",
            0,
            0,
            "morbid opportunist",
            "m21",
            "80",
            None,
        )[0]
        .clone(),
    );
    cases.push((mixed, EvidenceFault::MixedRequest));
    // A second frame of the same region.
    let mut frame = perfect_evidence(
        Layout::Paper,
        "r1",
        "f2",
        0,
        0,
        "morbid opportunist",
        "m21",
        "80",
        None,
    );
    frame.extend(base.iter().skip(1).cloned());
    cases.push((frame, EvidenceFault::MixedRequest));
    // One strip carried over from a later generation, and one from a later
    // attempt: repeated treatment of the same pixels is not a second reading.
    let mut later_generation = base.clone();
    later_generation[4] = perfect_evidence(
        Layout::Paper,
        "r1",
        "f1",
        1,
        0,
        "morbid opportunist",
        "m21",
        "80",
        None,
    )[4]
    .clone();
    cases.push((later_generation, EvidenceFault::MixedRequest));
    let mut later_attempt = base.clone();
    later_attempt[5] = perfect_evidence(
        Layout::Paper,
        "r1",
        "f1",
        0,
        1,
        "morbid opportunist",
        "m21",
        "80",
        None,
    )[5]
    .clone();
    cases.push((later_attempt, EvidenceFault::MixedRequest));
    // One band missing, and one band read twice. The missing band is the last
    // one the request table asks for, whatever role that band carries in this
    // layout, so the expectation follows the band rather than hardcoding it.
    let last_kind = base[base.len() - 1].kind;
    cases.push((
        base[..base.len() - 1].to_vec(),
        EvidenceFault::Incomplete {
            missing: vec![last_kind],
        },
    ));
    let mut twice = base.clone();
    twice[0] = base[1].clone();
    cases.push((twice, EvidenceFault::DuplicateStrip));
    for (evidence, expected) in cases {
        let fault = EvidenceSet::try_new(Layout::Paper, &evidence)
            .expect_err("mixed evidence must not build a set");
        assert_eq!(fault, expected, "{fault:?} vs {expected:?}");
        let decision = proof::resolve(&catalog, Layout::Paper, &evidence);
        assert_ne!(
            decision.kind(),
            "exact",
            "mixed evidence produced an answer: {decision:?}"
        );
    }
}

/// A synthetic catalog whose printings carry real physical footer formats.
///
/// Nothing here comes from the snapshot: these are formats a camera can read
/// off a card - a printed fraction with its set total, a padded number, a
/// reprint sheet that prints the original's footer - so the assertions about
/// them stand on their own.
fn fixture() -> String {
    let mut dump = String::from("v\t1\n");
    dump += "name\tmorbid opportunist\n";
    dump += "name\tsmokestack\n";
    dump += "name\tsmokescreen\n";
    dump += "name\tforest\n";
    dump += "name\tforest bear\n";
    dump += "name\tfield of the dead\n";
    dump += "set\tm21\n";
    dump += "set\tmh2\n";
    dump += "set\tle\n";
    dump += "set\tplst\n";
    // Morbid Opportunist, printed twice under one physical footer: the
    // original m21 80 and The List's sheet printing of it.
    dump += "printing\t11111111-1111-1111-1111-111111111111\tm21\t80\t20200807\t0\n";
    dump += "printing\t44444444-4444-4444-4444-444444444444\tplst\tm21-80\t20241202\t10\n";
    // Smokestack: a padded number printed as a fraction with its set total.
    dump += "printing\t22222222-2222-2222-2222-222222222222\tmh2\t080\t20210423\t0\n";
    dump += "printing\t66666666-6666-6666-6666-666666666666\tmh2\t275\t20210423\t0\n";
    // Basic lands and a card whose name starts with another's.
    dump += "printing\t55555555-5555-5555-5555-555555555555\tle\t1\t19930701\t0\n";
    dump += "printing\t77777777-7777-7777-7777-777777777777\tle\t233\t19990601\t0\n";
    dump += "title\tmorbid opportunist\t0,1\n";
    dump += "title\tsmokestack\t2\n";
    dump += "title\tsmokescreen\t3\n";
    dump += "title\tforest\t4\n";
    dump += "title\tforest bear\t4\n";
    dump += "title\tfield of the dead\t5\n";
    dump
}

/// The physical formats the engine claims to read, checked on formats that are
/// known good rather than on the snapshot.
#[test]
fn known_physical_formats_behave_as_claimed() {
    let catalog = Catalog::parse(&fixture()).expect("fixture");
    let set_view = SetCodeView::new(&catalog);

    // A printed fraction is a strong number carrying its own set total.
    let strong = footer::strong_numbers(
        &catalog,
        &set_view,
        &["mh2".to_owned(), "080/275".to_owned()],
    );
    assert_eq!(strong.get("80"), Some(&275i64), "{strong:?}");

    // A set code spelled with digits in it is a code field, not a number:
    // 'M21 EN' is the m21 set code with a language tail on the same run.
    assert!(set_view.is_set_code_run("m21"), "m21 is a set");
    assert!(
        set_view.is_set_code_run("m21en"),
        "m21en is a set with a tail"
    );
    assert!(
        !set_view.is_set_code_run("m21english"),
        "the tail is at most two letters"
    );
    assert_eq!(
        set_view.codes(&["M21 EN".to_owned()]),
        vec!["m21".to_owned()]
    );

    // A five digit run is a padded collector number, never a set code.
    assert!(!set_view.is_set_code_run("00895093"));
    assert_eq!(set_view.numbers("00895093"), vec!["5093".to_owned()]);

    // A reprint sheet prints the original card's footer, so 'm21-80' is
    // physically m21 80 and the two printings are one collision group.
    assert!(conflict::is_collision(&catalog, "morbid opportunist", 0));
    assert!(conflict::is_collision(&catalog, "morbid opportunist", 1));
    assert!(!conflict::is_collision(&catalog, "smokestack", 2));
    assert_eq!(
        conflict::resolve_footer(
            &catalog,
            "morbid opportunist",
            &["m21".to_owned()],
            &[("80".to_owned(), 0)]
        ),
        None,
        "a shared footer is a collision group, not a choice"
    );

    // Positive: a legible footer on a printed fraction proves one printing.
    let evidence = perfect_evidence(
        Layout::Paper,
        "r1",
        "f1",
        0,
        0,
        "Smokestack",
        "mh2",
        "080/275",
        None,
    );
    match proof::resolve(&catalog, Layout::Paper, &evidence) {
        Decision::Exact(proved) => {
            assert_eq!(proved.printing_index(), 2);
            assert_eq!(proved.set(), "mh2");
            assert_eq!(proved.collector(), "80");
            assert_eq!(proved.title(), "smokestack");
        }
        other => panic!(
            "a legible footer proved nothing: {other:?}; direct: {:?}",
            VerifiedPrinting::proven(&catalog, 2, "mh2", "80", "smokestack")
        ),
    }

    // Negative: a number this title was never printed with names nothing.
    let unknown = perfect_evidence(
        Layout::Paper,
        "r1",
        "f1",
        0,
        0,
        "Smokestack",
        "mh2",
        "199",
        None,
    );
    let decision = proof::resolve(&catalog, Layout::Paper, &unknown);
    assert_eq!(decision.kind(), "miss", "{decision:?}");
    assert_eq!(
        decision.reason_text(),
        "the footer does not name exactly one printing"
    );

    // Contradiction: the title names one card, the footer another's printing.
    let contradicting = perfect_evidence(
        Layout::Paper,
        "r1",
        "f1",
        0,
        0,
        "Field of the Dead",
        "mh2",
        "080",
        None,
    );
    let decision = proof::resolve(&catalog, Layout::Paper, &contradicting);
    assert_eq!(decision.kind(), "miss", "{decision:?}");
    assert_eq!(
        decision.reason_text(),
        "the footer does not name exactly one printing"
    );

    // A title that starts a longer one is proved by its footer, and is never
    // offered as a choice on its own.
    let clipped = perfect_evidence(Layout::Paper, "r1", "f1", 0, 0, "Forest", "le", "1", None);
    match proof::resolve(&catalog, Layout::Paper, &clipped) {
        Decision::Exact(proved) => assert_eq!(proved.title(), "forest"),
        other => panic!("a legible basic land proved nothing: {other:?}"),
    }
    let reads = vec![
        cardscan_identity::text::find_card_by_ocr(&catalog, "Forest"),
        cardscan_identity::text::find_card_by_ocr(&catalog, "Forest"),
    ];
    assert!(catalog.is_prefix_of_longer("forest"));
    assert_eq!(
        cardscan_identity::title::may_offer_choice(&catalog, &reads),
        None
    );
}

/// The set-code view scopes digit codes without a title.
#[test]
fn the_set_code_view_scopes_digit_codes_without_a_title() {
    let catalog = catalog();
    let view = SetCodeView::new(&catalog);
    // A five digit run is a padded collector number, never a set code.
    assert!(!view.is_set_code_run("00895093"));
    assert_eq!(view.numbers("00895093"), vec!["5093".to_owned()]);
    // Every set the catalog carries is a code field, with or without a tail.
    if let Some(code) = catalog.sets().first() {
        assert!(view.is_set_code_run(code), "{code}");
        assert!(view.is_set_code_run(&format!("{code}en")), "{code}en");
    }
}
