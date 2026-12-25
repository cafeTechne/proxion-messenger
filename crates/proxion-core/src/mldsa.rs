//! The gateway ML-DSA-87 identity key and context-string signatures.
//!
//! ML-DSA-87 itself is a stable aws-lc-rs API (`ML_DSA_87`, since 1.18), but
//! signing and verifying with a FIPS 204 context string
//! (`sign_with_context`, `PqdsaVerifier::verify_with_context`) is still behind
//! the aws-lc-rs `unstable` feature. Every use of that feature is in this
//! module, so a later API change touches only this file.

use aws_lc_rs::signature::{
    self, KeyPair, ParsedPublicKey, PqdsaKeyPair, PqdsaVerifier, ML_DSA_87, ML_DSA_87_SIGNING,
};
use zeroize::Zeroizing;

use crate::prim;

pub const MLDSA87_PUB_BYTES: usize = 2592;
pub const MLDSA87_SIG_BYTES: usize = 4627;
pub const MLDSA_SEED_SALT: &[u8] = b"proxion-gw-mldsa87-v1";
pub const MLDSA_SEED_INFO: &[u8] = b"mldsa87-seed";

/// The gateway's ML-DSA-87 seed: HKDF-SHA-384(ed25519_seed,
/// salt = "proxion-gw-mldsa87-v1", info = "mldsa87-seed"), 32 bytes.
pub fn derive_mldsa87_seed(ed25519_seed: &[u8]) -> Option<Zeroizing<[u8; 32]>> {
    if ed25519_seed.len() != 32 {
        return None;
    }
    prim::hkdf_sha384(ed25519_seed, Some(MLDSA_SEED_SALT), &[MLDSA_SEED_INFO])
}

/// An ML-DSA-87 signing key (from its 32-byte FIPS 204 seed).
pub struct MlDsa87Key(PqdsaKeyPair);

impl MlDsa87Key {
    pub fn from_seed(seed: &[u8]) -> Option<Self> {
        if seed.len() != 32 {
            return None;
        }
        PqdsaKeyPair::from_seed(&ML_DSA_87_SIGNING, seed)
            .ok()
            .map(MlDsa87Key)
    }

    pub fn public_key(&self) -> Vec<u8> {
        self.0.public_key().as_ref().to_vec()
    }

    /// Hedged (randomised) signature of `msg` with context `ctx`.
    pub fn sign(&self, msg: &[u8], ctx: &[u8]) -> Option<Vec<u8>> {
        let mut sig = vec![0u8; MLDSA87_SIG_BYTES];
        let n = self.0.sign_with_context(msg, ctx, &mut sig).ok()?;
        sig.truncate(n);
        Some(sig)
    }
}

/// Verify an ML-DSA-87 signature with context `ctx` against a raw 2592-byte key.
pub fn verify(public_key: &[u8], msg: &[u8], ctx: &[u8], sig: &[u8]) -> bool {
    if public_key.len() != MLDSA87_PUB_BYTES || sig.len() != MLDSA87_SIG_BYTES {
        return false;
    }
    let Ok(parsed) = ParsedPublicKey::new(&ML_DSA_87, public_key) else {
        return false;
    };
    let Ok(verifier) = PqdsaVerifier::new(&parsed) else {
        return false;
    };
    verifier.verify_with_context(msg, ctx, sig).is_ok()
}

/// Ed25519 verification against a raw 32-byte key (kept here so the
/// signature imports live in one place).
pub fn ed25519_verify(public_key: &[u8; 32], msg: &[u8], sig: &[u8]) -> bool {
    signature::UnparsedPublicKey::new(&signature::ED25519, public_key)
        .verify(msg, sig)
        .is_ok()
}

/// An Ed25519 signing key from its 32-byte seed.
pub struct Ed25519Key(signature::Ed25519KeyPair);

impl Ed25519Key {
    pub fn from_seed(seed: &[u8]) -> Option<Self> {
        signature::Ed25519KeyPair::from_seed_unchecked(seed)
            .ok()
            .map(Ed25519Key)
    }

    pub fn public_key(&self) -> [u8; 32] {
        let mut out = [0u8; 32];
        out.copy_from_slice(self.0.public_key().as_ref());
        out
    }

    pub fn sign(&self, msg: &[u8]) -> Vec<u8> {
        self.0.sign(msg).as_ref().to_vec()
    }
}
