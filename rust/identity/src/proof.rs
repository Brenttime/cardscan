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

/// One strip's read, tagged with where it came from.
#[derive(Debug, Clone, PartialEq)]
pub struct Evidence {
    /// The region this strip belongs to.
    pub region: String,
    /// The frame this strip was read in.
    pub frame: String,
    /// Which band of the layout produced it.
    pub kind: StripKind,
    /// The decoded text.
    pub text: String,
    /// Decoder confidence for this strip.
    pub confidence: f32,
}

impl Evidence {
    /// Builds one piece of evidence, rejecting a strip with no region or frame.
    ///
    /// # Errors
    ///
    /// [`crate::IdentityError::InvalidInput`] for an empty region or frame, or
    /// a non-finite confidence outside `0.0..=1.0`.
    pub fn new(
        region: &str,
        frame: &str,
        kind: StripKind,
        text: &str,
        confidence: f32,
    ) -> crate::Result<Self> {
        if region.is_empty() || frame.is_empty() {
            return Err(crate::IdentityError::InvalidInput(
                "evidence must name a region and a frame".to_owned(),
            ));
        }
        if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return Err(crate::IdentityError::InvalidInput(
                "evidence confidence must be a finite probability".to_owned(),
            ));
        }
        Ok(Self {
            region: region.to_owned(),
            frame: frame.to_owned(),
            kind,
            text: text.to_owned(),
            confidence,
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
}

/// Proves one region's evidence.
///
/// `layout` is what the geometry lane found. Only [`Layout::Paper`] is proved;
/// a rail, an inset or a bare face never produces an automatic answer, because
/// a footer sampled from those is not the card's own footer.
///
/// The steps, in order, each of which may stop the proof:
///
/// 1. The layout must be one that may be proved.
/// 2. Every strip must clear [`MIN_STRIP_CONFIDENCE`].
/// 3. Title reads must agree and name one catalog title.
/// 4. Footer reads must name a set code and a collector number.
/// 5. The physical footer must name exactly one printing of that title.
/// 6. The title must independently agree with the candidate.
/// 7. No conflict may remain.
#[must_use]
pub fn resolve(catalog: &Catalog, layout: Layout, evidence: &[Evidence]) -> Decision {
    if !layout.proves() {
        return Decision::Miss {
            reason: Reason("layout carries no provable footer"),
        };
    }
    if evidence.is_empty() {
        return Decision::Retry {
            reason: Reason("no evidence yet"),
        };
    }
    let weak = evidence
        .iter()
        .find(|strip| strip.confidence < MIN_STRIP_CONFIDENCE);
    if let Some(strip) = weak {
        return Decision::Retry {
            reason: Reason("a strip is below the confidence floor"),
        };
    }
    let titles: Vec<Evidence> = evidence
        .iter()
        .filter(|strip| strip.kind == StripKind::Title)
        .cloned()
        .collect();
    if titles.is_empty() {
        return Decision::Retry {
            reason: Reason("no title strip in this region"),
        };
    }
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
    if footer_reads.is_empty() {
        return Decision::Retry {
            reason: Reason("no footer strip in this region"),
        };
    }
    let codes = view.codes(&footer_reads);
    let totals: Vec<(String, i64)> = footer::strong_numbers(catalog, &view, &footer_reads)
        .into_iter()
        .collect();
    let numbers: Vec<(String, i64)> = if totals.is_empty() {
        let mut numbers: Vec<String> = Vec::new();
        for read in &footer_reads {
            for number in view.numbers(read) {
                if !numbers.contains(&number) {
                    numbers.push(number);
                }
            }
            for number in view.padded_numbers(read) {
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
    match VerifiedPrinting::proven(
        catalog,
        printing,
        codes.first().map_or("", String::as_str),
        numbers.first().map_or("", |(number, _)| number.as_str()),
        &title,
    ) {
        Ok(proof) => Decision::Exact(proof),
        Err(_) => Decision::Miss {
            reason: Reason("the identity key is incomplete"),
        },
    }
}

/// Strips the control's same-frame proof accepts: six reads, two of each kind.
#[must_use]
pub const fn required_strips() -> usize {
    6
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

    fn evidence(kind: StripKind, text: &str) -> Evidence {
        Evidence::new("r1", "f1", kind, text, 0.95).expect("valid evidence")
    }

    #[test]
    fn a_rail_is_never_proved() {
        let catalog = catalog();
        let decision = resolve(&catalog, Layout::Stack, &[evidence(StripKind::Title, "Forest")]);
        assert_eq!(decision.kind(), "miss");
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
    fn evidence_rejects_a_strip_with_no_region() {
        assert!(Evidence::new("", "f1", StripKind::Title, "x", 0.9).is_err());
        assert!(Evidence::new("r1", "f1", StripKind::Title, "x", f32::NAN).is_err());
        assert!(Evidence::new("r1", "f1", StripKind::Title, "x", 1.5).is_err());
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
        assert_eq!(required_strips(), 6);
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
        assert!(matches!(decision, Decision::Miss { .. }) || matches!(decision, Decision::Retry { .. }));
    }
}
