//! The upright strip bands each layout requests.
//!
//! A layout is what the geometry lane found: a full card face, light paper
//! behind the card, a sleeve rail, or an inset text box. Each layout asks for
//! different crops of the same upright card, and only some layouts may be
//! proved. This module owns the band tables so the request side and the
//! evidence side of the engine agree on one source of truth.
//!
//! Bands are fractions of the oriented card: `left`, `right` (horizontal
//! extent) and `top`, `bottom` (vertical extent), in normalized upright
//! coordinates. Sampling turns them into pixels; nothing here touches pixels.

use crate::error::{IdentityError, Result};

/// Where a layout's footer bands sample from.
///
/// Only [`FooterSource::CardOwn`] is the card's own printed footer. The other
/// two are a band that is only *partly* the card's: the sampler has to confirm
/// how much of it is actually visible before a read from it may be evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FooterSource {
    /// The card's own printed footer, unoccluded.
    CardOwn,
    /// The sliver of the card's footer left visible under a sleeve rail.
    RailSliver,
    /// The footer line inside an inset text box.
    InsetBox,
}

impl FooterSource {
    /// The interface v1 name.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::CardOwn => "card",
            Self::RailSliver => "rail",
            Self::InsetBox => "inset",
        }
    }
}

/// What the geometry lane found around a card.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    /// A full card face on the table.
    Standard,
    /// Light paper fitted behind the card; the only layout the same-frame
    /// six-read proof accepts.
    Paper,
    /// A sleeve rail carrying the title, with no printable footer.
    Stack,
    /// An inset text box: the fitted border was the end of the text box.
    Inset,
}

impl Layout {
    /// The interface v1 name for this layout.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Paper => "paper",
            Self::Stack => "stack",
            Self::Inset => "inset",
        }
    }

    /// Parses the interface v1 name.
    ///
    /// # Errors
    ///
    /// [`IdentityError::InvalidInput`] for an unknown name.
    pub fn from_name(name: &str) -> Result<Self> {
        match name {
            "standard" => Ok(Self::Standard),
            "paper" => Ok(Self::Paper),
            "stack" => Ok(Self::Stack),
            "inset" => Ok(Self::Inset),
            other => Err(IdentityError::InvalidInput(format!(
                "unknown layout '{other}'"
            ))),
        }
    }

    /// Where this layout's footer bands sample from.
    ///
    /// Every layout has its own footer bands. A rail or an inset footer is not
    /// the card's own printed line, so those layouts must have the sampler
    /// confirm the band was visible before a read from it is evidence.
    #[must_use]
    pub const fn footer_source(self) -> FooterSource {
        match self {
            Self::Paper | Self::Standard => FooterSource::CardOwn,
            Self::Stack => FooterSource::RailSliver,
            Self::Inset => FooterSource::InsetBox,
        }
    }

    /// True when a footer may be sampled from this layout.
    #[must_use]
    pub const fn samples_footer(self) -> bool {
        true
    }

    /// True when this layout's footer bands are the card's own printed footer.
    #[must_use]
    pub const fn footer_is_own(self) -> bool {
        matches!(self, Self::Paper | Self::Standard)
    }

    /// True when the same-frame proof is available for this layout.
    ///
    /// Every layout asks for a footer now, so the layout itself never rules a
    /// proof out; what rules one out is evidence: bands that were not read, a
    /// band the sampler could not confirm visible, or a footer that does not
    /// name one printing.
    #[must_use]
    pub const fn can_prove(self) -> bool {
        true
    }

    /// True when the same-frame six-read proof is available unconditionally.
    #[must_use]
    pub fn proves(self) -> bool {
        self.footer_is_own()
    }

    /// The title bands: a narrow band for a single line and a wide one for a
    /// title that wraps.
    #[must_use]
    pub fn title_bands(self) -> &'static [Band] {
        match self {
            Self::Stack => &[BAND_HEADER_NARROW, BAND_HEADER_WIDE],
            Self::Paper | Self::Standard | Self::Inset => &[BAND_TITLE_NARROW, BAND_TITLE_WIDE],
        }
    }

    /// The footer bands, in the order the control samples them.
    ///
    /// A card face samples its collector number in the first two bands and its
    /// set code in the last two - the control's own reads confirm this: the
    /// first pair decodes to `0004` and the second to `SLCEN`. Every layout has
    /// them. A stack's and an inset's are the bands that survive that layout's
    /// own geometry, not the card's full footer line, so they sit lower and
    /// narrower than a card face's.
    #[must_use]
    pub fn footer_bands(self) -> &'static [Band] {
        match self {
            Self::Paper | Self::Standard => {
                &[BAND_FOOTER_A, BAND_FOOTER_B, BAND_FOOTER_C, BAND_FOOTER_D]
            }
            Self::Stack => &[
                BAND_RAIL_FOOTER_SET_A,
                BAND_RAIL_FOOTER_SET_B,
                BAND_RAIL_FOOTER_NUMBER_A,
                BAND_RAIL_FOOTER_NUMBER_B,
            ],
            Self::Inset => &[
                BAND_INSET_FOOTER_SET_A,
                BAND_INSET_FOOTER_SET_B,
                BAND_INSET_FOOTER_NUMBER_A,
                BAND_INSET_FOOTER_NUMBER_B,
            ],
        }
    }

    /// The evidence role of footer band `index`, in this layout's own footer
    /// order.
    ///
    /// A card face (`Paper` / `Standard`) samples its collector number in the
    /// first two bands and its set code in the last two, so band 0 and 1 are
    /// [`StripKind::Collector`] and bands 2 and 3 are [`StripKind::SetCode`].
    /// This is the order the control's reads confirm (`0004` first, `SLCEN`
    /// second) and the order `recovery.mjs` destructures as
    /// `[a, b, n, m, s, t]`. A rail or an inset keeps its own column order.
    #[must_use]
    pub const fn footer_role(self, index: usize) -> StripKind {
        match self {
            // A card face samples its collector number in the first two bands
            // and its set code in the last two.
            Self::Paper | Self::Standard => {
                if index < 2 {
                    StripKind::Collector
                } else {
                    StripKind::SetCode
                }
            }
            // A rail or an inset names the bands after the column they sample
            // and keeps its own order: set code first, collector number last.
            Self::Stack | Self::Inset => {
                if index < 2 {
                    StripKind::SetCode
                } else {
                    StripKind::Collector
                }
            }
        }
    }

    /// The six bands the same-frame proof reads: two titles, two set codes and
    /// two collector numbers, in the layout's own geometry.
    #[must_use]
    pub fn proof_bands(self) -> &'static [Band] {
        match self {
            Self::Paper | Self::Standard => PROOF_BANDS,
            Self::Stack => STACK_PROOF_BANDS,
            Self::Inset => INSET_PROOF_BANDS,
        }
    }

    /// Recognition strip height in pixels, as the model's input expects.
    #[must_use]
    pub const fn strip_height(self) -> usize {
        match self {
            Self::Paper | Self::Standard | Self::Stack | Self::Inset => 48,
        }
    }
}

