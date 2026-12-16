//! CTC label decoding of recognition logits.
//!
//! The recognizer is PP-OCR's CRNN with a CTC head: one probability row per
//! time step over a charset whose class 0 is the CTC blank and whose LAST
//! class is the space. Decoding is argmax per step, then collapse of repeated
//! classes and blanks. This is a line-for-line port of the in-browser
//! control's `ctcDecode` (`shared/clientScan/text.mjs`), including its tie
//! behaviour: the FIRST class attaining the maximum wins, because the
//! comparison is strict.
//!
//! Decoding is pure. It never re-runs the model and never caches a result:
//! the same logits always decode to the same text, so two frames of a still
//! card are two observations of stability, not one remembered answer.

use crate::error::{IdentityError, Result};

/// One decoded line and its mean per-step peak probability.
///
/// `confidence` is the arithmetic mean of the maximum probability of every
/// step that survived the collapse, or `0.0` when nothing survived. It is a
/// decoder statistic, not a calibrated probability of the text being right,
/// and it must never be used as proof on its own.
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedLine {
    /// Decoded characters, blanks and repeated classes already removed.
    pub text: String,
    /// Mean peak probability over the kept steps, in `0.0..=1.0`.
    pub confidence: f32,
    /// Number of time steps the model emitted.
    pub steps: usize,
    /// Number of steps that contributed a character.
    pub kept_steps: usize,
}

/// Builds the charset exactly the way the recognizer's dictionary is loaded:
/// an empty blank first, then one entry per dictionary line in order, then a
/// single trailing space.
///
/// A dictionary that does not end in a newline is treated as already complete;
/// one that does ends with a trailing empty line which is dropped before the
/// blank and the space are added. Entries keep their original bytes, so a
/// multi-byte script survives round-tripping through [`ctc_decode`].
///
/// # Errors
///
/// [`IdentityError::InvalidInput`] when the dictionary yields no character at
/// all (only the blank), which would make every decode empty.
pub fn build_charset(dictionary: &str) -> Result<Vec<String>> {
    let mut lines: Vec<&str> = dictionary.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    if lines.is_empty() {
        return Err(IdentityError::InvalidInput(
            "recognition dictionary is empty".to_owned(),
        ));
    }
    let mut charset = Vec::with_capacity(lines.len() + 2);
    charset.push(String::new());
    charset.extend(lines.iter().map(|line| (*line).to_owned()));
    charset.push(' '.to_string());
    Ok(charset)
}

