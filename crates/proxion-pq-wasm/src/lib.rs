//! ML-KEM-1024 (FIPS 203) and ML-DSA-87 (FIPS 204) for the web client, as a
//! wasm32 module with a raw C ABI over RustCrypto's `ml-kem` and `ml-dsa`.
//!
//! The page never instantiates this module: `web/pq-worker.js` runs it in one
//! long-lived dedicated Worker, which also does the P-384 half of the
//! MLKEM1024-P384 hybrid with WebCrypto (the ECDH; the public point of a
//! seed-derived scalar is computed here with RustCrypto `p384`). ML-DSA signing keys are loaded once
//! into a handle table here and signed with by handle, so their expanded form
//! never exists in JavaScript memory. Every buffer freed through `free_buf`
//! and every key dropped from the table is zeroed first.
//!
//! The module takes no randomness: callers pass the seed, the encapsulation
//! message and nothing else. Signing is FIPS 204's deterministic variant, as
//! the web formats require (an exact retry resends identical bytes).
//!
//! Exports (all sizes fixed unless a length is passed; status 0 is success,
//! see [`Status`] for the rest; on failure every output is zeroed):
//!
//! - `alloc_buf(len) -> ptr`, `free_buf(ptr, len)`
//! - `mlkem1024_keygen(seed64, ek_out1568)`
//! - `mlkem1024_encaps(ek1568, m32, ct_out1568, ss_out32)`
//! - `mlkem1024_decaps(seed64, ct1568, ss_out32)`
//! - `hybrid_expand(seed32, mlkem_ek_out1568, ec_scalar_out48, ec_point_out97)`:
//!   SHAKE256 of the hybrid seed, split into the ML-KEM seed and the P-384
//!   scalar (zero or >= n is refused, as noble, Python and the native core
//!   do), and the scalar's uncompressed public point.
//! - `hybrid_decaps(seed32, ct_pq1568, ss_pq_out32, ec_scalar_out48)`
//! - `p384_public_point(ec_scalar48, ec_point_out97)`: the uncompressed public point
//!   of a scalar in [1, n).
//! - `hybrid_combine(ss_pq32, ss_ec48, ct_ec97, pk_ec97, out32)`:
//!   `SHA3-256(ss_pq || ss_ec || ct_ec || pk_ec || "MLKEM1024-P384")`.
//! - `mldsa87_keygen(seed32, pk_out2592)`
//! - `mldsa87_load(seed32) -> handle` (0 on failure; the seed is zeroed)
//! - `mldsa87_public(handle, pk_out2592)`
//! - `mldsa87_sign(handle, msg, msg_len, ctx, ctx_len, sig_out4627)`
//! - `mldsa87_vk_load(pk2592) -> handle`: a decoded public key, so repeated
//!   verifies against one peer skip expanding its matrix.
//! - `mldsa87_verify(handle, msg, msg_len, ctx, ctx_len, sig4627)`: status 0
//!   for a valid signature, `Invalid` otherwise.
//! - `key_free(handle)`

use core::cell::RefCell;
use ml_dsa::{EncodedVerifyingKey, MlDsa87, Signature, SigningKey, VerifyingKey};
use ml_kem::array::Array;
use ml_kem::{ml_kem_1024, Decapsulate, KeyExport};
use p384::elliptic_curve::sec1::ToSec1Point;
use sha3::{Digest, Sha3_256};
use shake::{ExtendableOutput, Shake256, Update, XofReader};
use std::alloc::{alloc_zeroed, dealloc, Layout};
use zeroize::{Zeroize, Zeroizing};

pub const MLKEM_SEED: usize = 64;
pub const MLKEM_EK: usize = 1568;
pub const MLKEM_CT: usize = 1568;
pub const SS: usize = 32;
pub const HYBRID_SEED: usize = 32;
pub const EC_SCALAR: usize = 48;
pub const EC_POINT: usize = 97;
pub const DSA_SEED: usize = 32;
pub const DSA_PK: usize = 2592;
pub const DSA_SIG: usize = 4627;
pub const MAX_CTX: usize = 255;
/// Keys the table holds at once; the Worker keeps far fewer.
pub const MAX_KEYS: usize = 256;

