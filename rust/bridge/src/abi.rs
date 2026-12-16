//! The engine ABI descriptor (plan §3, `EngineAbi`).
//!
//! Before dispatching work the host validates that a bridge build implements
//! the contract version it expects and advertises the capabilities it can
//! actually run. A mismatch is a hard stop, not a silent downgrade: the host
//! keeps the validated JS baseline instead of guessing at an incompatible
//! WASM build.

use serde::{Deserialize, Serialize};

/// The contract version this crate implements. Must equal
/// `contracts/v1/engine.d.ts` `CONTRACT_VERSION`. A bump is a v2 transition
/// owned by C; it is never edited in place to unblock a lane.
pub const CONTRACT_VERSION: u32 = 1;

/// The role a bridge build plays.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// The glue boundary itself.
    Bridge,
    /// A build exposing the vision engine (A).
    Vision,
    /// A build exposing the identity engine (B).
    Identity,
}

/// A capability a build can actually execute. Capabilities are advertised, not
/// assumed; a build that cannot run WebGPU does not claim `gpu`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    /// A scalar (non-SIMD) build.
    Scalar,
    /// A SIMD128 build.
    Simd128,
    /// A CPU inference provider is available.
    Cpu,
    /// A WebGPU inference provider is available.
    Gpu,
}

/// The descriptor a bridge build advertises to the host.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct EngineAbi {
    /// Contract version this build implements.
    pub contract_version: u32,
    /// The role this build plays.
    pub role: Role,
    /// Capabilities this build supports.
    pub capabilities: Vec<Capability>,
    /// Engine roles linked into this build. The host checks these before it
    /// selects a role: a missing role is `unsupported`, never a guess.
    pub engines: Vec<String>,
    /// Build identifier for staleness checks.
    pub build_id: String,
}

impl EngineAbi {
    /// The descriptor for this bridge build. The vision (A) and identity (B)
    /// crates are linked into every build of this crate, so both roles are
    /// advertised; the capability list stays scalar-only because the SIMD lane
    /// (A) has not landed a wasm target yet.
    #[must_use]
    pub fn this_build() -> Self {
        Self {
            contract_version: CONTRACT_VERSION,
            role: Role::Bridge,
            capabilities: vec![Capability::Scalar, Capability::Cpu],
            engines: vec!["vision".to_owned(), "identity".to_owned()],
            build_id: env!("CARDESCAN_BUILD_ID").to_string(),
        }
    }

    /// Whether this build can serve the given contract version.
    #[must_use]
    pub fn serves(&self, requested_contract_version: u32) -> bool {
        self.contract_version == requested_contract_version
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_describes_itself_for_the_frozen_contract() {
        let abi = EngineAbi::this_build();
        assert_eq!(abi.contract_version, CONTRACT_VERSION);
        assert_eq!(abi.contract_version, 1);
        assert!(abi.serves(1));
        assert!(!abi.serves(2), "a v1 build must not claim to serve v2");
    }

    #[test]
    fn build_advertises_both_linked_engines() {
        let abi = EngineAbi::this_build();
        let mut engines = abi.engines.clone();
        engines.sort();
        assert_eq!(engines, vec!["identity".to_owned(), "vision".to_owned()]);
    }

    #[test]
    fn build_id_is_populated() {
        let abi = EngineAbi::this_build();
        assert_ne!(abi.build_id, "");
    }

    #[test]
    fn abi_round_trips_through_json() {
        let abi = EngineAbi::this_build();
        let json = serde_json::to_string(&abi).expect("serialize");
        let back: EngineAbi = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, abi);
    }
}
