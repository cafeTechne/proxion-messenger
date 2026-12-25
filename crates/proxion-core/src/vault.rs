//! Vault key derivations and PXS1 sealed data, byte-compatible with
//! `gateway_vault.py` and `data_seal.py` (see docs/AT_REST_DESKTOP.md).

use zeroize::Zeroizing;

use crate::error::{PolicyError, VaultError};
use crate::{b64, prim};

pub const KEY_LEN: usize = 32;
pub const VAULT_ID_LEN: usize = 16;
pub const BUNDLE_ID_LEN: usize = 16;
pub const NONCE_LEN: usize = prim::NONCE_LEN;
pub const TAG_LEN: usize = prim::TAG_LEN;
pub const MAX_LABEL_LEN: usize = 128;
pub const SEALED_MAGIC: &[u8; 4] = b"PXS1";
pub const DEVICE2_KEK_INFO: &[u8] = b"proxion-gateway-kek-v1";
pub const TRANSFER_KEK_INFO: &[u8] = b"proxion-transfer-kek-v1";
pub const SUBKEY_INFO_PREFIX: &[u8] = b"proxion-gateway-subkey-v1:";
pub const SQLCIPHER_SUBKEY: &str = "sqlcipher";
pub const LOCALSTORE_WRAP_SUBKEY: &str = "localstore-wrap-v1";
const BIND_MAX: usize = 1024;

/// A 32-byte key, wiped on drop.
pub type Key = Zeroizing<[u8; KEY_LEN]>;

fn key_from<'a>(bytes: &'a [u8], what: &'static str) -> Result<&'a [u8; KEY_LEN], PolicyError> {
    bytes.try_into().map_err(|_| PolicyError(what))
}

/// A vault id given as raw bytes or as its base64url text.
pub fn vault_id_from_b64u(text: &str) -> Result<[u8; VAULT_ID_LEN], PolicyError> {
    const ERR: PolicyError = PolicyError("vault_id must be 16 bytes of base64url");
    if text.len() > VAULT_ID_LEN.div_ceil(3) * 4 {
        return Err(ERR);
    }
    let raw = b64::decode(text).ok_or(ERR)?;
    raw.as_slice().try_into().map_err(|_| ERR)
}

/// A file label: 1-128 printable ASCII characters without spaces.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Label(String);

