//! Reading set codes and collector numbers out of footer strips.
//!
//! The footer is the only place a printing proves itself, so this module is a
//! faithful port of the control's footer reading (`shared/clientScan/text.mjs`:
//! `setCodeSpans`, `footerCodeAt`, `footerNumbers`, `paddedNumbers`,
//! `strongNumbers`, `retroNumberAt`, `overlapCodes`, `blankCodes`,
//! `looksLikeCopyright`). It is written as explicit scanners rather than a
//! regex engine so the crate stays dependency free; every rule the comments in
//! that file record is kept, including the ones that only *withhold* an
//! answer.
//!
//! # Rules that matter
//!
//! * A digit run of five or more is a collector number, never a set code.
//! * A whole alphanumeric run that is a digit-bearing set code (optionally
//!   with a two letter language tail) is decided by the FULL index, so a
//!   clipped title plus `c19 en` cannot be read as a code the title is not
//!   printed under.
//! * Only codes found *inside* other tokens are limited to the codes the
//!   title being proved is actually printed under.
//! * A collector number is normalized: leading zeros stripped, a letter
//!   suffix kept. `0080` and `80` are one identity.
//! * A number repeated across strips is weak: one reader can fail the same
//!   way twice on the same pixels.
//!
//! # Character coordinates
//!
//! Spans and positions are into the LOWERCASED read, exactly as the control
//! does. Lowercasing can change a string's UTF-16 length for exotic input;
//! this module counts characters instead, which is identical for the ASCII and
//! Latin-1 text a card footer produces and is reported as a known bounded
//! divergence elsewhere.

use std::collections::BTreeMap;

use crate::index::Catalog;
use crate::text::normalize_collector;

/// One recognized set code and where it was found in a read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetCodeAt {
    /// The code itself, lowercased.
    pub code: String,
    /// First character index in the lowercased read.
    pub start: usize,
    /// One past the last character index in the lowercased read.
    pub end: usize,
}

/// A half-open span of character indices.
pub type Span = (usize, usize);

/// The shapes the recognizer confuses inside a padded collector number.
const PADDED_ALTS: &[(char, &[char])] = &[
    ('o', &['0']),
    ('q', &['0']),
    ('d', &['0']),
    ('i', &['1']),
    ('l', &['1']),
    ('|', &['1']),
    ('!', &['1']),
    ('z', &['2']),
    ('s', &['5', '3']),
    ('b', &['8', '6']),
];

fn is_alnum(ch: char) -> bool {
    ch.is_ascii_alphanumeric()
}

/// Lowercases a read and records the source index of every alnum character.
fn scan(raw: &str) -> (Vec<char>, Vec<usize>) {
    let text: Vec<char> = raw.to_lowercase().chars().collect();
    let at: Vec<usize> = (0..text.len())
        .filter(|index| is_alnum(text[*index]))
        .collect();
    (text, at)
}

fn overlaps(spans: &[Span], start: usize, end: usize) -> bool {
    spans.iter().any(|(a, b)| start < *b && end > *a)
}

/// A title-scoped view of the catalog's set codes.
///
/// Whole-run codes come from the full index; separator-free occurrences and
/// the leading code come from [`SetCodeView::scoped_digit_codes`], which is
/// empty for a title the code does not belong to. Over-marking only withholds
/// an answer, it never creates one, so the scoped set is deliberately small.
#[derive(Debug, Clone)]
pub struct SetCodeView<'a> {
    catalog: &'a Catalog,
    scoped: Vec<String>,
}

impl<'a> SetCodeView<'a> {
    /// The unscoped view: every digit-bearing code in the index.
    #[must_use]
    pub fn new(catalog: &'a Catalog) -> Self {
        Self {
            catalog,
            scoped: catalog.digit_set_codes().to_vec(),
        }
    }

    /// The view for one title, limited to the codes that title is printed
    /// under.
    #[must_use]
    pub fn for_title(catalog: &'a Catalog, title: &str) -> Self {
        Self {
            catalog,
            scoped: catalog.scoped_digit_codes(title),
        }
    }

    /// Digit-bearing codes the title-scoped pass may find inside a token.
    #[must_use]
    pub fn scoped_digit_codes(&self) -> &[String] {
        &self.scoped
    }

    /// True when the whole run is a digit-bearing code, with at most a two
    /// letter language tail (`c19`, `c19en`, `m21e`).
    ///
    /// Always decided by the full index: a code field is a code field on any
    /// card, whatever title is being proved.
    #[must_use]
    pub fn is_set_code_run(&self, run: &str) -> bool {
        let lower = run.to_lowercase();
        if self.catalog.knows_set(&lower) {
            return true;
        }
        // A digit-bearing code with a short language tail is a code field even
        // when the tail is part of the same run.
        self.catalog.digit_set_codes().iter().any(|code| {
            let code_len = code.chars().count();
            lower.len() > code_len
                && lower.starts_with(code.as_str())
                && tail_is_language(&lower[code_len..])
        })
    }