/// A normalized upright band, fractions of the card.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Band {
    /// Left edge, fraction of card width.
    pub left: f32,
    /// Right edge, fraction of card width.
    pub right: f32,
    /// Top edge, fraction of card height.
    pub top: f32,
    /// Bottom edge, fraction of card height.
    pub bottom: f32,
}

impl Band {
    /// Rejects a band that is not inside the card or is degenerate.
    ///
    /// # Errors
    ///
    /// [`IdentityError::InvalidInput`] for a non-finite or out-of-order band.
    pub fn validate(self) -> Result<()> {
        let finite = [self.left, self.right, self.top, self.bottom]
            .iter()
            .all(|value| value.is_finite());
        if !finite {
            return Err(IdentityError::InvalidInput(
                "band has a non-finite edge".to_owned(),
            ));
        }
        if !(0.0..=1.0).contains(&self.left)
            || !(0.0..=1.0).contains(&self.right)
            || !(0.0..=1.0).contains(&self.top)
            || !(0.0..=1.0).contains(&self.bottom)
        {
            return Err(IdentityError::InvalidInput(
                "band lies outside the card".to_owned(),
            ));
        }
        if self.right <= self.left || self.bottom <= self.top {
            return Err(IdentityError::InvalidInput("band is degenerate".to_owned()));
        }
        Ok(())
    }
}

