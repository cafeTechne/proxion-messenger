//! The two AWS-LC functions aws-lc-rs does not expose: ML-KEM-1024 key
//! generation from a 64-byte seed (FIPS 203 `d || z`) and SHAKE256.
//!
//! This is the only module with `unsafe`. Every pointer is owned by a guard
//! that frees it on all paths, and every secret byte copied out lands in a
//! zeroize-on-drop buffer.

#[cfg(feature = "fips")]
use aws_lc_fips_sys as sys;
#[cfg(not(feature = "fips"))]
use aws_lc_sys as sys;
use zeroize::Zeroizing;

pub(crate) const MLKEM1024_SEED_BYTES: usize = 64;
pub(crate) const MLKEM1024_PUB_BYTES: usize = 1568;
pub(crate) const MLKEM1024_SK_BYTES: usize = 3168;

struct PkeyCtx(*mut sys::EVP_PKEY_CTX);
impl Drop for PkeyCtx {
    fn drop(&mut self) {
        // SAFETY: the pointer came from EVP_PKEY_CTX_new_id and is freed once.
        unsafe { sys::EVP_PKEY_CTX_free(self.0) }
    }
}

struct Pkey(*mut sys::EVP_PKEY);
impl Drop for Pkey {
    fn drop(&mut self) {
        // SAFETY: null or a key owned by this guard; EVP_PKEY_free accepts null.
        // AWS-LC cleanses key memory when it frees it.
        unsafe { sys::EVP_PKEY_free(self.0) }
    }
}

struct MdCtx(*mut sys::EVP_MD_CTX);
impl Drop for MdCtx {
    fn drop(&mut self) {
        // SAFETY: the pointer came from EVP_MD_CTX_new and is freed once.
        unsafe { sys::EVP_MD_CTX_free(self.0) }
    }
}

/// ML-KEM-1024 key pair from a 64-byte seed: `(public 1568 B, secret 3168 B)`.
pub(crate) fn mlkem1024_keypair_from_seed(
    seed: &[u8; MLKEM1024_SEED_BYTES],
) -> Option<(Vec<u8>, Zeroizing<Vec<u8>>)> {
    // SAFETY: plain FFI calls; every out pointer refers to a live buffer of the
    // stated length, and the guards free the context and key on every path.
    unsafe {
        let ctx = PkeyCtx(sys::EVP_PKEY_CTX_new_id(
            sys::EVP_PKEY_KEM,
            core::ptr::null_mut(),
        ));
        if ctx.0.is_null() {
            return None;
        }
        if sys::EVP_PKEY_CTX_kem_set_params(ctx.0, sys::NID_MLKEM1024) != 1 {
            return None;
        }
        if sys::EVP_PKEY_keygen_init(ctx.0) != 1 {
            return None;
        }
        let mut pkey = Pkey(core::ptr::null_mut());
        let mut seed_len = MLKEM1024_SEED_BYTES;
        if sys::EVP_PKEY_keygen_deterministic(ctx.0, &mut pkey.0, seed.as_ptr(), &mut seed_len) != 1
            || pkey.0.is_null()
        {
            return None;
        }
        let mut pk = vec![0u8; MLKEM1024_PUB_BYTES];
        let mut pk_len = pk.len();
        if sys::EVP_PKEY_get_raw_public_key(pkey.0, pk.as_mut_ptr(), &mut pk_len) != 1
            || pk_len != MLKEM1024_PUB_BYTES
        {
            return None;
        }
        let mut sk = Zeroizing::new(vec![0u8; MLKEM1024_SK_BYTES]);
        let mut sk_len = sk.len();
        if sys::EVP_PKEY_get_raw_private_key(pkey.0, sk.as_mut_ptr(), &mut sk_len) != 1
            || sk_len != MLKEM1024_SK_BYTES
        {
            return None;
        }
        Some((pk, sk))
    }
}

/// SHAKE256 of `data`, filling `out`.
pub(crate) fn shake256(data: &[u8], out: &mut [u8]) -> Option<()> {
    // SAFETY: plain FFI calls on a context owned by the guard; `data` and `out`
    // are live slices passed with their own lengths.
    unsafe {
        let ctx = MdCtx(sys::EVP_MD_CTX_new());
        if ctx.0.is_null() {
            return None;
        }
        if sys::EVP_DigestInit_ex(ctx.0, sys::EVP_shake256(), core::ptr::null_mut()) != 1 {
            return None;
        }
        if sys::EVP_DigestUpdate(ctx.0, data.as_ptr().cast(), data.len()) != 1 {
            return None;
        }
        if sys::EVP_DigestFinalXOF(ctx.0, out.as_mut_ptr(), out.len()) != 1 {
            return None;
        }
        Some(())
    }
}
