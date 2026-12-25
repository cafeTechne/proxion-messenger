//! Signed inbound key descriptors and the ML-DSA-87 key binding, as
//! `relay_envelope.py` (docs/RELAY_ENVELOPE.md).
//!
//! A descriptor (version 2) is signed over `"proxion-inbound-key-v2" || 0x00
//! || canonical_json(body)` with Ed25519 (the did:key) and ML-DSA-87. The
//! binding (version 2) signs `"proxion-pq-sig-bind-v2" || 0x00 || did || 0x00
//! || pq_sig_pub` with both keys. ML-DSA uses the empty context: the domain is
//! the message prefix.

use serde_json::{Map, Value};

use crate::didkey::did_to_pub_key;
use crate::envelope::{int_in, unb64u};
use crate::error::EnvelopeError;
use crate::mldsa::{self, Ed25519Key, MlDsa87Key, MLDSA87_PUB_BYTES, MLDSA87_SIG_BYTES};
use crate::pq_kem::MLKEM1024_P384_PUB_BYTES;
use crate::{b64, json};

pub const DESCRIPTOR_DOMAIN: &str = "proxion-inbound-key-v2";
pub const DESCRIPTOR_ALG: &str = "MLKEM1024-P384";
pub const DESCRIPTOR_VERSION: i64 = 2;
pub const MAX_DESCRIPTOR_VALIDITY: i64 = 32 * 86400;
pub const DESCRIPTOR_SKEW: i64 = 300;
pub const BIND_DOMAIN: &str = "proxion-pq-sig-bind-v2";
pub const BIND_VERSION: i64 = 2;
pub const ED25519_SIG_BYTES: usize = 64;
const MAX_TIME: i64 = json::MAX_SAFE_INT;
const MAX_EPOCH: i64 = u32::MAX as i64;
const DESCRIPTOR_FIELDS: [&str; 8] = [
    "v",
    "did",
    "alg",
    "epoch",
    "not_before",
    "not_after",
    "pub",
    "caps",
];

/// The gateway's signing identity: Ed25519 and the ML-DSA-87 key derived from it.
pub struct GatewaySigner {
    pub did: String,
    ed: Ed25519Key,
    pq: MlDsa87Key,
}

impl GatewaySigner {
    pub fn from_ed25519_seed(seed: &[u8]) -> Option<Self> {
        let ed = Ed25519Key::from_seed(seed)?;
        let pq = MlDsa87Key::from_seed(&mldsa::derive_mldsa87_seed(seed)?[..])?;
        Some(GatewaySigner {
            did: crate::didkey::pub_key_to_did(&ed.public_key()),
            ed,
            pq,
        })
    }

    pub fn pq_sig_pub(&self) -> Vec<u8> {
        self.pq.public_key()
    }

    /// `{"v": 2, "ed25519": sig, "mldsa87": sig}` over the did and the ML-DSA public key.
    pub fn pq_sig_binding(&self) -> Option<Value> {
        let msg = bind_message(&self.did, &self.pq.public_key());
        let mut m = Map::new();
        m.insert("v".into(), Value::from(BIND_VERSION));
        m.insert(
            "ed25519".into(),
            Value::String(b64::encode(&self.ed.sign(&msg))),
        );
        m.insert(
            "mldsa87".into(),
            Value::String(b64::encode(&self.pq.sign(&msg)?)),
        );
        Some(Value::Object(m))
    }

    /// A signed inbound key descriptor.
    pub fn build_descriptor(
        &self,
        epoch: u32,
        not_before: i64,
        not_after: i64,
        inbound_pub: &[u8],
    ) -> Result<Value, EnvelopeError> {
        if inbound_pub.len() != MLKEM1024_P384_PUB_BYTES {
            return Err(EnvelopeError);
        }
        if !(0 <= not_before && not_before < not_after && not_after <= MAX_TIME)
            || not_after - not_before > MAX_DESCRIPTOR_VALIDITY
        {
            return Err(EnvelopeError);
        }
        let mut caps = Map::new();
        caps.insert("pxe".into(), Value::from(1));
        let mut body = Map::new();
        body.insert("v".into(), Value::from(DESCRIPTOR_VERSION));
        body.insert("did".into(), Value::String(self.did.clone()));
        body.insert("alg".into(), Value::String(DESCRIPTOR_ALG.into()));
        body.insert("epoch".into(), Value::from(epoch));
        body.insert("not_before".into(), Value::from(not_before));
        body.insert("not_after".into(), Value::from(not_after));
        body.insert("pub".into(), Value::String(b64::encode(inbound_pub)));
        body.insert("caps".into(), Value::Object(caps));
        let msg = descriptor_message(&Value::Object(body.clone()))?;
        body.insert(
            "sig".into(),
            Value::String(b64::encode(&self.ed.sign(&msg))),
        );
        let pq_sig = self.pq.sign(&msg).ok_or(EnvelopeError)?;
        body.insert("pq_sig".into(), Value::String(b64::encode(&pq_sig)));
        Ok(Value::Object(body))
    }
}

pub fn bind_message(did: &str, pq_sig_pub: &[u8]) -> Vec<u8> {
    let mut m = BIND_DOMAIN.as_bytes().to_vec();
    m.push(0);
    m.extend_from_slice(did.as_bytes());
    m.push(0);
    m.extend_from_slice(pq_sig_pub);
    m
}

