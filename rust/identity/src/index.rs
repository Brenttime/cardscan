//! The read-only printings catalog and everything derived from it.
//!
//! The catalog is the control's client index (`snapshot/scan-index.*.json.gz`
//! as built by the repository's index tool): every physical printing, the
//! catalog names that map to a canonical title, the names excluded from
//! matching, and the set codes. One printing is `[scryfall id, set, number,
//! released, variant flags]`.
//!
//! # Why the index is handed in as text
//!
//! This crate never opens a file, a database or a network socket by default.
//! The host reads the catalog and passes its text to [`Catalog::parse`]. The
//! optional `index-io` feature adds [`Catalog::load_file`] for the native
//! replay harness only; the WASM build is compiled without it.
//!
//! # Physical footers
//!
//! A reprint-sheet set (The List, Mystery Booster 2) prints the ORIGINAL
//! card's footer, so a number like `ODY-129` is physically the footer of
//! `ody` #129. [`PhysicalKey`] is therefore the footer a printing actually
//! carries, not the set it was printed in. Two printings of one title with
//! the same physical key are a collision group: footer OCR can never tell
//! them apart, and the proof layer must abstain.

use std::collections::HashMap;
use std::fmt;

use crate::error::{IdentityError, Result};
use crate::text::normalize_collector;

/// One row of the printings catalog.
///
/// `released` and `variant_flags` are carried through from the snapshot
/// unchanged. The proof policy reads neither: a printing identity is the set
/// code plus the collector number, and nothing here is finish information.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogPrinting {
    /// Canonical Scryfall UUID.
    pub scryfall_id: String,
    /// Set code as printed on the card, lowercased as indexed.
    pub set: String,
    /// Collector number exactly as indexed, lowercased as indexed.
    pub number: String,
    /// Release date as `YYYYMMDD`, carried unchanged.
    pub released: i64,
    /// Snapshot variant flags, carried unchanged and unused by proof.
    pub variant_flags: i64,
}

/// The footer a printing physically carries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhysicalKey {
    /// Set whose footer is physically printed, lowercased.
    pub set: String,
    /// Collector number after zero stripping and suffix retention.
    pub number: String,
    /// The number as the resolver always compared it: lowercased, unstripped.
    pub raw: String,
    /// True when this is a reprint-sheet printing of another set's footer.
    pub sheet: bool,
}

impl PhysicalKey {
    /// The collision-group key: the set and the number as it can be printed.
    ///
    /// A collector number can carry a mark the index stores but a card does
    /// not print - `254★` beside `254` in one set. Two printings whose
    /// footers read the same are one group however the index spelled them,
    /// because footer OCR cannot tell them apart and this engine refuses to.
    #[must_use]
    pub fn group_key(&self) -> String {
        let printable: String = self
            .number
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect();
        format!("{}:{}", self.set, printable)
    }
}

/// The footer a printing physically carries.
///
/// A number of the form `<code>-<number>` whose code names a set the index
/// knows is physically that set's footer, whatever set printed the card.
/// Everything else is its own set and number. The comparison is data driven,
/// so a future reprint sheet collides with its original automatically and
/// needs no per-set entry.
///
/// `known_sets` must already include the sheet-only original codes described
/// on [`Catalog`], which is what [`Catalog::physical_keys`] does.
#[must_use]
pub fn physical_key<F>(set: &str, number: &str, known_sets: F) -> PhysicalKey
where
    F: Fn(&str) -> bool,
{
    let lower = number.trim().to_ascii_lowercase();
    if let Some((code, digits)) = split_sheet_number(&lower) {
        let code = code.to_ascii_lowercase();
        if code != set && known_sets(&code) {
            let normalized = normalize_collector(digits);
            return PhysicalKey {
                set: code,
                number: normalized.clone(),
                raw: normalized,
                sheet: true,
            };
        }
    }
    PhysicalKey {
        set: set.to_owned(),
        number: normalize_collector(number),
        raw: lower,
        sheet: false,
    }
}

