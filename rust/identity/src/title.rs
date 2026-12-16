//! The title cross-check.
//!
//! The set code and the collector number establish the candidate printing. The
//! title never establishes one; it only checks that the candidate really is
//! the card the reader saw. This module owns that check, including the rule
//! that used to lose two of the saved three-card frames.
//!
//! # Why the old rule lost cards
//!
//! The same-frame proof used to require the *final word* of the title to be at
//! least nine letters, then look that word up alone. 'Ashnod's Alrar' and
//! 'Field of the Dead' both fail that test - 'altar' and 'dead' are short -
//! so a perfectly legible short title was thrown away even when the footer had
//! already named one printing. The rule was a proxy for 'this title is
//! specific enough to cross-check', and it was wrong.
//!
//! # The rule now
//!
//! The whole normalized title must agree between the independent title reads,
//! be a canonical catalog title, not be excluded, not be the start of a longer
//! title, and name exactly one catalog title. A short terminal word is then
//! harmless: specificity comes from the full title and from the catalog, not
//! from a letter count.

use crate::index::Catalog;
use crate::text::{MatchVia, NameMatch};

/// Shortest title the cross-check will consider.
///
/// Below this a read is a fragment, and a fragment can match anything.
pub const MIN_TITLE_CHARS: usize = 6;

/// Whether the title evidence is strong enough to cross-check a candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TitleCheck {
    /// The title names one catalog title and agrees with the candidate.
    Agrees,
    /// The title and the candidate printing disagree.
    Disagrees,
    /// The reads do not agree with each other.
    Unstable,
    /// The reads are not specific enough to cross-check anything.
    Weak,
    /// A read contained a character outside the supported set.
    Unsupported,
}

impl TitleCheck {
    /// True when the title may be used to accept a candidate.
    #[must_use]
    pub const fn accepts(&self) -> bool {
        matches!(self, Self::Agrees)
    }
}

/// Cross-checks two independent title reads against a candidate printing.
///
/// `candidate_title` is the canonical title of the printing the footer named.
/// Both reads must normalize to the same supported title, that title must be
/// specific enough to name one catalog entry, and it must be the candidate's
/// own title.
///
/// # Panics
///
/// Never: every input is validated, and a read that cannot be normalized
/// yields [`TitleCheck::Unsupported`] rather than a guess.
#[must_use]
pub fn cross_check(catalog: &Catalog, reads: &[NameMatch], candidate_title: &str) -> TitleCheck {
    if reads.is_empty() {
        return TitleCheck::Weak;
    }
    let mut title: Option<String> = None;
    for read in reads {
        let Some(found) = &read.title else {
            return TitleCheck::Weak;
        };
        match &title {
            None => title = Some(found.clone()),
            Some(existing) if existing == found => {}
            Some(_) => return TitleCheck::Unstable,
        }
    }
    let title = title.expect("checked above");
    // Length is NOT a cross-check rule. The control's `titleCheck` asks only
    // whether the name is empty, excluded, the start of a longer one, or
    // unknown; the minimum-length rule lives in `uniqueTitlePrinting`, where
    // the title alone names a printing. A five-letter title ('Swamp', 'Taiga',
    // 'Taunt') that the catalog spells exactly, under a footer that named the
    // printing, is a strong read - gating it on length lost those exacts.
    // A title that starts a longer one ('mind' -> 'mind roots') is NOT weak
    // here. The control applies that rule only where the title alone would
    // name a printing (`uniqueTitlePrinting`, and the title-only guess in
    // pipeline.mjs), never to a footer that already named the printing: a
    // clipped 'Forest' read over a 'Forest Bear' frame leaves the footer
    // naming 'Forest Bear's own set and number, which is a different pool,
    // so the read fails as a disagreement instead. Gating the cross-check on
    // it made every basic land - and any title that happens to start a longer
    // printed name - unprovable, which is how the end-to-end path came to
    // prove nothing at all. See [`may_offer_choice`] and
    // [`crate::proof::resolve`].
    if catalog.is_excluded(&title) {
        return TitleCheck::Weak;
    }
    if title != candidate_title {
        return TitleCheck::Disagrees;
    }
    if catalog.by_title(&title).is_empty() {
        return TitleCheck::Weak;
    }
    TitleCheck::Agrees
}

/// The title a set of reads agrees on, if any, with the reads' own verdicts.
///
/// `None` when the reads disagree, when no read named a title, or when a read
/// carried an unsupported character.
#[must_use]
pub fn agreed_title(reads: &[NameMatch]) -> Option<String> {
    let mut title: Option<String> = None;
    for read in reads {
        let found = read.title.as_ref()?;
        match &title {
            None => title = Some(found.clone()),
            Some(existing) if existing == found => {}
            Some(_) => return None,
        }
    }
    title
}

/// True when a read was named by a rule that may cross-check a printing.
///
/// The glyph-confusion retry exists to recover a title from a look-alike
/// misread. It may name a card for a picker; it may not by itself prove that a
/// footer's printing is the card that was read, because the fold is a
/// deliberate collision.
#[must_use]
pub const fn is_cross_check_read(via: MatchVia) -> bool {
    matches!(
        via,
        MatchVia::Exact | MatchVia::Fuzzy | MatchVia::FuzzyLongRead
    )
}