const LABEL: &[u8] = b"MLKEM1024-P384";
const P384_N: [u8; EC_SCALAR] = [
    0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
    0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xC7, 0x63, 0x4D, 0x81, 0xF4, 0x37, 0x2D, 0xDF,
    0x58, 0x1A, 0x0D, 0xB2, 0x48, 0xB0, 0xA7, 0x7A, 0xEC, 0xEC, 0x19, 0x6A, 0xCC, 0xC5, 0x29, 0x73,
];

/// Status codes returned through the C ABI.
#[repr(i32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Ok = 0,
    BadInput = 1,
    BadKey = 2,
    BadHandle = 3,
    Invalid = 4,
    Full = 5,
}

// ── safe core, also used by the native tests ────────────────────────────────

pub fn mlkem_keygen(seed: &[u8; MLKEM_SEED]) -> [u8; MLKEM_EK] {
    let dk = ml_kem_1024::DecapsulationKey::from_seed(Array(*seed));
    dk.encapsulation_key().to_bytes().0
}

pub fn mlkem_encaps(
    ek: &[u8; MLKEM_EK],
    m: &[u8; 32],
) -> Result<([u8; MLKEM_CT], Zeroizing<[u8; SS]>), Status> {
    let ek = ml_kem_1024::EncapsulationKey::new(&Array(*ek)).map_err(|_| Status::BadKey)?;
    let (ct, ss) = ek.encapsulate_deterministic(&Array(*m));
    Ok((ct.0, Zeroizing::new(ss.0)))
}

pub fn mlkem_decaps(seed: &[u8; MLKEM_SEED], ct: &[u8; MLKEM_CT]) -> Zeroizing<[u8; SS]> {
    let dk = ml_kem_1024::DecapsulationKey::from_seed(Array(*seed));
    Zeroizing::new(dk.decapsulate(&Array(*ct)).0)
}

/// An ML-KEM-1024 seed and a P-384 scalar, wiped on drop.
pub type HybridSeeds = (Zeroizing<[u8; MLKEM_SEED]>, Zeroizing<[u8; EC_SCALAR]>);

/// The hybrid seed's SHAKE256 expansion: ML-KEM seed, then P-384 scalar.
pub fn hybrid_seeds(seed: &[u8; HYBRID_SEED]) -> Result<HybridSeeds, Status> {
    let mut h = Shake256::default();
    h.update(seed);
    let mut reader = h.finalize_xof();
    let mut mlkem = Zeroizing::new([0u8; MLKEM_SEED]);
    let mut scalar = Zeroizing::new([0u8; EC_SCALAR]);
    reader.read(&mut mlkem[..]);
    reader.read(&mut scalar[..]);
    // Public bound, and a rejection with probability about 2^-190: a plain
    // comparison is fine (the native core does the same).
    if scalar.iter().all(|&b| b == 0) || scalar[..] >= P384_N[..] {
        return Err(Status::BadKey);
    }
    Ok((mlkem, scalar))
}

/// The uncompressed SEC1 public point of a P-384 scalar in [1, n).
pub fn p384_public(scalar: &[u8; EC_SCALAR]) -> Result<[u8; EC_POINT], Status> {
    // SecretKey refuses zero and >= n, and zeroes itself on drop.
    let key = p384::SecretKey::from_slice(scalar).map_err(|_| Status::BadKey)?;
    let point = key.public_key().to_uncompressed_point();
    let mut out = [0u8; EC_POINT];
    out.copy_from_slice(&point);
    Ok(out)
}

pub fn hybrid_combine(
    ss_pq: &[u8],
    ss_ec: &[u8],
    ct_ec: &[u8],
    pk_ec: &[u8],
) -> Zeroizing<[u8; SS]> {
    let mut h = Sha3_256::new();
    for part in [ss_pq, ss_ec, ct_ec, pk_ec, LABEL] {
        Digest::update(&mut h, part);
    }
    Zeroizing::new(h.finalize().into())
}

pub fn mldsa_signing_key(seed: &[u8; DSA_SEED]) -> SigningKey<MlDsa87> {
    SigningKey::<MlDsa87>::from_seed(&Array(*seed))
}