/// Splits `<code>-<digits>[letter]` with trailing separators allowed.
///
/// Mirrors `^([a-z0-9]{2,6})-0*(\d+[a-z]?)[^a-z0-9]*$` without a regex engine:
/// two to six alphanumeric characters, a dash, optional zero padding, digits
/// with at most one trailing letter, then only separators until the end.
fn split_sheet_number(lower: &str) -> Option<(&str, &str)> {
    let bytes = lower.as_bytes();
    let head_end = bytes
        .iter()
        .position(|b| !b.is_ascii_alphanumeric())
        .unwrap_or(bytes.len());
    if !(2..=6).contains(&head_end) || bytes.get(head_end) != Some(&b'-') {
        return None;
    }
    let mut rest = &lower[head_end + 1..];
    while rest.starts_with('0') {
        let after = &rest[1..];
        // Only padding directly in front of a digit is padding.
        if after.starts_with(|c: char| c.is_ascii_digit()) {
            rest = after;
        } else {
            break;
        }
    }
    let digits_end = rest
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(rest.len());
    if digits_end == 0 {
        return None;
    }
    let (digits, tail) = rest.split_at(digits_end);
    let digits = match tail.chars().next() {
        Some(c) if c.is_ascii_lowercase() => &rest[..=digits_end],
        _ => digits,
    };
    if !tail.chars().all(|c| !c.is_ascii_alphanumeric()) {
        return None;
    }
    Some((&lower[..head_end], digits))
}

/// A name folded by the glyph-confusion retry, or `None` when ambiguous.
#[derive(Debug, Clone)]
pub struct FoldedKey {
    /// Canonical title the folded form belongs to.
    pub title: String,
    /// Every printed name that folds to this key.
    pub names: Vec<String>,
}

/// The parsed, read-only catalog.
#[derive(Debug, Clone)]
pub struct Catalog {
    names: Vec<String>,
    canonical_of_index: Vec<Option<String>>,
    canonical: HashMap<String, String>,
    name_index: HashMap<String, usize>,
    excluded: Vec<String>,
    excluded_set: std::collections::HashSet<String>,
    sets: Vec<String>,
    set_lookup: std::collections::HashSet<String>,
    set_rank: HashMap<String, usize>,
    set_lengths: Vec<usize>,
    printings: Vec<CatalogPrinting>,
    physical: Vec<PhysicalKey>,
    by_title: HashMap<String, Vec<u32>>,
    unique_alias: HashMap<String, Vec<(String, u32)>>,
    set_max: HashMap<String, i64>,
    prefix_of_longer: std::collections::HashSet<String>,
    names_of: HashMap<String, Vec<String>>,
    folded: HashMap<String, Option<FoldedKey>>,
    digit_codes: Vec<String>,
}

impl Catalog {
    /// Every catalog name, canonical and printed alias, in index order.
    #[must_use]
    pub fn names(&self) -> &[String] {
        &self.names
    }

    /// Canonical title of the name at `index`.
    ///
    /// # Panics
    ///
    /// Never for an index obtained from [`Catalog::name_index`].
    #[must_use]
    pub fn canonical_name(&self, index: usize) -> &str {
        match self.canonical_of_index.get(index).and_then(Option::as_ref) {
            Some(title) => title,
            None => self.names.get(index).map_or("", String::as_str),
        }
    }

    /// Canonical title of a printed name; the name itself when it is not an
    /// alias of a longer title.
    #[must_use]
    pub fn canonical_name_of<'a>(&'a self, name: &'a str) -> &'a str {
        match self.canonical.get(name) {
            Some(value) => value.as_str(),
            None => name,
        }
    }

    /// Index of every catalog name, later duplicates winning as in the control.
    #[must_use]
    pub fn name_index(&self) -> &HashMap<String, usize> {
        &self.name_index
    }

    /// Names the control refuses to match a read against.
    #[must_use]
    pub fn excluded(&self) -> &[String] {
        &self.excluded
    }

    /// True when `name` is excluded from matching.
    #[must_use]
    pub fn is_excluded(&self, name: &str) -> bool {
        self.excluded_set.contains(name)
    }

    /// Every set code the catalog prints under.
    #[must_use]
    pub fn sets(&self) -> &[String] {
        &self.sets
    }

    /// True for a code the footer reader may accept, including the original
    /// codes named by reprint-sheet numbers.
    #[must_use]
    pub fn knows_set(&self, code: &str) -> bool {
        self.set_lookup.contains(code)
    }

    /// Rank of a set code in the footer reader's preference order.
    ///
    /// Lower ranks win when one read spells several codes. Sheet-only codes
    /// rank after every real set, because a footer naming one can only be the
    /// List printing.
    #[must_use]
    pub fn set_rank(&self, code: &str) -> Option<usize> {
        self.set_rank.get(code).copied()
    }