    /// The set code [`SetCodeView::code_at`] would read, or every code found.
    #[must_use]
    pub fn spans(&self, raw: &str) -> Vec<Span> {
        let (text, at) = scan(raw);
        let mut spans: Vec<Span> = Vec::new();
        let mut run_start: Option<usize> = None;
        for (index, ch) in text.iter().enumerate() {
            if is_alnum(*ch) {
                run_start.get_or_insert(index);
                continue;
            }
            if let Some(start) = run_start.take() {
                let run: String = text[start..index].iter().collect();
                if self.is_set_code_run(&run) {
                    spans.push((start, index));
                }
            }
        }
        if let Some(start) = run_start {
            let run: String = text[start..].iter().collect();
            if self.is_set_code_run(&run) {
                spans.push((start, text.len()));
            }
        }
        if self.scoped.is_empty() {
            return spans;
        }
        let compact: String = text.iter().filter(|c| is_alnum(**c)).collect();
        let compact_chars: Vec<char> = compact.chars().collect();
        let _known: Vec<String> = self.catalog.sets().to_vec();
        for code in &self.scoped {
            let code_chars: Vec<char> = code.chars().collect();
            let code_len = code_chars.len();
            let mut from = 0usize;
            while let Some(offset) = compact[from..].find(code.as_str()) {
                let position = from + offset;
                from = position + 1;
                let Some(start) = at.get(position).copied() else {
                    continue;
                };
                let end = at
                    .get(position + code_len - 1)
                    .map_or(text.len(), |value| value + 1);
                let mut left = start;
                while left > 0 && is_alnum(text[left - 1]) {
                    left -= 1;
                }
                let mut right = start;
                while right < text.len() && is_alnum(text[right]) {
                    right += 1;
                }
                if self.code_starts_inside_two_fields(
                    &text,
                    &at,
                    &compact_chars,
                    position,
                    code_len,
                ) {
                    continue;
                }
                if left < start {
                    let run: String = text[left..right].iter().collect();
                    if self.catalog.knows_set(&run) {
                        continue;
                    }
                }
                let mut tail_start = end.saturating_sub(1);
                while tail_start > 0 && is_alnum(text[tail_start - 1]) {
                    tail_start -= 1;
                }
                let mut tail_end = end;
                while tail_end < text.len() && is_alnum(text[tail_end]) {
                    tail_end += 1;
                }
                let before: String = text[tail_start..end].iter().collect();
                let whole: String = text[tail_start..tail_end].iter().collect();
                if tail_end > end
                    && !before.is_empty()
                    && before.chars().all(|c| c.is_ascii_digit())
                    && self.catalog.knows_set(&whole)
                {
                    continue;
                }
                if code_chars.last().is_some_and(char::is_ascii_digit)
                    && text.get(end).is_some_and(char::is_ascii_digit)
                {
                    continue;
                }
                spans.push((start, end));
            }
        }
        if let Some(hit) = self.code_at(raw) {
            if self.scoped.contains(&hit.code) {
                spans.push((hit.start, hit.end));
            }
        }
        spans.sort_unstable();
        spans.dedup();
        spans
    }

    /// True when a code occurrence starts inside a number and jumps a
    /// separator into a word that is itself a set code: two fields, not one
    /// code. `044 bbd` is not `4bb`; `0442x2` and `0442 x 2` still are.
    fn code_starts_inside_two_fields(
        &self,
        text: &[char],
        at: &[usize],
        compact: &[char],
        position: usize,
        code_len: usize,
    ) -> bool {
        for step in 0..code_len.saturating_sub(1) {
            let q = position + step;
            let Some(&digit_at) = at.get(q) else { continue };
            let Some(&letter_at) = at.get(q + 1) else {
                continue;
            };
            if !compact[q].is_ascii_digit() || !compact[q + 1].is_ascii_lowercase() {
                continue;
            }
            if letter_at == digit_at + 1 {
                continue;
            }
            let before = digit_at.checked_sub(1).and_then(|index| text.get(index));
            let previous_is_digit = before.is_some_and(char::is_ascii_digit);
            if !previous_is_digit {
                continue;
            }
            let word: String = text[letter_at..]
                .iter()
                .take_while(|c| c.is_ascii_lowercase())
                .collect();
            if word.is_empty() {
                continue;
            }
            let is_name = self.catalog.knows_set(&word)
                || self.is_set_code_run(&word)
                || self
                    .catalog
                    .sets()
                    .iter()
                    .any(|set| set.chars().count() > 1 && word.starts_with(set.as_str()));
            if is_name {
                return true;
            }
        }
        false
    }

