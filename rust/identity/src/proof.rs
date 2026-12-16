//! The proof policy: does this evidence name exactly one printing?
//!
//! This is the heart of the crate and the only place an automatic answer may
//! be produced.
//!
//! # The invariant
//!
//! [`VerifiedPrinting`] has private fields and one checked constructor. There
//! is no other way to obtain one, so a manual selection, a catalog row, a
//! `confidence` of 1.0 or a title-only guess cannot produce automatic proof.
//! The constructor requires the complete identity key - a set code and a
//! collector number that together name one physical footer - corroborated by an
//! independent title read, with no conflict anywhere in the evidence.
//!
//! # What evidence is
//!
//! One [`Evidence`] is one strip's read, tagged with the region, frame and
//! generation it came from. Strips are never mixed across those boundaries:
//! a set code from one frame and a number from another is not one identity,
//! and repeated treatments of the same pixels test stability, not agreement
//! between independent observations.
//!
//! # Outcomes
//!
//! [`Decision`] is `Exact`, `Choice`, `Retry` or `Miss`. Recognition is not a
//! boolean: an unresolved card is a normal result, and every variant carries
//! the reason it stopped.

use crate::conflict;
use crate::footer::{self, SetCodeView};
use crate::index::Catalog;
use crate::layout::{Layout, StripKind};
use crate::title::{self, TitleCheck};

/// Confidence the control requires of every strip in a same-frame proof.
pub const MIN_STRIP_CONFIDENCE: f32 = 0.80;

/// The least of a band the sampler must confirm visible before a footer that
/// is not the card's own footer may be read as evidence.
pub const MIN_VISIBLE_FOOTER: f32 = 0.90;

/// One strip the recognizer read, and the request that produced it.
///
/// The four identity fields are the request key: a strip is one strip of one
/// region, in one frame, of one generation, on one attempt. Two strips from
/// different keys are not two readings of one card, and [`EvidenceSet`] will
/// not let them meet.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct StripRef {
    /// The region the strip was cropped from.
    pub region: String,
    /// The frame it was read in.
    pub frame: String,
    /// Which decode generation of that frame produced it.
    pub generation: u64,
    /// Which attempt at that generation produced it.
    pub attempt: u32,
    /// The named band the host was asked to read, echoed back verbatim.
    pub strip: String,
}

impl StripRef {
    /// Builds a strip reference, rejecting an identifier the host invented.
    ///
    /// # Errors
    ///
    /// [`crate::IdentityError::InvalidInput`] when any identifier is empty,
    /// longer than 64 characters, or carries a character outside
    /// `[A-Za-z0-9_.-]`. An identifier is a wire value, not prose.
    pub fn try_new(
        region: &str,
        frame: &str,
        generation: u64,
        attempt: u32,
        strip: &str,
    ) -> crate::Result<Self> {
        for (what, value) in [("region", region), ("frame", frame)] {
            if !valid_id(value) {
                return Err(crate::IdentityError::InvalidInput(format!(
                    "{what} '{value}' is not a usable strip identifier"
                )));
            }
        }
        if !valid_strip(strip) {
            return Err(crate::IdentityError::InvalidInput(format!(
                "strip '{strip}' is not a usable band identifier"
            )));
        }
        Ok(Self {
            region: region.to_owned(),
            frame: frame.to_owned(),
            generation,
            attempt,
            strip: strip.to_owned(),
        })
    }

    /// The part of this reference that must be identical across a proof.
    #[must_use]
    pub fn key(&self) -> RequestKey {
        RequestKey {
            region: self.region.clone(),
            frame: self.frame.clone(),
            generation: self.generation,
            attempt: self.attempt,
        }
    }
}

/// Whether a region or frame identifier is one the host and engine both name.
///
/// A strip identifier is allowed a `:` because it is a compound: a region, a
/// band role and an index, the shape [`crate::layout::strips_for`] emits.
fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'))
}

/// Whether a strip identifier is one the host and the engine can both name.
fn valid_strip(value: &str) -> bool {
    valid_id(value)
        || (value.len() <= 96 && value.contains(':') && valid_id(&value.replace(':', "")))
}

/// The request every strip in one proof must share.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RequestKey {
    /// The region the proof is about.
    pub region: String,
    /// The frame it was read in.
    pub frame: String,
    /// The decode generation of that frame.
    pub generation: u64,
    /// The attempt at that generation.
    pub attempt: u32,
}

