use proxion_wasm::{alloc_buf as alloc, argon2id, derive, free_buf as free, Status};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

// RFC 9106 section 5.3 (Argon2id, version 0x13).
#[test]
fn rfc9106_argon2id() {
    let mut out = [0u8; 32];
    derive(&[1; 32], &[2; 16], &[3; 8], &[4; 12], 32, 3, 4, &mut out).unwrap();
    assert_eq!(hex(&out), "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
}

// The reference implementation's test.c vector, no secret or associated data.
#[test]
fn reference_password_somesalt() {
    let mut out = [0u8; 32];
    derive(b"password", b"somesalt", &[], &[], 65536, 2, 1, &mut out).unwrap();
    assert_eq!(hex(&out), "09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7");
}

// The App Lock parameters (64 MiB, t=3, p=1, 32 bytes), cross-checked with
// Python's cryptography 51 Argon2id and @noble/hashes argon2id.
#[test]
fn app_lock_params() {
    let mut out = [0u8; 32];
    derive("correct horse battery staple".as_bytes(), &[0x5a; 16], &[], &[], 65536, 3, 1, &mut out).unwrap();
    assert_eq!(hex(&out), APP_VECTOR);
}
const APP_VECTOR: &str = include_str!("app_vector.txt").trim_ascii();

#[test]
fn rejects_out_of_range_params() {
    let mut out = [0u8; 32];
    for (m, t, p) in [(7, 1, 1), (64, 0, 1), (64, 1, 0), (64, 65, 1), (64, 1, 17), (1024 * 1024 + 1, 1, 1), (16, 1, 4)] {
        assert_eq!(derive(b"pw", &[0; 16], &[], &[], m, t, p, &mut out), Err(Status::BadParams), "{m} {t} {p}");
    }
    assert_eq!(derive(b"pw", &[0; 16], &[], &[], 64, 1, 1, &mut [0u8; 3]), Err(Status::BadParams));
    assert_eq!(derive(b"pw", &[0; 16], &[], &[], 64, 1, 1, &mut [0u8; 65]), Err(Status::BadParams));
    // Salt shorter than 8 bytes is refused by Argon2 itself.
    assert_eq!(derive(b"pw", &[0; 4], &[], &[], 64, 1, 1, &mut out), Err(Status::BadInput));
    assert_eq!(derive(b"pw", &[0; 16], &[], &[0; 33], 64, 1, 1, &mut out), Err(Status::BadInput));
}

unsafe fn copy_in(bytes: &[u8]) -> *mut u8 {
    let p = alloc(bytes.len());
    core::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
    p
}

#[test]
fn c_abi_derives_and_wipes_the_passphrase() {
    unsafe {
        let pass = copy_in(b"password");
        let salt = copy_in(b"somesalt");
        let out = alloc(32);
        let st = argon2id(pass, 8, salt, 8, core::ptr::null(), 0, core::ptr::null(), 0, 65536, 2, 1, out, 32);
        assert_eq!(st, 0);
        assert_eq!(core::slice::from_raw_parts(pass, 8), &[0u8; 8]);
        assert_eq!(hex(core::slice::from_raw_parts(out, 32)),
            "09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7");
        free(pass, 8);
        free(salt, 8);
        free(out, 32);
    }
}

#[test]
fn c_abi_error_zeroes_output_and_passphrase() {
    unsafe {
        let pass = copy_in(b"password");
        let out = copy_in(&[0xff; 32]);
        let st = argon2id(pass, 8, core::ptr::null(), 8, core::ptr::null(), 0, core::ptr::null(), 0, 64, 1, 1, out, 32);
        assert_eq!(st, Status::BadInput as i32);
        assert_eq!(core::slice::from_raw_parts(out, 32), &[0u8; 32]);
        assert_eq!(core::slice::from_raw_parts(pass, 8), &[0u8; 8]);
        let st = argon2id(pass, 8, pass, 8, core::ptr::null(), 0, core::ptr::null(), 0, 4, 1, 1, out, 32);
        assert_eq!(st, Status::BadParams as i32);
        assert!(alloc(0).is_null());
        free(pass, 8);
        free(out, 32);
    }
}
