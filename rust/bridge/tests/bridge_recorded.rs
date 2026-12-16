//! The integration gate over the real bridge and the nine recorded regions.
//!
//! This drives `cardscan_bridge::engine::Engine::resolve` - the same entry
//! the host's WASM boundary calls - from the raw recorded OCR of the B2
//! scene runs, and asserts what the JS control decided: the exact Scryfall
//! UUID of the provable paper region, the picker alternatives on every other
//! region, and the refusals on the adversarial transformations of the same
//! recorded reads. The expectations below are the control's own recorded
//! outcomes; the evidence never hands the Rust side the expected printing.
//!
//! The gate fails when the evidence is absent, on the oracle's convention: a
//! silent skip is how a previous handoff came to report a passing suite over
//! evidence it never read.
//!
//! ```text
//! CARDSCAN_IDENTITY_DUMP=<catalog dump> \
//! CARDSCAN_B2_EVIDENCE=<recorded-evidence dir> \
//!     cargo test --manifest-path rust/bridge/Cargo.toml --test bridge_recorded
//! ```

use cardscan_bridge::engine::{Engine, KeyJson, ReadJson};
use cardscan_bridge::outcome::OutcomeCode;
use cardscan_identity::layout::{Layout, StripKind};
use serde_json::{json, Value};

/// Where the catalog dump lives (the oracle's own variable).
const DUMP_ENV: &str = "CARDSCAN_IDENTITY_DUMP";

/// Where the recorded scene evidence lives.
const EVIDENCE_ENV: &str = "CARDSCAN_B2_EVIDENCE";

/// The printing the three paper regions prove, as the control recorded it.
const DEMONIC_CONSULTATION: &str = "4f2f0fda-592f-4420-9703-defa07ffa2dc";

/// The raw recorded OCR of the nine B2 regions, as the harness recorded it.
const READS_FILE: &str = "reads-r2.tsv";

/// The nine recorded regions, in scene order.
const REGIONS: [&str; 9] = [
    "f0r1", "f0r2", "f0r3", "f1r1", "f1r2", "f1r3", "f2r1", "f2r2", "f2r3",
];

/// One recorded read row: nine tab-separated fields, the text last and
/// possibly empty.
struct Row {
    region: &'static str,
    frame: String,
    generation: u64,
    attempt: u32,
    layout: String,
    strip: String,
    kind: String,
    confidence: f32,
    text: String,
}

/// One region, keyed the way the bridge keys it: the full outstanding
/// request, the region string the band ids carry, and the region's recorded
/// rows in recorded order.
struct RecordedRegion {
    key: KeyJson,
    region_id: u32,
    generation: u64,
    attempt: u32,
    layout: String,
    rows: Vec<ReadJson>,
}

fn evidence_dir() -> String {
    std::env::var(EVIDENCE_ENV).unwrap_or_else(|_| {
        panic!(
            "{EVIDENCE_ENV} is not set: this gate drives the real bridge over the recorded \
             B2 evidence and will not skip. Point it at the directory holding {READS_FILE} \
             and set {EVIDENCE_ENV}."
        )
    })
}

fn rows() -> Vec<Row> {
    let dir = evidence_dir();
    let path = format!("{dir}/{READS_FILE}");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|err| panic!("cannot read the recorded reads at {path}: {err}"));
    text.lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let fields: Vec<&str> = line.splitn(9, '\t').collect();
            assert_eq!(
                fields.len(),
                9,
                "a recorded read row has nine fields: {line}"
            );
            let region = REGIONS
                .iter()
                .copied()
                .find(|name| *name == fields[0])
                .unwrap_or_else(|| panic!("unknown recorded region {}", fields[0]));
            Row {
                region,
                frame: fields[1].to_owned(),
                generation: fields[2].parse().expect("generation"),
                attempt: fields[3].parse().expect("attempt"),
                layout: fields[4].to_owned(),
                strip: fields[5].to_owned(),
                kind: fields[6].to_owned(),
                confidence: fields[7].parse().expect("confidence"),
                text: fields[8].to_owned(),
            }
        })
        .collect()
}