pub fn mldsa_public(key: &SigningKey<MlDsa87>) -> [u8; DSA_PK] {
    let vk: &VerifyingKey<MlDsa87> = key.as_ref();
    vk.encode().0
}

/// Deterministic ML-DSA.Sign (FIPS 204 Algorithm 2 with rnd = 0).
pub fn mldsa_sign(
    key: &SigningKey<MlDsa87>,
    msg: &[u8],
    ctx: &[u8],
) -> Result<[u8; DSA_SIG], Status> {
    if ctx.len() > MAX_CTX {
        return Err(Status::BadInput);
    }
    let sig = key
        .expanded_key()
        .sign_deterministic(msg, ctx)
        .map_err(|_| Status::BadInput)?;
    Ok(sig.encode().0)
}

pub fn mldsa_vk(pk: &[u8; DSA_PK]) -> VerifyingKey<MlDsa87> {
    VerifyingKey::<MlDsa87>::decode(&EncodedVerifyingKey::<MlDsa87>::from(*pk))
}

pub fn mldsa_verify(vk: &VerifyingKey<MlDsa87>, msg: &[u8], ctx: &[u8], sig: &[u8]) -> bool {
    if ctx.len() > MAX_CTX || sig.len() != DSA_SIG {
        return false;
    }
    match Signature::<MlDsa87>::try_from(sig) {
        Ok(sig) => vk.verify_with_context(msg, ctx, &sig),
        Err(_) => false,
    }
}

// ── key table ───────────────────────────────────────────────────────────────

enum Slot {
    Signer(Box<SigningKey<MlDsa87>>),
    Verifier(Box<VerifyingKey<MlDsa87>>),
}

thread_local! {
    static KEYS: RefCell<Vec<Option<Slot>>> = const { RefCell::new(Vec::new()) };
}

fn put(slot: Slot) -> u32 {
    KEYS.with(|k| {
        let mut keys = k.borrow_mut();
        let index = match keys.iter().position(Option::is_none) {
            Some(i) => i,
            None if keys.len() < MAX_KEYS => {
                keys.push(None);
                keys.len() - 1
            }
            None => return 0,
        };
        keys[index] = Some(slot);
        index as u32 + 1
    })
}

fn with_slot<R>(handle: u32, f: impl FnOnce(&Slot) -> Result<R, Status>) -> Result<R, Status> {
    KEYS.with(|k| {
        let keys = k.borrow();
        let slot = (handle as usize)
            .checked_sub(1)
            .and_then(|i| keys.get(i))
            .and_then(Option::as_ref)
            .ok_or(Status::BadHandle)?;
        f(slot)
    })
}

/// Drops a key; `SigningKey` and `VerifyingKey` zero themselves on drop.
pub fn free_key(handle: u32) -> bool {
    KEYS.with(|k| {
        let mut keys = k.borrow_mut();
        match (handle as usize)
            .checked_sub(1)
            .and_then(|i| keys.get_mut(i))
        {
            Some(slot @ Some(_)) => {
                *slot = None;
                true
            }
            _ => false,
        }
    })
}

// ── C ABI ───────────────────────────────────────────────────────────────────

const ALIGN: usize = 8;

/// # Safety
/// Called from JavaScript through the wasm export; returns null on failure.
#[no_mangle]
pub unsafe extern "C" fn alloc_buf(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    match Layout::from_size_align(len, ALIGN) {
        Ok(layout) => alloc_zeroed(layout),
        Err(_) => core::ptr::null_mut(),
    }
}

/// # Safety
/// `ptr` and `len` must come from one `alloc_buf` call that has not been freed.
#[no_mangle]
pub unsafe extern "C" fn free_buf(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    core::slice::from_raw_parts_mut(ptr, len).zeroize();
    dealloc(ptr, Layout::from_size_align_unchecked(len, ALIGN));
}

unsafe fn fixed<'a, const N: usize>(ptr: *const u8) -> Result<&'a [u8; N], Status> {
    if ptr.is_null() {
        return Err(Status::BadInput);
    }
    Ok(&*(ptr as *const [u8; N]))
}