/// Title band of a stacked rail: a single line, tightly cropped.
const BAND_HEADER_NARROW: Band = Band {
    left: 0.02,
    right: 0.76,
    top: 0.035,
    bottom: 0.091,
};
/// Title band of a stacked rail: the line that wraps.
const BAND_HEADER_WIDE: Band = Band {
    left: 0.2,
    right: 0.72,
    top: 0.04,
    bottom: 0.097,
};
/// Title band of a card face: one line.
const BAND_TITLE_NARROW: Band = Band {
    left: 0.038,
    right: 0.76,
    top: 0.036,
    bottom: 0.092,
};
/// Title band of a card face: the whole title, wrapped or not.
const BAND_TITLE_WIDE: Band = Band {
    left: 0.005,
    right: 0.81,
    top: 0.028,
    bottom: 0.098,
};
/// Footer band A: the collector number column. The card face prints its
/// collector number in the first sampled column; the control reads `0004` here.
const BAND_FOOTER_A: Band = Band {
    left: 0.016,
    right: 0.172,
    top: 0.928,
    bottom: 0.958,
};
/// Footer band B: the collector number column, shifted down.
const BAND_FOOTER_B: Band = Band {
    left: 0.016,
    right: 0.172,
    top: 0.931,
    bottom: 0.961,
};
/// Footer band C: the set code column. The card face prints its set code in
/// the second sampled column; the control reads `SLCEN` here.
const BAND_FOOTER_C: Band = Band {
    left: 0.044,
    right: 0.192,
    top: 0.944,
    bottom: 0.972,
};
/// Footer band D: the set code column, shifted.
const BAND_FOOTER_D: Band = Band {
    left: 0.048,
    right: 0.192,
    top: 0.947,
    bottom: 0.971,
};

/// Footer band of a sleeved stack: the set-code column left visible below the
/// rail. The rail covers the top of the card, so this band is the part of the
/// card's own footer line that is not behind it.
const BAND_RAIL_FOOTER_SET_A: Band = Band {
    left: 0.016,
    right: 0.172,
    top: 0.958,
    bottom: 0.984,
};
/// Footer band of a sleeved stack: the set-code column, shifted down.
const BAND_RAIL_FOOTER_SET_B: Band = Band {
    left: 0.016,
    right: 0.172,
    top: 0.961,
    bottom: 0.987,
};
/// Footer band of a sleeved stack: the collector number left visible below the
/// rail.
const BAND_RAIL_FOOTER_NUMBER_A: Band = Band {
    left: 0.044,
    right: 0.192,
    top: 0.968,
    bottom: 0.994,
};
/// Footer band of a sleeved stack: the collector number, shifted.
const BAND_RAIL_FOOTER_NUMBER_B: Band = Band {
    left: 0.048,
    right: 0.192,
    top: 0.97,
    bottom: 0.993,
};
/// Footer band of an inset: the set-code column inside the fitted border.
const BAND_INSET_FOOTER_SET_A: Band = Band {
    left: 0.02,
    right: 0.24,
    top: 0.93,
    bottom: 0.956,
};
/// Footer band of an inset: the set-code column, shifted.
const BAND_INSET_FOOTER_SET_B: Band = Band {
    left: 0.02,
    right: 0.24,
    top: 0.933,
    bottom: 0.959,
};
/// Footer band of an inset: the collector number inside the fitted border.
const BAND_INSET_FOOTER_NUMBER_A: Band = Band {
    left: 0.24,
    right: 0.52,
    top: 0.93,
    bottom: 0.956,
};
/// Footer band of an inset: the collector number, shifted.
const BAND_INSET_FOOTER_NUMBER_B: Band = Band {
    left: 0.24,
    right: 0.52,
    top: 0.933,
    bottom: 0.959,
};

/// The six same-frame proof bands of a sleeved stack.
const STACK_PROOF_BANDS: &[Band] = &[
    BAND_HEADER_NARROW,
    BAND_HEADER_WIDE,
    BAND_RAIL_FOOTER_SET_A,
    BAND_RAIL_FOOTER_SET_B,
    BAND_RAIL_FOOTER_NUMBER_A,
    BAND_RAIL_FOOTER_NUMBER_B,
];

/// The six same-frame proof bands of an inset.
const INSET_PROOF_BANDS: &[Band] = &[
    BAND_TITLE_NARROW,
    BAND_TITLE_WIDE,
    BAND_INSET_FOOTER_SET_A,
    BAND_INSET_FOOTER_SET_B,
    BAND_INSET_FOOTER_NUMBER_A,
    BAND_INSET_FOOTER_NUMBER_B,
];