    /// The set code the footer reader prefers in one read, with its span.
    ///
    /// The first of the leading three alnum characters that starts a known
    /// code wins, and among the lengths tried the lowest catalog rank wins.
    #[must_use]
    pub fn code_at(&self, raw: &str) -> Option<SetCodeAt> {
        let (text, at) = scan(raw);
        let compact: Vec<char> = text.iter().copied().filter(|c| is_alnum(*c)).collect();
        let mut best: Option<(String, usize, usize)> = None;
        for position in 0..compact.len().min(3) {
            for length in self.catalog.set_lengths() {
                if position + *length > compact.len() {
                    continue;
                }
                let candidate: String = compact[position..position + *length].iter().collect();
                if !self.catalog.knows_set(&candidate) {
                    continue;
                }
                let rank_of = |code: &str| self.catalog.set_rank(code).unwrap_or(usize::MAX);
                let better = match best.as_ref() {
                    None => true,
                    Some((current, _, _)) => rank_of(&candidate) < rank_of(current),
                };
                if better {
                    best = Some((candidate, position, *length));
                }
            }
        }
        let (code, position, length) = best?;
        Some(SetCodeAt {
            code,
            start: *at.get(position)?,
            end: *at.get(position + length - 1)? + 1,
        })
    }

    /// The set code named by each strip, deduplicated in first-seen order.
    #[must_use]
    pub fn codes(&self, raws: &[String]) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for raw in raws {
            let Some(best) = self.code_at(raw) else {
                continue;
            };
            if !out.contains(&best.code) {
                out.push(best.code);
            }
        }
        out
    }

    /// Collector numbers in one strip, in the order the control produces them.
    ///
    /// A token whose digits lie inside a set code is dropped; one whose only
    /// overlap is its letter suffix (`44m21` -> `44m`) keeps its digits. When a
    /// strip has no short tokens at all, its digits are read as tokens instead.
    #[must_use]
    pub fn numbers(&self, raw: &str) -> Vec<String> {
        let chars: Vec<char> = raw.chars().collect();
        let spans = self.spans(raw);
        let mut out: Vec<String> = Vec::new();
        let mut index = 0usize;
        while index < chars.len() {
            if !chars[index].is_ascii_digit() {
                index += 1;
                continue;
            }
            let start = index;
            while index < chars.len() && chars[index].is_ascii_digit() {
                index += 1;
            }
            // A run inside a set code is part of the code, not a number.
            if overlaps(&spans, start, index) {
                continue;
            }
            let run = &chars[start..index];
            // A run of five or more digits is a padded collector number: the
            // leading digits are set-code padding and the last four are the
            // number. A shorter run is the number as printed.
            let digits: String = if run.len() >= 5 {
                run[run.len() - 4..].iter().collect()
            } else {
                run.iter().collect()
            };
            // A printed number can carry a letter suffix - '203s', '17b',
            // 'rl349' - and that suffix is part of the physical footer, so it
            // stays attached. Dropping it named a *different* printing of the
            // same title whose number is the bare digits.
            let mut end = index;
            while end < chars.len() && chars[end].is_ascii_lowercase() {
                end += 1;
            }
            let suffix: String = chars[index..end].iter().collect();
            index = end;
            push_number(&mut out, &digits);
            if !suffix.is_empty() {
                // The control keeps both the token and its digits-only form
                // ('44m' and '44'), so a footer that reads a lettered number
                // offers both readings.
                push_number(&mut out, &format!("{digits}{suffix}"));
            }
        }
        out
    }

    /// Collector numbers suggested by the padded serif forms.
    ///
    /// The recognizer reads small serif digits as look-alike letters, so each
    /// token yields every digit reading consistent with the observed shapes.
    /// Readings are candidates only: with a read set code they join the exact
    /// set+number pass, and alone they are not enough.
    #[must_use]
    pub fn padded_numbers(&self, raw: &str) -> Vec<String> {
        let spans = self.spans(raw);
        let chars: Vec<char> = raw.to_lowercase().chars().collect();
        let mut out: Vec<String> = Vec::new();
        let mut search_from = 0usize;
        while search_from < chars.len() {
            let Some(marker) = chars[search_from..]
                .iter()
                .position(|c| matches!(c, 'c' | 'u' | 'm' | 'r' | 's' | 'l' | 't'))
            else {
                break;
            };
            let marker_at = search_from + marker;
            if marker_at > 0 && is_alnum(chars[marker_at - 1]) {
                search_from = marker_at + 1;
                continue;
            }
            match Self::padded_group(&chars, marker_at) {
                None => search_from = marker_at + 1,
                Some((start, end)) => {
                    if overlaps(&spans, start, end) {
                        search_from = end;
                        continue;
                    }
                    for reading in padded_readings(&chars[start..end]) {
                        let normalized = normalize_collector(&reading);
                        if normalized != "0" && !out.contains(&normalized) {
                            out.push(normalized);
                        }
                    }
                    search_from = end;
                }
            }
        }
        out
    }

    /// Locates one `[cumrslt][separator]?` followed by a four character group.
    fn padded_group(chars: &[char], marker_at: usize) -> Option<(usize, usize)> {
        let mut probe = marker_at + 1;
        while probe < chars.len() && chars[probe].is_ascii_whitespace() {
            probe += 1;
        }
        if probe < chars.len() && matches!(chars[probe], '.' | ',' | '\u{00b7}' | '\u{2022}' | '-')
        {
            probe += 1;
            while probe < chars.len() && chars[probe].is_ascii_whitespace() {
                probe += 1;
            }
        }
        if probe >= chars.len() || !matches!(chars[probe], '0' | 'o') {
            return None;
        }
        let end = probe + 4;
        if end > chars.len() {
            return None;
        }
        for ch in &chars[probe + 1..end] {
            let allowed = ch.is_ascii_digit()
                || matches!(
                    ch,
                    'o' | 'q' | 'd' | 'i' | 'l' | 'z' | '|' | '!' | 's' | 'b'
                );
            if !allowed {
                return None;
            }
        }
        if end < chars.len() && is_alnum(chars[end]) {
            return None;
        }
        Some((probe, end))
    }

    /// Set codes that cover a digit of a wanted bare number.
    ///
    /// `044 cm2 1 en` spells `m21` across `cm2 1`, so its `1` is no proof of
    /// `#1` even when no strip names `m21`. An occurrence that also covers an
    /// `N/T` numerator reads into a real printed number and is not counted.
    #[must_use]
    pub fn overlap_codes(&self, raw: &str, numbers: &[String]) -> Vec<String> {
        if self.scoped.is_empty() || numbers.is_empty() {
            return Vec::new();
        }
        let lower = raw.to_lowercase();
        let chars: Vec<char> = lower.chars().collect();
        let want: Vec<String> = numbers
            .iter()
            .map(|number| normalize_collector(number))
            .collect();
        let mut hot: Vec<usize> = Vec::new();
        for (start, end) in bare_number_spans(&chars) {
            let token: String = chars[start..end].iter().collect();
            if want.contains(&normalize_collector(&token)) {
                hot.extend(start..end);
            }
        }
        let mut index = 0usize;
        while index < chars.len() {
            if !chars[index].is_ascii_digit() {
                index += 1;
                continue;
            }
            let start = index;
            while index < chars.len() && chars[index].is_ascii_digit() {
                index += 1;
            }
            let tail: String = chars[index.saturating_sub(4)..index].iter().collect();
            if index - start >= 5 && want.contains(&normalize_collector(&tail)) {
                hot.extend(start..index);
            }
        }
        if hot.is_empty() {
            return Vec::new();
        }
        let mut numerator: Vec<usize> = Vec::new();
        for (start, left_end, right_start, right_end) in fraction_spans(&chars) {
            let _ = right_end;
            numerator.extend(start..left_end);
            let _ = right_start;
        }
        let (_, at) = scan(raw);
        let compact: String = chars.iter().filter(|c| is_alnum(**c)).collect();
        let mut out: Vec<String> = Vec::new();
        for code in &self.scoped {
            let code_len = code.chars().count();
            let mut from = 0usize;
            let mut hit = false;
            let mut real = false;
            while let Some(offset) = compact[from..].find(code.as_str()) {
                let position = from + offset;
                from = position + 1;
                for step in 0..code_len {
                    let Some(&source) = at.get(position + step) else {
                        break;
                    };
                    if hot.contains(&source) {
                        hit = true;
                    }
                    if numerator.contains(&source) {
                        real = true;
                    }
                }
            }
            if real {
                continue;
            }
            if hit && !out.contains(code) {
                out.push(code.clone());
            }
        }
        out
    }

    /// The read with every occurrence of every code in `codes` blanked,
    /// positions kept.
    ///
    /// The answer filter re-runs the parser that proved a printing on these
    /// reads: digits the evidence's own set codes account for are then no
    /// proof, while a separate field is untouched.
    #[must_use]
    pub fn blank_codes(&self, codes: &[String], raw: &str) -> String {
        let mut chars: Vec<char> = raw.to_lowercase().chars().collect();
        let at: Vec<usize> = (0..chars.len())
            .filter(|index| is_alnum(chars[*index]))
            .collect();
        let compact: String = at.iter().map(|index| chars[*index]).collect();
        for code in codes {
            let code_len = code.chars().count();
            let mut from = 0usize;
            while let Some(offset) = compact[from..].find(code.as_str()) {
                let position = from + offset;
                from = position + 1;
                for step in 0..code_len {
                    if let Some(&source) = at.get(position + step) {
                        chars[source] = ' ';
                    }
                }
                // A total after a blanked code (`m21/217`) is no number read.
                let Some(&last) = at.get(position + code_len - 1) else {
                    continue;
                };
                let mut probe = last + 1;
                while probe < chars.len() && chars[probe].is_ascii_whitespace() {
                    probe += 1;
                }
                if probe < chars.len() && chars[probe] == '/' {
                    probe += 1;
                    while probe < chars.len() && chars[probe].is_ascii_whitespace() {
                        probe += 1;
                    }
                    let mut digits = 0usize;
                    while probe < chars.len() && chars[probe].is_ascii_digit() && digits < 4 {
                        digits += 1;
                        probe += 1;
                    }
                    if digits > 0 {
                        for slot in &mut chars[last + 1..probe] {
                            *slot = ' ';
                        }
                    }
                }
            }
        }
        chars.into_iter().collect()
    }

    /// True when `start..end` of the lowercased read overlaps a code span.
    #[must_use]
    pub fn in_set_code(&self, raw: &str, start: usize, end: usize) -> bool {
        overlaps(&self.spans(raw), start, end)
    }
}

