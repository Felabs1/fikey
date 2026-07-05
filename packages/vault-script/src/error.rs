use ckb_std::error::SysError;

/// Non-zero values are surfaced as the script's exit code, so keep this
/// stable once the script is deployed anywhere real.
#[repr(i8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    IndexOutOfBound = 1,
    ItemMissing,
    LengthNotEnough,
    Encoding,

    // Domain errors.
    InvalidArgsLength,
    InvalidVersion,
    InvalidWitnessLength,
    InvalidPathFlag,
    MissingHeaderDep,
    /// Returned by the `verify_auth` STUB (see auth.rs) and by real
    /// signature-verification failures once it's implemented.
    AuthFailed,
    SessionExpired,
    CapExceeded,
}

impl From<SysError> for Error {
    fn from(err: SysError) -> Self {
        match err {
            SysError::IndexOutOfBound => Self::IndexOutOfBound,
            SysError::ItemMissing => Self::ItemMissing,
            SysError::LengthNotEnough(_) => Self::LengthNotEnough,
            SysError::Encoding => Self::Encoding,
            // Other SysError variants (Unknown syscall args, etc.) are not
            // expected on the code paths this script uses.
            _ => Self::Encoding,
        }
    }
}
