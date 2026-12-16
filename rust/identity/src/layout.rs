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

    /// True when a non-paper footer may be sampled from this layout.
    ///
    /// A rail or inset footer is not the card's own footer, so sampling it is
    /// diagnostic only. It can never enter a proof.
    #[must_use]
    pub fn samples_footer(self) -> bool {
        matches!(self, Self::Paper | Self::Standard)
    }

    /// True when the same-frame six-read proof is available for this layout.
    #[must_use]
    pub fn proves(self) -> bool {
        matches!(self, Self::Paper)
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
    #[must_use]
    pub fn footer_bands(self) -> &'static [Band] {
        match self {
            Self::Paper => &[BAND_FOOTER_A, BAND_FOOTER_B, BAND_FOOTER_C, BAND_FOOTER_D],
            Self::Standard => &[BAND_FOOTER_A, BAND_FOOTER_B, BAND_FOOTER_C, BAND_FOOTER_D],
            Self::Stack | Self::Inset => &[],
        }
    }

    /// The six bands the same-frame proof reads: two titles, two set codes and
    /// two collector numbers.
    #[must_use]
    pub fn proof_bands(self) -> &'static [Band] {
        match self {
            Self::Paper => PROOF_BANDS,
            _ => &[],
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
            return Err(IdentityError::InvalidInput("band has a non-finite edge".to_owned()));
        }
        if !(0.0..=1.0).contains(&self.left)
            || !(0.0..=1.0).contains(&self.right)
            || !(0.0..=1.0).contains(&self.top)
            || !(0.0..=1.0).contains(&self.bottom)
        {
            return Err(IdentityError::InvalidInput("band lies outside the card".to_owned()));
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
/// Footer band A: the set code column.
const BAND_FOOTER_A: Band = Band {
    left: 0.016,
    right: 0.172,
    top: 0.928,
    bottom: 0.958,
};
/// Footer band B: the set code column, shifted down.
const BAND_FOOTER_B: Band = Band {
    left: 0.016,
    right: 0.172,
    top: 0.931,
    bottom: 0.961,
};
/// Footer band C: the collector number column.
const BAND_FOOTER_C: Band = Band {
    left: 0.044,
    right: 0.192,
    top: 0.944,
    bottom: 0.972,
};
/// Footer band D: the collector number column, shifted.
const BAND_FOOTER_D: Band = Band {
    left: 0.048,
    right: 0.192,
    top: 0.947,
    bottom: 0.971,
};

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
}

/// Every strip a layout requests, in the order the recognizer should read them.
///
/// A layout that cannot sample a footer asks for title strips only, so a rail
/// or inset is never resolved by a footer it does not have.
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
        });
    }
    if layout.samples_footer() {
        for (index, band) in layout.footer_bands().iter().enumerate() {
            out.push(StripRequest {
                id: format!("{region_id}:footer:{index}"),
                kind: if index < 2 {
                    StripKind::SetCode
                } else {
                    StripKind::Collector
                },
                band: *band,
                height: layout.strip_height(),
                layout,
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rail_never_asks_for_a_footer_it_does_not_have() {
        assert!(strips_for(Layout::Stack, "a").iter().all(|s| s.kind == StripKind::Title));
        assert!(strips_for(Layout::Inset, "a").iter().all(|s| s.kind == StripKind::Title));
        assert!(strips_for(Layout::Paper, "a")
            .iter()
            .any(|s| s.kind == StripKind::Collector));
    }

    #[test]
    fn only_light_paper_carries_the_six_read_proof() {
        assert!(Layout::Paper.proves());
        assert!(!Layout::Standard.proves());
        assert!(!Layout::Stack.proves());
        assert!(!Layout::Inset.proves());
        assert_eq!(Layout::Paper.proof_bands().len(), 6);
    }

    #[test]
    fn every_band_is_inside_the_card_and_ordered() {
        for layout in [Layout::Standard, Layout::Paper, Layout::Stack, Layout::Inset] {
            for band in layout.title_bands().iter().chain(layout.footer_bands()) {
                assert!(band.validate().is_ok(), "{layout:?} {band:?}");
            }
        }
        for band in Layout::Paper.proof_bands() {
            assert!(band.validate().is_ok());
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
        assert_eq!(outside.validate().expect_err("outside").code(), "invalid_input");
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
        for layout in [Layout::Standard, Layout::Paper, Layout::Stack, Layout::Inset] {
            assert_eq!(Layout::from_name(layout.name()), Ok(layout));
        }
        assert!(Layout::from_name("rail").is_err());
    }
}
