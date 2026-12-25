//! CNSA 2.0 hybrid KEM MLKEM1024-P384 (draft-irtf-cfrg-concrete-hybrid-kems),
//! byte-compatible with `pq_kem.py`.
//!
//! The private key is a 32-byte seed. `SHAKE256(seed)` gives 112 bytes: the
//! first 64 are the ML-KEM-1024 seed (`d || z`), the last 48 are the P-384
//! scalar (big-endian; zero or >= n is refused, as in the Python). The shared
//! secret is `SHA3-256(ss_pq || ss_ec || ct_ec || pk_ec || "MLKEM1024-P384")`.

use aws_lc_rs::agreement::{self, PrivateKey, UnparsedPublicKey, ECDH_P384};
use aws_lc_rs::kem::{Ciphertext, DecapsulationKey, EncapsulationKey, ML_KEM_1024};
use zeroize::Zeroizing;

use crate::error::KemError;
use crate::{ffi, prim};

pub const MLKEM1024_PUB_BYTES: usize = 1568;
pub const MLKEM1024_CT_BYTES: usize = 1568;
pub const P384_SCALAR_BYTES: usize = 48;
pub const P384_POINT_BYTES: usize = 97;
pub const MLKEM1024_P384_PUB_BYTES: usize = MLKEM1024_PUB_BYTES + P384_POINT_BYTES;
pub const MLKEM1024_P384_CT_BYTES: usize = MLKEM1024_CT_BYTES + P384_POINT_BYTES;
pub const MLKEM1024_P384_SEED_BYTES: usize = 32;
pub const MLKEM1024_P384_SS_BYTES: usize = 32;

const LABEL: &[u8] = b"MLKEM1024-P384";
const P384_N: [u8; 48] = [
    0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
    0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xC7, 0x63, 0x4D, 0x81, 0xF4, 0x37, 0x2D, 0xDF,
    0x58, 0x1A, 0x0D, 0xB2, 0x48, 0xB0, 0xA7, 0x7A, 0xEC, 0xEC, 0x19, 0x6A, 0xCC, 0xC5, 0x29, 0x73,
];

pub type Seed = Zeroizing<[u8; MLKEM1024_P384_SEED_BYTES]>;
pub type SharedSecret = Zeroizing<[u8; MLKEM1024_P384_SS_BYTES]>;

/// The keys a seed expands to. Dropping it wipes the secret parts.
struct Expanded {
    mlkem_pub: Vec<u8>,
    mlkem_sk: Zeroizing<Vec<u8>>,
    ec_priv: PrivateKey,
    ec_pub: Vec<u8>,
}

fn expand_seed(seed: &[u8]) -> Result<Expanded, KemError> {
    if seed.len() != MLKEM1024_P384_SEED_BYTES {
        return Err(KemError);
    }
    let mut expanded = Zeroizing::new([0u8; 64 + P384_SCALAR_BYTES]);
    ffi::shake256(seed, &mut expanded[..]).ok_or(KemError)?;
    let mut mlkem_seed = Zeroizing::new([0u8; 64]);
    let mut scalar = Zeroizing::new([0u8; P384_SCALAR_BYTES]);
    mlkem_seed.copy_from_slice(expanded.get(..64).ok_or(KemError)?);
    scalar.copy_from_slice(expanded.get(64..).ok_or(KemError)?);
    // Public data (n) and a rejection that happens with probability ~2^-190;
    // a plain comparison is fine.
    if scalar.iter().all(|&b| b == 0) || scalar[..] >= P384_N[..] {
        return Err(KemError);
    }
    let (mlkem_pub, mlkem_sk) = ffi::mlkem1024_keypair_from_seed(&mlkem_seed).ok_or(KemError)?;
    let ec_priv = PrivateKey::from_private_key(&ECDH_P384, &scalar[..]).map_err(|_| KemError)?;
    let ec_pub = ec_priv
        .compute_public_key()
        .map_err(|_| KemError)?
        .as_ref()
        .to_vec();
    if ec_pub.len() != P384_POINT_BYTES {
        return Err(KemError);
    }
    Ok(Expanded {
        mlkem_pub,
        mlkem_sk,
        ec_priv,
        ec_pub,
    })
}

/// `SHA3-256(ss_pq || ss_ec || ct_ec || pk_ec || "MLKEM1024-P384")`.
pub fn combine(ss_pq: &[u8], ss_ec: &[u8], ct_ec: &[u8], pk_ec: &[u8]) -> SharedSecret {
    prim::sha3_256(&[ss_pq, ss_ec, ct_ec, pk_ec, LABEL])
}

