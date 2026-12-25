//! PXE1 relay envelope, byte-compatible with `relay_envelope.py`
//! (specification: docs/RELAY_ENVELOPE.md).
//!
//! Box layout: `"PXE1" || epoch u32 BE || kem_ct (1665) || nonce (12) ||
//! AES-256-GCM(key, plain, aad)`, where the plaintext is the inner JSON, a
//! 0x80 marker and zero padding up to the smallest bucket that fits. Every
//! failure is the single opaque [`EnvelopeError`].

use aws_lc_rs::hmac;
use serde_json::{Map, Value};
use zeroize::Zeroizing;

use crate::error::EnvelopeError;
use crate::pq_kem::{
    kem1024_decapsulate, kem1024_encapsulate, MLKEM1024_P384_CT_BYTES, MLKEM1024_P384_PUB_BYTES,
    MLKEM1024_P384_SEED_BYTES,
};
use crate::{b64, json, prim};

pub const MAGIC: &[u8; 4] = b"PXE1";
pub const HKDF_INFO: &[u8] = b"proxion-relay-envelope-v1";
pub const NONCE_BYTES: usize = 12;
pub const TAG_BYTES: usize = 16;
pub const BUCKETS: [usize; 5] = [1024, 4 * 1024, 16 * 1024, 64 * 1024, 128 * 1024];
pub const MAX_INNER_BYTES: usize = 128 * 1024 - 1;
const BOX_FIXED: usize = 4 + 4 + MLKEM1024_P384_CT_BYTES + NONCE_BYTES + TAG_BYTES;
pub const MAX_BOX_CHARS: usize = ((BOX_FIXED + 128 * 1024) * 4).div_ceil(3);
pub const ADM_BYTES: usize = 16;
pub const ADM_KEY_BYTES: usize = 32;
pub const ADM_LABEL: &[u8] = b"PXE1-adm";
pub const MAX_INNER_DEPTH: usize = 32;
pub const ROUTES: [&str; 5] = [
    "/relay",
    "/relay/receipt",
    "/invite",
    "/invite/decline",
    "/invite/withdraw",
];

/// Strict unpadded base64url decode with the Python's rules: a non-empty
/// string of at most `max_chars` characters, canonical.
pub fn unb64u(v: &Value, max_chars: usize) -> Result<Vec<u8>, EnvelopeError> {
    let s = v.as_str().ok_or(EnvelopeError)?;
    if s.is_empty() || s.len() > max_chars {
        return Err(EnvelopeError);
    }
    b64::decode(s).ok_or(EnvelopeError)
}

/// A JSON integer in `lo..=hi` (not a float, not a bool).
pub(crate) fn int_in(v: &Value, lo: i64, hi: i64) -> Option<i64> {
    let n = v.as_number()?;
    // A u64 above i64::MAX is outside every range this crate checks.
    let i = n.as_i64()?;
    (lo..=hi).contains(&i).then_some(i)
}

fn bucket_for(n: usize) -> Result<usize, EnvelopeError> {
    BUCKETS
        .iter()
        .copied()
        .find(|&b| n < b)
        .ok_or(EnvelopeError)
}

fn box_bucket(box_len: usize) -> Option<usize> {
    BUCKETS.iter().copied().find(|&b| BOX_FIXED + b == box_len)
}

fn derive_key(
    ss: &[u8],
    kem_ct: &[u8],
    inbound_pub: &[u8],
) -> Result<Zeroizing<[u8; 32]>, EnvelopeError> {
    let mut salt = MAGIC.to_vec();
    salt.extend_from_slice(kem_ct);
    let digest = prim::sha384(inbound_pub);
    prim::hkdf_sha384(ss, Some(&salt), &[HKDF_INFO, &digest]).ok_or(EnvelopeError)
}

/// `MAGIC || len(did) u16 || did || epoch u32 || eph u8 || kem_ct || bucket u32`.
fn aad(
    recipient_did: &str,
    epoch: u32,
    eph: u8,
    kem_ct: &[u8],
    bucket: usize,
) -> Result<Vec<u8>, EnvelopeError> {
    let did = recipient_did.as_bytes();
    let did_len = u16::try_from(did.len()).map_err(|_| EnvelopeError)?;
    let bucket = u32::try_from(bucket).map_err(|_| EnvelopeError)?;
    let mut out = Vec::with_capacity(4 + 2 + did.len() + 5 + kem_ct.len() + 4);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&did_len.to_be_bytes());
    out.extend_from_slice(did);
    out.extend_from_slice(&epoch.to_be_bytes());
    out.push(eph);
    out.extend_from_slice(kem_ct);
    out.extend_from_slice(&bucket.to_be_bytes());
    Ok(out)
}

fn refuse_nested(inner: &Map<String, Value>) -> Result<(), EnvelopeError> {
    if inner.contains_key("pxe")
        || inner.get("content_type").and_then(Value::as_str) == Some("sealed_dm")
    {
        return Err(EnvelopeError);
    }
    Ok(())
}