/// One strip's read, tagged with where it came from.
#[derive(Debug, Clone, PartialEq)]
pub struct Evidence {
    /// Which strip of which request produced this read.
    pub source: StripRef,
    /// What the strip was evidence for.
    pub kind: StripKind,
    /// The decoded text.
    pub text: String,
    /// Decoder confidence for this strip.
    pub confidence: f32,
    /// The fraction of the band the sampler confirmed was visible, when the
    /// host reports one. A band whose extent is partly off the card, behind a
    /// rail or outside the fitted border cannot be read to completion, so a
    /// layout that does not sample the card's own footer must report this.
    pub visible: Option<f32>,
}

impl Evidence {
    /// Builds one piece of evidence from a strip reference.
    ///
    /// # Errors
    ///
    /// [`crate::IdentityError::InvalidInput`] for an empty decode, or a
    /// non-finite confidence outside `0.0..=1.0`.
    pub fn new(
        source: StripRef,
        kind: StripKind,
        text: &str,
        confidence: f32,
    ) -> crate::Result<Self> {
        Self::with_visibility(source, kind, text, confidence, None)
    }

    /// Builds one piece of evidence and records how much of its band the
    /// sampler confirmed was visible.
    ///
    /// # Errors
    ///
    /// [`crate::IdentityError::InvalidInput`] for an empty decode, a
    /// non-finite confidence outside `0.0..=1.0`, or a visibility outside it.
    pub fn with_visibility(
        source: StripRef,
        kind: StripKind,
        text: &str,
        confidence: f32,
        visible: Option<f32>,
    ) -> crate::Result<Self> {
        if text.is_empty() {
            return Err(crate::IdentityError::InvalidInput(
                "a strip that decoded to nothing is not evidence".to_owned(),
            ));
        }
        if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return Err(crate::IdentityError::InvalidInput(
                "evidence confidence must be a finite probability".to_owned(),
            ));
        }
        if let Some(value) = visible {
            if !value.is_finite() || !(0.0..=1.0).contains(&value) {
                return Err(crate::IdentityError::InvalidInput(
                    "visible band fraction must be a finite probability".to_owned(),
                ));
            }
        }
        Ok(Self {
            source,
            kind,
            text: text.to_owned(),
            confidence,
            visible,
        })
    }
}

/// Why a batch of strips cannot be one proof.
///
/// Every one of these is a host or protocol fault rather than a card the
/// engine could not read, so none of them may be resolved into an answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EvidenceFault {
    /// Nothing was handed over.
    Empty,
    /// The strips come from more than one region, frame, generation or attempt.
    MixedRequest,
    /// A strip is not one this layout asks for in this region.
    UnknownStrip,
    /// A strip carries a role the band it was read from does not have.
    KindMismatch,
    /// The same band was handed over twice.
    DuplicateStrip,
    /// A band the proof requires was not read at all.
    Incomplete {
        /// The requested kinds that are missing.
        missing: Vec<StripKind>,
    },
}

impl EvidenceFault {
    /// The interface v1 code for this fault.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Empty | Self::Incomplete { .. } => "retry",
            Self::MixedRequest | Self::UnknownStrip | Self::KindMismatch | Self::DuplicateStrip => {
                "invalid_input"
            }
        }
    }

    /// Why the batch stopped, in one line.
    #[must_use]
    pub const fn reason(&self) -> &'static str {
        match self {
            Self::Empty => "no evidence yet",
            Self::MixedRequest => "the strips span more than one region or frame",
            Self::UnknownStrip => "a strip is not one this layout requests",
            Self::KindMismatch => "a strip's role disagrees with the band it came from",
            Self::DuplicateStrip => "a band was read twice into one request",
            Self::Incomplete { .. } => "the required bands were not all read",
        }
    }
}

/// The strips of exactly one request, checked as a whole.
///
/// The proof never sees a loose slice of evidence: it sees the bands one
/// region asked for, read once each, in one frame. That is what stops a set
/// code from one frame meeting a number from another, and what stops a
/// partial read from being argued into an answer.
#[derive(Debug, Clone, PartialEq)]
pub struct EvidenceSet {
    layout: Layout,
    key: RequestKey,
    strips: Vec<Evidence>,
}

