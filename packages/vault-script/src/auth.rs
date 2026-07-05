//! STUB: signature verification via ckb-auth.
//!
//! TODO(research): wire in the real `ckb-auth` crate once its version and
//! call shape are confirmed (see docs/RESEARCH.md - "ckb-auth version
//! pinning" and "recoverable signature / message hash domain"). Until then
//! this fails closed: every spend attempt (owner or session path) is
//! rejected, rather than risk accepting an unverified signature.
//!
//! Intended shape once wired in (unconfirmed):
//!
//! ```ignore
//! let algorithm_id = auth[0];
//! let pubkey_hash = &auth[1..21];
//! ckb_auth::ckb_auth(
//!     &ckb_auth::CkbAuthType {
//!         algorithm_id,
//!         content: pubkey_hash.try_into().unwrap(),
//!     },
//!     signature,
//!     message,
//! )
//! .map_err(|_| Error::AuthFailed)
//! ```
use crate::args::AUTH_LEN;
use crate::error::Error;
use crate::witness::SIGNATURE_LEN;

pub fn verify_auth(
    auth: &[u8; AUTH_LEN],
    message: &[u8; 32],
    signature: &[u8; SIGNATURE_LEN],
) -> Result<(), Error> {
    let _ = (auth, message, signature);
    Err(Error::AuthFailed)
}
