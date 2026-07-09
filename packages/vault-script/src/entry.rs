use ckb_std::ckb_constants::Source;
use ckb_std::ckb_types::prelude::Unpack;
use ckb_std::high_level::{
    load_cell_capacity, load_cell_lock_hash, load_header, load_script, load_script_hash,
    load_witness_args,
};

use crate::args::{self, VaultArgs};
use crate::auth::verify_auth;
use crate::error::Error;
use crate::witness::{self, PathFlag};

pub fn run() -> Result<(), Error> {
    let script = load_script()?;
    let vault_args = args::parse(&script.args().raw_data())?;

    // Lock scripts are re-run once per input "group" sharing this lock; the
    // witness for this group lives at the same index as the group's inputs,
    // conventionally index 0 within Source::GroupInput.
    let witness_args = load_witness_args(0, Source::GroupInput)?;
    let lock_bytes = witness_args
        .lock()
        .to_opt()
        .ok_or(Error::InvalidWitnessLength)?
        .raw_data();
    let spend_witness = witness::parse(&lock_bytes)?;

    match spend_witness.path {
        PathFlag::Owner => verify_auth(&vault_args.owner_auth, &spend_witness.signature),
        PathFlag::Session => {
            check_not_expired(&vault_args)?;
            check_cap(&vault_args)?;
            verify_auth(&vault_args.session_auth, &spend_witness.signature)
        }
    }
}

/// Uses the timestamp of the first header dep as a stand-in "current time".
///
/// KNOWN LIMITATION, accepted by design (see docs/RESEARCH.md "on-chain
/// current time source" for the full reasoning): the recency of this header
/// dep is NOT validated, so a signer could pick an old header with an
/// earlier timestamp to make an expired session look unexpired. Researched
/// whether `since` (any flavor) could close this gap - it can't: `since` is
/// only ever a consensus-enforced lower bound ("not before"), never proof of
/// how far the real chain tip has advanced, so nothing stops an attacker
/// from anchoring both a header dep and a `since` value arbitrarily far in
/// the past. There is no trusted current-time oracle available to a
/// deterministic CKB script, and the standard CKB cheque lock's own
/// claim/refund deadline sidesteps the same problem rather than solving it
/// (a new right appears after a timeout, rather than an existing one being
/// revoked). This is a structural limitation of the script model, not an
/// oversight - accepted for hackathon scope because `check_cap` below is
/// fully independent of this check and remains sound regardless: even if
/// expiry is bypassed, a session key can never move more than `cap`
/// shannons out of the vault. The gap only affects the *time* dimension of
/// the session's blast radius, not the *amount* dimension.
///
/// A missing header dep is treated as "unable to check" rather than a hard
/// failure: confirmed live against Fiber's `open_channel_with_external_
/// funding` / `submit_signed_funding_tx` flow that a header dep can never be
/// supplied there at all (Fiber's own funding-tx builder has no way to know
/// a custom funding lock needs one, and `submit_signed_funding_tx` rejects
/// any modification to the raw transaction beyond witnesses - see
/// docs/RESEARCH.md). Hard-failing here would make the vault permanently
/// unusable as an external funding lock, which is its core purpose. Cap
/// enforcement (below) is unaffected and remains the binding constraint on
/// this path.
fn check_not_expired(vault_args: &VaultArgs) -> Result<(), Error> {
    let header = match load_header(0, Source::HeaderDep) {
        Ok(header) => header,
        Err(_) => return Ok(()),
    };
    let now_ms: u64 = header.raw().timestamp().unpack();
    if now_ms >= vault_args.expiry_ms {
        return Err(Error::SessionExpired);
    }
    Ok(())
}

/// Measures capacity leaving the vault as (vault's own input capacity) -
/// (vault's own change output capacity), scoped strictly to this vault's own
/// cells via Source::GroupInput - NOT "every output with a foreign lock".
///
/// The naive "sum foreign-lock outputs" version was tried first and found
/// live to be wrong: Fiber's external-funding flow always has the channel
/// peer co-contribute its own input (and get its own unrelated change back)
/// in the SAME transaction, so any accounting based on "foreign lock in this
/// tx" also counts the peer's own money as if it had left the vault -
/// observed live as a spurious CapExceeded when a co-signing peer's ~8000
/// CKB change was counted against a 300 CKB cap. Scoping to GroupInput (this
/// script's own input group) sidesteps that entirely: it only cares how much
/// of the vault's OWN capacity failed to come back to the vault's own lock,
/// regardless of what else is bundled into the same transaction. See
/// docs/RESEARCH.md "vault used as an external funding lock".
fn check_cap(vault_args: &VaultArgs) -> Result<(), Error> {
    let own_lock_hash = load_script_hash()?;

    let mut vault_input_capacity: u128 = 0;
    for index in 0.. {
        match load_cell_capacity(index, Source::GroupInput) {
            Ok(capacity) => vault_input_capacity = vault_input_capacity.saturating_add(capacity as u128),
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(err) => return Err(err.into()),
        }
    }

    let mut vault_change_capacity: u128 = 0;
    for index in 0.. {
        let lock_hash = match load_cell_lock_hash(index, Source::Output) {
            Ok(hash) => hash,
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(err) => return Err(err.into()),
        };
        if lock_hash == own_lock_hash {
            let capacity = load_cell_capacity(index, Source::Output)?;
            vault_change_capacity = vault_change_capacity.saturating_add(capacity as u128);
        }
    }

    let leaving = vault_input_capacity.saturating_sub(vault_change_capacity);
    if leaving > vault_args.cap {
        return Err(Error::CapExceeded);
    }
    Ok(())
}
