//! Opaque error types. None of them says which check failed.

use core::fmt;

macro_rules! opaque_error {
    ($name:ident, $msg:literal) => {
        #[derive(Clone, Copy, PartialEq, Eq)]
        pub struct $name;

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(stringify!($name))
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str($msg)
            }
        }

        impl std::error::Error for $name {}
    };
}

opaque_error!(EnvelopeError, "envelope cannot be opened");
opaque_error!(VaultError, "sealed data cannot be opened");
opaque_error!(KemError, "invalid MLKEM1024-P384 input");

/// A caller passed an argument the API refuses (wrong key length, bad label).
/// Unlike the opaque errors this names the problem, as `VaultPolicyError` does.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PolicyError(pub &'static str);

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for PolicyError {}
