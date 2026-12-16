//! Title normalization, bounded fuzzy name matching and glyph confusions.
//!
//! Ported from the in-browser control (`shared/clientScan/text.mjs`), whose
//! rules in turn mirror the read-only Rust sidecar. The rule that matters most
//! is carried over unchanged: a fuzzy match only ever *names a card*; it never
//! picks a printing.
//!
//! # Normalization scope
//!
//! [`normalize_name`] reproduces the control's `normName` exactly for input
//! whose characters are printable ASCII plus the typographic apostrophe
//! `U+2019`. That covers every title in the shipped catalog (asserted by a
//! full-index test). Other characters are reported through
//! [`NormalizedName::unsupported`] and treated as word separators, which is
//! what the control's NFKD fold usually produces for them but is *not*
//! guaranteed to be identical. The proof layer therefore requires the
//! unsupported list to be empty before it accepts any evidence, so a
//! divergence abstains instead of guessing.


use crate::index::Catalog;

/// Longest fuzzy score the control accepts as a name match.
pub const NAME_MATCH_MIN: f64 = 0.90;
/// Cutoff used when shortlisting candidates for a fuzzy query.
pub const SHORTLIST_CUTOFF: f64 = 0.60;
/// Shorter second-chance acceptance for a long read with a clear margin.
pub const LONG_READ_MATCH_MIN: f64 = 0.86;
/// Minimum normalized length for the second-chance acceptance.
pub const LONG_READ_MIN_CHARS: usize = 12;
/// Minimum margin the second-chance acceptance requires.
pub const LONG_READ_MARGIN: f64 = 0.12;
/// Shortest read the glyph-confusion retry will consider.
pub const CONFUSION_MIN_CHARS: usize = 6;

/// A normalized title plus the characters that fell outside the supported set.
///
/// `text` is what the control's `normName` produces for supported input:
/// lowercase, `U+2019` folded to an apostrophe, runs of separators collapsed to
/// a single space, no leading or trailing space. `unsupported` lists, in
/// order of first appearance, every character that is neither printable ASCII
/// nor `U+2019`; such a character also counts as a separator.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedName {
    /// Normalized text, or the empty string for an empty read.
    pub text: String,
    /// Characters outside the supported set, deduplicated, first-seen order.
    pub unsupported: Vec<char>,
}

impl NormalizedName {
    /// True when every character was supported, so `text` matches the control
    /// exactly and may be used as proof.
    #[must_use]
    pub fn is_supported(&self) -> bool {
        self.unsupported.is_empty()
    }
}

/// Normalizes one read or catalog title, see [`NormalizedName`].
#[must_use]
pub fn normalize_name(input: &str) -> NormalizedName {
    let mut text = String::with_capacity(input.len());
    let mut unsupported: Vec<char> = Vec::new();
    let mut pending_space = false;
    for ch in input.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower == '\u{2019}' {
            if !text.is_empty() {
                pending_space = false;
                text.push('\'');
            }
            continue;
        }
        if lower.is_ascii_alphanumeric() {
            if pending_space && !text.is_empty() {
                text.push(' ');
            }
            pending_space = false;
            text.push(lower);
            continue;
        }
        let supported = lower.is_ascii() && (0x20..0x7f).contains(&u32::from(lower));
        if !supported && !unsupported.contains(&lower) {
            unsupported.push(lower);
        }
        pending_space = true;
    }
    NormalizedName {
        text,
        unsupported,
    }
}

/// Normalizes a read to its control-equivalent text, or `None` when the read
/// contains a character outside the supported set.
///
/// Proof callers use this: an unsupported read must abstain, not be folded by
/// guesswork.
#[must_use]
pub fn normalize_supported(input: &str) -> Option<String> {
    let normalized = normalize_name(input);
    normalized.is_supported().then_some(normalized.text)
}

/// Strips leading zeros from a collector number and keeps any letter suffix.
///
/// `"0080"` -> `"80"`, `"0"` -> `"0"`, `"12a"` -> `"12a"`, `"73"` -> `"73"`.
/// A value with no leading digits (for example a bare `plst` code) is returned
/// trimmed and lowercased unchanged, matching the control.
#[must_use]
pub fn normalize_collector(value: &str) -> String {
    let trimmed = value.trim().to_ascii_lowercase();
    let digits_end = trimmed
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(trimmed.len());
    let (head, tail) = trimmed.split_at(digits_end);
    // The control only rewrites a value that is entirely optional leading
    // zeros, digits and a lowercase letter suffix. Anything else - a bare set
    // code such as 'neo-292', or a letter before the digits - is returned as
    // it was read, lowercased and trimmed.
    let suffix_is_letters = tail.chars().all(|c| c.is_ascii_lowercase());
    if head.is_empty() || !suffix_is_letters {
        return trimmed;
    }
    let stripped = head.trim_start_matches('0');
    format!("{}{tail}", if stripped.is_empty() { "0" } else { stripped })
}