impl EvidenceSet {
    /// Checks a batch of strips against what `layout` asks of `region`.
    ///
    /// # Errors
    ///
    /// An [`EvidenceFault`] for a batch that is not one request's complete
    /// set of bands.
    pub fn try_new(
        layout: Layout,
        evidence: &[Evidence],
    ) -> std::result::Result<Self, EvidenceFault> {
        let Some(first) = evidence.first() else {
            return Err(EvidenceFault::Empty);
        };
        let key = first.source.key();
        if !evidence.iter().all(|strip| strip.source.key() == key) {
            return Err(EvidenceFault::MixedRequest);
        }
        let requests: Vec<crate::layout::StripRequest> =
            crate::layout::strips_for(layout, &key.region);
        let mut seen: Vec<&str> = Vec::new();
        for strip in evidence {
            let Some(request) = requests.iter().find(|r| r.id == strip.source.strip) else {
                return Err(EvidenceFault::UnknownStrip);
            };
            if request.kind != strip.kind {
                return Err(EvidenceFault::KindMismatch);
            }
            if seen.contains(&strip.source.strip.as_str()) {
                return Err(EvidenceFault::DuplicateStrip);
            }
            seen.push(&strip.source.strip);
        }
        let missing: Vec<StripKind> = {
            let mut kinds: Vec<StripKind> = Vec::new();
            for request in &requests {
                if !seen.contains(&request.id.as_str()) && !kinds.contains(&request.kind) {
                    kinds.push(request.kind);
                }
            }
            kinds
        };
        if !missing.is_empty() {
            return Err(EvidenceFault::Incomplete { missing });
        }
        Ok(Self {
            layout,
            key,
            strips: evidence.to_vec(),
        })
    }

    /// The layout these strips were cropped from.
    #[must_use]
    pub const fn layout(&self) -> Layout {
        self.layout
    }

    /// The request every strip in this set shares.
    #[must_use]
    pub const fn key(&self) -> &RequestKey {
        &self.key
    }

    /// The strips, in the order they were handed over.
    #[must_use]
    pub fn strips(&self) -> &[Evidence] {
        &self.strips
    }

    /// True when the sampler confirmed enough of every footer band for a
    /// layout that does not sample the card's own footer.
    #[must_use]
    pub fn footers_confirmed(&self) -> bool {
        if self.layout.footer_is_own() {
            return true;
        }
        self.strips
            .iter()
            .filter(|strip| strip.kind != StripKind::Title)
            .all(|strip| {
                strip
                    .visible
                    .is_some_and(|value| value >= MIN_VISIBLE_FOOTER)
            })
    }
}

/// A printing the evidence proved, with no way to be built by hand.
///
/// Every field is private. The only constructor is
/// [`VerifiedPrinting::proven`], which checks the complete identity key, the
/// title cross-check and the absence of conflicts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedPrinting {
    printing: usize,
    scryfall_id: String,
    set: String,
    collector: String,
    title: String,
}

impl VerifiedPrinting {
    /// Builds the one automatic proof this crate can produce.
    ///
    /// Requires: a printing index inside the catalog; a set code and a
    /// collector number that name exactly one physical footer; a title read
    /// that independently agrees with the candidate's title; and no conflict.
    ///
    /// # Errors
    ///
    /// [`crate::IdentityError::InvalidInput`] when any requirement fails. The
    /// message names the failed requirement, never the pixels.
    pub fn proven(
        catalog: &Catalog,
        printing: usize,
        set: &str,
        collector: &str,
        title: &str,
    ) -> crate::Result<Self> {
        let Some(entry) = catalog.printing(printing) else {
            return Err(crate::IdentityError::InvalidInput(format!(
                "printing {printing} is not in the catalog"
            )));
        };
        let Some(key) = catalog.physical_key_of(printing) else {
            return Err(crate::IdentityError::InvalidInput(
                "printing has no physical footer".to_owned(),
            ));
        };
        if set.is_empty() {
            return Err(crate::IdentityError::InvalidInput(
                "proof requires a set code".to_owned(),
            ));
        }
        if collector.is_empty() {
            return Err(crate::IdentityError::InvalidInput(
                "proof requires a collector number".to_owned(),
            ));
        }
        if key.set != set || crate::text::normalize_collector(&key.raw) != collector {
            return Err(crate::IdentityError::InvalidInput(
                "the identity key does not match the printing it names".to_owned(),
            ));
        }
        if title.is_empty()
            || !catalog
                .by_title(title)
                .iter()
                .any(|index| *index as usize == printing)
        {
            return Err(crate::IdentityError::InvalidInput(
                "the title does not name the candidate printing".to_owned(),
            ));
        }
        if conflict::is_collision(catalog, title, printing) {
            return Err(crate::IdentityError::InvalidInput(
                "the named footer is shared with another printing of this title".to_owned(),
            ));
        }
        Ok(Self {
            printing,
            scryfall_id: entry.scryfall_id.clone(),
            set: key.set.clone(),
            collector: key.number.clone(),
            title: title.to_owned(),
        })
    }

