//! Proxion security core.
//!
//! Byte-compatible Rust implementations of the formats the Python gateway
//! defines: the MLKEM1024-P384 hybrid KEM, the vault key derivations, PXS1
//! sealed files and the PXE1 relay envelope with its signed inbound key
//! descriptors. `docs/RELAY_ENVELOPE.md` and `docs/AT_REST_DESKTOP.md` are the
//! specifications; the Python modules are the reference implementation and
//! the vectors under `proxion-messenger-core/tests/vectors/` are shared.
//!
//! Failures to open anything are reported with opaque error types that carry
//! no detail, like the Python `EnvelopeError` and `VaultError`.

#![forbid(unsafe_op_in_unsafe_fn)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::indexing_slicing
    )
)]

pub mod b64;
pub mod descriptor;
pub mod didkey;
pub mod envelope;
pub mod error;
mod ffi;
pub mod json;
pub mod mldsa;
pub mod pq_kem;
mod prim;
pub mod vault;

pub use error::{EnvelopeError, KemError, PolicyError, VaultError};

#[cfg(test)]
mod vector_tests;