unsafe fn input<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8], Status> {
    match (ptr.is_null(), len) {
        (_, 0) => Ok(&[]),
        (true, _) => Err(Status::BadInput),
        (false, _) => Ok(core::slice::from_raw_parts(ptr, len)),
    }
}

/// Runs `f` with its output buffers; zeroes all of them unless it succeeds.
unsafe fn with_outputs(outs: &[(*mut u8, usize)], f: impl FnOnce() -> Result<(), Status>) -> i32 {
    if outs.iter().any(|(p, _)| p.is_null()) {
        return Status::BadInput as i32;
    }
    match f() {
        Ok(()) => Status::Ok as i32,
        Err(e) => {
            for &(p, n) in outs {
                core::slice::from_raw_parts_mut(p, n).zeroize();
            }
            e as i32
        }
    }
}

unsafe fn write(out: *mut u8, bytes: &[u8]) {
    core::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len());
}

/// # Safety
/// Pointers address their fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn mlkem1024_keygen(seed: *const u8, ek_out: *mut u8) -> i32 {
    with_outputs(&[(ek_out, MLKEM_EK)], || {
        let ek = mlkem_keygen(fixed::<MLKEM_SEED>(seed)?);
        write(ek_out, &ek);
        Ok(())
    })
}

/// # Safety
/// Pointers address their fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn mlkem1024_encaps(
    ek: *const u8,
    m: *const u8,
    ct_out: *mut u8,
    ss_out: *mut u8,
) -> i32 {
    with_outputs(&[(ct_out, MLKEM_CT), (ss_out, SS)], || {
        let (ct, ss) = mlkem_encaps(fixed::<MLKEM_EK>(ek)?, fixed::<32>(m)?)?;
        write(ct_out, &ct);
        write(ss_out, &ss[..]);
        Ok(())
    })
}

/// # Safety
/// Pointers address their fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn mlkem1024_decaps(seed: *const u8, ct: *const u8, ss_out: *mut u8) -> i32 {
    with_outputs(&[(ss_out, SS)], || {
        let ss = mlkem_decaps(fixed::<MLKEM_SEED>(seed)?, fixed::<MLKEM_CT>(ct)?);
        write(ss_out, &ss[..]);
        Ok(())
    })
}

/// # Safety
/// Pointers address their fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn hybrid_expand(
    seed: *const u8,
    ek_out: *mut u8,
    scalar_out: *mut u8,
    point_out: *mut u8,
) -> i32 {
    let outs = [
        (ek_out, MLKEM_EK),
        (scalar_out, EC_SCALAR),
        (point_out, EC_POINT),
    ];
    with_outputs(&outs, || {
        let (mlkem, scalar) = hybrid_seeds(fixed::<HYBRID_SEED>(seed)?)?;
        write(point_out, &p384_public(&scalar)?);
        write(ek_out, &mlkem_keygen(&mlkem));
        write(scalar_out, &scalar[..]);
        Ok(())
    })
}

/// # Safety
/// Pointers address their fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn hybrid_decaps(
    seed: *const u8,
    ct_pq: *const u8,
    ss_out: *mut u8,
    scalar_out: *mut u8,
) -> i32 {
    with_outputs(&[(ss_out, SS), (scalar_out, EC_SCALAR)], || {
        let (mlkem, scalar) = hybrid_seeds(fixed::<HYBRID_SEED>(seed)?)?;
        let ss = mlkem_decaps(&mlkem, fixed::<MLKEM_CT>(ct_pq)?);
        write(ss_out, &ss[..]);
        write(scalar_out, &scalar[..]);
        Ok(())
    })
}

/// # Safety
/// Pointers address their fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn p384_public_point(scalar: *const u8, point_out: *mut u8) -> i32 {
    with_outputs(&[(point_out, EC_POINT)], || {
        write(point_out, &p384_public(fixed::<EC_SCALAR>(scalar)?)?);
        Ok(())
    })
}

