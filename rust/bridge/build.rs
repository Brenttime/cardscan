//! Build script for cardscan-bridge: emit a reproducible build identifier.
//!
//! The host uses the build id to detect a stale bundle. CI or the reproducible
//! build script may set `CARDESCAN_BUILD_ID`; otherwise a stable id derived
//! from the crate version is used so repeated builds of the same source agree.
fn main() {
    let id =
        std::env::var("CARDESCAN_BUILD_ID").unwrap_or_else(|_| "cardscan-bridge-0.1.0".to_string());
    println!("cargo:rustc-env=CARDESCAN_BUILD_ID={id}");
    println!("cargo:rerun-if-env-changed=CARDESCAN_BUILD_ID");
}
