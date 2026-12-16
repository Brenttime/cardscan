//! Physical collisions, multi-frame voting and conflict vetoes.
//!
//! A footer can name a physical key two printings share, and a still card read
//! across frames can produce two different answers. Both are ambiguity, and
//! ambiguity is not permission to fall through to a weaker rule.
//!
//! # Rules
//!
//! * Two printings of one title with the same physical footer are a collision
//!   group. The group is the answer; picking inside it is not.
//! * Contradictory exact set+number evidence vetoes the weaker set-less pass.
//!   It does not fall through and choose one of them.
//! * A set-less number must name a set that actually runs to the printed
//!   total, so a misread digit cannot invent a printing.
//! * Multi-frame voting only ever confirms. A frame that disagrees vetoes.

use std::collections::BTreeSet;

use crate::index::{Catalog, PhysicalKey};

/// Every printing of one title that carries the same physical footer.
///
/// The List prints the original card's footer, so `ODY 129` and the List's
/// `ODY-129` are one key on two printings. Footer OCR cannot tell them apart
/// and this module refuses to.
///
/// Returns the whole group, or `None` when the title has no printings.
#[must_use]
pub fn collision_group(catalog: &Catalog, title: &str, printing: usize) -> Vec<usize> {
    let pool: Vec<usize> = catalog
        .by_title(title)
        .iter()
        .map(|index| *index as usize)
        .collect();
    if pool.is_empty() {
        return Vec::new();
    }
    let Some(key) = catalog.physical_key_of(printing) else {
        return vec![printing];
    };
    let key = key.group_key();
    let mut group: Vec<usize> = pool
        .iter()
        .copied()
        .filter(|index| {
            catalog
                .physical_key_of(*index)
                .is_some_and(|other| other.group_key() == key)
        })
        .collect();
    if !group.contains(&printing) {
        group.push(printing);
    }
    group
}

/// True when the printing's footer is shared with another printing of the
/// same title.
#[must_use]
pub fn is_collision(catalog: &Catalog, title: &str, printing: usize) -> bool {
    collision_group(catalog, title, printing).len() > 1
}

/// One printing, or nothing.
///
/// # The resolution
///
/// The evidence must name exactly one physical footer: a set as printed plus a
/// number. Exact `set + number` evidence wins. Otherwise a set-less number is
/// allowed only when the set the number belongs to actually runs to the
/// printed total. A collision group is not one printing, and contradictory
/// exact evidence vetoes the weaker pass instead of falling through it.
///
/// `totals` maps a number to the printed set total it claimed, as
/// [`crate::footer::strong_numbers`] produces. A total of `0` means the number
/// was only read in more than one strip.
#[must_use]
pub fn resolve_footer(
    catalog: &Catalog,
    title: &str,
    codes: &[String],
    totals: &[(String, i64)],
) -> Option<usize> {
    let pool: Vec<usize> = catalog
        .by_title(title)
        .iter()
        .map(|index| *index as usize)
        .collect();
    if pool.is_empty() {
        return None;
    }
    let mut exact: BTreeSet<usize> = BTreeSet::new();
    for code in codes {
        for (number, _) in totals {
            for index in &pool {
                let Some(key) = catalog.physical_key_of(*index) else {
                    continue;
                };
                if key.set == *code && key.raw == *number {
                    exact.insert(*index);
                }
            }
        }
    }
    if !exact.is_empty() {
        return single(catalog, title, &exact);
    }
    let mut global: BTreeSet<usize> = BTreeSet::new();
    for (number, total) in totals {
        for index in &pool {
            let Some(key) = catalog.physical_key_of(*index) else {
                continue;
            };
            let printed = catalog.set_max(&key.set);
            let runs_to_total = *total == 0 || printed >= *total;
            if crate::text::normalize_collector(&key.raw) == *number && runs_to_total {
                global.insert(*index);
            }
        }
    }
    if global.is_empty() {
        return None;
    }
    single(catalog, title, &global)
}

/// The one printing when, and only when, the evidence admits exactly one and
/// its footer is not shared with another printing of the same title.
///
/// A collision group is ambiguity, not a choice: the reader cannot tell which
/// of two physically identical cards it is holding, so the answer is nothing.
fn single(catalog: &Catalog, title: &str, hits: &BTreeSet<usize>) -> Option<usize> {
    let first = *hits.iter().next()?;
    if hits.len() != 1 {
        return None;
    }
    if is_collision(catalog, title, first) {
        return None;
    }
    Some(first)
}

/// A conflict that forbids an automatic answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conflict {
    /// Why the evidence cannot name one printing.
    pub kind: ConflictKind,
    /// Printings the evidence does admit, when it admits any.
    pub candidates: Vec<usize>,
}

/// What kind of conflict vetoed the answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictKind {
    /// Two printings share the physical footer the evidence named.
    SharedFooter,
    /// Exact set+number evidence named more than one printing.
    ContradictoryFooters,
    /// The set-less number named more than one printing.
    AmbiguousSetlessNumber,
    /// The title reads disagreed.
    DisagreeingTitles,
}