fn tail_is_language(tail: &str) -> bool {
    tail.is_empty() || (tail.chars().count() <= 2 && tail.chars().all(|c| c.is_ascii_lowercase()))
}

fn push_number(out: &mut Vec<String>, value: &str) {
    let normalized = normalize_collector(value);
    if !normalized.is_empty() && !out.contains(&normalized) {
        out.push(normalized);
    }
}

/// Every `\d{1,4}[a-z]?` token with its optional `N/T` group consumed.
///
/// Returns `(start, end, digit_end)`: `digit_end` is the number of leading
/// digits, without a letter suffix or the fraction.
fn token_spans(chars: &[char]) -> Vec<(usize, usize, usize)> {
    let mut out: Vec<(usize, usize, usize)> = Vec::new();
    let mut index = 0usize;
    while index < chars.len() {
        if !chars[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        if index > 0 && chars[index - 1].is_ascii_digit() {
            // A longer run cannot start inside itself.
            index += 1;
            continue;
        }
        let mut end = index;
        let mut digits = 0usize;
        while end < chars.len() && chars[end].is_ascii_digit() && digits < 4 {
            digits += 1;
            end += 1;
        }
        if digits == 0 {
            index += 1;
            continue;
        }
        let mut token_end = end;
        if token_end < chars.len() && chars[token_end].is_ascii_lowercase() {
            token_end += 1;
        }
        let fraction = fraction_after(chars, token_end);
        token_end = fraction.unwrap_or(token_end);
        out.push((index, token_end, digits));
        index = token_end.max(index + 1);
    }
    out
}

/// The `N/T` group that may follow a token at `start`.
fn fraction_after(chars: &[char], start: usize) -> Option<usize> {
    let mut probe = start;
    while probe < chars.len() && chars[probe].is_ascii_whitespace() {
        probe += 1;
    }
    if probe >= chars.len() || chars[probe] != '/' {
        return None;
    }
    probe += 1;
    while probe < chars.len() && chars[probe].is_ascii_whitespace() {
        probe += 1;
    }
    let mut digits = 0usize;
    let mut after = probe;
    while after < chars.len() && chars[after].is_ascii_digit() && digits < 4 {
        digits += 1;
        after += 1;
    }
    (digits > 0).then_some(after)
}

/// Every bare `\d{1,4}` that is neither inside a longer run nor a fraction
/// numerator.
fn bare_number_spans(chars: &[char]) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    for (start, end, digits) in token_spans(chars) {
        if digits > 0
            && end - digits > start
            && chars.get(start + digits).is_some_and(|c| *c == '/')
        {
            continue;
        }
        out.push((start, start + digits));
    }
    out
}