    /// Distinct set-code lengths, longest first.
    #[must_use]
    pub fn set_lengths(&self) -> &[usize] {
        &self.set_lengths
    }

    /// Every printing, in index order.
    #[must_use]
    pub fn printings(&self) -> &[CatalogPrinting] {
        &self.printings
    }

    /// The physical footer of every printing, same order.
    #[must_use]
    pub fn physical_keys(&self) -> &[PhysicalKey] {
        &self.physical
    }

    /// The physical footer of printing `index`.
    ///
    /// `None` when `index` is not a printing of this catalog.
    #[must_use]
    pub fn physical_key_of(&self, index: usize) -> Option<&PhysicalKey> {
        self.physical.get(index)
    }

    /// The printing at `index`, or `None` when it is not in this catalog.
    #[must_use]
    pub fn printing(&self, index: usize) -> Option<&CatalogPrinting> {
        self.printings.get(index)
    }

    /// Printing indices carrying the normalized title `title`, pool order.
    #[must_use]
    pub fn by_title(&self, title: &str) -> &[u32] {
        static EMPTY: &[u32] = &[];
        self.by_title.get(title).map_or(EMPTY, Vec::as_slice)
    }

    /// Printed aliases that name the canonical title `canonical`.
    #[must_use]
    pub fn aliases_of(&self, canonical: &str) -> &[(String, u32)] {
        static EMPTY: &[(String, u32)] = &[];
        self.unique_alias
            .get(canonical)
            .map_or(EMPTY, Vec::as_slice)
    }

    /// Highest plain collector number printed in `set`, for the `N/T` check.
    #[must_use]
    pub fn set_max(&self, set: &str) -> i64 {
        self.set_max.get(set).copied().unwrap_or(0)
    }

    /// True when `title` is the start of a longer title.
    ///
    /// A clipped or half-covered title reads as the shorter card ('mind' for
    /// 'mind roots', 'flicker' for 'flickering hound'), so such a title never
    /// proves a printing on its own.
    #[must_use]
    pub fn is_prefix_of_longer(&self, title: &str) -> bool {
        self.prefix_of_longer.contains(title)
    }

    /// Every printed name that maps to the canonical title `title`.
    #[must_use]
    pub fn names_of_title(&self, title: &str) -> &[String] {
        static EMPTY: Vec<String> = Vec::new();
        self.names_of.get(title).map_or(&EMPTY, Vec::as_slice)
    }

    /// Digit-bearing set codes the footer reader must treat as codes, not
    /// numbers.
    #[must_use]
    pub fn digit_set_codes(&self) -> &[String] {
        &self.digit_codes
    }

    /// Every title that has at least one printing, sorted.
    #[must_use]
    pub fn titles(&self) -> Vec<&str> {
        let mut titles: Vec<&str> = self.by_title.keys().map(String::as_str).collect();
        titles.sort_unstable();
        titles
    }

    /// Digit-bearing codes scoped to one title, for proof-only filtering.
    ///
    /// A standalone code field is a code for every title, but a code found
    /// inside another token only counts when the title is actually printed
    /// under it (or under the physical set, or the original code of a reprint
    /// number). Over-marking only withholds an answer; it never creates one.
    #[must_use]
    pub fn scoped_digit_codes(&self, title: &str) -> Vec<String> {
        let mut own: std::collections::HashSet<String> = std::collections::HashSet::new();
        for index in self.by_title(title) {
            let printing = &self.printings[*index as usize];
            own.insert(printing.set.to_ascii_lowercase());
            if let Some(key) = self.physical.get(*index as usize) {
                own.insert(key.set.to_ascii_lowercase());
            }
            if let Some((code, _)) = split_sheet_number(&printing.number.to_ascii_lowercase()) {
                own.insert(code.to_ascii_lowercase());
            }
        }
        self.digit_codes
            .iter()
            .filter(|code| own.contains(*code))
            .cloned()
            .collect()
    }

    /// The folded key for the glyph-confusion retry, if it names one title.
    pub(crate) fn folded_key(&self, folded: &str) -> Option<&FoldedKey> {
        self.folded.get(folded).and_then(|hit| hit.as_ref())
    }

