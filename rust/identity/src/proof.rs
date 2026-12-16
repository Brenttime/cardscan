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

/// The regional (recovery) rule: the control's conservative paper proof,
/// ported whole from `frontend/src/scanlab/recovery.mjs` `resolve`.
///
/// This is a SEPARATE policy from [`resolve`], kept beside it on purpose. It is
/// the control's conservative paper rule and it reads only the card's own
/// footer (`Paper` / `Standard`), in the control's band order
/// `[title, title, collector, collector, set, set]`. A confusion fold can NEVER
/// authorize a proof through it: the title is fixed by a shared long terminal
/// token and a full-index cross-check, never by [`crate::text::fold_confusions`].
/// Every check the control makes is kept:
///
/// 1. the batch is one request's complete band set, six bands, every strip
///    clearing [`MIN_STRIP_CONFIDENCE`];
/// 2. the two collector bands are one repeated four digit number, never zero;
/// 3. the two set bands are one English set code the index knows;
/// 4. exactly one non-sheet printing of that set carries that number, with no
///    collision and no reprint sheet;
/// 5. the two title bands share a terminal token of nine or more letters that
///    names one to three catalog titles, exactly one of which is printed under
///    the footer's printing;
/// 6. neither title read is excluded, contradicts the candidate, or is itself a
///    different catalog name; and
/// 7. the printing the footer names carries the read set and number, and
///    [`VerifiedPrinting::proven`] accepts the key.
///
/// Because the rule is role-aware - the collector number is read from the
/// collector bands and the set code from the set bands - evidence whose band
/// roles are swapped (a set code in the collector column, a number in the set
/// column) is rejected here instead of proving a printing.
#[must_use]
// The rule is one pipeline in the control's order, and the six band bindings
// below keep the control's own letters so `experiments/identity/compare-reads.cjs`
// can point at the same band in both implementations. Splitting or renaming
// either would break the parity the recorded-evidence gate enforces.
#[expect(
    clippy::too_many_lines,
    reason = "the regional rule is one control-ordered pipeline; a seam here would split the parity structure"
)]
#[expect(
    clippy::many_single_char_names,
    reason = "a, b, n, m, s and t are the JS control's own band letters, kept for review parity"
)]
pub fn resolve_regional(catalog: &Catalog, layout: Layout, evidence: &[Evidence]) -> Decision {
    if !layout.footer_is_own() {
        return Decision::Miss {
            reason: Reason("the regional rule reads the card's own footer"),
        };
    }
    let set = match EvidenceSet::try_new(layout, evidence) {
        Ok(set) => set,
        Err(fault) => {
            return match fault.code() {
                "retry" => Decision::Retry {
                    reason: Reason(fault.reason()),
                },
                _ => Decision::Miss {
                    reason: Reason(fault.reason()),
                },
            };
        }
    };
    let strips = set.strips();
    if strips
        .iter()
        .any(|strip| strip.confidence < MIN_STRIP_CONFIDENCE)
    {
        return Decision::Retry {
            reason: Reason("a strip is below the confidence floor"),
        };
    }
    // Collect the six bands in the control's order. The request table fixes
    // which band is a title, a collector number and a set code, so the two
    // collector bands and the two set bands can never be crossed.
    let requests = crate::layout::strips_for(layout, &set.key().region);
    let bands_of = |kind: StripKind| -> Vec<&Evidence> {
        requests
            .iter()
            .filter(|request| request.kind == kind)
            .filter_map(|request| strips.iter().find(|strip| strip.source.strip == request.id))
            .collect()
    };
    let titles = bands_of(StripKind::Title);
    let collectors = bands_of(StripKind::Collector);
    let sets = bands_of(StripKind::SetCode);
    if titles.len() != 2 || collectors.len() != 2 || sets.len() != 2 {
        return Decision::Retry {
            reason: Reason("the regional rule needs six bands"),
        };
    }
    let a = titles[0].text.trim();
    let b = titles[1].text.trim();
    let n = collectors[0].text.trim();
    let m = collectors[1].text.trim();
    let s = sets[0].text.trim();
    let t = sets[1].text.trim();
    // The collector number: one repeated four digit number, never zero.
    if !is_four_digit_number(n) || m != n || n.chars().all(|digit| digit == '0') {
        return Decision::Miss {
            reason: Reason("the collector bands are not one repeated four digit number"),
        };
    }
    let num = strip_leading_zeros(n);
    // The set code: one English code both bands agree on, and the index knows.
    let (Some(code), Some(other)) = (regional_set_code(s), regional_set_code(t)) else {
        return Decision::Miss {
            reason: Reason("the set bands are not one English set code"),
        };
    };
    if code != other {
        return Decision::Miss {
            reason: Reason("the set bands disagree on the set code"),
        };
    }
    if !catalog.knows_set(&code) {
        return Decision::Miss {
            reason: Reason("the set code is not in the index"),
        };
    }
    // The one printing this set and number name.
    let Some(printing) = find_regional_printing(catalog, &code, &num) else {
        return Decision::Miss {
            reason: Reason("the footer does not name exactly one printing"),
        };
    };
    // The title: a shared terminal token naming one to three titles, exactly one
    // printed under this footer. A confusion fold is never consulted.
    let normalized: Vec<String> = [a, b]
        .iter()
        .map(|read| crate::text::normalize_name(read).text)
        .collect();
    let token = normalized[0]
        .split(' ')
        .next_back()
        .unwrap_or("")
        .to_owned();
    if token.chars().count() < 9 || !token.chars().all(|ch| ch.is_ascii_lowercase()) {
        return Decision::Miss {
            reason: Reason("the title has no long terminal token"),
        };
    }
    if normalized[1].split(' ').next_back().unwrap_or("") != token {
        return Decision::Miss {
            reason: Reason("the title bands do not share a terminal token"),
        };
    }
    let matches: Vec<&String> = catalog
        .names()
        .iter()
        .filter(|name| *name == &token || name.ends_with(&format!(" {token}")))
        .collect();
    if matches.is_empty() || matches.len() > 3 {
        return Decision::Miss {
            reason: Reason("the terminal token names the wrong number of titles"),
        };
    }
    let candidates: Vec<String> = matches
        .iter()
        .filter(|name| {
            catalog
                .by_title(name)
                .iter()
                .any(|index| *index as usize == printing)
        })
        .map(|name| (*name).clone())
        .collect();
    if candidates.len() != 1 {
        return Decision::Miss {
            reason: Reason("the terminal token does not name this printing"),
        };
    }
    let title = candidates[0].clone();
    // No read may be excluded, contradict the candidate, or be another name.
    for read in &normalized {
        if catalog.is_excluded(read) || catalog.is_excluded(&title) {
            return Decision::Miss {
                reason: Reason("the title read is excluded"),
            };
        }
        let found = crate::text::find_card_by_ocr(catalog, read);
        if found.title.as_deref().is_some_and(|named| named != title) {
            return Decision::Miss {
                reason: Reason("the title read contradicts the footer"),
            };
        }
        if catalog.name_index().contains_key(read.as_str()) && read != &title {
            return Decision::Miss {
                reason: Reason("the title read is another catalog name"),
            };
        }
    }
    // The printing the footer names must carry the read set and number, and the
    // checked constructor must accept the key.
    let Some(entry) = catalog.printing(printing) else {
        return Decision::Miss {
            reason: Reason("the named printing is not in the catalog"),
        };
    };
    if entry.set != code || strip_leading_zeros(&entry.number) != num {
        return Decision::Miss {
            reason: Reason("the named printing does not carry the read footer"),
        };
    }
    match VerifiedPrinting::proven(catalog, printing, &code, &num, &title) {
        Ok(proof) => Decision::Exact(proof),
        Err(_) => Decision::Miss {
            reason: Reason("the identity key is incomplete"),
        },
    }
}

