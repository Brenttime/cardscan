//! Typed identifier newtypes for the Cardscan interface.
//!
//! The host, vision and identity engines each track several distinct integer
//! concepts (epoch, frame, region, track, generation, attempt, strip). A type
//! alias does not prevent swapping two of them; a newtype does. These are
//! `Copy`, `Eq` and `Hash` so they can be used as map keys and compared
//! cheaply, and they serialise as plain numbers at the JSON boundary.

use serde::{Deserialize, Serialize};

macro_rules! id_newtype {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub u64);

        impl $name {
            /// The underlying numeric value.
            #[must_use]
            pub fn get(self) -> u64 {
                self.0
            }
        }
    };
}

id_newtype!(
    /// Monotonic epoch in the host domain. Advanced on reset BEFORE any
    /// cancellation, so a late reply from the prior epoch is recognisably stale.
    Epoch
);
id_newtype!(
    /// Identifies one captured frame within an epoch.
    FrameId
);
id_newtype!(
    /// A detected region; unique within a single frame.
    RegionId
);
id_newtype!(
    /// A physical card track; stable across frames within an epoch and it
    /// survives a region replacement (the generation changes, not the track).
    TrackId
);
id_newtype!(
    /// Increments when a track's region may have been replaced.
    Generation
);
id_newtype!(
    /// One bounded attempt to read a region. A schedules a fresh attempt on a
    /// later frame for evidence failures; cancellation never retries in place.
    AttemptId
);
id_newtype!(
    /// A sampled strip; unique within a frame's strip set.
    StripId
);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_newtype_wraps_and_exposes_its_value() {
        // Distinct id types cannot even be compared to one another: the type
        // system rejects `Epoch == FrameId` at compile time, which is the whole
        // point of a newtype over a bare alias. Within one type, equality is
        // by value and get() exposes the number.
        let epoch = Epoch(7);
        assert_eq!(epoch, Epoch(7));
        assert_ne!(epoch, Epoch(8));
        assert_eq!(epoch.get(), 7);
    }

    #[test]
    fn serialises_as_a_plain_number() {
        let json = serde_json::to_string(&FrameId(42)).expect("serialize");
        assert_eq!(json, "42");
        let back: FrameId = serde_json::from_str("42").expect("deserialize");
        assert_eq!(back, FrameId(42));
    }

    #[test]
    fn usable_as_map_keys() {
        use std::collections::HashMap;
        let mut map = HashMap::new();
        map.insert(TrackId(1), "left");
        map.insert(TrackId(2), "right");
        assert_eq!(map.get(&TrackId(1)), Some(&"left"));
        assert_eq!(map.get(&TrackId(3)), None);
    }
}