/// The spans of the fraction at the end of `chars`.
fn trailing_fraction(chars: &[char]) -> Option<(usize, usize, usize, usize)> {
    fraction_spans(chars).last().copied()
}

/// Every digit reading of one four character padded group.
fn padded_readings(group: &[char]) -> Vec<String> {
    let mut readings = vec![String::new()];
    for ch in group {
        let mut next: Vec<String> = Vec::new();
        if ch.is_ascii_digit() {
            for prefix in &readings {
                let mut value = prefix.clone();
                value.push(*ch);
                next.push(value);
            }
        } else {
            let alts: &[char] = PADDED_ALTS
                .iter()
                .find(|(shape, _)| *shape == *ch)
                .map_or(&[][..], |(_, alternatives)| *alternatives);
            for alt in alts {
                for prefix in &readings {
                    let mut value = prefix.clone();
                    value.push(*alt);
                    next.push(value);
                }
            }
        }
        readings = next;
    }
    readings
}

/// Collector numbers strong enough to name a printing without a set code.
///
/// Two readings: a fraction `N/T` with `N <= 2T + 50` names the stronger
/// number `T`'s numerator, and a number read in at least two separate strips
/// is weakly supported (total `0`). A copyright year is never strong. The
/// returned map is `number -> printed set total`, where `0` means the support
/// is repetition alone.
#[must_use]
pub fn strong_numbers(
    _catalog: &Catalog,
    view: &SetCodeView<'_>,
    raws: &[String],
) -> BTreeMap<String, i64> {
    let mut seen: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut strong: BTreeMap<String, i64> = BTreeMap::new();
    for (index, raw) in raws.iter().enumerate() {
        let spans = view.spans(raw);
        let chars: Vec<char> = raw.to_lowercase().chars().collect();
        for (start, left_end, right_start, right_end) in fraction_spans(&chars) {
            if overlaps(&spans, start, left_end) || overlaps(&spans, right_start, right_end) {
                continue;
            }
            let left: String = chars[start..left_end].iter().collect();
            let right: String = chars[right_start..right_end].iter().collect();
            let total: i64 = right.parse().unwrap_or(i64::MAX);
            let value: i64 = left.parse().unwrap_or(i64::MAX);
            if value <= total.saturating_mul(2).saturating_add(50) {
                let normalized = normalize_collector(&left);
                strong.entry(normalized).or_insert(total);
            }
        }
        for number in view
            .numbers(raw)
            .into_iter()
            .chain(view.padded_numbers(raw))
        {
            seen.entry(number).or_default().push(index);
        }
    }
    for (number, strips) in &seen {
        if strips.len() < 2 || is_year(number) || strong.contains_key(number) {
            continue;
        }
        strong.insert(number.clone(), 0);
    }
    strong
}