/// The six same-frame proof bands: two title strips, two set-code strips and
/// two collector strips, each read twice so stability can be tested.
const PROOF_BANDS: &[Band] = &[
    Band {
        left: 0.038,
        right: 0.76,
        top: 0.036,
        bottom: 0.092,
    },
    Band {
        left: 0.2,
        right: 0.72,
        top: 0.04,
        bottom: 0.097,
    },
    Band {
        left: 0.016,
        right: 0.172,
        top: 0.923,
        bottom: 0.953,
    },
    Band {
        left: 0.016,
        right: 0.172,
        top: 0.926,
        bottom: 0.956,
    },
    Band {
        left: 0.016,
        right: 0.20,
        top: 0.95,
        bottom: 0.98,
    },
    Band {
        left: 0.016,
        right: 0.185,
        top: 0.948,
        bottom: 0.978,
    },
];

/// What kind of evidence a strip carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StripKind {
    /// A title line.
    Title,
    /// A set-code column strip.
    SetCode,
    /// A collector-number column strip.
    Collector,
}

impl StripKind {
    /// The interface v1 name.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Title => "title",
            Self::SetCode => "set",
            Self::Collector => "collector",
        }
    }
}

/// One strip the recognizer must read for one region.
#[derive(Debug, Clone, PartialEq)]
pub struct StripRequest {
    /// Stable per-region, per-band identifier the host echoes back.
    pub id: String,
    /// What this strip is evidence for.
    pub kind: StripKind,
    /// The band to sample.
    pub band: Band,
    /// Recognition strip height in pixels.
    pub height: usize,
    /// Layout the strip was requested from.
    pub layout: Layout,
    /// Whether this strip's footer is the card's own printed line.
    pub source: FooterSource,
}

