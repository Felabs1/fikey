//! Signature verification via ckb-auth.
//!
//! Delegates to the `ckb-auth` binary already deployed on this chain (the
//! same deployment `FundingLock`/`CommitmentLock` reference as a cell dep in
//! the fnn node config), spawned via `ckb_auth_rs::ckb_auth`. `owner_auth` /
//! `session_auth` are `[algorithm_id: u8, pubkey_hash: [u8; 20]]`
//! (`args.rs`'s `AUTH_LEN = 21` layout), matching `ckb_auth_rs::CkbAuthType`
//! directly. The signed message is always the standard CKB sighash_all
//! digest (`ckb_auth_rs::generate_sighash_all`) - confirmed against
//! ckb-auth's own source, and identical to the scheme CKB's default
//! secp256k1_blake160 lock and Fiber's own funding-tx signing use (see
//! docs/RESEARCH.md "recoverable signature / message hash domain").
//!
//! Cell dep note (Phase 4 concern, not enforced by this script): any
//! transaction spending this vault needs a cell dep on the ckb-auth
//! deployment, tx_hash
//! `0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7`,
//! index 0, dep_type `code` (this testnet's ckb-auth cell; re-pin if
//! deploying elsewhere).
use crate::args::AUTH_LEN;
use crate::error::Error;
use crate::witness::SIGNATURE_LEN;

/// The ckb-auth deployment this vault verifies against (testnet, referenced
/// by the same cell fnn's own FundingLock/CommitmentLock use as a cell dep).
/// Re-pin this if the vault is deployed against a different ckb-auth cell.
const CKB_AUTH_CODE_HASH: [u8; 32] = [
    0x24, 0xcb, 0xc0, 0x57, 0x6a, 0xfd, 0x0b, 0xb1, 0xe7, 0x38, 0x71, 0x36, 0x3d, 0x47, 0x24, 0xd5,
    0xa0, 0x9f, 0x42, 0x8c, 0x16, 0x09, 0x0a, 0x0f, 0x2c, 0xb7, 0x1d, 0xe6, 0xa4, 0x22, 0x13, 0x72,
];

#[cfg(target_arch = "riscv64")]
pub fn verify_auth(
    auth: &[u8; AUTH_LEN],
    signature: &[u8; SIGNATURE_LEN],
) -> Result<(), Error> {
    use ckb_auth_rs::{ckb_auth, AuthAlgorithmIdType, CkbAuthType, CkbEntryType, EntryCategoryType};
    use ckb_std::ckb_types::core::ScriptHashType;

    let algorithm_id = AuthAlgorithmIdType::try_from(auth[0]).map_err(|_| Error::AuthFailed)?;
    let mut pubkey_hash = [0u8; 20];
    pubkey_hash.copy_from_slice(&auth[1..AUTH_LEN]);

    // NOTE (2026-07-09): neither Spawn nor Exec currently verifies on live
    // testnet - both hit an atomic-instruction error inside the ckb-auth
    // binary (see docs/RESEARCH.md "UNRESOLVED: ckb-auth invocation fails").
    // Keeping Spawn as the intended design (structured parent/child, the
    // modern convention) - matches the deployed cell at code_hash
    // 0x128ca2cd... The auth path is NOT yet verified working.
    let entry = CkbEntryType {
        code_hash: CKB_AUTH_CODE_HASH,
        hash_type: ScriptHashType::Data2,
        entry_category: EntryCategoryType::Spawn,
    };
    let id = CkbAuthType {
        algorithm_id,
        pubkey_hash,
    };

    let message =
        ckb_auth_rs::generate_sighash_all().map_err(|_| Error::AuthFailed)?;

    ckb_auth(&entry, &id, signature, &message).map_err(|_| Error::AuthFailed)
}

/// Host-mode (library feature) stub: `ckb_auth_rs::ckb_auth` /
/// `generate_sighash_all` are themselves `target_arch = "riscv64"`-gated
/// (they call CKB-VM-only syscalls), so this arm only exists so
/// `cargo check --features library` compiles on the host. It's never
/// executed for real - integration tests run the compiled RISC-V contract
/// binary through ckb-testtool's CKB-VM, which uses the arm above.
#[cfg(not(target_arch = "riscv64"))]
pub fn verify_auth(
    auth: &[u8; AUTH_LEN],
    signature: &[u8; SIGNATURE_LEN],
) -> Result<(), Error> {
    let _ = (auth, signature);
    Err(Error::AuthFailed)
}