/// A `N / T` fraction with the span of each side.
fn fraction_spans(chars: &[char]) -> Vec<(usize, usize, usize, usize)> {
    let mut out: Vec<(usize, usize, usize, usize)> = Vec::new();
    let mut index = 0usize;
    while index < chars.len() {
        if !chars[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let preceded_by_digit_or_slash =
            index > 0 && (chars[index - 1].is_ascii_digit() || chars[index - 1] == '/');
        if preceded_by_digit_or_slash {
            index += 1;
            continue;
        }
        let mut end = index;
        while end < chars.len() && chars[end].is_ascii_digit() && end - index < 4 {
            end += 1;
        }
        let left_end = end;
        let Some(_right_start) = fraction_after(chars, left_end) else {
            index += 1;
            continue;
        };
        let mut probe = left_end;
        while probe < chars.len() && chars[probe].is_ascii_whitespace() {
            probe += 1;
        }
        let mut right_end = probe + 1;
        let mut digits = 0usize;
        while right_end < chars.len() && chars[right_end].is_ascii_digit() && digits < 4 {
            digits += 1;
            right_end += 1;
        }
        if digits < 2 {
            index += 1;
            continue;
        }
        let trailing_ok = right_end >= chars.len()
            || !(chars[right_end].is_ascii_digit() || chars[right_end] == '/');
        if !trailing_ok {
            index += 1;
            continue;
        }
        let right_start = probe + 1;
        out.push((index, left_end, right_start, right_end));
        index = right_end;
    }
    out
}

fn is_year(number: &str) -> bool {
    let chars: Vec<char> = number.chars().collect();
    chars.len() == 4
        && (chars[0] == '1' || chars[0] == '2')
        && chars[2..].iter().all(char::is_ascii_digit)
        && chars[1].is_ascii_digit()
}

/// A trailing retro collector number, with its span in the original read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetroNumber {
    /// The number exactly as the control returns it.
    pub number: String,
    /// First character index in the original read.
    pub start: usize,
    /// One past the last character index in the original read.
    pub end: usize,
}

/// One retro trailing number and where it sits in the read.
impl RetroNumber {
    /// The matched text, sliced out of the read it came from.
    #[must_use]
    pub fn text<'a>(&self, raw: &'a str) -> &'a str {
        let mut start_byte = 0usize;
        let mut end_byte = raw.len();
        for (index, (byte, _)) in raw.char_indices().enumerate() {
            if index == self.start {
                start_byte = byte;
            }
            if index == self.end {
                end_byte = byte;
                break;
            }
        }
        &raw[start_byte..end_byte]
    }
}