/// True when a read is exactly four ASCII digits, the control's `^\d{4}$`.
fn is_four_digit_number(read: &str) -> bool {
    let chars: Vec<char> = read.chars().collect();
    chars.len() == 4 && chars.iter().all(char::is_ascii_digit)
}

/// Strips leading zeros the way `String(Number(n))` does for a digit run:
/// `"0004"` -> `"4"`, `"0040"` -> `"40"`, and an all-zero run -> `"0"`.
fn strip_leading_zeros(read: &str) -> String {
    let trimmed = read.trim_start_matches('0');
    if trimmed.is_empty() {
        "0".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Strips a trailing run of lowercase letters or a star, the way the recovery
/// rule compares a physical key number (`254a`, `254★`) to a bare digit.
fn strip_trailing_mark(number: &str) -> String {
    let mut chars: Vec<char> = number.chars().collect();
    while let Some(&last) = chars.last() {
        if last.is_ascii_lowercase() || last == '\u{2605}' {
            chars.pop();
        } else {
            break;
        }
    }
    chars.into_iter().collect()
}

/// The one printing this set code and bare number name, or `None` when the
/// footer is a collision, a reprint sheet, or names nothing. This is the
/// control's regional-row loop over the physical keys.
fn find_regional_printing(catalog: &Catalog, set: &str, num: &str) -> Option<usize> {
    let mut found: Option<usize> = None;
    for index in 0..catalog.printings().len() {
        let Some(key) = catalog.physical_key_of(index) else {
            continue;
        };
        if key.set != set || key.number.is_empty() || strip_trailing_mark(&key.number) != num {
            continue;
        }
        if found.is_some() || key.sheet || key.number != num {
            return None;
        }
        found = Some(index);
    }
    found
}

/// Parses the control's English set-code band: three uppercase characters (a
/// letter then two uppercase letters or digits), an optional single separator
/// (`·`, a space, `•` or `★`), then `EN`. Returns the lowercased three character
/// code, or `None` for any other shape.
fn regional_set_code(read: &str) -> Option<String> {
    let chars: Vec<char> = read.chars().collect();
    if chars.len() != 5 && chars.len() != 6 {
        return None;
    }
    if !chars[0].is_ascii_uppercase() {
        return None;
    }
    for ch in chars.get(1..3)? {
        if !(ch.is_ascii_uppercase() || ch.is_ascii_digit()) {
            return None;
        }
    }
    let tail_start = if chars.len() == 6 { 4 } else { 3 };
    if chars.len() == 6 && !matches!(chars[3], '\u{00b7}' | ' ' | '\u{2022}' | '\u{2605}') {
        return None;
    }
    let tail = &chars[tail_start..];
    if tail.len() != 2 || tail[0] != 'E' || tail[1] != 'N' {
        return None;
    }
    Some(chars[..3].iter().collect::<String>().to_ascii_lowercase())
}

/// The confidence the control requires of both title strips before it will
/// open a printing picker. Higher than the proof floor on purpose: a picker
/// only names the card, but it still must never be opened on a weak read.
pub const MIN_PICKER_CONFIDENCE: f32 = 0.90;

/// The control's title picker, ported from `frontend/src/scanlab/regionRead.mjs`
/// `picker`. When the exact footer proof does not name one printing, strong and
/// unambiguous title evidence may still open a CHOICE between the printings of
/// that title. A picker names the card, never the printing, and is never an
/// accepted result: the user picks.
///
/// Every check the control makes is kept:
///
/// * exactly two title strips, both at least [`MIN_PICKER_CONFIDENCE`];
/// * both treatments normalize to the same real catalog title, which is not
///   excluded and is not a prefix of a longer title;
/// * the title is already canonical, and no other catalog name folds to a
///   string containing this title's confusion key - an OCR lookalike the
///   picker refuses;
/// * no excluded name collides with the title under the confusion fold (a
///   duplicated face of the same name is not a collision);
/// * the title names at least two and at most 64 printings.
///
/// A confusion fold never opens a picker; it only vetoes one. When the title
/// evidence cannot open a choice this returns [`Decision::Retry`], matching the
/// control's `picker(...) || { retry: true }`.
#[must_use]
pub fn picker(catalog: &Catalog, evidence: &[Evidence]) -> Decision {
    let titles: Vec<&Evidence> = evidence
        .iter()
        .filter(|strip| strip.kind == StripKind::Title)
        .collect();
    if titles.len() != 2
        || titles
            .iter()
            .any(|strip| strip.confidence < MIN_PICKER_CONFIDENCE)
    {
        return Decision::Retry {
            reason: Reason("the title is not two strong reads"),
        };
    }
    let first = crate::text::normalize_name(titles[0].text.as_str());
    if !first.unsupported.is_empty() {
        return Decision::Retry {
            reason: Reason("a title read carried an unsupported character"),
        };
    }
    let name = first.text.as_str();
    if name.chars().count() < 6 {
        return Decision::Retry {
            reason: Reason("the title is too short to name a card"),
        };
    }
    if titles.iter().any(|strip| {
        let norm = crate::text::normalize_name(strip.text.as_str());
        !norm.unsupported.is_empty() || norm.text != name
    }) {
        return Decision::Retry {
            reason: Reason("the title reads disagree"),
        };
    }
    let Some(&name_ix) = catalog.name_index().get(name) else {
        return Decision::Retry {
            reason: Reason("the title is not a catalog title"),
        };
    };
    if catalog.is_excluded(name) {
        return Decision::Retry {
            reason: Reason("the title is excluded from matching"),
        };
    }
    if catalog.is_prefix_of_longer(name) {
        return Decision::Retry {
            reason: Reason("the title is a prefix of a longer title"),
        };
    }
    // The title must already be canonical - an alias is not a pickable key -
    // and no OTHER name may fold to a string containing this title's confusion
    // key: that is an OCR lookalike collision the picker refuses.
    let key = crate::text::fold_confusions(name);
    if catalog.canonical_name(name_ix) != name {
        return Decision::Retry {
            reason: Reason("the title is an alias, not a canonical name"),
        };
    }
    for (index, other) in catalog.names().iter().enumerate() {
        if catalog.canonical_name(index) == name {
            continue;
        }
        if crate::text::fold_confusions(other).contains(&key) {
            return Decision::Retry {
                reason: Reason("the title collides with another name under the confusion fold"),
            };
        }
    }
    let doubled = format!("{name} {name}");
    for excluded in catalog.excluded() {
        if excluded != &doubled && crate::text::fold_confusions(excluded).contains(&key) {
            return Decision::Retry {
                reason: Reason("an excluded name collides with the title under the confusion fold"),
            };
        }
    }
    // A choice needs at least two and at most 64 printings of the title; a
    // single printing is a proof's job, and an unbounded pool is not a picker.
    let rows = catalog.by_title(name);
    if rows.len() < 2 || rows.len() > 64 {
        return Decision::Retry {
            reason: Reason("the title does not name a choice of printings"),
        };
    }
    let candidates: Vec<usize> = rows.iter().map(|&row| row as usize).collect();
    Decision::Choice {
        title: name.to_owned(),
        candidates,
        reason: Reason("the title names a card but the printing is a choice"),
    }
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
        // The paper request table orders its bands [title, title, collector,
        // collector, set, set]: a card face samples its collector number in the
        // first two footer bands and its set code in the last two.
        let index = match kind {
            StripKind::Title => 0,
            StripKind::Collector => 2,
            StripKind::SetCode => 4,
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
    // ---- The regional (recovery) rule ------------------------------------

    /// A catalog with one Secret-Lair style paper printing: a three letter set
    /// code, a four digit padded collector number, and a title whose terminal
    /// token is long enough for the recovery rule to trust.
    fn regional_catalog() -> Catalog {
        let mut dump = String::from("v\t1\n");
        dump += "name\tdemonic consultation\n";
        dump += "set\tslc\n";
        dump += "printing\t11111111-1111-1111-1111-111111111111\tslc\t0004\t20210101\t0\n";
        dump += "title\tdemonic consultation\t0\n";
        Catalog::parse(&dump).expect("regional fixture")
    }

    /// The six bands the recovery rule reads, each carrying the text the control
    /// samples at that band: two titles, two collector numbers, two set codes.
    fn regional_evidence(title: &str, collector: &str, set: &str) -> Vec<Evidence> {
        crate::layout::strips_for(Layout::Paper, "r1")
            .iter()
            .map(|request| {
                let text = match request.kind {
                    StripKind::Title => title,
                    StripKind::Collector => collector,
                    StripKind::SetCode => set,
                };
                Evidence::new(source(&request.id), request.kind, text, 0.95)
                    .expect("valid evidence")
            })
            .collect()
    }

    #[test]
    fn the_regional_rule_proves_a_four_digit_paper_printing() {
        let catalog = regional_catalog();
        let evidence = regional_evidence("Demonic Consultation", "0004", "SLCEN");
        match resolve_regional(&catalog, Layout::Paper, &evidence) {
            Decision::Exact(proved) => {
                assert_eq!(proved.printing_index(), 0);
                assert_eq!(proved.set(), "slc");
                assert_eq!(proved.collector(), "4");
                assert_eq!(proved.title(), "demonic consultation");
            }
            other => panic!("the regional rule proved nothing: {other:?}"),
        }
    }

    #[test]
    fn the_regional_rule_rejects_swapped_band_roles() {
        let catalog = regional_catalog();
        // The set code in the collector column and the number in the set column:
        // the roles are exchanged, so the collector band is not a number and the
        // set band is not a set code. A swapped read names nothing.
        let strips: Vec<Evidence> = crate::layout::strips_for(Layout::Paper, "r1")
            .iter()
            .map(|request| {
                let text = match request.kind {
                    StripKind::Title => "Demonic Consultation",
                    StripKind::Collector => "SLCEN",
                    StripKind::SetCode => "0004",
                };
                Evidence::new(source(&request.id), request.kind, text, 0.95)
                    .expect("valid evidence")
            })
            .collect();
        let decision = resolve_regional(&catalog, Layout::Paper, &strips);
        assert_eq!(decision.kind(), "miss");
    }

    #[test]
    fn the_regional_rule_never_reads_a_rail_or_an_inset() {
        let catalog = regional_catalog();
        let evidence = regional_evidence("Demonic Consultation", "0004", "SLCEN");
        for layout in [Layout::Stack, Layout::Inset] {
            let decision = resolve_regional(&catalog, layout, &evidence);
            assert_eq!(decision.kind(), "miss");
            assert_eq!(
                decision.reason_text(),
                "the regional rule reads the card's own footer"
            );
        }
    }

    #[test]
    fn the_regional_rule_rejects_a_set_band_that_is_not_english() {
        let catalog = regional_catalog();
        // A five character run that is not `<code>EN` names no set.
        let evidence = regional_evidence("Demonic Consultation", "0004", "SLCXX");
        let decision = resolve_regional(&catalog, Layout::Paper, &evidence);
        assert_eq!(decision.kind(), "miss");
    }

    #[test]
    fn the_regional_rule_rejects_a_near_match_title_token() {
        let catalog = regional_catalog();
        // One letter wrong is not the catalog token: the terminal token must be
        // the name itself, never a confusion fold.
        let evidence = regional_evidence("Demonic Consultatyon", "0004", "SLCEN");
        let decision = resolve_regional(&catalog, Layout::Paper, &evidence);
        assert_eq!(decision.kind(), "miss");
    }

    #[test]
    fn the_regional_rule_rejects_a_short_terminal_token() {
        let catalog = regional_catalog();
        // A terminal token under nine letters names nothing the rule will trust.
        let evidence = regional_evidence("Demonic Consul", "0004", "SLCEN");
        let decision = resolve_regional(&catalog, Layout::Paper, &evidence);
        assert_eq!(decision.kind(), "miss");
    }

    #[test]
    fn the_regional_rule_rejects_a_number_the_set_does_not_print() {
        let catalog = regional_catalog();
        // A four digit number the set never printed names no printing.
        let evidence = regional_evidence("Demonic Consultation", "0999", "SLCEN");
        let decision = resolve_regional(&catalog, Layout::Paper, &evidence);
        assert_eq!(decision.kind(), "miss");
    }

    #[test]
    fn the_regional_set_code_parser_accepts_and_rejects_what_it_claims() {
        assert_eq!(regional_set_code("SLCEN").as_deref(), Some("slc"));
        assert_eq!(regional_set_code("SLC\u{00b7}EN").as_deref(), Some("slc"));
        assert_eq!(regional_set_code("M21 EN").as_deref(), Some("m21"));
        assert_eq!(regional_set_code("0004"), None);
        assert_eq!(regional_set_code("SLC"), None);
        assert_eq!(regional_set_code("slcen"), None);
        assert_eq!(regional_set_code("SLCXX"), None);
        assert_eq!(regional_set_code("ABCN"), None);
    }

    #[test]
    fn the_regional_number_helpers_strip_what_the_control_strips() {
        assert!(is_four_digit_number("0004"));
        assert!(!is_four_digit_number("4"));
        assert!(!is_four_digit_number("12345"));
        assert!(!is_four_digit_number("00a4"));
        assert_eq!(strip_leading_zeros("0004"), "4");
        assert_eq!(strip_leading_zeros("0040"), "40");
        assert_eq!(strip_leading_zeros("0000"), "0");
        assert_eq!(strip_leading_zeros("4"), "4");
        assert_eq!(strip_trailing_mark("4"), "4");
        assert_eq!(strip_trailing_mark("4a"), "4");
        assert_eq!(strip_trailing_mark("254\u{2605}"), "254");
    }

    /// A title with three printings: enough for the picker to open a choice.
    fn picker_catalog() -> Catalog {
        let mut dump = String::from("v\t1\n");
        dump += "name\tfield of the dead\n";
        dump += "set\tslc\n";
        dump += "printing\taaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\tslc\t0001\t20210101\t0\n";
        dump += "printing\tbbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb\tslc\t0002\t20210101\t0\n";
        dump += "printing\tcccccccc-cccc-cccc-cccc-cccccccccccc\tslc\t0003\t20210101\t0\n";
        dump += "title\tfield of the dead\t0,1,2\n";
        Catalog::parse(&dump).expect("picker fixture")
    }

    /// Two title strips, the only bands the picker reads.
    fn picker_evidence(titles: [&str; 2], conf: f32) -> Vec<Evidence> {
        let bands = crate::layout::strips_for(Layout::Paper, "r1");
        [0usize, 1]
            .iter()
            .map(|&band| {
                let request = &bands[band];
                Evidence::new(source(&request.id), StripKind::Title, titles[band], conf)
                    .expect("valid evidence")
            })
            .collect()
    }

    #[test]
    fn the_picker_opens_a_choice_for_a_multi_printing_title() {
        let catalog = picker_catalog();
        let evidence = picker_evidence(["Field Of The Dead"; 2], 0.95);
        match picker(&catalog, &evidence) {
            Decision::Choice {
                title, candidates, ..
            } => {
                assert_eq!(title, "field of the dead");
                assert_eq!(candidates.len(), 3);
            }
            other => panic!("the picker opened nothing: {other:?}"),
        }
    }

    #[test]
    fn the_picker_refuses_a_title_with_a_single_printing() {
        let mut dump = String::from("v\t1\n");
        dump += "name\tfield of the dead\n";
        dump += "set\tslc\n";
        dump += "printing\taaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\tslc\t0001\t20210101\t0\n";
        dump += "title\tfield of the dead\t0\n";
        let catalog = Catalog::parse(&dump).expect("single-printing fixture");
        let evidence = picker_evidence(["Field Of The Dead"; 2], 0.95);
        assert_eq!(picker(&catalog, &evidence).kind(), "retry");
    }

    #[test]
    fn the_picker_refuses_a_weak_title_read() {
        let catalog = picker_catalog();
        // 0.89 clears the proof floor but not the picker's stricter bar.
        let evidence = picker_evidence(["Field Of The Dead"; 2], 0.89);
        assert_eq!(picker(&catalog, &evidence).kind(), "retry");
    }

    #[test]
    fn the_picker_refuses_disagreeing_title_reads() {
        let catalog = picker_catalog();
        let evidence = picker_evidence(["Field Of The Dead", "Field Of The Deck"], 0.95);
        assert_eq!(picker(&catalog, &evidence).kind(), "retry");
    }

    #[test]
    fn the_picker_refuses_a_title_outside_the_catalog() {
        let catalog = picker_catalog();
        let evidence = picker_evidence(["Black Lotus"; 2], 0.95);
        assert_eq!(picker(&catalog, &evidence).kind(), "retry");
    }

    #[test]
    fn the_picker_refuses_an_excluded_title() {
        let mut dump = String::from("v\t1\n");
        dump += "name\tfield of the dead\n";
        dump += "set\tslc\n";
        dump += "printing\taaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\tslc\t0001\t20210101\t0\n";
        dump += "printing\tbbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb\tslc\t0002\t20210101\t0\n";
        dump += "title\tfield of the dead\t0,1\n";
        dump += "excluded\tfield of the dead\n";
        let catalog = Catalog::parse(&dump).expect("excluded fixture");
        let evidence = picker_evidence(["Field Of The Dead"; 2], 0.95);
        assert_eq!(picker(&catalog, &evidence).kind(), "retry");
    }

    #[test]
    fn the_picker_refuses_a_confusion_fold_collision() {
        // 'l' and 'e' fold to 'i' and 'c', so "elated" and "ciatcd" fold to the
        // same string. The picker refuses the lookalike instead of opening a
        // choice a confusion fold alone could not authorize.
        let mut dump = String::from("v\t1\n");
        dump += "name\telated\n";
        dump += "name\tciatcd\n";
        dump += "set\tslc\n";
        dump += "printing\taaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\tslc\t0001\t20210101\t0\n";
        let catalog = Catalog::parse(&dump).expect("collision fixture");
        let evidence = picker_evidence(["Elated"; 2], 0.95);
        assert_eq!(picker(&catalog, &evidence).kind(), "retry");
    }
}