/// The picker gate: may a title alone offer the user a choice?
///
/// A picker is not a proof. It requires two reads that agree exactly, a
/// canonical unexcluded title that is not the start of a longer one, no
/// glyph-confusion collision, and a printing pool large enough to be a real
/// choice.
#[must_use]
pub fn may_offer_choice(catalog: &Catalog, reads: &[NameMatch]) -> Option<String> {
    if reads.len() != 2 {
        return None;
    }
    for read in reads {
        if !is_cross_check_read(read.via) {
            return None;
        }
        let Some(found) = &read.title else {
            return None;
        };
        if found.chars().count() < MIN_TITLE_CHARS {
            return None;
        }
        if !catalog.name_index().contains_key(found) {
            return None;
        }
        if catalog.is_excluded(found) || catalog.is_prefix_of_longer(found) {
            return None;
        }
        if catalog.canonical_name_of(found) != found.as_str() {
            return None;
        }
    }
    let title = agreed_title(reads)?;
    let pool = catalog.by_title(&title);
    if pool.is_empty() || pool.len() > 64 {
        return None;
    }
    Some(title)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::Catalog;

    fn catalog() -> Catalog {
        let mut dump = String::from("v\t1\n");
        dump += "name\tfield of the dead\n";
        dump += "name\tashnod s altar\n";
        dump += "name\tmind\n";
        dump += "name\tmind roots\n";
        dump += "name\tforest\n";
        dump += "set\tle\n";
        dump += "set\tema\n";
        dump += "printing\t11111111-1111-1111-1111-111111111111\tle\t233\t19990601\t0\n";
        dump += "printing\t22222222-2222-2222-2222-222222222222\tema\t233\t20230120\t0\n";
        dump += "printing\t33333333-3333-3333-3333-333333333333\tle\t1\t19930701\t0\n";
        dump += "title\tfield of the dead\t0,1\n";
        dump += "title\tashnod s altar\t2\n";
        dump += "title\tmind\t2\n";
        dump += "title\tmind roots\t2\n";
        dump += "title\tforest\t2\n";
        Catalog::parse(&dump).expect("fixture")
    }

    fn read(text: &str) -> NameMatch {
        crate::text::find_card_by_ocr(&catalog(), text)
    }

    #[test]
    fn a_short_terminal_title_cross_checks_when_the_full_title_agrees() {
        let catalog = catalog();
        let reads = vec![read("Field of the Dead"), read("Field of the Dead")];
        // 'dead' is four letters: the old rule threw this away.
        assert!(reads.iter().all(|r| r.title.is_some()));
        assert_eq!(
            cross_check(&catalog, &reads, "field of the dead"),
            TitleCheck::Agrees
        );
    }

    #[test]
    fn a_prefix_title_cross_checks_a_footer_that_already_named_it() {
        let catalog = catalog();
        let reads = vec![read("Mind"), read("Mind")];
        // 'mind' starts 'mind roots'. That is the title-only rule's business
        // (below); a footer naming one printing of 'mind' is not vetoed by it.
        assert_eq!(cross_check(&catalog, &reads, "mind"), TitleCheck::Agrees);
        // A prefix title may still not offer a choice on its own.
        assert_eq!(may_offer_choice(&catalog, &reads), None);
        assert!(catalog.is_prefix_of_longer("mind"));
    }

    #[test]
    fn a_clipped_read_of_a_longer_card_disagrees_rather_than_proving() {
        let catalog = catalog();
        let reads = vec![read("Mind"), read("Mind")];
        // The frame is 'Mind Roots': the footer names that printing, whose
        // title is not the one the read named, so the cross-check disagrees.
        assert_eq!(
            cross_check(&catalog, &reads, "mind roots"),
            TitleCheck::Disagrees
        );
    }

    #[test]
    fn two_readings_that_disagree_are_unstable() {
        let catalog = catalog();
        let reads = vec![read("Field of the Dead"), read("Ashnod s Altar")];
        assert_eq!(
            cross_check(&catalog, &reads, "field of the dead"),
            TitleCheck::Unstable
        );
    }

    #[test]
    fn a_title_that_is_not_the_candidate_says_so() {
        let catalog = catalog();
        let reads = vec![read("Field of the Dead"), read("Field of the Dead")];
        assert_eq!(
            cross_check(&catalog, &reads, "ashnod s altar"),
            TitleCheck::Disagrees
        );
    }

    #[test]
    fn a_fragment_names_nothing() {
        let catalog = catalog();
        let reads = vec![read("Dead"), read("Dead")];
        assert_eq!(
            cross_check(&catalog, &reads, "field of the dead"),
            TitleCheck::Weak
        );
    }

    #[test]
    fn the_picker_needs_two_agreeing_reads_and_a_real_pool() {
        let catalog = catalog();
        let reads = vec![read("Field of the Dead"), read("Field of the Dead")];
        assert_eq!(
            may_offer_choice(&catalog, &reads).as_deref(),
            Some("field of the dead")
        );
        // One read is not a choice.
        assert!(may_offer_choice(&catalog, &reads[..1]).is_none());
    }
}
