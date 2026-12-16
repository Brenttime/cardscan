//! Bounded scheduling: order regions so unseen work goes first, nothing
//! starves, and a pass examines a bounded number of regions within a deadline.
//!
//! Ports the tier ordering in `frontend/src/scanlab/scene.mjs` (fresh regions,
//! then retries oldest-due-first, then successful refreshes) and adds an
//! explicit per-pass budget so Auto never runs four full-frame passes. The
//! clock is injected, so tests are deterministic and never sleep.

use crate::regions::ScanMode;

/// Why a region was or was not examined in a pass.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Scheduled {
    /// Examine now.
    Examine,
    /// Deferred: its retry deadline has not elapsed yet.
    Deferred,
    /// Deferred: the per-pass budget was exhausted.
    OutOfBudget,
}

/// One region's place in the schedule.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ScheduledRegion {
    /// Index into the input region list.
    pub index: usize,
    /// Track associated with this region.
    pub track_id: u64,
    /// Whether to examine it this pass.
    pub action: Scheduled,
    /// Attempts already made on this track.
    pub attempts: u32,
}

/// A scheduling decision for one pass.
#[derive(Clone, Debug, PartialEq)]
pub struct SchedulePlan {
    /// Regions in examination order, with their action.
    pub order: Vec<ScheduledRegion>,
    /// How many the pass will examine.
    pub examined: usize,
    /// How many were deferred (deadline or budget).
    pub deferred: usize,
}

/// Per-track scheduling state.
#[derive(Clone, Copy, Debug, Default)]
struct TrackState {
    attempts: u32,
    known: bool,
    due: u64,
}

/// Tunable scheduling policy. Defaults are safe and bounded.
#[derive(Clone, Copy, Debug)]
pub struct Policy {
    /// Maximum regions examined per Auto pass.
    pub max_per_pass: usize,
    /// Retry interval for an unresolved region, in ms (grows with attempts).
    pub retry_base_ms: u64,
    /// Cap on the retry backoff, in ms.
    pub retry_cap_ms: u64,
    /// Refresh interval for a region already resolved, in ms.
    pub refresh_ms: u64,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            max_per_pass: 1,
            retry_base_ms: 200,
            retry_cap_ms: 1500,
            refresh_ms: 5000,
        }
    }
}

/// A bounded scheduler over tracked regions.
#[derive(Default)]
pub struct Scheduler {
    policy: Policy,
    states: Vec<TrackState>,
}

impl Scheduler {
    /// Create a scheduler with the default policy.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a scheduler with an explicit policy.
    #[must_use]
    pub fn with_policy(policy: Policy) -> Self {
        Self {
            policy,
            states: Vec::new(),
        }
    }

    /// Build the schedule for one pass.
    ///
    /// `regions` is a slice of `(track_id, is_fresh)` pairs in detection order;
    /// `now_ms` is the injected monotonic clock. Unseen regions sort first, then
    /// retries by oldest due, then resolved refreshes. Auto examines at most
    /// [`Policy::max_per_pass`]; Single examines every region in order.
    ///
    /// # Panics
    ///
    /// Never in practice: a [`TrackState`] is created for every `track_id`
    /// above before any lookup, so the internal `expect` always resolves.
    pub fn plan(&mut self, regions: &[(u64, bool)], mode: ScanMode, now_ms: u64) -> SchedulePlan {
        // Ensure a state exists per track.
        for &(track_id, _) in regions {
            if self.state_index(track_id).is_none() {
                self.states.push(TrackState::default());
            }
        }

        // Compute a due time and tier for each region.
        let mut entries: Vec<(i32, u64, usize, u64, u32)> = Vec::with_capacity(regions.len());
        for (index, &(track_id, fresh)) in regions.iter().enumerate() {
            let si = self.state_index(track_id).expect("state created above");
            let state = &mut self.states[si];
            // Tier: unseen (0) < retry (1) < known refresh (2).
            let tier = if fresh || state.attempts == 0 {
                0
            } else if state.known {
                2
            } else {
                1
            };
            let due = if state.attempts == 0 { 0 } else { state.due };
            entries.push((tier, due, index, track_id, state.attempts));
        }
        entries.sort_by_key(|&(tier, due, index, _, _)| (tier, due, index));

        let budget = match mode {
            ScanMode::Auto => self.policy.max_per_pass,
            ScanMode::Single => usize::MAX,
        };

        let mut order = Vec::with_capacity(entries.len());
        let mut examined = 0usize;
        for &(tier, due, index, track_id, attempts) in &entries {
            let _ = tier;
            let action = if now_ms < due {
                Scheduled::Deferred
            } else if examined >= budget {
                Scheduled::OutOfBudget
            } else {
                examined += 1;
                Scheduled::Examine
            };
            order.push(ScheduledRegion {
                index,
                track_id,
                action,
                attempts,
            });
        }
        let deferred = order.len() - examined;
        SchedulePlan {
            order,
            examined,
            deferred,
        }
    }