/// The inner JSON bytes for `inner` plus `"route"`, as `_encode_inner`.
pub fn encode_inner(
    inner: &Map<String, Value>,
    route: &str,
) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
    if !ROUTES.contains(&route) || inner.contains_key("route") {
        return Err(EnvelopeError);
    }
    refuse_nested(inner)?;
    let mut body = inner.clone();
    body.insert("route".to_owned(), Value::String(route.to_owned()));
    if json::object_too_deep(&body, MAX_INNER_DEPTH) {
        return Err(EnvelopeError);
    }
    let raw = json::dumps_compact(&Value::Object(body)).ok_or(EnvelopeError)?;
    if raw.len() > MAX_INNER_BYTES {
        return Err(EnvelopeError);
    }
    Ok(raw)
}

/// The box from a given encapsulation and nonce (deterministic; for vectors).
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_with(
    inner_json: &[u8],
    recipient_did: &str,
    epoch: u32,
    eph: u8,
    inbound_pub: &[u8],
    kem_ct: &[u8],
    ss: &[u8],
    nonce: &[u8; NONCE_BYTES],
) -> Result<Vec<u8>, EnvelopeError> {
    let bucket = bucket_for(inner_json.len())?;
    let mut plain = Zeroizing::new(Vec::with_capacity(bucket));
    plain.extend_from_slice(inner_json);
    plain.push(0x80);
    plain.resize(bucket, 0);
    let key = derive_key(ss, kem_ct, inbound_pub)?;
    let ct = prim::aes_gcm_seal(
        &key,
        nonce,
        &aad(recipient_did, epoch, eph, kem_ct, bucket)?,
        &plain,
    )
    .ok_or(EnvelopeError)?;
    let mut out = Vec::with_capacity(8 + kem_ct.len() + NONCE_BYTES + ct.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&epoch.to_be_bytes());
    out.extend_from_slice(kem_ct);
    out.extend_from_slice(nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Seal relay JSON `inner` for `route` to the recipient's inbound key of
/// `epoch`. `eph = 1` marks a droppable relay; `adm` is the 16-byte admission
/// tag carried outside the box. Returns the outer object
/// `{"pxe":1,"epoch":..,"eph":..,["adm":..,]"box":..}`.
pub fn seal(
    inner: &Map<String, Value>,
    route: &str,
    recipient_did: &str,
    epoch: u32,
    inbound_pub: &[u8],
    eph: u8,
    adm: Option<&[u8]>,
) -> Result<Value, EnvelopeError> {
    if eph > 1
        || !recipient_did.starts_with("did:key:")
        || inbound_pub.len() != MLKEM1024_P384_PUB_BYTES
    {
        return Err(EnvelopeError);
    }
    if adm.is_some_and(|a| a.len() != ADM_BYTES) {
        return Err(EnvelopeError);
    }
    let inner_json = encode_inner(inner, route)?;
    let (kem_ct, ss) = kem1024_encapsulate(inbound_pub).map_err(|_| EnvelopeError)?;
    let nonce: [u8; NONCE_BYTES] = prim::random().ok_or(EnvelopeError)?;
    let sealed = seal_with(
        &inner_json,
        recipient_did,
        epoch,
        eph,
        inbound_pub,
        &kem_ct,
        &ss[..],
        &nonce,
    )?;
    let mut outer = Map::new();
    outer.insert("pxe".to_owned(), Value::from(1));
    outer.insert("epoch".to_owned(), Value::from(epoch));
    outer.insert("eph".to_owned(), Value::from(eph));
    if let Some(a) = adm {
        outer.insert("adm".to_owned(), Value::String(b64::encode(a)));
    }
    outer.insert("box".to_owned(), Value::String(b64::encode(&sealed)));
    Ok(Value::Object(outer))
}

/// The admission tag of a sealed box for `epoch`:
/// `HMAC-SHA-384(key, "PXE1-adm" || u32 BE epoch || SHA-384(box))[:16]`.
/// `sealed_box` is the decoded `box` member.
pub fn admission_tag(key: &[u8; ADM_KEY_BYTES], epoch: u32, sealed_box: &[u8]) -> [u8; ADM_BYTES] {
    let digest = prim::sha384(sealed_box);
    let mut ctx = hmac::Context::with_key(&hmac::Key::new(hmac::HMAC_SHA384, key));
    ctx.update(ADM_LABEL);
    ctx.update(&epoch.to_be_bytes());
    ctx.update(&digest);
    let tag = ctx.sign();
    let mut out = [0u8; ADM_BYTES];
    for (o, t) in out.iter_mut().zip(tag.as_ref()) {
        *o = *t;
    }
    out
}

/// The checked outer object of an envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outer {
    pub epoch: u32,
    pub eph: u8,
    pub adm: Option<[u8; ADM_BYTES]>,
    pub sealed: Vec<u8>,
}

/// Check the outer object's shape. No key needed: a locked gateway runs this
/// before it stores an envelope.
pub fn parse_outer(outer: &Value) -> Result<Outer, EnvelopeError> {
    let o = outer.as_object().ok_or(EnvelopeError)?;
    for k in o.keys() {
        if !matches!(k.as_str(), "pxe" | "epoch" | "eph" | "box" | "adm") {
            return Err(EnvelopeError);
        }
    }
    let field = |k: &str| o.get(k).ok_or(EnvelopeError);
    if int_in(field("pxe")?, 1, 1).is_none() {
        return Err(EnvelopeError);
    }
    let epoch = int_in(field("epoch")?, 0, i64::from(u32::MAX)).ok_or(EnvelopeError)?;
    let eph = int_in(field("eph")?, 0, 1).ok_or(EnvelopeError)?;
    let adm = match o.get("adm") {
        None => None,
        Some(v) => {
            let raw = unb64u(v, (ADM_BYTES * 4).div_ceil(3))?;
            Some(<[u8; ADM_BYTES]>::try_from(raw.as_slice()).map_err(|_| EnvelopeError)?)
        }
    };
    let sealed = unb64u(field("box")?, MAX_BOX_CHARS)?;
    if box_bucket(sealed.len()).is_none() || sealed.get(..4) != Some(&MAGIC[..]) {
        return Err(EnvelopeError);
    }
    let epoch = u32::try_from(epoch).map_err(|_| EnvelopeError)?;
    if sealed.get(4..8) != Some(&epoch.to_be_bytes()[..]) {
        return Err(EnvelopeError);
    }
    Ok(Outer {
        epoch,
        eph: eph as u8,
        adm,
        sealed,
    })
}

/// The recipient's inbound key for one epoch.
pub struct InboundKey<'a> {
    pub seed: &'a [u8],
    pub public: &'a [u8],
}