/// The retro trailing-number rule for one strip, or `None`.
///
/// 2003-2010 frames end the copyright line with `N/T`: the collector number is
/// `N`, never the set total. A `(c)` year is never a collector number, also not
/// as `2003/2010`.
#[must_use]
pub fn retro_number_at(raw: &str) -> Option<RetroNumber> {
    let trimmed = raw.trim();
    // Spans are counted in characters of `raw`, not bytes: a read may carry a
    // multi-byte character and a byte index would slice the wrong glyph.
    let leading = raw.chars().take_while(|c| c.is_whitespace()).count();
    let chars: Vec<char> = trimmed.chars().collect();
    if let Some((left_start, left_end, right_start, right_end)) = trailing_fraction(&chars) {
        let left_text: String = chars[left_start..left_end].iter().collect();
        let right_text: String = chars[right_start..right_end].iter().collect();
        if is_year(&left_text.to_lowercase()) {
            return None;
        }
        let total: i64 = right_text.parse().unwrap_or(i64::MAX);
        let value: i64 = left_text.parse().unwrap_or(i64::MAX);
        if value > total.saturating_mul(2).saturating_add(50) {
            return None;
        }
        return Some(RetroNumber {
            number: left_text.to_lowercase(),
            start: leading + left_start,
            end: leading + left_end,
        });
    }
    let mut end = chars.len();
    while end > 0 && (chars[end - 1].is_ascii_whitespace()) {
        end -= 1;
    }
    if end == 0 {
        return None;
    }
    let mut start = end;
    let mut digits = 0usize;
    let mut seen_letters = false;
    while start > 0 {
        let ch = chars[start - 1];
        if ch.is_ascii_digit() {
            digits += 1;
            if digits > 4 {
                return None;
            }
            start -= 1;
            continue;
        }
        if ch.is_ascii_lowercase() && digits > 0 && !seen_letters {
            seen_letters = true;
            start -= 1;
            continue;
        }
        break;
    }
    if digits == 0 {
        return None;
    }
    let number: String = chars[start..end].iter().collect();
    if is_year(&number.to_lowercase()) {
        return None;
    }
    Some(RetroNumber {
        number,
        start: leading + start,
        end: leading + end,
    })
}

/// The trailing retro collector number, or `None`.
#[must_use]
pub fn retro_number(raw: &str) -> Option<String> {
    retro_number_at(raw).map(|found| found.number)
}

/// True when a read looks like a copyright line rather than a footer.
///
/// `TM & (c) 2021 Wizards of the Coast 408` must look like a copyright line
/// before its trailing number counts, so rules and flavour text that happen to
/// end in a digit are not read as a collector number.
#[must_use]
pub fn looks_like_copyright(raw: &str) -> bool {
    let lower = raw.to_lowercase();
    if lower.contains("wizard") || lower.contains("coast") || lower.contains('\u{00a9}') {
        return true;
    }
    let chars: Vec<char> = lower.chars().collect();
    for (index, ch) in chars.iter().enumerate() {
        if *ch != 't' || index + 1 >= chars.len() {
            continue;
        }
        // `tm\s*&`
        let mut probe = index + 1;
        let mut matched = chars[probe] == 'm';
        if matched {
            probe += 1;
            while probe < chars.len() && chars[probe].is_ascii_whitespace() {
                probe += 1;
            }
            matched = probe < chars.len() && chars[probe] == '&';
        }
        if matched {
            return true;
        }
    }
    year_with_word_boundary(&chars)
}