    /// Record the outcome of examining a track, updating its retry state.
    ///
    /// `resolved` is true when the identity lane produced an exact/choice for
    /// this track. `now_ms` anchors the next deadline.
    pub fn record(&mut self, track_id: u64, resolved: bool, now_ms: u64) {
        // Recording a result for an unknown track registers it, so a resolved
        // place is remembered even if it was never explicitly planned first.
        let si = if let Some(si) = self.state_index(track_id) {
            si
        } else {
            self.states.push(TrackState::default());
            self.states.len() - 1
        };
        {
            let state = &mut self.states[si];
            state.attempts = state.attempts.saturating_add(1);
            state.known = resolved;
            let backoff = if resolved {
                self.policy.refresh_ms
            } else {
                (self.policy.retry_base_ms * 2u64.saturating_pow(state.attempts.min(8)))
                    .min(self.policy.retry_cap_ms)
            };
            state.due = now_ms.saturating_add(backoff);
        }
    }

    /// Drop all state (epoch reset).
    pub fn reset(&mut self) {
        self.states.clear();
    }

    fn state_index(&self, track_id: u64) -> Option<usize> {
        // Tracks are stored in creation order; id is 1-based sequence.
        usize::try_from(track_id)
            .ok()
            .and_then(|i| i.checked_sub(1))
            .filter(|&i| i < self.states.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_examines_at_most_the_budget() {
        let mut sched = Scheduler::with_policy(Policy {
            max_per_pass: 1,
            ..Policy::default()
        });
        let regions = vec![(1, true), (2, true), (3, true)];
        let plan = sched.plan(&regions, ScanMode::Auto, 0);
        assert_eq!(plan.examined, 1);
        assert!(plan.deferred >= 2);
    }

    #[test]
    fn unseen_regions_go_first() {
        let mut sched = Scheduler::with_policy(Policy {
            max_per_pass: 4,
            ..Policy::default()
        });
        // Track 1 already attempted and known; track 2 is fresh.
        sched.record(1, true, 0);
        let regions = vec![(1, false), (2, true)];
        let plan = sched.plan(&regions, ScanMode::Auto, 10_000);
        // The fresh track (2) must be examined before the known track (1).
        let first = plan
            .order
            .iter()
            .find(|r| r.action == Scheduled::Examine)
            .unwrap();
        assert_eq!(first.track_id, 2);
    }

    #[test]
    fn a_deferred_retry_is_not_starved_out() {
        let mut sched = Scheduler::with_policy(Policy {
            max_per_pass: 1,
            retry_base_ms: 100,
            retry_cap_ms: 100,
            ..Policy::default()
        });
        let regions = vec![(1, false)];
        sched.plan(&regions, ScanMode::Auto, 0);
        sched.record(1, false, 0);
        // Immediately after: deferred by deadline.
        let soon = sched.plan(&regions, ScanMode::Auto, 50);
        assert_eq!(soon.order[0].action, Scheduled::Deferred);
        // After the deadline: examined again.
        let later = sched.plan(&regions, ScanMode::Auto, 200);
        assert_eq!(later.order[0].action, Scheduled::Examine);
    }

    #[test]
    fn single_mode_examines_every_region() {
        let mut sched = Scheduler::with_policy(Policy {
            max_per_pass: 1,
            ..Policy::default()
        });
        let regions = vec![(1, true), (2, true), (3, true)];
        let plan = sched.plan(&regions, ScanMode::Single, 0);
        assert_eq!(plan.examined, 3);
    }

    #[test]
    fn reset_forgets_state() {
        let mut sched = Scheduler::new();
        sched.record(1, true, 0);
        sched.reset();
        assert!(sched.states.is_empty());
    }
}