/// The region's recorded rows keyed onto one engine request.
///
/// A recorded region id like `f0r2` is frame `f0`, region `r2`; the epoch
/// and track are the gate's own naming of the same physical place, and every
/// band of the region is rewritten onto that one key so the batch is exactly
/// the evidence the scene captured: one region, one frame, one generation,
/// one attempt.
fn region_of(rows: &[Row], name: &str) -> RecordedRegion {
    let group: Vec<&Row> = rows.iter().filter(|row| row.region == name).collect();
    assert_eq!(group.len(), 6, "{name} has the plan's six bands");
    assert!(
        group.iter().all(|row| row.frame == group[0].frame
            && row.generation == group[0].generation
            && row.attempt == group[0].attempt),
        "{name}: every band shares one frame, generation and attempt"
    );
    let first = group[0];
    let frame_id: u64 = first
        .frame
        .strip_prefix('f')
        .and_then(|digits| digits.parse().ok())
        .expect("recorded frame id");
    let region_id: u32 = name
        .split('r')
        .nth(1)
        .and_then(|digits| digits.parse().ok())
        .expect("recorded region id");
    let key: KeyJson = serde_json::from_value(json!({
        "epoch": 0,
        "frameId": frame_id,
        "regionId": region_id,
        "trackId": region_id,
        "generation": first.generation,
        "attempt": first.attempt,
    }))
    .expect("key");
    let area = format!("e0r{region_id}t{region_id}");
    let rows = group
        .iter()
        .map(|row| {
            let band = row
                .strip
                .split_once(':')
                .map_or(row.strip.as_str(), |(_, band)| band);
            serde_json::from_value(json!({
                "kind": row.kind,
                "text": row.text,
                "confidence": row.confidence,
                "stripId": format!("{area}:{band}"),
            }))
            .expect("read")
        })
        .collect();
    RecordedRegion {
        key,
        region_id,
        generation: first.generation,
        attempt: first.attempt,
        layout: first.layout.clone(),
        rows,
    }
}

/// What the control answered for each recorded region.
enum Answer {
    /// The paper region the conservative regional rule proves.
    Exact,
    /// The stack region: a strong title over a weak or blank footer.
    ChoiceField,
    /// The inset region: a strong title over a diagnostic footer.
    ChoiceAshnod,
}

fn expected(region: &str) -> Answer {
    match region {
        "f0r2" | "f1r1" | "f2r2" => Answer::Exact,
        "f0r1" | "f1r2" | "f2r1" => Answer::ChoiceField,
        "f0r3" | "f1r3" | "f2r3" => Answer::ChoiceAshnod,
        other => panic!("unexpected recorded region {other}"),
    }
}

fn loaded_engine() -> Engine {
    let dump_path = std::env::var(DUMP_ENV).unwrap_or_else(|_| {
        panic!(
            "{DUMP_ENV} is not set: this gate reads the whole snapshot and will not skip. \
             Build the dump with `node experiments/identity/dump-catalog.mjs \
             snapshot/scan-index.<hash>.json.gz <out.dump>` and set {DUMP_ENV}."
        )
    });
    let dump = std::fs::read_to_string(&dump_path)
        .unwrap_or_else(|err| panic!("cannot read the catalog dump at {dump_path}: {err}"));
    let mut engine = Engine::new();
    // The dictionary only feeds the recognizer; the proof path reads none of
    // it, and the gate is about the proof path.
    engine
        .load(&dump, "a\nb\nc\n")
        .expect("load the recorded catalog");
    engine
}

/// The wire role of every footer band is the role the layout assigns to that
/// band: the recorded reads must agree with the plan the bridge would make
/// before any of them is evidence.
#[test]
fn the_recorded_roles_and_keys_are_the_ones_the_plan_emits() {
    let rows = rows();
    for name in REGIONS {
        let group: Vec<&Row> = rows.iter().filter(|row| row.region == name).collect();
        let layout = Layout::from_name(&group[0].layout).expect("recorded layout");
        for row in &group {
            if let Some(index) = row
                .strip
                .split_once(":footer:")
                .and_then(|(_, index)| index.parse::<usize>().ok())
            {
                assert_eq!(
                    row.kind.as_str(),
                    StripKind::name(layout.footer_role(index)),
                    "{name}: the recorded role of {strip} is the role the {plan} layout \
                     assigns to that band",
                    strip = row.strip,
                    plan = group[0].layout,
                );
            } else {
                assert_eq!(
                    row.kind.as_str(),
                    "title",
                    "{name}: {strip} is a title band",
                    strip = row.strip
                );
            }
        }
    }
}