/// Every reason this evidence cannot name exactly one printing.
#[must_use]
pub fn conflicts(catalog: &Catalog, _title: &str, hits: &[usize]) -> Vec<Conflict> {
    let mut out = Vec::new();
    let keys: BTreeSet<String> = hits
        .iter()
        .filter_map(|index| catalog.physical_key_of(*index))
        .map(PhysicalKey::group_key)
        .collect();
    if keys.len() > 1 {
        out.push(Conflict {
            kind: ConflictKind::ContradictoryFooters,
            candidates: hits.to_vec(),
        });
    } else if hits.len() > 1 {
        out.push(Conflict {
            kind: ConflictKind::SharedFooter,
            candidates: hits.to_vec(),
        });
    }
    if hits.len() > 1 && keys.len() == 1 {
        // One footer, several printings: a shared footer, already reported.
    }
    out
}

/// Confirms or vetoes a candidate across independent frames.
///
/// `frames` holds the candidate each frame produced, `None` for a frame that
/// resolved nothing. Only unanimous agreement on one printing is a confirmation;
/// any disagreement, including a frame that resolved a different printing, is a
/// veto. A frame that resolved nothing neither confirms nor vetoes.
#[must_use]
pub fn confirm_across_frames(frames: &[Option<usize>]) -> Option<usize> {
    let mut agreed: Option<usize> = None;
    for frame in frames {
        let Some(index) = frame else { continue };
        match agreed {
            None => agreed = Some(*index),
            Some(existing) if existing == *index => {}
            Some(_) => return None,
        }
    }
    agreed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::Catalog;

    fn catalog() -> Catalog {
        let mut dump = String::from("v\t1\n");
        dump += "name\tforest\n";
        dump += "set\tle\n";
        dump += "set\t2x2\n";
        dump += "set\tplst\n";
        // 0: the original. 1: a List sheet that physically carries 2x2's
        // footer. 2: a printing whose footer no other printing shares.
        dump += "printing\t11111111-1111-1111-1111-111111111111\t2x2\t25\t20011001\t0\n";
        dump += "printing\t22222222-2222-2222-2222-222222222222\tplst\t2x2-25\t20241202\t10\n";
        dump += "printing\t33333333-3333-3333-3333-333333333333\tle\t1\t19930701\t0\n";
        dump += "title\tforest\t0,1,2\n";
        Catalog::parse(&dump).expect("fixture catalog")
    }

    #[test]
    fn a_reprint_sheet_shares_its_original_footer_and_is_a_group() {
        let catalog = catalog();
        assert!(is_collision(&catalog, "forest", 1));
        assert_eq!(collision_group(&catalog, "forest", 1), vec![0, 1]);
        assert!(!is_collision(&catalog, "forest", 2));
    }

    #[test]
    fn a_collision_group_is_ambiguous_not_a_choice() {
        let catalog = catalog();
        let totals = vec![("25".to_owned(), 0i64)];
        assert!(resolve_footer(&catalog, "forest", &["2x2".to_owned()], &totals).is_none());
    }

    #[test]
    fn exact_evidence_names_one_printing_when_only_one_carries_it() {
        let catalog = catalog();
        let totals = vec![("1".to_owned(), 0i64)];
        assert_eq!(
            resolve_footer(&catalog, "forest", &["le".to_owned()], &totals),
            Some(2)
        );
    }

    #[test]
    fn a_set_less_number_must_name_a_set_that_runs_to_its_total() {
        let catalog = catalog();
        // 'le' runs to #1 in this fixture, so a claimed total of 280 fails.
        assert!(resolve_footer(&catalog, "forest", &[], &[("1".to_owned(), 280i64)]).is_none());
        assert_eq!(
            resolve_footer(&catalog, "forest", &[], &[("1".to_owned(), 1i64)]),
            Some(2)
        );
    }

    #[test]
    fn contradictory_evidence_does_not_fall_through_to_the_weaker_pass() {
        let catalog = catalog();
        // Two different exact footers name two different printings: the
        // evidence contradicts itself, so nothing is proved.
        let codes = vec!["2x2".to_owned(), "le".to_owned()];
        let totals = vec![("25".to_owned(), 0i64), ("1".to_owned(), 0i64)];
        assert!(resolve_footer(&catalog, "forest", &codes, &totals).is_none());
    }

    #[test]
    fn only_unanimous_frames_confirm() {
        assert_eq!(confirm_across_frames(&[Some(1), Some(1), None]), Some(1));
        assert_eq!(confirm_across_frames(&[Some(1), Some(2)]), None);
        assert_eq!(confirm_across_frames(&[None, None]), None);
        assert_eq!(confirm_across_frames(&[]), None);
    }

    #[test]
    fn several_printings_behind_one_footer_is_reported_as_a_shared_footer() {
        let catalog = catalog();
        let found = conflicts(&catalog, "forest", &[0, 1]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, ConflictKind::SharedFooter);
        assert_eq!(
            conflicts(&catalog, "forest", &[0, 2])
                .first()
                .map(|c| c.kind),
            Some(ConflictKind::ContradictoryFooters)
        );
    }
}
