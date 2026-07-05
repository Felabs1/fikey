//! Placeholder integration tests for the vault lock script.
//!
//! These use ckb-testtool's `Context`/`TransactionBuilder` to assemble the
//! deploy cell plus input/output cells for each scenario. Because
//! `verify_auth` (src/auth.rs) is currently a hard-failing STUB, none of
//! these can actually pass yet - the transaction-building scaffolding is in
//! place, but the final assertions are left as explicit TODOs rather than
//! faked. Wire up `verify_auth` first (see docs/RESEARCH.md), then flesh out
//! the signing + assertion for each case.
//!
//! TODO: once verify_auth is real, each test should:
//!   1. build a Context and deploy this script's compiled binary as a cell dep
//!   2. build an input cell using this script as its lock, with args encoding
//!      owner_auth/session_auth/cap/expiry_ms per args.rs's layout
//!   3. build the witness (path flag + signature) per witness.rs's layout,
//!      signing with the real owner/session key for that scenario
//!   4. build outputs matching the scenario (under/over cap, before/after
//!      expiry) and call `context.verify_tx(&tx, MAX_CYCLES)`
//!   5. assert success or the specific expected error code

use ckb_testtool::context::Context;

#[test]
fn owner_reclaim_succeeds() {
    let _context = Context::default();
    // TODO: owner path, any time, no cap - should succeed once verify_auth
    // is implemented and a real owner signature is provided.
    panic!("TODO: enable once verify_auth is implemented (see docs/RESEARCH.md)");
}

#[test]
fn session_spend_under_cap_succeeds() {
    let _context = Context::default();
    // TODO: session path, capacity leaving the vault < cap, before expiry -
    // should succeed once verify_auth is implemented.
    panic!("TODO: enable once verify_auth is implemented (see docs/RESEARCH.md)");
}

#[test]
fn session_spend_over_cap_fails() {
    let _context = Context::default();
    // TODO: session path, capacity leaving the vault > cap - should fail
    // with Error::CapExceeded regardless of verify_auth status.
    panic!("TODO: enable once verify_auth is implemented (see docs/RESEARCH.md)");
}

#[test]
fn session_spend_after_expiry_fails() {
    let _context = Context::default();
    // TODO: session path, header dep timestamp >= expiry_ms - should fail
    // with Error::SessionExpired regardless of verify_auth status.
    panic!("TODO: enable once verify_auth is implemented (see docs/RESEARCH.md)");
}