/// Decodes one row of a recognition batch.
///
/// # Arguments
///
/// * `logits` — row-major `[batch][steps][classes]` float probabilities.
/// * `steps`, `classes` — the model output's last two dimensions.
/// * `charset` — as built by [`build_charset`]; must have `classes` entries.
/// * `batch_index` — which row of `logits` to decode.
///
/// # Errors
///
/// [`IdentityError::InvalidInput`] when `logits` is shorter than the addressed
/// batch row needs, when `steps` or `classes` is zero, or when `charset` does
/// not have exactly `classes` entries. A batch index past the end is the same
/// class of mistake as a short buffer and is rejected the same way.
pub fn ctc_decode(
    logits: &[f32],
    steps: usize,
    classes: usize,
    charset: &[String],
    batch_index: usize,
) -> Result<DecodedLine> {
    if steps == 0 || classes == 0 {
        return Err(IdentityError::InvalidInput(
            "recognition output must have non-zero steps and classes".to_owned(),
        ));
    }
    if charset.len() != classes {
        return Err(IdentityError::InvalidInput(format!(
            "charset has {} entries but the model emits {classes} classes",
            charset.len()
        )));
    }
    let row_start = batch_index
        .checked_mul(steps)
        .and_then(|s| s.checked_mul(classes))
        .ok_or_else(|| IdentityError::InvalidInput("batch index overflows".to_owned()))?;
    let needed = row_start
        .checked_add(steps * classes)
        .ok_or_else(|| IdentityError::InvalidInput("batch row overflows".to_owned()))?;
    if logits.len() < needed {
        return Err(IdentityError::InvalidInput(format!(
            "recognition output holds {} floats, batch row {batch_index} needs {needed}",
            logits.len()
        )));
    }

    let mut text = String::new();
    let mut probability_sum = 0.0f64;
    let mut kept_steps = 0usize;
    let mut previous = usize::MAX;
    for step in 0..steps {
        let row = &logits[row_start + step * classes..row_start + (step + 1) * classes];
        let mut best = 0usize;
        let mut best_value = row[0];
        for (class, value) in row.iter().enumerate().skip(1) {
            // Strictly greater: the first maximum wins, matching the control.
            if *value > best_value {
                best_value = *value;
                best = class;
            }
        }
        if best != previous && best != 0 {
            text.push_str(&charset[best]);
            probability_sum += f64::from(best_value);
            kept_steps += 1;
        }
        previous = best;
    }
    Ok(DecodedLine {
        text,
        confidence: if kept_steps == 0 {
            0.0
        } else {
            (probability_sum / kept_steps as f64) as f32
        },
        steps,
        kept_steps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn charset() -> Vec<String> {
        build_charset("a\nb\nc\n").expect("fixture dictionary")
    }

    /// Row of probabilities per step: [blank, a, b, c, space].
    fn logits(rows: &[[f32; 5]]) -> Vec<f32> {
        rows.iter().flatten().copied().collect()
    }

    #[test]
    fn charset_puts_blank_first_and_space_last() {
        let set = charset();
        assert_eq!(
            set,
            vec![
                String::new(),
                "a".into(),
                "b".into(),
                "c".into(),
                " ".into()
            ]
        );
    }

    #[test]
    fn dictionary_without_trailing_newline_is_complete() {
        let set = build_charset("a\nb").expect("dictionary");
        assert_eq!(set.len(), 4);
        assert_eq!(set[3], " ");
    }

    #[test]
    fn collapses_repeats_and_blanks_and_averages_peak_probability() {
        // a a _ a b -> "aab"? No: repeat suppression is per adjacent class, so
        // "a a" collapses to one 'a', then a blank, then 'a', then 'b'.
        let set = charset();
        let data = logits(&[
            [0.0, 0.9, 0.05, 0.02, 0.03],  // a
            [0.0, 0.8, 0.1, 0.05, 0.05],   // a (suppressed)
            [0.9, 0.05, 0.02, 0.02, 0.01], // blank (separator)
            [0.1, 0.7, 0.1, 0.05, 0.05],   // a
            [0.2, 0.1, 0.6, 0.05, 0.05],   // b
        ]);
        let read = ctc_decode(&data, 5, 5, &set, 0).expect("decode");
        assert_eq!(read.text, "aab");
        assert_eq!(read.kept_steps, 3);
        assert!((read.confidence - (0.9 + 0.7 + 0.6) / 3.0).abs() < 1e-6);
    }

    #[test]
    fn first_maximum_wins_a_tie() {
        let set = charset();
        // 'a' and 'b' tie at 0.5; the lower class index must be chosen.
        let data = logits(&[[0.0, 0.5, 0.5, 0.0, 0.0]]);
        let read = ctc_decode(&data, 1, 5, &set, 0).expect("decode");
        assert_eq!(read.text, "a");
    }

    #[test]
    fn an_all_blank_row_decodes_to_empty_with_zero_confidence() {
        let set = charset();
        let data = logits(&[[0.99, 0.01, 0.0, 0.0, 0.0], [0.98, 0.0, 0.01, 0.0, 0.01]]);
        let read = ctc_decode(&data, 2, 5, &set, 0).expect("decode");
        assert_eq!(read.text, "");
        assert_eq!(read.confidence, 0.0);
        assert_eq!(read.kept_steps, 0);
    }

    #[test]
    fn decodes_a_later_batch_row() {
        let set = charset();
        let row0 = logits(&[[0.0, 0.9, 0.05, 0.02, 0.03]]);
        let row1 = logits(&[[0.2, 0.05, 0.05, 0.05, 0.65]]);
        let data = [row0, row1].concat();
        let read = ctc_decode(&data, 1, 5, &set, 1).expect("decode");
        assert_eq!(read.text, " ");
    }

    #[test]
    fn rejects_a_truncated_buffer() {
        let set = charset();
        let data = logits(&[[0.0, 0.9, 0.05, 0.02, 0.03]]);
        let error = ctc_decode(&data, 1, 5, &set, 1).expect_err("past the end");
        assert_eq!(error.code(), "invalid_input");
    }

    #[test]
    fn rejects_a_charset_that_does_not_match_the_model() {
        let data = logits(&[[0.0, 0.9, 0.05, 0.02, 0.03]]);
        let short = vec![String::new(), "a".to_owned()];
        let error = ctc_decode(&data, 1, 5, &short, 0).expect_err("mismatched charset");
        assert_eq!(error.code(), "invalid_input");
    }

    #[test]
    fn rejects_zero_sized_output() {
        let set = charset();
        assert!(ctc_decode(&[], 0, 5, &set, 0).is_err());
        assert!(ctc_decode(&[], 1, 0, &[], 0).is_err());
    }
}
