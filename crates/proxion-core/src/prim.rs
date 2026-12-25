//! Thin wrappers over aws-lc-rs. Every derived key is returned zeroize-on-drop.

use aws_lc_rs::{aead, digest, hkdf, rand};
use zeroize::Zeroizing;

pub(crate) const KEY_LEN: usize = 32;
pub(crate) const NONCE_LEN: usize = 12;
pub(crate) const TAG_LEN: usize = 16;

struct Len32;
impl hkdf::KeyType for Len32 {
    fn len(&self) -> usize {
        KEY_LEN
    }
}

/// HKDF-SHA-384 -> 32 bytes. `salt = None` is the RFC 5869 default (zeros).
pub(crate) fn hkdf_sha384(
    ikm: &[u8],
    salt: Option<&[u8]>,
    info: &[&[u8]],
) -> Option<Zeroizing<[u8; KEY_LEN]>> {
    let salt = match salt {
        Some(s) => hkdf::Salt::new(hkdf::HKDF_SHA384, s),
        None => hkdf::Salt::new(hkdf::HKDF_SHA384, &[]),
    };
    let prk = salt.extract(ikm);
    let okm = prk.expand(info, Len32).ok()?;
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    okm.fill(&mut out[..]).ok()?;
    Some(out)
}

fn key(k: &[u8; KEY_LEN]) -> Option<aead::LessSafeKey> {
    aead::UnboundKey::new(&aead::AES_256_GCM, k)
        .ok()
        .map(aead::LessSafeKey::new)
}

/// AES-256-GCM -> `ciphertext || tag`.
pub(crate) fn aes_gcm_seal(
    k: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    aad: &[u8],
    plain: &[u8],
) -> Option<Vec<u8>> {
    let key = key(k)?;
    let mut buf = Vec::with_capacity(plain.len() + TAG_LEN);
    buf.extend_from_slice(plain);
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(*nonce),
        aead::Aad::from(aad),
        &mut buf,
    )
    .ok()?;
    Some(buf)
}

/// AES-256-GCM open of `ciphertext || tag`.
pub(crate) fn aes_gcm_open(
    k: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    aad: &[u8],
    ct: &[u8],
) -> Option<Zeroizing<Vec<u8>>> {
    if ct.len() < TAG_LEN {
        return None;
    }
    let key = key(k)?;
    let mut buf = Zeroizing::new(ct.to_vec());
    let n = key
        .open_in_place(
            aead::Nonce::assume_unique_for_key(*nonce),
            aead::Aad::from(aad),
            &mut buf[..],
        )
        .ok()?
        .len();
    buf.truncate(n);
    Some(buf)
}

pub(crate) fn sha384(data: &[u8]) -> [u8; 48] {
    let d = digest::digest(&digest::SHA384, data);
    let mut out = [0u8; 48];
    out.copy_from_slice(d.as_ref());
    out
}

/// SHA3-256 over the concatenation of `parts`.
pub(crate) fn sha3_256(parts: &[&[u8]]) -> Zeroizing<[u8; 32]> {
    let mut ctx = digest::Context::new(&digest::SHA3_256);
    for p in parts {
        ctx.update(p);
    }
    let d = ctx.finish();
    let mut out = Zeroizing::new([0u8; 32]);
    out.copy_from_slice(d.as_ref());
    out
}

pub(crate) fn random<const N: usize>() -> Option<[u8; N]> {
    let mut out = [0u8; N];
    rand::fill(&mut out).ok()?;
    Some(out)
}