fn ecdh(priv_key: &PrivateKey, peer: &[u8]) -> Result<Zeroizing<Vec<u8>>, KemError> {
    agreement::agree(
        priv_key,
        UnparsedPublicKey::new(&ECDH_P384, peer),
        KemError,
        |ss| Ok(Zeroizing::new(ss.to_vec())),
    )
}

/// `(public_key 1665 B, seed 32 B)`; a fresh random seed when `seed` is `None`.
pub fn kem1024_keypair(seed: Option<&[u8]>) -> Result<(Vec<u8>, Seed), KemError> {
    let mut sk_seed: Seed = Zeroizing::new([0u8; MLKEM1024_P384_SEED_BYTES]);
    match seed {
        Some(s) if s.len() == MLKEM1024_P384_SEED_BYTES => sk_seed.copy_from_slice(s),
        Some(_) => return Err(KemError),
        None => *sk_seed = prim::random().ok_or(KemError)?,
    }
    let ex = expand_seed(&sk_seed[..])?;
    let mut public = ex.mlkem_pub.clone();
    public.extend_from_slice(&ex.ec_pub);
    Ok((public, sk_seed))
}

/// Encapsulate to a 1665-byte public key -> `(ciphertext 1665 B, shared secret)`.
pub fn kem1024_encapsulate(public_key: &[u8]) -> Result<(Vec<u8>, SharedSecret), KemError> {
    if public_key.len() != MLKEM1024_P384_PUB_BYTES {
        return Err(KemError);
    }
    let (pk_pq, pk_ec) = public_key.split_at(MLKEM1024_PUB_BYTES);
    let ek = EncapsulationKey::new(&ML_KEM_1024, pk_pq).map_err(|_| KemError)?;
    let (ct_pq, ss_pq) = ek.encapsulate().map_err(|_| KemError)?;
    let eph = PrivateKey::generate(&ECDH_P384).map_err(|_| KemError)?;
    let ct_ec = eph
        .compute_public_key()
        .map_err(|_| KemError)?
        .as_ref()
        .to_vec();
    let ss_ec = ecdh(&eph, pk_ec)?;
    let ss = combine(ss_pq.as_ref(), &ss_ec, &ct_ec, pk_ec);
    let mut ct = ct_pq.as_ref().to_vec();
    ct.extend_from_slice(&ct_ec);
    if ct.len() != MLKEM1024_P384_CT_BYTES {
        return Err(KemError);
    }
    Ok((ct, ss))
}

/// Decapsulate a 1665-byte ciphertext with the 32-byte seed.
pub fn kem1024_decapsulate(
    cipher_text: &[u8],
    secret_key: &[u8],
) -> Result<SharedSecret, KemError> {
    if cipher_text.len() != MLKEM1024_P384_CT_BYTES {
        return Err(KemError);
    }
    let ex = expand_seed(secret_key)?;
    let (ct_pq, ct_ec) = cipher_text.split_at(MLKEM1024_CT_BYTES);
    let dk = DecapsulationKey::new(&ML_KEM_1024, &ex.mlkem_sk).map_err(|_| KemError)?;
    let ss_pq = dk
        .decapsulate(Ciphertext::from(ct_pq))
        .map_err(|_| KemError)?;
    let ss_ec = ecdh(&ex.ec_priv, ct_ec)?;
    Ok(combine(ss_pq.as_ref(), &ss_ec, ct_ec, &ex.ec_pub))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let (pk, seed) = kem1024_keypair(None).unwrap();
        assert_eq!(pk.len(), MLKEM1024_P384_PUB_BYTES);
        let (pk2, _) = kem1024_keypair(Some(&seed[..])).unwrap();
        assert_eq!(pk, pk2);
        let (ct, ss) = kem1024_encapsulate(&pk).unwrap();
        assert_eq!(*kem1024_decapsulate(&ct, &seed[..]).unwrap(), *ss);
    }

    #[test]
    fn refuses_bad_lengths_and_points() {
        assert!(kem1024_keypair(Some(&[0u8; 31])).is_err());
        assert!(kem1024_encapsulate(&[0u8; 10]).is_err());
        let (pk, seed) = kem1024_keypair(None).unwrap();
        let mut bad = pk.clone();
        bad[MLKEM1024_PUB_BYTES] = 0x05; // not an uncompressed point
        assert!(kem1024_encapsulate(&bad).is_err());
        let (mut ct, _) = kem1024_encapsulate(&pk).unwrap();
        ct[MLKEM1024_CT_BYTES + 5] ^= 1; // P-384 point off the curve
        assert!(kem1024_decapsulate(&ct, &seed[..]).is_err());
        assert!(kem1024_decapsulate(&ct[1..], &seed[..]).is_err());
    }
}