/// `"proxion-inbound-key-v2" || 0x00 || canonical_json(body)`.
pub fn descriptor_message(body: &Value) -> Result<Vec<u8>, EnvelopeError> {
    let mut m = DESCRIPTOR_DOMAIN.as_bytes().to_vec();
    m.push(0);
    m.extend_from_slice(&json::canonical(body).ok_or(EnvelopeError)?);
    Ok(m)
}

/// Whether `pq_sig_pub_b64u` is the ML-DSA-87 key of the identity `did`.
pub fn verify_pq_sig_binding(did: &str, pq_sig_pub_b64u: &Value, binding: &Value) -> bool {
    let check = || -> Result<bool, EnvelopeError> {
        let b = binding.as_object().ok_or(EnvelopeError)?;
        if b.len() != 3
            || b.get("v")
                .and_then(|v| int_in(v, BIND_VERSION, BIND_VERSION))
                .is_none()
        {
            return Ok(false);
        }
        let (Some(ed), Some(pq)) = (b.get("ed25519"), b.get("mldsa87")) else {
            return Ok(false);
        };
        let pq_pub = unb64u(pq_sig_pub_b64u, 4 * MLDSA87_PUB_BYTES)?;
        let ed_sig = unb64u(ed, 128)?;
        let pq_sig = unb64u(pq, 2 * MLDSA87_SIG_BYTES)?;
        if pq_pub.len() != MLDSA87_PUB_BYTES
            || ed_sig.len() != ED25519_SIG_BYTES
            || pq_sig.len() != MLDSA87_SIG_BYTES
        {
            return Ok(false);
        }
        let msg = bind_message(did, &pq_pub);
        let ed_pub = did_to_pub_key(did).ok_or(EnvelopeError)?;
        Ok(mldsa::ed25519_verify(&ed_pub, &msg, &ed_sig) && mldsa::verify(&pq_pub, &msg, &pq_sig))
    };
    check().unwrap_or(false)
}

/// Verify a descriptor against the sender's pins -> `(epoch, inbound_pub)`.
///
/// Both signatures must verify, the did must be the pinned did, `now` must
/// lie in the validity window (with [`DESCRIPTOR_SKEW`] either side), and the
/// epoch must not be older than `last_epoch`.
pub fn verify_descriptor(
    desc: &Value,
    pinned_did: &str,
    pinned_pq_sig_pub: &[u8],
    now: i64,
    last_epoch: Option<u32>,
) -> Result<(u32, Vec<u8>), EnvelopeError> {
    let d = desc.as_object().ok_or(EnvelopeError)?;
    if d.len() != DESCRIPTOR_FIELDS.len() + 2
        || !DESCRIPTOR_FIELDS
            .iter()
            .chain(["sig", "pq_sig"].iter())
            .all(|k| d.contains_key(*k))
    {
        return Err(EnvelopeError);
    }
    let field = |k: &str| d.get(k).ok_or(EnvelopeError);
    let mut body = Map::new();
    for k in DESCRIPTOR_FIELDS {
        body.insert(k.to_owned(), field(k)?.clone());
    }
    if int_in(field("v")?, DESCRIPTOR_VERSION, DESCRIPTOR_VERSION).is_none() {
        return Err(EnvelopeError);
    }
    if field("did")?.as_str() != Some(pinned_did) || field("alg")?.as_str() != Some(DESCRIPTOR_ALG)
    {
        return Err(EnvelopeError);
    }
    let epoch = int_in(field("epoch")?, 0, MAX_EPOCH).ok_or(EnvelopeError)?;
    let nb = int_in(field("not_before")?, 0, MAX_TIME).ok_or(EnvelopeError)?;
    let na = int_in(field("not_after")?, 0, MAX_TIME).ok_or(EnvelopeError)?;
    if nb >= na || na - nb > MAX_DESCRIPTOR_VALIDITY {
        return Err(EnvelopeError);
    }
    let caps = field("caps")?.as_object().ok_or(EnvelopeError)?;
    if caps.get("pxe").and_then(|v| int_in(v, 1, 1)).is_none() {
        return Err(EnvelopeError);
    }
    if caps
        .values()
        .any(|v| int_in(v, 0, i64::from(i32::MAX)).is_none())
    {
        return Err(EnvelopeError);
    }
    let public = unb64u(field("pub")?, 4 * MLKEM1024_P384_PUB_BYTES)?;
    if public.len() != MLKEM1024_P384_PUB_BYTES {
        return Err(EnvelopeError);
    }
    let ed_sig = unb64u(field("sig")?, 128)?;
    let pq_sig = unb64u(field("pq_sig")?, 2 * MLDSA87_SIG_BYTES)?;
    if ed_sig.len() != ED25519_SIG_BYTES || pq_sig.len() != MLDSA87_SIG_BYTES {
        return Err(EnvelopeError);
    }
    let msg = descriptor_message(&Value::Object(body))?;
    let ed_pub = did_to_pub_key(pinned_did).ok_or(EnvelopeError)?;
    if !mldsa::ed25519_verify(&ed_pub, &msg, &ed_sig) {
        return Err(EnvelopeError);
    }
    if !mldsa::verify(pinned_pq_sig_pub, &msg, &pq_sig) {
        return Err(EnvelopeError);
    }
    if !(nb - DESCRIPTOR_SKEW <= now && now < na + DESCRIPTOR_SKEW) {
        return Err(EnvelopeError);
    }
    let epoch = u32::try_from(epoch).map_err(|_| EnvelopeError)?;
    if last_epoch.is_some_and(|last| epoch < last) {
        return Err(EnvelopeError);
    }
    Ok((epoch, public))
}
