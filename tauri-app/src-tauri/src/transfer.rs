//! The transfer KEK for moving a data dir to a new machine (D12).
//!
//!   KEK = HKDF-SHA-384(ikm = hmac-secret output (32 bytes),
//!                      salt = vault_id (16 bytes) || bundle_id (16 bytes),
//!                      info = "proxion-transfer-kek-v1")
//!
//! which is `gateway_vault.transfer_kek` byte for byte: both test suites read
//! `proxion-messenger-core/tests/vectors/transfer_kek.json`. The bundle id is
//! random per bundle and is in the bundle header, so one credential and salt
//! never give the same KEK twice.
//!
//! Our own buffers are zeroized on drop. The `hkdf`/`hmac` internal state
//! (the PRK inside the HMAC instance) is outside our reach and is not wiped.
#![allow(dead_code)]

use crate::fob::HMAC_LEN;
use crate::gateway_unlock::{Key, KEY_LEN, VAULT_ID_LEN};
use hkdf::Hkdf;
use sha2::Sha384;
use zeroize::Zeroizing;

pub const TRANSFER_KEK_INFO: &[u8] = b"proxion-transfer-kek-v1";
pub const BUNDLE_ID_LEN: usize = 16;

pub fn transfer_kek(
    hmac_out: &[u8; HMAC_LEN],
    vault_id: &[u8; VAULT_ID_LEN],
    bundle_id: &[u8; BUNDLE_ID_LEN],
) -> Key {
    let mut salt = Zeroizing::new([0u8; VAULT_ID_LEN + BUNDLE_ID_LEN]);
    salt[..VAULT_ID_LEN].copy_from_slice(vault_id);
    salt[VAULT_ID_LEN..].copy_from_slice(bundle_id);
    let hk = Hkdf::<Sha384>::new(Some(&salt[..]), &hmac_out[..]);
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand(TRANSFER_KEK_INFO, &mut out[..])
        .expect("32 bytes is a valid HKDF-SHA-384 output length");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fob::fake::FakeFob;
    use crate::fob::{Fob, TRANSFER_RP_ID};

    const VECTORS: &str =
        include_str!("../../../proxion-messenger-core/tests/vectors/transfer_kek.json");

    fn hex<const N: usize>(s: &str) -> [u8; N] {
        assert_eq!(s.len(), 2 * N, "{s}");
        let mut out = [0u8; N];
        for (i, b) in out.iter_mut().enumerate() {
            *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
        }
        out
    }

    #[test]
    fn matches_the_shared_vectors() {
        let doc: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        assert_eq!(doc["info"].as_str().unwrap().as_bytes(), TRANSFER_KEK_INFO);
        let vectors = doc["vectors"].as_array().unwrap();
        assert!(vectors.len() >= 3);
        for v in vectors {
            let field = |k: &str| v[k].as_str().unwrap().to_string();
            let got = transfer_kek(
                &hex(&field("hmac_out")),
                &hex(&field("vault_id")),
                &hex(&field("bundle_id")),
            );
            assert_eq!(*got, hex::<32>(&field("kek")), "{}", field("name"));
        }
    }

    #[test]
    fn every_input_matters() {
        let base = transfer_kek(&[1; 32], &[2; 16], &[3; 16]);
        assert_ne!(*transfer_kek(&[9; 32], &[2; 16], &[3; 16]), *base);
        assert_ne!(*transfer_kek(&[1; 32], &[9; 16], &[3; 16]), *base);
        assert_ne!(*transfer_kek(&[1; 32], &[2; 16], &[9; 16]), *base);
    }

    #[test]
    fn a_fob_gives_the_same_kek_until_the_credential_is_deleted() {
        let fob = FakeFob::new();
        let pin = "123456";
        let cred = fob.make_resident(TRANSFER_RP_ID, b"move", pin).unwrap();
        let salt = [4u8; 32];
        let (vid, bid) = ([5u8; 16], [6u8; 16]);
        let a = transfer_kek(&fob.hmac(&cred, &salt, pin).unwrap(), &vid, &bid);
        let b = transfer_kek(&fob.hmac(&cred, &salt, pin).unwrap(), &vid, &bid);
        assert_eq!(*a, *b);
        fob.delete(&cred, pin).unwrap();
        assert!(fob.hmac(&cred, &salt, pin).is_err());
    }
}