    /// Parses the line-oriented catalog dump the host writes.
    ///
    /// # Format
    ///
    /// One record per line, tab separated, first line `v<TAB>1`. Field values
    /// escape backslash, tab and newline as `\\`, `\t` and `\n`.
    ///
    /// | Record | Fields |
    /// | --- | --- |
    /// | `name` | name |
    /// | `canon` | name index, canonical title |
    /// | `excluded` | name |
    /// | `set` | set code |
    /// | `printing` | scryfall id, set, number, released, variant flags |
    /// | `title` | normalized title, comma separated printing indices |
    /// | `alias` | canonical title, printed alias, printing index |
    ///
    /// # Errors
    ///
    /// [`IdentityError::InvalidInput`] for an unknown or missing format
    /// version, a record with the wrong number of fields, an unprintable
    /// index, a title naming an out-of-range printing, or a catalog with no
    /// printings at all.
    // One function because the dump is one record format: the reader cannot
    // accept a line before it has seen the version, the name table or the set
    // table, and splitting it would repeat that bookkeeping per pass.
    #[allow(clippy::too_many_lines)]
    pub fn parse(dump: &str) -> Result<Catalog> {
        let mut names: Vec<String> = Vec::new();
        let mut canonical_of_index: Vec<Option<String>> = Vec::new();
        let mut excluded: Vec<String> = Vec::new();
        let mut sets: Vec<String> = Vec::new();
        let mut printings: Vec<CatalogPrinting> = Vec::new();
        let mut by_title: HashMap<String, Vec<u32>> = HashMap::new();
        let mut unique_alias: HashMap<String, Vec<(String, u32)>> = HashMap::new();

        let mut lines = dump.lines();
        let header = lines
            .next()
            .ok_or_else(|| IdentityError::InvalidInput("empty catalog dump".to_owned()))?;
        let header: Vec<&str> = header.split('\t').collect();
        if header.len() != 2 || header[0] != "v" {
            return Err(IdentityError::InvalidInput(
                "catalog dump must start with a version record".to_owned(),
            ));
        }
        let version: u32 = header[1].parse().map_err(|_| {
            IdentityError::InvalidInput("catalog version is not a number".to_owned())
        })?;
        if version != crate::CATALOG_FORMAT {
            return Err(IdentityError::InvalidInput(format!(
                "catalog dump is format {version}, this build reads format {}",
                crate::CATALOG_FORMAT
            )));
        }

        for (number, line) in lines.enumerate() {
            if line.is_empty() {
                continue;
            }
            let fields: Vec<&str> = line.split('\t').collect();
            let at =
                || IdentityError::InvalidInput(format!("catalog record {number} is malformed"));
            match fields[0] {
                "name" => {
                    if fields.len() != 2 {
                        return Err(at());
                    }
                    names.push(unescape(fields[1]));
                }
                "canon" => {
                    if fields.len() != 3 {
                        return Err(at());
                    }
                    let index: usize = fields[1].parse().map_err(|_| {
                        IdentityError::InvalidInput("canon index is not a number".to_owned())
                    })?;
                    let title = unescape(fields[2]);
                    while canonical_of_index.len() <= index {
                        canonical_of_index.push(None);
                    }
                    canonical_of_index[index] = Some(title);
                }
                "excluded" => {
                    if fields.len() != 2 {
                        return Err(at());
                    }
                    excluded.push(unescape(fields[1]));
                }
                "set" => {
                    if fields.len() != 2 {
                        return Err(at());
                    }
                    sets.push(unescape(fields[1]));
                }
                "printing" => {
                    if fields.len() != 6 {
                        return Err(at());
                    }
                    let parse = |value: &str| -> Result<i64> {
                        value.parse().map_err(|_| {
                            IdentityError::InvalidInput(
                                "printing number is not an integer".to_owned(),
                            )
                        })
                    };
                    printings.push(CatalogPrinting {
                        scryfall_id: unescape(fields[1]),
                        set: unescape(fields[2]),
                        number: unescape(fields[3]),
                        released: parse(fields[4])?,
                        variant_flags: parse(fields[5])?,
                    });
                }
                "title" => {
                    if fields.len() != 3 {
                        return Err(at());
                    }
                    let title = unescape(fields[1]);
                    let indices = fields[2]
                        .split(',')
                        .filter(|value| !value.is_empty())
                        .map(|value| {
                            value.parse::<u32>().map_err(|_| {
                                IdentityError::InvalidInput(
                                    "title printing index is not a number".to_owned(),
                                )
                            })
                        })
                        .collect::<Result<Vec<u32>>>()?;
                    for index in &indices {
                        if *index as usize >= printings.len() {
                            return Err(IdentityError::InvalidInput(format!(
                                "title '{title}' names printing {index} past the end of the catalog"
                            )));
                        }
                    }
                    by_title.insert(title, indices);
                }
                "alias" => {
                    if fields.len() != 4 {
                        return Err(at());
                    }
                    let index: u32 = fields[3].parse().map_err(|_| {
                        IdentityError::InvalidInput(
                            "alias printing index is not a number".to_owned(),
                        )
                    })?;
                    unique_alias
                        .entry(unescape(fields[1]))
                        .or_default()
                        .push((unescape(fields[2]), index));
                }
                other => {
                    return Err(IdentityError::InvalidInput(format!(
                        "unknown catalog record '{other}' at line {number}"
                    )));
                }
            }
        }
        if printings.is_empty() {
            return Err(IdentityError::InvalidInput(
                "catalog dump holds no printings".to_owned(),
            ));
        }

        let name_index: HashMap<String, usize> = names
            .iter()
            .enumerate()
            .map(|(index, name)| (name.clone(), index))
            .collect();
        let mut name_canonical: HashMap<String, String> = HashMap::new();
        for (index, name) in names.iter().enumerate() {
            let canonical = canonical_of_index
                .get(index)
                .and_then(Option::as_ref)
                .cloned()
                .unwrap_or_else(|| name.clone());
            name_canonical.insert(name.clone(), canonical);
        }
        let mut names_of: HashMap<String, Vec<String>> = HashMap::new();
        for (index, name) in names.iter().enumerate() {
            let title = canonical_of_index
                .get(index)
                .and_then(Option::as_ref)
                .cloned()
                .unwrap_or_else(|| name.clone());
            names_of.entry(title).or_default().push(name.clone());
        }

        let mut set_lookup: std::collections::HashSet<String> = sets.iter().cloned().collect();
        let mut sheet_only: Vec<String> = Vec::new();
        for printing in &printings {
            if printing.set != "plst" {
                continue;
            }
            let lower = printing.number.to_ascii_lowercase();
            let Some((code, digits)) = split_sheet_number(&lower) else {
                continue;
            };
            if !digits.starts_with(|c: char| c.is_ascii_digit()) {
                continue;
            }
            let code = code.to_ascii_lowercase();
            if !set_lookup.contains(&code) && !sheet_only.contains(&code) {
                sheet_only.push(code);
            }
        }
        sheet_only.sort();
        let ranked: Vec<String> = sets
            .iter()
            .cloned()
            .chain(sheet_only.iter().cloned())
            .collect();
        for code in &sheet_only {
            set_lookup.insert(code.clone());
        }
        let set_rank: HashMap<String, usize> = ranked
            .iter()
            .enumerate()
            .map(|(rank, code)| (code.clone(), rank))
            .collect();
        let mut set_lengths: Vec<usize> = ranked.iter().map(|code| code.chars().count()).collect();
        set_lengths.sort_unstable_by(|a, b| b.cmp(a));
        set_lengths.dedup();

        let physical: Vec<PhysicalKey> = printings
            .iter()
            .map(|printing| {
                physical_key(&printing.set, &printing.number, |code: &str| {
                    set_lookup.contains(code)
                })
            })
            .collect();

        let mut set_max: HashMap<String, i64> = HashMap::new();
        for printing in &printings {
            if printing.number.chars().all(|c| c.is_ascii_digit()) && !printing.number.is_empty() {
                let value = printing.number.parse::<i64>().unwrap_or(0);
                let entry = set_max.entry(printing.set.clone()).or_insert(0);
                *entry = (*entry).max(value);
            }
        }
        for (index, printing) in printings.iter().enumerate() {
            let key = &physical[index];
            if key.set != printing.set
                && key.number.chars().all(|c| c.is_ascii_digit())
                && !key.number.is_empty()
            {
                let value = key.number.parse::<i64>().unwrap_or(0);
                let entry = set_max.entry(key.set.clone()).or_insert(0);
                *entry = (*entry).max(value);
            }
        }

        // A title is the start of a longer title exactly when the next distinct
        // name in sorted order still starts with it: every name that shares a
        // prefix and sorts later is necessarily longer.
        let mut sorted: Vec<&String> = names.iter().collect();
        sorted.sort();
        let mut prefix_of_longer: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        for (index, name) in sorted.iter().enumerate() {
            let mut next = index + 1;
            while next < sorted.len() && *sorted[next] == **name {
                next += 1;
            }
            if next < sorted.len() && sorted[next].starts_with(name.as_str()) {
                prefix_of_longer.insert((*name).clone());
            }
        }

        let excluded_set: std::collections::HashSet<String> = excluded.iter().cloned().collect();
        let mut folded: HashMap<String, Option<FoldedKey>> = HashMap::new();
        for name in &names {
            let key = crate::text::fold_confusions(name);
            let title = if excluded_set.contains(name) {
                None
            } else {
                Some(
                    name_canonical
                        .get(name)
                        .cloned()
                        .unwrap_or_else(|| name.clone()),
                )
            };
            match folded.entry(key) {
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert(title.map(|title| FoldedKey {
                        title,
                        names: vec![name.clone()],
                    }));
                }
                std::collections::hash_map::Entry::Occupied(mut slot) => {
                    // Two names of the same canonical title share one folded
                    // key; anything else - a second title, or an excluded
                    // name - makes the key ambiguous and it names nothing.
                    let same_title = match slot.get() {
                        Some(existing) => Some(&existing.title) == title.as_ref(),
                        None => false,
                    };
                    if same_title {
                        if let Some(existing) = slot.get_mut() {
                            existing.names.push(name.clone());
                        }
                    } else {
                        slot.insert(None);
                    }
                }
            }
        }
        for name in &excluded {
            folded.insert(crate::text::fold_confusions(name), None);
        }