    /// The catalog index of the proved printing.
    #[must_use]
    pub const fn printing_index(&self) -> usize {
        self.printing
    }

    /// The canonical Scryfall UUID.
    #[must_use]
    pub fn scryfall_id(&self) -> &str {
        self.scryfall_id.as_str()
    }

    /// The set whose footer is physically printed.
    #[must_use]
    pub fn set(&self) -> &str {
        self.set.as_str()
    }

    /// The collector number, normalized.
    #[must_use]
    pub fn collector(&self) -> &str {
        self.collector.as_str()
    }

    /// The title the candidate printing belongs to.
    #[must_use]
    pub fn title(&self) -> &str {
        self.title.as_str()
    }
}

/// Why a decision stopped where it did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reason(pub &'static str);

/// What the evidence produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// The evidence names exactly one printing.
    Exact(VerifiedPrinting),
    /// The title names a card but the printing is a choice; the user picks.
    Choice {
        /// The normalized title.
        title: String,
        /// Catalog indices the user may pick between.
        candidates: Vec<usize>,
        /// Why a choice is being offered.
        reason: Reason,
    },
    /// The evidence is incomplete; re-read the same region.
    Retry {
        /// Why the read stopped.
        reason: Reason,
    },
    /// The evidence cannot name this card, and re-reading will not help.
    Miss {
        /// Why the read stopped.
        reason: Reason,
    },
}

impl Decision {
    /// The interface v1 outcome name.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Exact(_) => "exact",
            Self::Choice { .. } => "choice",
            Self::Retry { .. } => "retry",
            Self::Miss { .. } => "miss",
        }
    }

    /// The human-readable reason this decision stopped, for diagnostics.
    #[must_use]
    pub fn reason_text(&self) -> &'static str {
        match self {
            Self::Exact(_) => "the evidence names exactly one printing",
            Self::Choice { reason, .. } | Self::Retry { reason } | Self::Miss { reason } => {
                reason.0
            }
        }
    }
}