/// The nine recorded regions answer what the control answered: the three
/// paper regions prove the exact UUID with the set and number the footer
/// carries; the stack and inset regions open the picker over the title's
/// printings - a blank or weak footer never closes it, and a diagnostic rail
/// or inset footer never proves a printing.
#[test]
fn the_nine_recorded_regions_answer_what_the_control_answered() {
    let rows = rows();
    let engine = loaded_engine();
    for name in REGIONS {
        let region = region_of(&rows, name);
        let value = engine
            .resolve(&region.key, region.layout.as_str(), &region.rows)
            .unwrap_or_else(|err| panic!("{name}: the bridge refused recorded evidence: {err:?}"));
        // The answer always echoes the full key and never claims a finish.
        assert_eq!(value["key"]["epoch"], 0, "{name}");
        assert_eq!(value["key"]["regionId"], region.region_id, "{name}");
        assert_eq!(value["key"]["generation"], region.generation, "{name}");
        assert_eq!(value["key"]["attempt"], region.attempt, "{name}");
        assert_eq!(value["finish"], "unknown", "{name}");
        assert_eq!(value["finishSource"], "unknown", "{name}");
        assert_eq!(value["layout"], region.layout, "{name}");
        match expected(name) {
            Answer::Exact => {
                assert_eq!(value["kind"], "exact", "{name}: {value}");
                assert_eq!(value["proof"], true, "{name}");
                assert_eq!(
                    value["printing"]["scryfallId"], DEMONIC_CONSULTATION,
                    "{name}"
                );
                assert_eq!(value["printing"]["set"], "slc", "{name}");
                assert_eq!(value["printing"]["collector"], "4", "{name}");
                assert_eq!(value["printing"]["title"], "demonic consultation", "{name}");
                assert!(
                    value.get("candidates").is_none(),
                    "{name}: a proof offers no alternatives"
                );
            }
            Answer::ChoiceField => {
                assert_eq!(value["kind"], "choice", "{name}: {value}");
                assert_eq!(value["proof"], false, "{name}: a picker is never a proof");
                assert_eq!(value["title"], "field of the dead", "{name}");
                assert_eq!(
                    value["candidates"].as_array().map(Vec::len),
                    Some(7),
                    "{name}: the title's seven printings are the alternatives"
                );
            }
            Answer::ChoiceAshnod => {
                assert_eq!(value["kind"], "choice", "{name}: {value}");
                assert_eq!(value["proof"], false, "{name}: a picker is never a proof");
                assert_eq!(value["title"], "ashnod s altar", "{name}");
                assert_eq!(
                    value["candidates"].as_array().map(Vec::len),
                    Some(18),
                    "{name}: the title's eighteen printings are the alternatives"
                );
            }
        }
        if let Some(candidates) = value["candidates"].as_array() {
            for candidate in candidates {
                assert!(
                    candidate["scryfallId"].is_string()
                        && !candidate["scryfallId"].as_str().unwrap().is_empty(),
                    "{name}: every alternative carries its catalog UUID"
                );
            }
        }
        if !matches!(expected(name), Answer::Exact) {
            assert_ne!(
                value["kind"], "exact",
                "{name}: a rail or an inset footer is diagnostic, never a proof"
            );
        }
    }
}

