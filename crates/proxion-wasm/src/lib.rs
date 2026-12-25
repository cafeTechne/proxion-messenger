//! Argon2id for the web client's App Lock, as a wasm32 module with a raw C ABI.
//!
//! The page never instantiates this module itself: `web/argon2-worker.js` runs
//! it in a dedicated Worker that the caller terminates after one derivation, so
//! the work memory goes away with the Worker. The module still wipes the
//! passphrase, the work memory and every buffer it frees.
//!
//! Exports:
//!
//! - `alloc_buf(len) -> ptr`: `len` bytes of zeroed memory, or null.
//! - `free_buf(ptr, len)`: zero and release a buffer from `alloc_buf`.
//! - `argon2id(pass, pass_len, salt, salt_len, secret, secret_len, ad, ad_len,
//!   m_kib, t, p, out, out_len) -> status`: Argon2id version 0x13 (RFC 9106).
//!   The passphrase buffer is zeroed before return. `secret` and `ad` may be
//!   null with length 0. Status 0 is success; anything else is an error code
//!   (see [`Status`]) and `out` is zeroed.

use argon2::{Algorithm, Argon2, AssociatedData, Block, ParamsBuilder, Version};
use std::alloc::{alloc_zeroed, dealloc, Layout};
use zeroize::Zeroize;

/// Upper bounds, well above what the app uses (64 MiB, t=3, p=1) and well
/// under what a 32-bit address space can hold.
pub const MAX_M_KIB: u32 = 1024 * 1024;
pub const MAX_T: u32 = 64;
pub const MAX_P: u32 = 16;
pub const MIN_OUT: usize = 4;
pub const MAX_OUT: usize = 64;

/// Error codes returned through the C ABI.
#[repr(i32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Ok = 0,
    BadParams = 1,
    OutOfMemory = 2,
    BadInput = 3,
}

/// Argon2id over caller-owned buffers, with the work memory allocated here,
/// fallibly, and zeroed before it is freed.
#[allow(clippy::too_many_arguments)]
pub fn derive(
    pass: &[u8],
    salt: &[u8],
    secret: &[u8],
    ad: &[u8],
    m_kib: u32,
    t: u32,
    p: u32,
    out: &mut [u8],
) -> Result<(), Status> {
    if !(1..=MAX_P).contains(&p)
        || !(1..=MAX_T).contains(&t)
        || m_kib < 8 * p
        || m_kib > MAX_M_KIB
        || !(MIN_OUT..=MAX_OUT).contains(&out.len())
    {
        return Err(Status::BadParams);
    }
    let mut builder = ParamsBuilder::new();
    builder.m_cost(m_kib).t_cost(t).p_cost(p).output_len(out.len());
    if !ad.is_empty() {
        builder.data(AssociatedData::new(ad).map_err(|_| Status::BadInput)?);
    }
    let params = builder.build().map_err(|_| Status::BadParams)?;
    let count = params.block_count();
    let ctx = if secret.is_empty() {
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
    } else {
        Argon2::new_with_secret(secret, Algorithm::Argon2id, Version::V0x13, params)
            .map_err(|_| Status::BadInput)?
    };

    let mut blocks: Vec<Block> = Vec::new();
    blocks.try_reserve_exact(count).map_err(|_| Status::OutOfMemory)?;
    blocks.resize(count, Block::new());
    let result = ctx.hash_password_into_with_memory(pass, salt, out, blocks.as_mut_slice());
    // Vec<Block>::zeroize wipes every block (volatile writes) and the spare capacity.
    blocks.zeroize();
    result.map_err(|_| {
        out.zeroize();
        Status::BadInput
    })
}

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

unsafe fn input<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    match (ptr.is_null(), len) {
        (_, 0) => Some(&[]),
        (true, _) => None,
        (false, _) => Some(core::slice::from_raw_parts(ptr, len)),
    }
}

/// # Safety
/// Every non-null pointer must address its stated length of memory from
/// `alloc_buf`; `out` must not overlap the inputs.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn argon2id(
    pass_ptr: *mut u8,
    pass_len: usize,
    salt_ptr: *const u8,
    salt_len: usize,
    secret_ptr: *const u8,
    secret_len: usize,
    ad_ptr: *const u8,
    ad_len: usize,
    m_kib: u32,
    t: u32,
    p: u32,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    let status = (|| {
        let pass = input(pass_ptr, pass_len).ok_or(Status::BadInput)?;
        let salt = input(salt_ptr, salt_len).ok_or(Status::BadInput)?;
        let secret = input(secret_ptr, secret_len).ok_or(Status::BadInput)?;
        let ad = input(ad_ptr, ad_len).ok_or(Status::BadInput)?;
        if out_ptr.is_null() {
            return Err(Status::BadInput);
        }
        let out = core::slice::from_raw_parts_mut(out_ptr, out_len);
        derive(pass, salt, secret, ad, m_kib, t, p, out)
    })();
    if !pass_ptr.is_null() && pass_len > 0 {
        core::slice::from_raw_parts_mut(pass_ptr, pass_len).zeroize();
    }
    match status {
        Ok(()) => Status::Ok as i32,
        Err(e) => {
            if !out_ptr.is_null() && out_len > 0 {
                core::slice::from_raw_parts_mut(out_ptr, out_len).zeroize();
            }
            e as i32
        }
    }
}