/// Proves one region's evidence.
///
/// `layout` is what the geometry lane found. The proof reads exactly the bands
/// that layout requests, in one request, once each:
///
/// 1. The batch must be one request's complete band set, with one region,
///    frame, generation and attempt. Anything else is a protocol fault and is
///    never argued into an answer.
/// 2. Every strip must clear [`MIN_STRIP_CONFIDENCE`].
/// 3. A layout that does not sample the card's own footer must have had its
///    footer bands confirmed visible by the sampler.
/// 4. Title reads must agree and name one catalog title.
/// 5. Footer reads must name a set code and a collector number.
/// 6. The physical footer must name exactly one printing of that title.
/// 7. The title must independently agree with the candidate.
/// 8. No conflict may remain, and [`VerifiedPrinting::proven`] must accept the
///    key the evidence named.
// One function on purpose: splitting it would scatter the order in which
// evidence is accepted, and that order is the control.
#[allow(clippy::too_many_lines)]
#[must_use]
pub fn resolve(catalog: &Catalog, layout: Layout, evidence: &[Evidence]) -> Decision {
    if !layout.can_prove() {
        return Decision::Miss {
            reason: Reason("layout carries no provable footer"),
        };
    }
    let set = match EvidenceSet::try_new(layout, evidence) {
        Ok(set) => set,
        Err(fault) => {
            let decision = match fault.code() {
                "retry" => Decision::Retry {
                    reason: Reason(fault.reason()),
                },
                _ => Decision::Miss {
                    reason: Reason(fault.reason()),
                },
            };
            return decision;
        }
    };
    let evidence = set.strips();
    let weak = evidence
        .iter()
        .any(|strip| strip.confidence < MIN_STRIP_CONFIDENCE);
    if weak {
        return Decision::Retry {
            reason: Reason("a strip is below the confidence floor"),
        };
    }
    if !set.footers_confirmed() {
        return Decision::Retry {
            reason: Reason("the sampler has not confirmed this layout's footer band"),
        };
    }
    let titles: Vec<&Evidence> = evidence
        .iter()
        .filter(|strip| strip.kind == StripKind::Title)
        .collect();
    let reads: Vec<crate::text::NameMatch> = titles
        .iter()
        .map(|strip| crate::text::find_card_by_ocr(catalog, &strip.text))
        .collect();
    for read in &reads {
        if !title::is_cross_check_read(read.via) {
            return Decision::Miss {
                reason: Reason("a title read was only named by a confusion fold"),
            };
        }
    }
    let Some(title) = title::agreed_title(&reads) else {
        return Decision::Retry {
            reason: Reason("the title reads disagree"),
        };
    };
    let view = SetCodeView::for_title(catalog, &title);
    let footer_reads: Vec<String> = evidence
        .iter()
        .filter(|strip| strip.kind != StripKind::Title)
        .map(|strip| strip.text.clone())
        .collect();
    let codes = view.codes(&footer_reads);
    let totals: Vec<(String, i64)> = footer::strong_numbers(catalog, &view, &footer_reads)
        .into_iter()
        .collect();
    let numbers: Vec<(String, i64)> = if totals.is_empty() {
        let mut numbers: Vec<String> = Vec::new();
        for read in &footer_reads {
            for number in view
                .numbers(read)
                .into_iter()
                .chain(view.padded_numbers(read))
            {
                if !numbers.contains(&number) {
                    numbers.push(number);
                }
            }
        }
        numbers.into_iter().map(|number| (number, 0i64)).collect()
    } else {
        totals
    };
    let Some(printing) = conflict::resolve_footer(catalog, &title, &codes, &numbers) else {
        return Decision::Miss {
            reason: Reason("the footer does not name exactly one printing"),
        };
    };
    // The key that is proved has to be one the evidence actually read, picked
    // out of this frame's reads rather than taken in whatever order a map
    // happened to iterate: a set-less pass ignores the code by design, and a
    // read of '080/275' yields both the number and the total.
    let read_key = {
        let Some(key) = catalog.physical_key_of(printing) else {
            return Decision::Miss {
                reason: Reason("the named printing carries no footer"),
            };
        };
        let printed = crate::text::normalize_collector(&key.raw);
        let set = codes.iter().find(|code| **code == key.set);
        let number = numbers
            .iter()
            .find(|(candidate, _)| *candidate == printed)
            .map(|(candidate, _)| candidate);
        match (set, number) {
            (Some(set), Some(number)) => Some(((*set).clone(), (*number).clone())),
            _ => None,
        }
    };
    let Some((set, collector)) = read_key else {
        return Decision::Miss {
            reason: Reason("the reads do not carry the key the footer named"),
        };
    };
    match title::cross_check(catalog, &reads, catalog.canonical_name_of(&title)) {
        TitleCheck::Agrees => {}
        TitleCheck::Disagrees => {
            return Decision::Miss {
                reason: Reason("the title contradicts the footer"),
            }
        }
        TitleCheck::Unstable => {
            return Decision::Retry {
                reason: Reason("the title reads disagree"),
            }
        }
        TitleCheck::Weak => {
            return Decision::Retry {
                reason: Reason("the title is not specific enough"),
            }
        }
        TitleCheck::Unsupported => {
            return Decision::Miss {
                reason: Reason("a read carried an unsupported character"),
            }
        }
    }
    match VerifiedPrinting::proven(catalog, printing, &set, &collector, &title) {
        Ok(proof) => Decision::Exact(proof),
        Err(_) => Decision::Miss {
            reason: Reason("the identity key is incomplete"),
        },
    }
}