impl Label {
    pub fn new(label: &str) -> Result<Self, PolicyError> {
        let ok = (1..=MAX_LABEL_LEN).contains(&label.len())
            && label.bytes().all(|b| (0x21..=0x7e).contains(&b));
        if ok {
            Ok(Label(label.to_owned()))
        } else {
            Err(PolicyError(
                "label must be 1-128 printable ASCII characters without spaces",
            ))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// KEK for a `device2` slot: HKDF-SHA-384(app_lock_kek || device_secret,
/// salt = vault_id, info = "proxion-gateway-kek-v1").
pub fn derive_device2_kek(
    app_lock_kek: &[u8],
    device_secret: &[u8],
    vault_id: &[u8; VAULT_ID_LEN],
) -> Result<Key, PolicyError> {
    let a = key_from(app_lock_kek, "app_lock_kek must be 32 bytes")?;
    let d = key_from(device_secret, "device_secret must be 32 bytes")?;
    let mut ikm = Zeroizing::new(Vec::with_capacity(2 * KEY_LEN));
    ikm.extend_from_slice(a);
    ikm.extend_from_slice(d);
    prim::hkdf_sha384(&ikm, Some(vault_id), &[DEVICE2_KEK_INFO]).ok_or(PolicyError("hkdf failed"))
}

/// KEK for a moved data dir bundle: HKDF-SHA-384(hmac_out, salt = vault_id ||
/// bundle_id, info = "proxion-transfer-kek-v1").
pub fn transfer_kek(
    hmac_out: &[u8],
    vault_id: &[u8; VAULT_ID_LEN],
    bundle_id: &[u8],
) -> Result<Key, PolicyError> {
    let h = key_from(hmac_out, "hmac_out must be 32 bytes")?;
    let bundle: &[u8; BUNDLE_ID_LEN] = bundle_id
        .try_into()
        .map_err(|_| PolicyError("bundle_id must be 16 bytes"))?;
    let mut salt = Vec::with_capacity(VAULT_ID_LEN + BUNDLE_ID_LEN);
    salt.extend_from_slice(vault_id);
    salt.extend_from_slice(bundle);
    prim::hkdf_sha384(h, Some(&salt), &[TRANSFER_KEK_INFO]).ok_or(PolicyError("hkdf failed"))
}

/// A 32-byte subkey of the DEK: HKDF-SHA-384(dek, no salt,
/// info = "proxion-gateway-subkey-v1:" || label).
pub fn subkey(dek: &[u8], label: &Label) -> Result<Key, PolicyError> {
    let dek = key_from(dek, "dek must be 32 bytes")?;
    prim::hkdf_sha384(dek, None, &[SUBKEY_INFO_PREFIX, label.0.as_bytes()])
        .ok_or(PolicyError("hkdf failed"))
}

fn file_key(dek: &[u8], label: &Label) -> Result<Key, PolicyError> {
    // As in the Python, "file:" + label must itself be a valid label, so file
    // labels are limited to 123 characters.
    subkey(dek, &Label::new(&format!("file:{}", label.0))?)
}

fn sealed_aad(label: &Label) -> Vec<u8> {
    let mut aad = SEALED_MAGIC.to_vec();
    aad.extend_from_slice(label.0.as_bytes());
    aad
}

/// `PXS1 || nonce || AES-256-GCM(subkey(dek, "file:" + label), aad = PXS1 || label)`.
pub fn seal_bytes(data: &[u8], dek: &[u8], label: &Label) -> Result<Vec<u8>, PolicyError> {
    let key = file_key(dek, label)?;
    let nonce: [u8; NONCE_LEN] = prim::random().ok_or(PolicyError("no randomness"))?;
    seal_bytes_with_nonce(data, &key, label, &nonce)
}

fn seal_bytes_with_nonce(
    data: &[u8],
    key: &[u8; KEY_LEN],
    label: &Label,
    nonce: &[u8; NONCE_LEN],
) -> Result<Vec<u8>, PolicyError> {
    let ct = prim::aes_gcm_seal(key, nonce, &sealed_aad(label), data)
        .ok_or(PolicyError("seal failed"))?;
    let mut out = Vec::with_capacity(4 + NONCE_LEN + ct.len());
    out.extend_from_slice(SEALED_MAGIC);
    out.extend_from_slice(nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Open a PXS1 blob. Truncated, tampered, wrong key or wrong label: `VaultError`.
pub fn open_bytes(
    blob: &[u8],
    dek: &[u8],
    label: &Label,
) -> Result<Zeroizing<Vec<u8>>, VaultError> {
    if blob.len() < SEALED_MAGIC.len() + NONCE_LEN + TAG_LEN
        || blob.get(..4) != Some(&SEALED_MAGIC[..])
    {
        return Err(VaultError);
    }
    let key = file_key(dek, label).map_err(|_| VaultError)?;
    let nonce: &[u8; NONCE_LEN] = blob
        .get(4..4 + NONCE_LEN)
        .and_then(|n| n.try_into().ok())
        .ok_or(VaultError)?;
    let ct = blob.get(4 + NONCE_LEN..).ok_or(VaultError)?;
    prim::aes_gcm_open(&key, nonce, &sealed_aad(label), ct).ok_or(VaultError)
}

pub fn is_sealed_blob(data: &[u8]) -> bool {
    data.get(..4) == Some(&SEALED_MAGIC[..])
}

/// The SQLCipher raw key, `subkey(dek, "sqlcipher")`.
pub fn sqlcipher_key(dek: &[u8]) -> Result<Key, PolicyError> {
    subkey(dek, &Label(SQLCIPHER_SUBKEY.to_owned()))
}

/// The LocalStore secret wrap key, `subkey(dek, "localstore-wrap-v1")`.
pub fn localstore_wrap_key(dek: &[u8]) -> Result<Key, PolicyError> {
    subkey(dek, &Label(LOCALSTORE_WRAP_SUBKEY.to_owned()))
}

fn bind_bytes(bind: &str) -> Result<Vec<u8>, PolicyError> {
    let raw = bind.as_bytes();
    if raw.len() > BIND_MAX {
        return Err(PolicyError("binding name too long"));
    }
    let mut out = (raw.len() as u16).to_be_bytes().to_vec();
    out.extend_from_slice(raw);
    Ok(out)
}

/// Seals data-dir files under one DEK with a binding name (normally the file
/// name), like `data_seal.DataSealer`: the plaintext is
/// `len(bind) as u16 BE || bind || data`. Holds its own copy of the DEK.
pub struct DataSealer {
    dek: Key,
}

impl DataSealer {
    pub fn new(dek: &[u8]) -> Result<Self, PolicyError> {
        let k = key_from(dek, "DEK must be 32 bytes")?;
        Ok(DataSealer {
            dek: Zeroizing::new(*k),
        })
    }

    pub fn subkey(&self, label: &Label) -> Result<Key, PolicyError> {
        subkey(&self.dek[..], label)
    }

    pub fn seal(&self, data: &[u8], label: &Label, bind: &str) -> Result<Vec<u8>, PolicyError> {
        let bind = bind_bytes(bind)?;
        let mut plain = Zeroizing::new(Vec::with_capacity(bind.len() + data.len()));
        plain.extend_from_slice(&bind);
        plain.extend_from_slice(data);
        seal_bytes(&plain, &self.dek[..], label)
    }

    pub fn open(
        &self,
        blob: &[u8],
        label: &Label,
        bind: &str,
    ) -> Result<Zeroizing<Vec<u8>>, VaultError> {
        let plain = open_bytes(blob, &self.dek[..], label)?;
        let want = bind_bytes(bind).map_err(|_| VaultError)?;
        match plain.get(..want.len()) {
            Some(p) if p == want.as_slice() => Ok(Zeroizing::new(
                plain.get(want.len()..).unwrap_or_default().to_vec(),
            )),
            _ => Err(VaultError),
        }
    }
}

#[cfg(test)]
pub(crate) fn seal_bytes_deterministic(
    data: &[u8],
    dek: &[u8],
    label: &Label,
    nonce: &[u8; NONCE_LEN],
) -> Vec<u8> {
    let key = file_key(dek, label).unwrap();
    seal_bytes_with_nonce(data, &key, label, nonce).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert!(Label::new("outbox").is_ok());
        assert!(Label::new("").is_err());
        assert!(Label::new("a b").is_err());
        assert!(Label::new("é").is_err());
        assert!(Label::new(&"x".repeat(128)).is_ok());
        assert!(Label::new(&"x".repeat(129)).is_err());
    }

    #[test]
    fn seal_roundtrip_and_refusals() {
        let dek = [7u8; 32];
        let lab = Label::new("blocklist").unwrap();
        let blob = seal_bytes(b"hello", &dek, &lab).unwrap();
        assert_eq!(&open_bytes(&blob, &dek, &lab).unwrap()[..], b"hello");
        assert!(open_bytes(&blob, &dek, &Label::new("other").unwrap()).is_err());
        assert!(open_bytes(&blob, &[8u8; 32], &lab).is_err());
        assert!(open_bytes(&blob[..blob.len() - 1], &dek, &lab).is_err());
        assert!(open_bytes(&blob[..31], &dek, &lab).is_err());
        let mut t = blob.clone();
        t[0] = b'Q';
        assert!(open_bytes(&t, &dek, &lab).is_err());
        let s = DataSealer::new(&dek).unwrap();
        let b = s.seal(b"x", &lab, "file.json").unwrap();
        assert_eq!(&s.open(&b, &lab, "file.json").unwrap()[..], b"x");
        assert!(s.open(&b, &lab, "other.json").is_err());
    }

    #[test]
    fn vault_id_text() {
        assert_eq!(
            vault_id_from_b64u("AAAAAAAAAAAAAAAAAAAAAA").unwrap(),
            [0u8; 16]
        );
        assert!(vault_id_from_b64u("AAAAAAAAAAAAAAAAAAAAAB").is_err());
        assert!(vault_id_from_b64u("AAAA").is_err());
    }
}