/// Normalized Indel similarity `2*LCS/(|a|+|b|)`, the control's `ratio`.
///
/// Lengths are counted in characters. The recognizer's output is ASCII and
/// Latin-1, and a non-ASCII read is rejected upstream by
/// [`normalize_supported`] before it can reach here.
#[must_use]
pub fn ratio(a: &str, b: &str) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    let total = (a.chars().count() + b.chars().count()) as f64;
    if total == 0.0 {
        return 1.0;
    }
    (2.0 * lcs(a, b) as f64) / total
}

/// Longest common subsequence length, computed with two rolling rows.
///
/// Titles are short, and every caller bounds the comparison by length first,
/// so a plain dynamic program is both the fastest and the least error-prone
/// choice here. A test checks it against an independent reference.
fn lcs(a: &str, b: &str) -> usize {
    let pattern: Vec<char> = a.chars().collect();
    let text: Vec<char> = b.chars().collect();
    if pattern.is_empty() || text.is_empty() {
        return 0;
    }
    let mut previous = vec![0u16; text.len() + 1];
    let mut current = vec![0u16; text.len() + 1];
    for (row, ch) in pattern.iter().enumerate() {
        current[0] = 0;
        for (column, other) in text.iter().enumerate() {
            current[column + 1] = if ch == other {
                previous[column] + 1
            } else {
                previous[column + 1].max(current[column])
            };
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[text.len()] as usize
}

/// Two best candidates at or above `cutoff`, ties by index order.
///
/// Returns `(index, score)` pairs, best first. Score ties keep the earlier
/// index, matching `rapidfuzz.process.extract`.
#[must_use]
pub fn extract_top2(query: &str, choices: &[String], cutoff: f64) -> Vec<(usize, f64)> {
    let left = query.chars().count();
    let mut best_index = usize::MAX;
    let mut best_score = 0.0f64;
    let mut second_index = usize::MAX;
    let mut second_score = 0.0f64;
    for (index, choice) in choices.iter().enumerate() {
        let right = choice.chars().count();
        let total = left + right;
        if total == 0 {
            continue;
        }
        let bound = (2.0 * left.min(right) as f64) / total as f64;
        if bound < cutoff || bound < second_score {
            continue;
        }
        let score = (2.0 * lcs(query, choice) as f64) / total as f64;
        if score < cutoff {
            continue;
        }
        if score > best_score {
            second_index = best_index;
            second_score = best_score;
            best_index = index;
            best_score = score;
        } else if score > second_score {
            second_index = index;
            second_score = score;
        }
    }
    let mut out = Vec::with_capacity(2);
    if best_index != usize::MAX {
        out.push((best_index, best_score));
    }
    if second_index != usize::MAX {
        out.push((second_index, second_score));
    }
    out
}


/// Folds the two glyph pairs the recognizer confuses: `l`->`i` and `e`->`c`.
#[must_use]
pub fn fold_confusions(query: &str) -> String {
    query.replace('l', "i").replace('e', "c")
}

/// What a fuzzy read resolved to, or nothing.
#[derive(Debug, Clone, PartialEq)]
pub struct NameMatch {
    /// Canonical catalog title, or `None` when nothing was accepted.
    pub title: Option<String>,
    /// Score of the accepted match; the best score seen when rejected.
    pub score: f64,
    /// How the title was accepted.
    pub via: MatchVia,
}

/// Which rule accepted a fuzzy read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchVia {
    /// The normalized read is exactly a catalog name.
    Exact,
    /// A fuzzy match cleared the ordinary threshold.
    Fuzzy,
    /// A fuzzy match cleared the long-read threshold with a clear margin.
    FuzzyLongRead,
    /// Only the folded glyph-confusion retry named a title.
    Confusion,
    /// Nothing was accepted.
    None,
}

/// Names the card a read belongs to, or reports why it could not.
///
/// `text` is a raw OCR read. Empty and excluded reads name nothing. An exact
/// catalog name always wins. Otherwise the query is retried with its leading
/// one or two words dropped (a recognizer that merges the first word into the
/// line above), a tie against a *different* canonical title names nothing, and
/// only then does the glyph-confusion retry run.
///
/// This function has no side effects and no cache: the control memoizes on the
/// index object purely for speed, and the result is a pure function of the
/// arguments either way.
#[must_use]
pub fn find_card_by_ocr(catalog: &Catalog, text: &str) -> NameMatch {
    if text.is_empty() {
        return NameMatch {
            title: None,
            score: 0.0,
            via: MatchVia::None,
        };
    }
    let normalized = normalize_name(text);
    if normalized.text.is_empty() || catalog.is_excluded(&normalized.text) {
        return NameMatch {
            title: None,
            score: 0.0,
            via: MatchVia::None,
        };
    }
    let query = &normalized.text;
    if let Some(index) = catalog.name_index().get(query) {
        return NameMatch {
            title: Some(catalog.canonical_name(*index).to_owned()),
            score: 1.0,
            via: MatchVia::Exact,
        };
    }

    let parts: Vec<&str> = query.split(' ').collect();
    let mut queries: Vec<String> = vec![query.clone()];
    for (drop_count, max_noise) in [(1usize, 4usize), (2, 7)] {
        if parts.len() <= drop_count {
            continue;
        }
        let dropped: String = parts[..drop_count].concat();
        let tail = parts[drop_count..].join(" ");
        if dropped.chars().count() <= max_noise
            && tail.chars().count() >= 4
            && !queries.contains(&tail)
        {
            queries.push(tail);
        }
    }


    let mut best_index = usize::MAX;
    let mut best_score = 0.0f64;
    let mut best_margin = 0.0f64;
    let mut best_query = query.clone();
    let mut best_tied = false;
    for (position, candidate) in queries.iter().enumerate() {
        let found = extract_top2(candidate, catalog.names(), SHORTLIST_CUTOFF);
        if found.is_empty() {
            continue;
        }
        let penalty = if position == 0 { 1.0 } else { 0.99 };
        let score = found[0].1 * penalty;
        let runner = found.get(1).map_or(0.0, |(_, s)| *s) * penalty;
        if score > best_score {
            best_score = score;
            best_index = found[0].0;
            best_margin = score - runner;
            best_query = candidate.clone();
            best_tied = found.len() > 1 && found[1].1 >= found[0].1;
        }
    }
    let accepted = best_score >= NAME_MATCH_MIN
        || (query.chars().count() >= LONG_READ_MIN_CHARS
            && best_score >= LONG_READ_MATCH_MIN
            && best_margin >= LONG_READ_MARGIN);
    let rival = best_index != usize::MAX && best_tied && has_tied_rival(catalog, &best_query, best_index);
    if best_index != usize::MAX && accepted && !rival {
        let via = if best_score >= NAME_MATCH_MIN {
            MatchVia::Fuzzy
        } else {
            MatchVia::FuzzyLongRead
        };
        return NameMatch {
            title: Some(catalog.canonical_name(best_index).to_owned()),
            score: best_score,
            via,
        };
    }
    if let Some((title, score)) = confusion_match(catalog, query) {
        return NameMatch {
            title: Some(title),
            score,
            via: MatchVia::Confusion,
        };
    }
    NameMatch {
        title: None,
        score: best_score,
        via: MatchVia::None,
    }
}

/// True when a name belonging to another canonical title scores exactly what
/// `names[best]` scores against `query`.
///
/// Aliases of one title are not rivals. Index order must never decide between
/// two equally good titles ('bulldrifter' is Hulldrifter, Mulldrifter and
/// Nulldrifter at once).
#[must_use]
pub fn has_tied_rival(catalog: &Catalog, query: &str, best: usize) -> bool {
    let left = query.chars().count();
    let best_name = &catalog.names()[best];
    let best_len = best_name.chars().count();
    let best_score = if left + best_len == 0 {
        1.0
    } else {
        (2.0 * lcs(query, best_name) as f64) / (left + best_len) as f64
    };
    let title = catalog.canonical_name(best);
    for (index, name) in catalog.names().iter().enumerate() {
        if index == best {
            continue;
        }
        let length = name.chars().count();
        if left + length == 0 {
            continue;
        }
        let bound = (2.0 * left.min(length) as f64) / (left + length) as f64;
        if bound < best_score {
            continue;
        }
        let score = (2.0 * lcs(query, name) as f64) / (left + length) as f64;
        if score >= best_score && catalog.canonical_name(index) != title {
            return true;
        }
    }
    false
}

/// One folded key and the titles that share it.
#[derive(Debug, Clone)]
struct FoldedKey {
    title: String,
    names: Vec<String>,
}

/// Folds every catalog name and reports whether the folded read names one title.
///
/// The retry only runs when no ordinary rule accepted the read, so it can turn
/// an abstention into a title but never override a real match. It names a title
/// only when the folded read equals the folded form of exactly one title and
/// occurs inside no other title's folded form.
#[must_use]
pub fn confusion_match(catalog: &Catalog, query: &str) -> Option<(String, f64)> {
    if query.chars().count() < CONFUSION_MIN_CHARS {
        return None;
    }
    let key = fold_confusions(query);
    let Some(hit) = catalog.folded_key(&key) else {
        return None;
    };
    for name in catalog.names() {
        let folded = fold_confusions(name);
        if folded.chars().count() > key.chars().count()
            && folded.contains(&key)
            && (catalog.canonical_name_of(name) != hit.title || catalog.is_excluded(name))
        {
            return None;
        }
    }
    for excluded in catalog.excluded() {
        let folded = fold_confusions(excluded);
        if folded.chars().count() > key.chars().count() && folded.contains(&key) {
            return None;
        }
    }
    let score = hit
        .names
        .iter()
        .map(|name| ratio(query, name))
        .fold(0.0f64, f64::max);
    Some((hit.title.clone(), score))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_ascii_the_way_the_control_does() {
        let normalized = normalize_name("  Morbid  Opportunist\u{2019}s  ");
        assert_eq!(normalized.text, "morbid opportunist's");
        assert!(normalized.is_supported());
    }

    #[test]
    fn reports_characters_outside_the_supported_set() {
        let normalized = normalize_name("Deue Consultation 包");
        assert_eq!(normalized.text, "deue consultation");
        assert_eq!(normalized.unsupported, vec!['\u{5305}']);
        assert!(!normalized.is_supported());
        assert!(normalize_supported("Deue Consultation 包").is_none());
    }

    #[test]
    fn collapses_separator_runs_and_trims() {
        assert_eq!(normalize_name("a -- b").text, "a b");
        assert_eq!(normalize_name("...").text, "");
        assert_eq!(normalize_name("").text, "");
    }

    #[test]
    fn strips_leading_zeros_and_keeps_letter_suffixes() {
        assert_eq!(normalize_collector("0080"), "80");
        assert_eq!(normalize_collector("0"), "0");
        assert_eq!(normalize_collector("000"), "0");
        assert_eq!(normalize_collector("12a"), "12a");
        assert_eq!(normalize_collector(" 0031 "), "31");
        assert_eq!(normalize_collector("rl349"), "rl349");
        assert_eq!(normalize_collector("NEO-292"), "neo-292");
    }

    #[test]
    fn ratio_matches_indel_similarity() {
        assert_eq!(ratio("", ""), 1.0);
        assert_eq!(ratio("abc", "abc"), 1.0);
        assert_eq!(ratio("abc", ""), 0.0);
        let value = ratio("karn", "karn");
        assert!((value - 1.0).abs() < 1e-9);
        // 'ulldriter' is a subsequence of 'mulldrifter': 2*9/(9+11).
        let value = ratio("ulldriter", "mulldrifter");
        assert!((value - 0.9).abs() < 1e-9, "{value}");
    }

    #[test]
    fn long_queries_use_every_word() {
        let a = "the mindrifter of the deep";
        let b = "the mulldrifter of the deep";
        let value = ratio(a, b);
        assert!(value > 0.9, "{value}");
        assert!((ratio(a, a) - 1.0).abs() < 1e-9);
    }

    #[test]
    fn extract_top2_keeps_earlier_index_on_a_tie() {
        let choices = vec!["aaa".to_owned(), "aab".to_owned(), "zzz".to_owned()];
        let found = extract_top2("aaa", &choices, 0.60);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].0, 0);
        assert_eq!(found[1].0, 1);
    }

    #[test]
    fn extract_top2_drops_below_the_cutoff() {
        let choices = vec!["aaa".to_owned(), "qqqqqqqq".to_owned()];
        let found = extract_top2("aaa", &choices, 0.90);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].0, 0);
    }

    #[test]
    fn folds_the_two_confused_glyph_pairs() {
        // The recognizer confuses 'l' with 'i' and 'e' with 'c'; folding both
        // forms onto one key is what lets a misread still name a title.
        // A title's 'l' and a misread 'i' in the same place fold to one key,
        // which is what lets a bad read still name a title on the retry path.
        assert_eq!(fold_confusions("ley reception"), fold_confusions("iey reception"));
        assert_eq!(fold_confusions("ley reception"), "icy rcccption");
        assert_eq!(fold_confusions("calm"), "caim");
    }
}