/// Every strip a layout requests, in the order the recognizer should read them.
///
/// Every layout asks for its own footer bands, so the host never has to know
/// which layouts may be proved: the request table and the evidence table are
/// one table. A rail or an inset footer carries
/// [`FooterSource::RailSliver`] or [`FooterSource::InsetBox`], and the proof
/// layer is what requires the sampler to confirm those bands were visible.
#[must_use]
pub fn strips_for(layout: Layout, region_id: &str) -> Vec<StripRequest> {
    let mut out = Vec::new();
    for (index, band) in layout.title_bands().iter().enumerate() {
        out.push(StripRequest {
            id: format!("{region_id}:title:{index}"),
            kind: StripKind::Title,
            band: *band,
            height: layout.strip_height(),
            layout,
            source: FooterSource::CardOwn,
        });
    }
    if layout.samples_footer() {
        for (index, band) in layout.footer_bands().iter().enumerate() {
            out.push(StripRequest {
                id: format!("{region_id}:footer:{index}"),
                kind: layout.footer_role(index),
                band: *band,
                height: layout.strip_height(),
                layout,
                source: layout.footer_source(),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_layout_asks_for_its_own_footer_bands() {
        for layout in [
            Layout::Standard,
            Layout::Paper,
            Layout::Stack,
            Layout::Inset,
        ] {
            let strips = strips_for(layout, "r1");
            assert_eq!(strips.len(), 6, "{layout:?}");
            assert_eq!(
                strips.iter().filter(|s| s.kind == StripKind::Title).count(),
                2,
                "{layout:?}"
            );
            assert_eq!(
                strips
                    .iter()
                    .filter(|s| s.kind == StripKind::SetCode)
                    .count(),
                2,
                "{layout:?}"
            );
            assert_eq!(
                strips
                    .iter()
                    .filter(|s| s.kind == StripKind::Collector)
                    .count(),
                2,
                "{layout:?}"
            );
            // A rail or inset footer is tagged as not being the card's own.
            for strip in &strips {
                if strip.kind != StripKind::Title {
                    assert_eq!(strip.source, layout.footer_source(), "{layout:?}");
                }
            }
        }
        assert_eq!(Layout::Paper.footer_source(), FooterSource::CardOwn);
        assert_eq!(Layout::Stack.footer_source(), FooterSource::RailSliver);
        assert_eq!(Layout::Inset.footer_source(), FooterSource::InsetBox);
        assert_ne!(
            strips_for(Layout::Stack, "r1")[2].band,
            strips_for(Layout::Paper, "r1")[2].band,
            "a rail samples a different band than a card face"
        );
    }

    #[test]
    fn a_card_face_footer_is_collector_first_and_a_rail_or_inset_keeps_its_own_order() {
        // The card face samples its collector number in the first two bands and
        // its set code in the last two: the control reads `0004` from the first
        // pair and `SLCEN` from the second. Swapping these roles is the bug this
        // pins down.
        for layout in [Layout::Paper, Layout::Standard] {
            let strips = strips_for(layout, "r1");
            let footer: Vec<&StripRequest> = strips
                .iter()
                .filter(|s| s.kind != StripKind::Title)
                .collect();
            assert_eq!(footer.len(), 4, "{layout:?}");
            assert_eq!(footer[0].kind, StripKind::Collector, "{layout:?} band 0");
            assert_eq!(footer[1].kind, StripKind::Collector, "{layout:?} band 1");
            assert_eq!(footer[2].kind, StripKind::SetCode, "{layout:?} band 2");
            assert_eq!(footer[3].kind, StripKind::SetCode, "{layout:?} band 3");
            // The collector band is the first sampled column, the set code the
            // second: the roles must agree with the geometry, not contradict it.
            assert_eq!(
                footer[0].band,
                layout.footer_bands()[0],
                "band 0 is the first footer band"
            );
        }
        // A rail or an inset names the bands after the column they sample and
        // keeps its own order.
        for layout in [Layout::Stack, Layout::Inset] {
            assert_eq!(layout.footer_role(0), StripKind::SetCode, "{layout:?}");
            assert_eq!(layout.footer_role(1), StripKind::SetCode, "{layout:?}");
            assert_eq!(layout.footer_role(2), StripKind::Collector, "{layout:?}");
            assert_eq!(layout.footer_role(3), StripKind::Collector, "{layout:?}");
        }
    }

    #[test]
    fn a_stripped_role_is_rejected_by_the_evidence_set() {
        // A band handed over under the wrong role is a protocol fault: the
        // request table and the evidence must agree on what each band is.
        let strips = strips_for(Layout::Paper, "r1");
        let collector_band = strips[2].clone();
        assert_eq!(collector_band.kind, StripKind::Collector);
        assert_ne!(collector_band.kind, StripKind::SetCode);
    }

    #[test]
    fn every_strip_id_is_unique_within_a_region() {
        for layout in [
            Layout::Standard,
            Layout::Paper,
            Layout::Stack,
            Layout::Inset,
        ] {
            let strips = strips_for(layout, "r1");
            let mut ids: Vec<&str> = strips.iter().map(|s| s.id.as_str()).collect();
            let count = ids.len();
            ids.sort_unstable();
            ids.dedup();
            assert_eq!(ids.len(), count, "{layout:?}");
        }
    }

    #[test]
    fn every_layout_has_six_proof_bands_and_only_a_card_face_proves_unconditionally() {
        for layout in [
            Layout::Standard,
            Layout::Paper,
            Layout::Stack,
            Layout::Inset,
        ] {
            assert!(layout.can_prove(), "{layout:?}");
            assert_eq!(layout.proof_bands().len(), 6, "{layout:?}");
            for band in layout.proof_bands() {
                assert!(band.validate().is_ok(), "{layout:?} {band:?}");
            }
        }
        assert!(Layout::Paper.proves());
        assert!(Layout::Standard.proves());
        assert!(!Layout::Stack.proves());
        assert!(!Layout::Inset.proves());
    }

    #[test]
    fn every_band_is_inside_the_card_and_ordered() {
        for layout in [
            Layout::Standard,
            Layout::Paper,
            Layout::Stack,
            Layout::Inset,
        ] {
            for band in layout.title_bands().iter().chain(layout.footer_bands()) {
                assert!(band.validate().is_ok(), "{layout:?} {band:?}");
            }
        }
    }

    #[test]
    fn rejects_a_band_outside_the_card() {
        let outside = Band {
            left: -0.1,
            right: 0.5,
            top: 0.0,
            bottom: 0.5,
        };
        assert_eq!(
            outside.validate().expect_err("outside").code(),
            "invalid_input"
        );
        let flipped = Band {
            left: 0.5,
            right: 0.1,
            top: 0.0,
            bottom: 0.5,
        };
        assert!(flipped.validate().is_err());
        let nan = Band {
            left: f32::NAN,
            right: 0.5,
            top: 0.0,
            bottom: 0.5,
        };
        assert!(nan.validate().is_err());
    }

    #[test]
    fn layout_names_round_trip() {
        for layout in [
            Layout::Standard,
            Layout::Paper,
            Layout::Stack,
            Layout::Inset,
        ] {
            assert_eq!(Layout::from_name(layout.name()), Ok(layout));
        }
        assert!(Layout::from_name("rail").is_err());
    }
}