/// # Safety
/// Pointers address their fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn hybrid_combine_ss(
    ss_pq: *const u8,
    ss_ec: *const u8,
    ct_ec: *const u8,
    pk_ec: *const u8,
    out: *mut u8,
) -> i32 {
    with_outputs(&[(out, SS)], || {
        let ss = hybrid_combine(
            fixed::<SS>(ss_pq)?,
            fixed::<EC_SCALAR>(ss_ec)?,
            fixed::<EC_POINT>(ct_ec)?,
            fixed::<EC_POINT>(pk_ec)?,
        );
        write(out, &ss[..]);
        Ok(())
    })
}

/// # Safety
/// Pointers address their fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn mldsa87_keygen(seed: *const u8, pk_out: *mut u8) -> i32 {
    with_outputs(&[(pk_out, DSA_PK)], || {
        let key = mldsa_signing_key(fixed::<DSA_SEED>(seed)?);
        write(pk_out, &mldsa_public(&key));
        Ok(())
    })
}

/// # Safety
/// `seed` addresses 32 bytes from `alloc_buf`; it is zeroed before return.
#[no_mangle]
pub unsafe extern "C" fn mldsa87_load(seed: *mut u8) -> u32 {
    if seed.is_null() {
        return 0;
    }
    let handle = match fixed::<DSA_SEED>(seed) {
        Ok(s) => put(Slot::Signer(Box::new(mldsa_signing_key(s)))),
        Err(_) => 0,
    };
    core::slice::from_raw_parts_mut(seed, DSA_SEED).zeroize();
    handle
}

/// # Safety
/// `pk_out` addresses 2592 bytes from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn mldsa87_public(handle: u32, pk_out: *mut u8) -> i32 {
    with_outputs(&[(pk_out, DSA_PK)], || {
        with_slot(handle, |slot| match slot {
            Slot::Signer(key) => {
                write(pk_out, &mldsa_public(key));
                Ok(())
            }
            Slot::Verifier(_) => Err(Status::BadHandle),
        })
    })
}

/// # Safety
/// Pointers address their stated or fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn mldsa87_sign(
    handle: u32,
    msg: *const u8,
    msg_len: usize,
    ctx: *const u8,
    ctx_len: usize,
    sig_out: *mut u8,
) -> i32 {
    with_outputs(&[(sig_out, DSA_SIG)], || {
        let msg = input(msg, msg_len)?;
        let ctx = input(ctx, ctx_len)?;
        with_slot(handle, |slot| match slot {
            Slot::Signer(key) => {
                write(sig_out, &mldsa_sign(key, msg, ctx)?);
                Ok(())
            }
            Slot::Verifier(_) => Err(Status::BadHandle),
        })
    })
}

/// # Safety
/// `pk` addresses 2592 bytes from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn mldsa87_vk_load(pk: *const u8) -> u32 {
    match fixed::<DSA_PK>(pk) {
        Ok(pk) => put(Slot::Verifier(Box::new(mldsa_vk(pk)))),
        Err(_) => 0,
    }
}

/// # Safety
/// Pointers address their stated or fixed sizes of memory from `alloc_buf`.
#[no_mangle]
pub unsafe extern "C" fn mldsa87_verify(
    handle: u32,
    msg: *const u8,
    msg_len: usize,
    ctx: *const u8,
    ctx_len: usize,
    sig: *const u8,
) -> i32 {
    let run = || {
        let msg = input(msg, msg_len)?;
        let ctx = input(ctx, ctx_len)?;
        let sig = input(sig, DSA_SIG)?;
        with_slot(handle, |slot| match slot {
            Slot::Verifier(vk) if mldsa_verify(vk, msg, ctx, sig) => Ok(()),
            Slot::Verifier(_) => Err(Status::Invalid),
            Slot::Signer(_) => Err(Status::BadHandle),
        })
    };
    match run() {
        Ok(()) => Status::Ok as i32,
        Err(e) => e as i32,
    }
}

/// Drops a handle from `mldsa87_load` or `mldsa87_vk_load`. Status 0 if it existed.
#[no_mangle]
pub extern "C" fn key_free(handle: u32) -> i32 {
    if free_key(handle) {
        Status::Ok as i32
    } else {
        Status::BadHandle as i32
    }
}