        let digit_codes: Vec<String> = {
            let mut codes: Vec<String> = set_lookup
                .iter()
                .filter(|code| {
                    code.chars().any(|c| c.is_ascii_digit())
                        && code.chars().any(|c| c.is_ascii_lowercase())
                })
                .cloned()
                .collect();
            codes.sort();
            codes
        };

        Ok(Catalog {
            names,
            canonical_of_index,
            canonical: name_canonical,
            name_index,
            excluded,
            excluded_set,
            sets,
            set_lookup,
            set_rank,
            set_lengths,
            printings,
            physical,
            by_title,
            unique_alias,
            set_max,
            prefix_of_longer,
            names_of,
            folded,
            digit_codes,
        })
    }

    /// Reads and parses a catalog dump from disk.
    ///
    /// Available only with the `index-io` feature, which the WASM target is
    /// built without.
    ///
    /// # Errors
    ///
    /// [`IdentityError::InvalidInput`] when the file cannot be read as UTF-8,
    /// plus every error [`Catalog::parse`] can return.
    #[cfg(feature = "index-io")]
    pub fn load_file(path: &std::path::Path) -> Result<Catalog> {
        let text = std::fs::read_to_string(path).map_err(|error| {
            IdentityError::InvalidInput(format!("cannot read {}: {error}", path.display()))
        })?;
        Catalog::parse(&text)
    }
}

