use ckb_std::ckb_constants::Source;
use ckb_std::ckb_types::prelude::Unpack;
use ckb_std::high_level::{
    load_cell_capacity, load_cell_lock_hash, load_header, load_script, load_script_hash,
    load_tx_hash, load_witness_args,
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

    // TODO(research): the message hash domain for ckb-auth is unconfirmed
    // (see docs/RESEARCH.md). Using the raw tx hash as a placeholder.
    let message = load_tx_hash()?;

    match spend_witness.path {
        PathFlag::Owner => verify_auth(&vault_args.owner_auth, &message, &spend_witness.signature),
        PathFlag::Session => {
            check_not_expired(&vault_args)?;
            check_cap(&vault_args)?;
            verify_auth(&vault_args.session_auth, &message, &spend_witness.signature)
        }
    }
}

/// Uses the timestamp of the first header dep as a stand-in "current time".
///
/// CAVEAT (see docs/RESEARCH.md "on-chain current time source"): the
/// recency of this header dep is NOT validated here, so a signer could pick
/// an old header with an earlier timestamp to make an expired session look
/// unexpired. This needs hardening before real funds depend on it.
fn check_not_expired(vault_args: &VaultArgs) -> Result<(), Error> {
    let header = load_header(0, Source::HeaderDep).map_err(|_| Error::MissingHeaderDep)?;
    let now_ms: u64 = header.raw().timestamp().unpack();
    if now_ms >= vault_args.expiry_ms {
        return Err(Error::SessionExpired);
    }
    Ok(())
}

/// Sums capacity on every output whose lock differs from this vault's own
/// lock (i.e. capacity actually leaving the vault) and checks it against
/// `cap`. Change back to the vault's own lock is unrestricted.
fn check_cap(vault_args: &VaultArgs) -> Result<(), Error> {
    let own_lock_hash = load_script_hash()?;

    let mut leaving: u128 = 0;
    for index in 0.. {
        let lock_hash = match load_cell_lock_hash(index, Source::Output) {
            Ok(hash) => hash,
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(err) => return Err(err.into()),
        };
        if lock_hash != own_lock_hash {
            let capacity = load_cell_capacity(index, Source::Output)?;
            leaving = leaving.saturating_add(capacity as u128);
        }
    }

    if leaving > vault_args.cap {
        return Err(Error::CapExceeded);
    }
    Ok(())
}