fn year_with_word_boundary(chars: &[char]) -> bool {
    for start in 0..chars.len() {
        if !matches!(chars[start], '1' | '2') {
            continue;
        }
        if start + 4 > chars.len() {
            continue;
        }
        if !chars[start + 1].is_ascii_digit() {
            continue;
        }
        if !chars[start + 2].is_ascii_digit() || !chars[start + 3].is_ascii_digit() {
            continue;
        }
        let before_ok = start == 0 || !is_alnum(chars[start - 1]);
        let after_ok = start + 4 >= chars.len() || !is_alnum(chars[start + 4]);
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> Catalog {
        let mut dump = String::from("v\t1\n");
        dump += "name\tmorbid opportunist\n";
        dump += "name\tforest\n";
        dump += "set\tm21\n";
        dump += "set\t2x2\n";
        dump += "set\tc19\n";
        dump += "set\tplst\n";
        dump += "printing\t11111111-1111-1111-1111-111111111111\tm21\t080\t20210423\t0\n";
        dump += "printing\t22222222-2222-2222-2222-222222222222\tplst\tc19-19\t20241202\t10\n";
        dump += "title\tmorbid opportunist\t0,1\n";
        Catalog::parse(&dump).expect("fixture catalog")
    }

    #[test]
    fn a_five_digit_run_is_a_collector_not_a_set_code() {
        let catalog = catalog();
        let view = SetCodeView::new(&catalog);
        // '00895093' must not become a code; its last four digits are the number.
        assert!(!view.is_set_code_run("00895093"));
        let numbers = view.numbers("00895093");
        assert!(numbers.contains(&"5093".to_owned()), "{numbers:?}");
    }

    #[test]
    fn a_whole_run_that_is_a_code_is_decided_by_the_full_index() {
        let catalog = catalog();
        let view = SetCodeView::new(&catalog);
        assert!(view.is_set_code_run("c19"));
        assert!(view.is_set_code_run("c19en"));
        assert!(view.is_set_code_run("m21e"));
        // A longer language tail is not a code field.
        assert!(!view.is_set_code_run("c19eng"));
        assert!(!view.is_set_code_run("zzz"));
        // Digits that belong to a known code are not a collector number.
        assert_eq!(view.numbers("c19"), [] as [std::string::String; 0]);
    }

    #[test]
    fn a_standalone_code_field_is_a_code_for_every_title() {
        let catalog = catalog();
        let scoped = SetCodeView::for_title(&catalog, "forest");
        // 'c19' belongs to another title, so it is not scoped to 'forest'...
        assert!(!scoped.scoped_digit_codes().contains(&"c19".to_owned()));
        // ...but the whole-run rule still sees it, which is what keeps a
        // clipped title from proving someone else's printing.
        assert!(scoped.is_set_code_run("c19en"));
    }

    #[test]
    fn a_fraction_contributes_both_of_its_digit_runs() {
        let catalog = catalog();
        let view = SetCodeView::new(&catalog);
        // The two runs of '080/303' are both candidates; which one is the
        // collector is decided by the fraction rule, not by the run scanner.
        assert_eq!(
            view.numbers("080/303"),
            vec!["80".to_owned(), "303".to_owned()]
        );
    }

    #[test]
    fn padded_forms_yield_every_consistent_reading() {
        let catalog = catalog();
        let view = SetCodeView::new(&catalog);
        // 'C 0031' read as look-alike letters still offers the true reading.
        let readings = view.padded_numbers("c oosi");
        assert!(readings.contains(&"31".to_owned()), "{readings:?}");
        assert!(readings.contains(&"51".to_owned()), "{readings:?}");
    }

    #[test]
    fn a_number_in_two_strips_is_weak_evidence() {
        let catalog = catalog();
        let view = SetCodeView::new(&catalog);
        let strong = strong_numbers(&catalog, &view, &["0080".to_owned(), "80".to_owned()]);
        assert_eq!(strong.get("80"), Some(&0));
    }

    #[test]
    fn a_fraction_names_the_number_without_a_set_code() {
        let catalog = catalog();
        let view = SetCodeView::new(&catalog);
        let strong = strong_numbers(&catalog, &view, &["080/303".to_owned()]);
        assert_eq!(strong.get("80"), Some(&303));
    }

    #[test]
    fn a_copyright_year_is_never_a_strong_number() {
        let catalog = catalog();
        let view = SetCodeView::new(&catalog);
        let strong = strong_numbers(&catalog, &view, &["(c) 2021".to_owned(), "2021".to_owned()]);
        assert!(strong.is_empty(), "{strong:?}");
    }

    #[test]
    fn a_retro_footer_reports_its_span_and_rejects_a_year() {
        assert_eq!(
            retro_number("Wizards of the Coast 50/249"),
            Some("50".to_owned())
        );
        let found = retro_number_at("  Wizards of the Coast 50/249").expect("span");
        assert_eq!(&found.number, "50");
        assert_eq!(found.text("  Wizards of the Coast 50/249"), "50");
        assert!(retro_number("TM & (c) 2021 Wizards of the Coast").is_none());
        assert!(retro_number("rules text 7").is_some());
    }

    #[test]
    fn a_copyright_line_is_recognized_before_its_trailing_number_counts() {
        assert!(looks_like_copyright(
            "TM & \u{00a9} 2021 Wizards of the Coast 408"
        ));
        assert!(looks_like_copyright("\u{00a9} 1995"));
        assert!(!looks_like_copyright("0080"));
    }

    #[test]
    fn blank_codes_keeps_positions() {
        let catalog = catalog();
        let view = SetCodeView::for_title(&catalog, "morbid opportunist");
        let blanked = view.blank_codes(&["m21".to_owned()], "m21 080");
        assert_eq!(blanked.len(), "m21 080".len());
        assert!(blanked.ends_with("080"));
        assert!(!blanked.contains("m21"));
    }
}
