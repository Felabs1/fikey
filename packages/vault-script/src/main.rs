#![cfg_attr(not(any(feature = "library", test)), no_std)]
#![cfg_attr(not(test), no_main)]

//! Fikey vault lock script.
//!
//! Two spending paths, selected by the witness path flag (see `witness.rs`):
//!   - owner (0): owner signature, any time, no cap.
//!   - session (1): session-key signature, only before `expiry_ms`, and only
//!     if capacity leaving the vault to a different lock doesn't exceed `cap`.
//!
//! See args.rs / witness.rs for the exact on-chain byte layouts, and
//! docs/RESEARCH.md at the repo root for open questions (ckb-auth wiring,
//! header-dep recency for the expiry check, etc).

#[cfg(any(feature = "library", test))]
extern crate alloc;

#[cfg(not(any(feature = "library", test)))]
ckb_std::default_alloc!();

#[cfg(not(any(feature = "library", test)))]
ckb_std::entry!(program_entry);

mod args;
mod auth;
mod entry;
mod error;
mod witness;

pub fn program_entry() -> i8 {
    match entry::run() {
        Ok(()) => 0,
        Err(err) => err as i8,
    }
}
