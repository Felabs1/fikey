//! Script args layout (78 bytes total):
//!
//! | field        | offset | len |
//! |--------------|--------|-----|
//! | version      | 0      | 1   |
//! | owner_auth   | 1      | 21  |  ckb-auth: 1 byte algo id + 20 byte pubkey hash
//! | session_auth | 22     | 21  |  same shape as owner_auth
//! | cap          | 43     | 16  |  u128 LE, shannons
//! | expiry_ms    | 59     | 8   |  u64 LE, unix ms
//! | reserved     | 67     | 11  |  unused, reserved for future versions
use crate::error::Error;

pub const AUTH_LEN: usize = 21;
pub const CURRENT_VERSION: u8 = 0;

const VERSION_OFFSET: usize = 0;
const OWNER_AUTH_OFFSET: usize = 1;
const SESSION_AUTH_OFFSET: usize = OWNER_AUTH_OFFSET + AUTH_LEN; // 22
const CAP_OFFSET: usize = SESSION_AUTH_OFFSET + AUTH_LEN; // 43
const EXPIRY_OFFSET: usize = CAP_OFFSET + 16; // 59
const RESERVED_OFFSET: usize = EXPIRY_OFFSET + 8; // 67
pub const ARGS_LEN: usize = RESERVED_OFFSET + 11; // 78

pub struct VaultArgs {
    pub owner_auth: [u8; AUTH_LEN],
    pub session_auth: [u8; AUTH_LEN],
    pub cap: u128,
    pub expiry_ms: u64,
}

pub fn parse(raw: &[u8]) -> Result<VaultArgs, Error> {
    if raw.len() != ARGS_LEN {
        return Err(Error::InvalidArgsLength);
    }
    if raw[VERSION_OFFSET] != CURRENT_VERSION {
        return Err(Error::InvalidVersion);
    }

    let mut owner_auth = [0u8; AUTH_LEN];
    owner_auth.copy_from_slice(&raw[OWNER_AUTH_OFFSET..OWNER_AUTH_OFFSET + AUTH_LEN]);

    let mut session_auth = [0u8; AUTH_LEN];
    session_auth.copy_from_slice(&raw[SESSION_AUTH_OFFSET..SESSION_AUTH_OFFSET + AUTH_LEN]);

    let mut cap_bytes = [0u8; 16];
    cap_bytes.copy_from_slice(&raw[CAP_OFFSET..CAP_OFFSET + 16]);

    let mut expiry_bytes = [0u8; 8];
    expiry_bytes.copy_from_slice(&raw[EXPIRY_OFFSET..EXPIRY_OFFSET + 8]);

    Ok(VaultArgs {
        owner_auth,
        session_auth,
        cap: u128::from_le_bytes(cap_bytes),
        expiry_ms: u64::from_le_bytes(expiry_bytes),
    })
}