/// How many strips a layout's proof reads.
#[must_use]
pub fn required_strips(layout: Layout) -> usize {
    layout.proof_bands().len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::Catalog;

    fn catalog() -> Catalog {
        let mut dump = String::from("v\t1\n");
        dump += "name\tmorbid opportunist\n";
        dump += "name\tfield of the dead\n";
        dump += "name\tforest\n";
        dump += "set\tm21\n";
        dump += "set\tle\n";
        dump += "set\tplst\n";
        dump += "printing\t11111111-1111-1111-1111-111111111111\tm21\t080\t20210423\t0\n";
        dump += "printing\t22222222-2222-2222-2222-222222222222\tle\t233\t19990601\t0\n";
        dump += "printing\t33333333-3333-3333-3333-333333333333\tplst\tm21-80\t20241202\t10\n";
        dump += "title\tmorbid opportunist\t0,2\n";
        dump += "title\tfield of the dead\t1\n";
        dump += "title\tforest\t1\n";
        Catalog::parse(&dump).expect("fixture")
    }

    fn source(strip: &str) -> StripRef {
        StripRef::try_new("r1", "f1", 0, 0, strip).expect("valid strip")
    }

    /// The strip id a paper layout asks for, so tests name the same bands the
    /// request table does.
    fn paper_id(index: usize) -> String {
        crate::layout::strips_for(Layout::Paper, "r1")[index]
            .id
            .clone()
    }

    fn evidence(kind: StripKind, text: &str) -> Evidence {
        let index = match kind {
            StripKind::Title => 0,
            StripKind::SetCode => 2,
            StripKind::Collector => 4,
        };
        Evidence::new(source(&paper_id(index)), kind, text, 0.95).expect("valid evidence")
    }

    #[test]
    fn a_partial_read_is_re_read_not_resolved() {
        let catalog = catalog();
        let decision = resolve(
            &catalog,
            Layout::Paper,
            &[evidence(StripKind::Title, "Forest")],
        );
        assert_eq!(decision.kind(), "retry");
    }

    #[test]
    fn strips_from_two_frames_are_never_one_proof() {
        let catalog = catalog();
        let first = StripRef::try_new("r1", "f1", 0, 0, &paper_id(0)).expect("strip");
        let second = StripRef::try_new("r1", "f2", 0, 0, &paper_id(0)).expect("strip");
        let strips = vec![
            Evidence::new(first, StripKind::Title, "Morbid Opportunist", 0.95).expect("e"),
            Evidence::new(second, StripKind::Title, "Morbid Opportunist", 0.95).expect("e"),
        ];
        assert_eq!(
            EvidenceSet::try_new(Layout::Paper, &strips),
            Err(EvidenceFault::MixedRequest)
        );
        let decision = resolve(&catalog, Layout::Paper, &strips);
        assert_eq!(decision.kind(), "miss");
        assert_eq!(
            decision.reason_text(),
            "the strips span more than one region or frame"
        );
    }

    #[test]
    fn a_band_read_twice_is_not_two_readings() {
        let _catalog = catalog();
        let id = paper_id(0);
        let strips = vec![
            Evidence::new(source(&id), StripKind::Title, "Morbid Opportunist", 0.95).expect("e"),
            Evidence::new(source(&id), StripKind::Title, "Morbid Opportunist", 0.95).expect("e"),
        ];
        assert_eq!(
            EvidenceSet::try_new(Layout::Paper, &strips),
            Err(EvidenceFault::DuplicateStrip)
        );
    }

    #[test]
    fn a_strip_the_layout_never_asked_for_is_rejected() {
        let _catalog = catalog();
        // A band the layout does not request: it is not a strip of this frame.
        let stranger = StripRef::try_new("r1", "f1", 0, 0, "r1:extra:0").expect("strip");
        let strips = vec![Evidence::new(stranger, StripKind::Title, "Forest", 0.95).expect("e")];
        assert_eq!(
            EvidenceSet::try_new(Layout::Paper, &strips),
            Err(EvidenceFault::UnknownStrip)
        );
    }

    #[test]
    fn a_complete_read_with_one_strip_from_another_region_is_refused() {
        let catalog = catalog();
        // A full request for r1, with the second title band carried over from
        // another region: the batch is not one request, so it is not proof.
        let outside = StripRef::try_new("r2", "f1", 0, 0, "r2:title:1").expect("strip");
        let mut strips: Vec<Evidence> = (0..6)
            .map(|index| {
                let id = paper_id(index);
                let kind = crate::layout::strips_for(Layout::Paper, "r1")[index].kind;
                let text = match kind {
                    StripKind::Title => "Morbid Opportunist",
                    StripKind::SetCode => "m21",
                    StripKind::Collector => "80",
                };
                Evidence::new(source(&id), kind, text, 0.95).expect("valid evidence")
            })
            .collect();
        strips[1] = Evidence::new(outside, StripKind::Title, "Morbid Opportunist", 0.95)
            .expect("valid evidence");
        assert_eq!(
            EvidenceSet::try_new(Layout::Paper, &strips),
            Err(EvidenceFault::MixedRequest)
        );
        let decision = resolve(&catalog, Layout::Paper, &strips);
        assert_eq!(decision.kind(), "miss");
        assert_eq!(
            decision.reason_text(),
            "the strips span more than one region or frame"
        );
    }

    #[test]
    fn a_rail_footer_needs_a_confirmed_band_before_it_is_evidence() {
        let catalog = catalog();
        let strips: Vec<Evidence> = crate::layout::strips_for(Layout::Stack, "r1")
            .iter()
            .map(|request| {
                let text = match request.kind {
                    StripKind::Title => "Morbid Opportunist",
                    StripKind::SetCode => "m21",
                    StripKind::Collector => "80",
                };
                Evidence::with_visibility(
                    StripRef::try_new("r1", "f1", 0, 0, &request.id).expect("strip"),
                    request.kind,
                    text,
                    0.95,
                    None,
                )
                .expect("e")
            })
            .collect();
        let decision = resolve(&catalog, Layout::Stack, &strips);
        assert_eq!(decision.kind(), "retry");
        assert_eq!(
            decision.reason_text(),
            "the sampler has not confirmed this layout's footer band"
        );
    }

    #[test]
    fn a_low_confidence_strip_asks_for_a_re_read() {
        let catalog = catalog();
        let mut strip = evidence(StripKind::Title, "Morbid Opportunist");
        strip.confidence = 0.4;
        let decision = resolve(&catalog, Layout::Paper, &[strip]);
        assert_eq!(decision.kind(), "retry");
    }

    #[test]
    fn evidence_rejects_a_strip_the_host_invented() {
        assert!(StripRef::try_new("", "f1", 0, 0, "x").is_err());
        assert!(StripRef::try_new("r1", "", 0, 0, "x").is_err());
        assert!(StripRef::try_new("r1", "f1", 0, 0, "").is_err());
        assert!(StripRef::try_new("r1:2", "f1", 0, 0, "x").is_err());
        assert!(StripRef::try_new("r 1", "f1", 0, 0, "x").is_err());
        assert!(Evidence::new(source(&paper_id(0)), StripKind::Title, "", 0.9).is_err());
        assert!(Evidence::new(source(&paper_id(0)), StripKind::Title, "x", f32::NAN).is_err());
        assert!(Evidence::new(source(&paper_id(0)), StripKind::Title, "x", 1.5).is_err());
        assert!(Evidence::with_visibility(
            source(&paper_id(0)),
            StripKind::Title,
            "x",
            0.9,
            Some(1.5)
        )
        .is_err());
    }

    #[test]
    fn a_proof_cannot_be_built_from_a_title_alone() {
        let catalog = catalog();
        // No set, no collector: the identity key is incomplete.
        assert!(VerifiedPrinting::proven(&catalog, 0, "", "", "morbid opportunist").is_err());
        assert!(VerifiedPrinting::proven(&catalog, 0, "m21", "80", "forest").is_err());
        assert!(VerifiedPrinting::proven(&catalog, 0, "le", "80", "morbid opportunist").is_err());
    }

    #[test]
    fn a_collision_group_cannot_be_proved_automatically() {
        let catalog = catalog();
        // 'm21 80' and the List's 'm21-80' are one physical footer.
        assert!(VerifiedPrinting::proven(&catalog, 0, "m21", "80", "morbid opportunist").is_err());
    }

    #[test]
    fn the_six_strip_requirement_is_six() {
        assert_eq!(required_strips(Layout::Paper), 6);
        assert_eq!(crate::layout::Layout::Paper.proof_bands().len(), 6);
    }

    #[test]
    fn a_footer_without_a_set_code_does_not_name_a_printing() {
        let catalog = catalog();
        let strips = vec![
            evidence(StripKind::Title, "Forest"),
            evidence(StripKind::Title, "Forest"),
            evidence(StripKind::SetCode, "unreadable"),
            evidence(StripKind::Collector, "233"),
        ];
        let decision = resolve(&catalog, Layout::Paper, &strips);
        assert!(
            matches!(decision, Decision::Miss { .. }) || matches!(decision, Decision::Retry { .. })
        );
    }
}