impl fmt::Display for PhysicalKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}#{}", self.set, self.raw)
    }
}

/// Unescapes one dump field.
fn unescape(field: &str) -> String {
    if !field.contains('\\') {
        return field.to_owned();
    }
    let mut out = String::with_capacity(field.len());
    let mut chars = field.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('t') => out.push('\t'),
            Some('n') => out.push('\n'),
            // An escaped backslash, and a backslash left at the end of the
            // field, both stand for one backslash.
            Some('\\') | None => out.push('\\'),
            // Anything else was not an escape: the backslash is kept, so the
            // reader sees what was written rather than losing a character.
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dump() -> String {
        let mut out = String::from("v\t1\n");
        out += "name\tforest\n";
        out += "name\tlightning bolt\n";
        out += "name\tlightning bolts\n";
        out += "name\tplst alias\n";
        out += "canon\t3\tlightning bolt\n";
        out += "excluded\t1999 world championships ad\n";
        out += "set\tle\n";
        out += "set\t2x2\n";
        out += "set\tplst\n";
        out += "printing\t11111111-1111-1111-1111-111111111111\tle\t1\t19990101\t0\n";
        out += "printing\t22222222-2222-2222-2222-222222222222\t2x2\t025\t20230204\t0\n";
        out += "printing\t33333333-3333-3333-3333-333333333333\tplst\t2x2-25\t20241202\t10\n";
        out += "title\tforest\t0\n";
        out += "title\tlightning bolt\t1\n";
        out += "alias\tlightning bolt\tplst alias\t1\n";
        out
    }

    #[test]
    fn parses_a_dump_and_derives_physical_keys() {
        let catalog = Catalog::parse(&dump()).expect("fixture catalog");
        assert_eq!(catalog.printings().len(), 3);
        assert_eq!(
            catalog.physical_key_of(0).map(|k| k.set.as_str()),
            Some("le")
        );
        assert_eq!(
            catalog.physical_key_of(1).map(|k| k.number.as_str()),
            Some("25")
        );
        // The List printing physically carries 2x2's footer.
        assert!(catalog.physical_key_of(2).is_some_and(|k| k.sheet));
        assert_eq!(
            catalog.physical_key_of(2).map(|k| k.set.as_str()),
            Some("2x2")
        );
        assert_eq!(
            catalog.physical_key_of(2).map(|k| k.number.as_str()),
            Some("25")
        );
        assert_eq!(
            catalog.physical_key_of(2).map(|k| k.raw.as_str()),
            Some("25")
        );
    }

    #[test]
    fn sheet_only_codes_join_the_footer_lookup_after_real_sets() {
        let catalog = Catalog::parse(&dump()).expect("fixture catalog");
        assert!(catalog.knows_set("2x2"));
        assert!(catalog.set_rank("2x2") < catalog.set_rank("plst"));
        assert_eq!(catalog.by_title("lightning bolt").len(), 1);
        assert_eq!(catalog.by_title("forest").len(), 1);
    }

    #[test]
    fn a_title_that_starts_a_longer_title_never_proves_alone() {
        let catalog = Catalog::parse(&dump()).expect("fixture catalog");
        assert!(catalog.is_prefix_of_longer("lightning bolt"));
        assert!(!catalog.is_prefix_of_longer("lightning bolts"));
        assert!(!catalog.is_prefix_of_longer("forest"));
    }

    #[test]
    fn canonical_titles_come_from_the_canon_records() {
        let catalog = Catalog::parse(&dump()).expect("fixture catalog");
        assert_eq!(catalog.canonical_name(3), "lightning bolt");
        assert_eq!(catalog.canonical_name(0), "forest");
        assert_eq!(
            catalog.names_of_title("lightning bolt"),
            &vec!["lightning bolt".to_owned(), "plst alias".to_owned()][..]
        );
    }

    #[test]
    fn rejects_a_wrong_format_and_a_dangling_printing() {
        let mut wrong = dump().replace("v\t1", "v\t2");
        wrong.push_str("name\tonly\n");
        assert_eq!(
            Catalog::parse(&wrong).expect_err("version").code(),
            "invalid_input"
        );
        let dangling = format!("{}title\tforest\t99\n", dump());
        assert_eq!(
            Catalog::parse(&dangling).expect_err("dangling").code(),
            "invalid_input"
        );
        assert_eq!(
            Catalog::parse("").expect_err("empty").code(),
            "invalid_input"
        );
        assert_eq!(
            Catalog::parse("v\t1\nnope\t1\n")
                .expect_err("unknown record")
                .code(),
            "invalid_input"
        );
    }

    #[test]
    fn escapes_survive_a_round_trip() {
        // A tab and a backslash inside a name are escaped, so the dump stays
        // unambiguous and a read can never inject a field separator.
        let dump_with_escapes = "v\t1\nname\ta\\tb\nname\tc\\\\nd\nprinting\t11111111-1111-1111-1111-111111111111\tle\t1\t19990101\t0\ntitle\ta\\tb\t0\n";
        let catalog = Catalog::parse(dump_with_escapes).expect("escapes");
        assert_eq!(
            catalog.names(),
            &["a\tb".to_owned(), "c\\nd".to_owned()][..]
        );
        assert_eq!(catalog.by_title("a\tb").len(), 1);
    }

    #[test]
    fn splits_sheet_numbers_only_where_the_pattern_holds() {
        let known = |code: &str| matches!(code, "ody" | "2x2" | "c17");
        assert_eq!(physical_key("plst", "ODY-129", known).set, "ody");
        assert!(physical_key("plst", "ody-129", known).sheet);
        assert_eq!(physical_key("le", "1", known).set, "le");
        assert_eq!(physical_key("plst", "C17-53", known).number, "53");
        assert_eq!(physical_key("le", "12a", known).number, "12a");
        // A code the index does not know is not another set's footer.
        assert_eq!(physical_key("plst", "zzz-1", known).set, "plst");
    }
}