/// The adversarial negatives over the same recorded reads: a crossed role, a
/// foreign strip, a contradicted title, a band read twice, a weakened title
/// and a protocol fault. None of them proves a printing, and a protocol fault
/// is refused rather than answered with a picker.
#[test]
fn the_adversarial_negatives_never_prove_a_printing() {
    let rows = rows();
    let engine = loaded_engine();
    let region = region_of(&rows, "f0r2");

    // A crossed role: the card face's two footer columns swapped - the
    // collector bands' reads relabeled as set reads, and the set bands'
    // reads into the collector bands. The evidence contradicts the plan
    // that asked for it, so the batch is refused.
    let mut crossed = reads_json(&rows, "f0r2");
    crossed[2]["kind"] = json!("set");
    crossed[3]["kind"] = json!("set");
    crossed[4]["kind"] = json!("collector");
    crossed[5]["kind"] = json!("collector");
    let value = resolve_values(&engine, &region, crossed);
    assert_eq!(value["kind"], "miss", "crossed roles: {value}");
    assert_eq!(
        value["reason"], "a strip's role disagrees with the band it came from",
        "crossed roles: {value}"
    );
    assert!(
        value.get("candidates").is_none(),
        "crossed roles prove no picker"
    );

    // A foreign strip: the same pixels read in another region are not this
    // request's evidence.
    let mut foreign = reads_json(&rows, "f0r2");
    foreign[2]["stripId"] = json!("e0r1t1:footer:0");
    let value = resolve_values(&engine, &region, foreign);
    assert_eq!(value["kind"], "miss", "foreign strip: {value}");
    assert_eq!(value["reason"], "a strip is not one this layout requests");
    assert!(
        value.get("candidates").is_none(),
        "a foreign strip proves no picker"
    );

    // A contradicted title: one band names a different card. No proof and
    // no choice may ship over contradictory titles.
    let mut contradicted = reads_json(&rows, "f0r2");
    contradicted[1]["text"] = json!("FIELD OF THE DEAD");
    let value = resolve_values(&engine, &region, contradicted);
    assert_ne!(value["kind"], "exact", "contradicted title: {value}");
    assert_ne!(value["kind"], "choice", "contradicted title: {value}");
    assert_eq!(value["proof"], false, "contradicted title: {value}");

    // A band read twice: one piece of evidence cannot corroborate itself.
    let mut doubled = reads_json(&rows, "f0r2");
    doubled.push(doubled[2].clone());
    let value = resolve_values(&engine, &region, doubled);
    assert_eq!(value["kind"], "miss", "doubled band: {value}");
    assert_eq!(value["reason"], "a band was read twice into one request");

    // A weakened title: below the picker's own floor the picker stays shut,
    // and the honest stop is the strict policy's retry.
    let mut weakened = reads_json(&rows, "f0r2");
    weakened[0]["confidence"] = json!(0.5);
    let value = resolve_values(&engine, &region, weakened);
    assert_eq!(value["kind"], "retry", "weakened title: {value}");
    assert!(
        value.get("candidates").is_none(),
        "a weak title proves no picker"
    );

    // A protocol fault: an unknown read kind is refused at the boundary,
    // never answered with a picker.
    let mut fault = reads_json(&rows, "f0r2");
    fault[0]["kind"] = json!("barcode");
    let reads: Vec<ReadJson> =
        serde_json::from_value(Value::Array(fault)).expect("protocol fault reads");
    let err = engine
        .resolve(&region.key, "paper", &reads)
        .expect_err("a protocol fault is refused, not answered");
    assert_eq!(err.code, OutcomeCode::InvalidInput);
    assert!(
        err.key
            .as_deref()
            .is_some_and(|key| key.contains("read kind")),
        "the refusal names the read kind: {err:?}"
    );
}

/// The JSON reads of one region, for the adversarial mutations.
fn reads_json(rows: &[Row], name: &str) -> Vec<Value> {
    rows.iter()
        .filter(|row| row.region == name)
        .map(|row| {
            let band = row
                .strip
                .split_once(':')
                .map_or(row.strip.as_str(), |(_, band)| band);
            json!({
                "kind": row.kind,
                "text": row.text,
                "confidence": row.confidence,
                "stripId": format!("{}:{band}", area_of(name)),
            })
        })
        .collect()
}

/// The region string the rewritten band ids carry.
fn area_of(name: &str) -> String {
    let region_id: u32 = name
        .split('r')
        .nth(1)
        .and_then(|digits| digits.parse().ok())
        .expect("recorded region id");
    format!("e0r{region_id}t{region_id}")
}

/// Resolves mutated JSON reads through the real bridge.
fn resolve_values(engine: &Engine, region: &RecordedRegion, reads: Vec<Value>) -> Value {
    let reads: Vec<ReadJson> = serde_json::from_value(Value::Array(reads)).expect("reads");
    engine
        .resolve(&region.key, "paper", &reads)
        .expect("resolve")
}