/// Open `outer` -> `(route, inner)`; `inner` no longer holds `"route"`.
/// `keys` maps an epoch to the inbound key of that epoch.
pub fn open_envelope<'a, F>(
    outer: &Value,
    recipient_did: &str,
    keys: F,
) -> Result<(String, Map<String, Value>), EnvelopeError>
where
    F: FnOnce(u32) -> Option<InboundKey<'a>>,
{
    let o = parse_outer(outer)?;
    let key = keys(o.epoch).ok_or(EnvelopeError)?;
    if key.seed.len() != MLKEM1024_P384_SEED_BYTES || key.public.len() != MLKEM1024_P384_PUB_BYTES {
        return Err(EnvelopeError);
    }
    let bucket = box_bucket(o.sealed.len()).ok_or(EnvelopeError)?;
    let kem_ct = o
        .sealed
        .get(8..8 + MLKEM1024_P384_CT_BYTES)
        .ok_or(EnvelopeError)?;
    let nonce_at = 8 + MLKEM1024_P384_CT_BYTES;
    let nonce: &[u8; NONCE_BYTES] = o
        .sealed
        .get(nonce_at..nonce_at + NONCE_BYTES)
        .and_then(|n| n.try_into().ok())
        .ok_or(EnvelopeError)?;
    let ct = o
        .sealed
        .get(nonce_at + NONCE_BYTES..)
        .ok_or(EnvelopeError)?;
    let ss = kem1024_decapsulate(kem_ct, key.seed).map_err(|_| EnvelopeError)?;
    let k = derive_key(&ss[..], kem_ct, key.public)?;
    let plain = prim::aes_gcm_open(
        &k,
        nonce,
        &aad(recipient_did, o.epoch, o.eph, kem_ct, bucket)?,
        ct,
    )
    .ok_or(EnvelopeError)?;
    let end = plain.iter().rposition(|&b| b != 0).ok_or(EnvelopeError)?;
    if plain.get(end) != Some(&0x80) {
        return Err(EnvelopeError);
    }
    let inner_json = plain.get(..end).ok_or(EnvelopeError)?;
    if bucket != bucket_for(inner_json.len())? {
        return Err(EnvelopeError); // padded beyond the smallest bucket that fits
    }
    let Value::Object(mut inner) = json::parse_strict(inner_json).ok_or(EnvelopeError)? else {
        return Err(EnvelopeError);
    };
    if json::object_too_deep(&inner, MAX_INNER_DEPTH) {
        return Err(EnvelopeError);
    }
    let route = match inner.shift_remove("route") {
        Some(Value::String(r)) if ROUTES.contains(&r.as_str()) => r,
        _ => return Err(EnvelopeError),
    };
    refuse_nested(&inner)?;
    Ok((route, inner))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
pub(crate) mod tests_support {
    pub(crate) fn derive_key(ss: &[u8], kem_ct: &[u8], public: &[u8]) -> Vec<u8> {
        super::derive_key(ss, kem_ct, public).unwrap().to_vec()
    }
    pub(crate) fn aad(did: &str, epoch: u32, eph: u8, kem_ct: &[u8], bucket: usize) -> Vec<u8> {
        super::aad(did, epoch, eph, kem_ct, bucket).unwrap()
    }
}
