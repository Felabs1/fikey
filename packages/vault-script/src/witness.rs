//! WitnessArgs.lock layout (66 bytes total):
//!
//! | field       | offset | len |
//! |-------------|--------|-----|
//! | path flag   | 0      | 1   |  0 = owner, 1 = session
//! | signature   | 1      | 65  |  recoverable secp256k1 signature
use crate::error::Error;

pub const SIGNATURE_LEN: usize = 65;
pub const WITNESS_LOCK_LEN: usize = 1 + SIGNATURE_LEN;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathFlag {
    Owner,
    Session,
}

pub struct SpendWitness {
    pub path: PathFlag,
    pub signature: [u8; SIGNATURE_LEN],
}

pub fn parse(raw: &[u8]) -> Result<SpendWitness, Error> {
    if raw.len() != WITNESS_LOCK_LEN {
        return Err(Error::InvalidWitnessLength);
    }

    let path = match raw[0] {
        0 => PathFlag::Owner,
        1 => PathFlag::Session,
        _ => return Err(Error::InvalidPathFlag),
    };

    let mut signature = [0u8; SIGNATURE_LEN];
    signature.copy_from_slice(&raw[1..1 + SIGNATURE_LEN]);

    Ok(SpendWitness { path, signature })
}
