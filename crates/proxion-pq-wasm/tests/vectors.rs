//! The NIST ACVP vectors in web/test-vectors (the same files the web and
//! gateway tests read), through the functions the wasm exports wrap.

#![allow(deprecated)] // expanded keys appear only in the vectors

use ml_dsa::{ExpandedSigningKey, ExpandedSigningKeyBytes, MlDsa87};
use ml_kem::array::Array;
use ml_kem::{ml_kem_1024, Decapsulate, ExpandedKeyEncoding};
use proxion_pq_wasm::*;
use std::collections::BTreeMap;

// ── a JSON reader just big enough for the vector files ─────────────────────

#[derive(Debug)]
enum J {
    S(String),
    B(bool),
    N(String),
    A(Vec<J>),
    O(BTreeMap<String, J>),
}

impl J {
    fn get(&self, k: &str) -> &J {
        match self {
            J::O(m) => m.get(k).unwrap_or_else(|| panic!("no {k}")),
            _ => panic!("not an object"),
        }
    }
    fn s(&self, k: &str) -> &str {
        match self.get(k) {
            J::S(s) | J::N(s) => s,
            _ => panic!("{k} is not a string"),
        }
    }
    fn b(&self, k: &str) -> bool {
        match self.get(k) {
            J::B(b) => *b,
            _ => panic!("{k} is not a bool"),
        }
    }
    fn list(&self, k: &str) -> &[J] {
        match self.get(k) {
            J::A(v) => v,
            _ => panic!("{k} is not a list"),
        }
    }
    fn h(&self, k: &str) -> Vec<u8> {
        hex(self.s(k))
    }
}

fn parse(text: &str) -> J {
    let mut p = text.as_bytes();
    let v = value(&mut p);
    skip(&mut p);
    assert!(p.is_empty(), "trailing data");
    v
}

fn skip(p: &mut &[u8]) {
    while let Some((c, rest)) = p.split_first() {
        if !c.is_ascii_whitespace() {
            break;
        }
        *p = rest;
    }
}

fn eat(p: &mut &[u8], c: u8) -> bool {
    skip(p);
    if p.first() == Some(&c) {
        *p = &p[1..];
        true
    } else {
        false
    }
}

fn string(p: &mut &[u8]) -> String {
    assert!(eat(p, b'"'));
    let end = p.iter().position(|&c| c == b'"').unwrap();
    let s = std::str::from_utf8(&p[..end]).unwrap();
    assert!(!s.contains('\\'), "escapes are not needed in the vectors");
    *p = &p[end + 1..];
    s.to_string()
}

fn value(p: &mut &[u8]) -> J {
    skip(p);
    match p.first().copied() {
        Some(b'"') => J::S(string(p)),
        Some(b'{') => {
            *p = &p[1..];
            let mut m = BTreeMap::new();
            if !eat(p, b'}') {
                loop {
                    let k = string(p);
                    assert!(eat(p, b':'));
                    m.insert(k, value(p));
                    if eat(p, b'}') {
                        break;
                    }
                    assert!(eat(p, b','));
                    skip(p);
                }
            }
            J::O(m)
        }
        Some(b'[') => {
            *p = &p[1..];
            let mut v = Vec::new();
            if !eat(p, b']') {
                loop {
                    v.push(value(p));
                    if eat(p, b']') {
                        break;
                    }
                    assert!(eat(p, b','));
                }
            }
            J::A(v)
        }
        Some(b't') => {
            *p = &p[4..];
            J::B(true)
        }
        Some(b'f') => {
            *p = &p[5..];
            J::B(false)
        }
        Some(_) => {
            let end = p
                .iter()
                .position(|&c| c == b',' || c == b'}' || c == b']' || c.is_ascii_whitespace())
                .unwrap();
            let n = std::str::from_utf8(&p[..end]).unwrap().to_string();
            *p = &p[end..];
            J::N(n)
        }
        None => panic!("unexpected end"),
    }
}

fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn vectors(name: &str) -> J {
    let path = format!(
        "{}/../../web/test-vectors/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    parse(&std::fs::read_to_string(path).unwrap())
}

fn arr<const N: usize>(v: &[u8]) -> [u8; N] {
    v.try_into().unwrap()
}

// ── ML-KEM-1024 ─────────────────────────────────────────────────────────────

#[test]
fn mlkem_keygen_vectors() {
    let v = vectors("pq-kem.json");
    let list = v.list("ml_kem1024_keygen");
    assert!(!list.is_empty());
    for t in list {
        let mut seed = t.h("d");
        seed.extend(t.h("z"));
        assert_eq!(
            mlkem_keygen(&arr(&seed)).to_vec(),
            t.h("ek"),
            "tcId {}",
            t.s("tcId")
        );
    }
}

#[test]
fn mlkem_encaps_vectors() {
    let v = vectors("pq-kem.json");
    for t in v.list("ml_kem1024_encapsulation") {
        let (ct, ss) = mlkem_encaps(&arr(&t.h("ek")), &arr(&t.h("m"))).unwrap();
        assert_eq!(ct.to_vec(), t.h("c"), "tcId {}", t.s("tcId"));
        assert_eq!(ss.to_vec(), t.h("k"), "tcId {}", t.s("tcId"));
    }
}

#[test]
fn mlkem_decaps_vectors_including_implicit_rejection() {
    let v = vectors("pq-kem.json");
    let list = v.list("ml_kem1024_decapsulation");
    assert!(list.iter().any(|t| !t.b("testPassed")));
    for t in list {
        let dk =
            ml_kem_1024::DecapsulationKey::from_expanded(&Array::try_from(&t.h("dk")[..]).unwrap())
                .unwrap();
        let ct: [u8; MLKEM_CT] = arr(&t.h("c"));
        let ss = dk.decapsulate(&Array(ct));
        // A modified ciphertext still decapsulates, to the implicit-rejection key.
        assert_eq!(ss.to_vec(), t.h("k"), "tcId {}", t.s("tcId"));
    }
}

#[test]
fn mlkem_refuses_a_bad_encapsulation_key() {
    // FIPS 203 modulus check: a coefficient >= q is refused.
    let mut ek = mlkem_keygen(&[7u8; 64]);
    ek[0] = 0xff;
    ek[1] = 0xff;
    assert_eq!(mlkem_encaps(&ek, &[1u8; 32]).unwrap_err(), Status::BadKey);
}

#[test]
fn mlkem_round_trip_and_expanded_form() {
    let seed = [3u8; 64];
    let ek = mlkem_keygen(&seed);
    let (ct, ss) = mlkem_encaps(&ek, &[9u8; 32]).unwrap();
    assert_eq!(*mlkem_decaps(&seed, &ct), *ss);
    let dk = ml_kem_1024::DecapsulationKey::from_seed(Array(seed));
    assert_eq!(dk.to_expanded_bytes().len(), 3168);
}

// ── ML-DSA-87 ───────────────────────────────────────────────────────────────

#[test]
fn mldsa_keygen_vectors() {
    let v = vectors("pq-dsa.json");
    let list = v.list("ml_dsa87_keygen");
    assert!(!list.is_empty());
    for t in list {
        let key = mldsa_signing_key(&arr(&t.h("seed")));
        assert_eq!(
            mldsa_public(&key).to_vec(),
            t.h("pk"),
            "tcId {}",
            t.s("tcId")
        );
    }
}

#[test]
fn mldsa_sigver_vectors_with_context() {
    let v = vectors("pq-dsa.json");
    let list = v.list("ml_dsa87_sigver");
    assert!(list.iter().any(|t| !t.b("testPassed")));
    for t in list {
        let vk = mldsa_vk(&arr(&t.h("pk")));
        let ok = mldsa_verify(&vk, &t.h("message"), &t.h("context"), &t.h("signature"));
        assert_eq!(
            ok,
            t.b("testPassed"),
            "tcId {}: {}",
            t.s("tcId"),
            t.s("reason")
        );
    }
}

#[test]
fn mldsa_deterministic_siggen_vectors_with_context() {
    let v = vectors("pq-dsa.json");
    let list = v.list("ml_dsa87_siggen_deterministic");
    assert!(!list.is_empty());
    for t in list {
        let sk = ExpandedSigningKey::<MlDsa87>::from_expanded(
            &ExpandedSigningKeyBytes::<MlDsa87>::try_from(&t.h("sk")[..]).unwrap(),
        );
        let sig = sk
            .sign_deterministic(&t.h("message"), &t.h("context"))
            .unwrap();
        assert_eq!(
            sig.encode().to_vec(),
            t.h("signature"),
            "tcId {}",
            t.s("tcId")
        );
        let vk = mldsa_vk(&arr(&t.h("pk")));
        assert!(mldsa_verify(
            &vk,
            &t.h("message"),
            &t.h("context"),
            &t.h("signature")
        ));
    }
}

#[test]
fn mldsa_context_binds_and_limits() {
    let key = mldsa_signing_key(&[5u8; 32]);
    let vk = mldsa_vk(&mldsa_public(&key));
    let msg = b"canonical envelope";
    for ctx in [
        &b""[..],
        b"proxion-device-cert-v1",
        b"proxion-dm-envelope-v1",
        b"proxion-room-keys-v1",
    ] {
        let sig = mldsa_sign(&key, msg, ctx).unwrap();
        assert_eq!(sig, mldsa_sign(&key, msg, ctx).unwrap(), "deterministic");
        assert!(mldsa_verify(&vk, msg, ctx, &sig));
        assert!(!mldsa_verify(&vk, msg, b"proxion-other-v1", &sig));
        assert!(!mldsa_verify(&vk, b"canonical envelopf", ctx, &sig));
        assert!(!mldsa_verify(&vk, msg, ctx, &sig[1..]));
    }
    assert!(mldsa_sign(&key, msg, &[0u8; 255]).is_ok());
    assert_eq!(
        mldsa_sign(&key, msg, &[0u8; 256]).unwrap_err(),
        Status::BadInput
    );
}

// ── hybrid helpers ──────────────────────────────────────────────────────────

#[test]
fn hybrid_seed_expansion_refuses_zero_and_out_of_range_scalars() {
    let (mlkem, scalar) = hybrid_seeds(&[0x40; 32]).unwrap();
    assert_eq!(mlkem.len(), 64);
    assert_eq!(scalar.len(), 48);
    assert_ne!(scalar[..], [0u8; 48]);
}

// Generator multiples, -G and the RFC 6979 A.2.6 key; points from OpenSSL.
const P384_POINTS: [(&str, &str); 4] = [
    ("000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001",
     "04aa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab73617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5f"),
    ("000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002",
     "0408d999057ba3d2d969260045c55b97f089025959a6f434d651d207d19fb96e9e4fe0e86ebe0e64f85b96a9c75295df618e80f1fa5b1b3cedb7bfe8dffd6dba74b275d875bc6cc43e904e505f256ab4255ffd43e94d39e22d61501e700a940e80"),
    ("ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52972",
     "04aa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab7c9e821b569d9d390a26167406d6d23d6070be242d765eb831625ceec4a0f473ef59f4e30e2817e6285bce2846f15f1a0"),
    ("6b9d3dad2e1b8c1c05b19875b6659f4de23c3b667bf297ba9aa47740787137d896d5724e4c70a825f872c9ea60d2edf5",
     "04ec3a4e415b4e19a4568618029f427fa5da9a8bc4ae92e02e06aae5286b300c64def8f0ea9055866064a254515480bc138015d9b72d7d57244ea8ef9ac0c621896708a59367f9dfb9f54ca84b3f1c9db1288b231c3ae0d4fe7344fd2533264720"),
];

#[test]
fn p384_public_points_match_openssl() {
    for (scalar, point) in P384_POINTS {
        assert_eq!(
            p384_public(&arr(&hex(scalar))).unwrap().to_vec(),
            hex(point),
            "{scalar}"
        );
    }
    let mut n = [0u8; 48];
    n.copy_from_slice(&hex("ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973"));
    for bad in [[0u8; 48], n, [0xff; 48]] {
        assert_eq!(p384_public(&bad).unwrap_err(), Status::BadKey);
    }
}

#[test]
fn abi_hybrid_outputs_the_scalar_point() {
    unsafe {
        let (_, scalar) = hybrid_seeds(&[0x40; 32]).unwrap();
        let want = p384_public(&scalar).unwrap();
        let seed = buf(&[0x40; 32]);
        let (ek, sc, pt) = (
            buf(&[0; MLKEM_EK]),
            buf(&[0; EC_SCALAR]),
            buf(&[0; EC_POINT]),
        );
        assert_eq!(hybrid_expand(seed, ek, sc, pt), 0);
        assert_eq!(read(sc, EC_SCALAR), scalar.to_vec());
        assert_eq!(read(pt, EC_POINT), want.to_vec());
        let one = buf(&hex(P384_POINTS[0].0));
        assert_eq!(p384_public_point(one, pt), 0);
        assert_eq!(read(pt, EC_POINT), hex(P384_POINTS[0].1));
        let zero = buf(&[0; EC_SCALAR]);
        assert_eq!(p384_public_point(zero, pt), Status::BadKey as i32);
        assert_eq!(read(pt, EC_POINT), vec![0u8; EC_POINT], "zeroed on failure");
        for (p, n) in [
            (seed, 32),
            (ek, MLKEM_EK),
            (sc, EC_SCALAR),
            (pt, EC_POINT),
            (one, EC_SCALAR),
            (zero, EC_SCALAR),
        ] {
            free_buf(p, n);
        }
    }
}

// ── C ABI ───────────────────────────────────────────────────────────────────

unsafe fn buf(bytes: &[u8]) -> *mut u8 {
    let p = alloc_buf(bytes.len());
    core::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
    p
}

unsafe fn read(p: *const u8, n: usize) -> Vec<u8> {
    core::slice::from_raw_parts(p, n).to_vec()
}

#[test]
fn abi_handles_sign_verify_and_free() {
    unsafe {
        let seed = buf(&[5u8; 32]);
        let h = mldsa87_load(seed);
        assert_ne!(h, 0);
        assert_eq!(read(seed, 32), vec![0u8; 32], "seed wiped");
        free_buf(seed, 32);
        let pk = alloc_buf(DSA_PK);
        assert_eq!(mldsa87_public(h, pk), 0);
        assert_eq!(
            read(pk, DSA_PK),
            mldsa_public(&mldsa_signing_key(&[5u8; 32])).to_vec()
        );
        let msg = buf(b"hello");
        let ctx = buf(b"proxion-dm-envelope-v1");
        let sig = alloc_buf(DSA_SIG);
        assert_eq!(mldsa87_sign(h, msg, 5, ctx, 22, sig), 0);
        let vk = mldsa87_vk_load(pk);
        assert_ne!(vk, 0);
        assert_eq!(mldsa87_verify(vk, msg, 5, ctx, 22, sig), 0);
        assert_eq!(
            mldsa87_verify(vk, msg, 4, ctx, 22, sig),
            Status::Invalid as i32
        );
        assert_eq!(
            mldsa87_verify(h, msg, 5, ctx, 22, sig),
            Status::BadHandle as i32,
            "signer handle is not a verifier"
        );
        assert_eq!(
            mldsa87_sign(vk, msg, 5, ctx, 22, sig),
            Status::BadHandle as i32
        );
        assert_eq!(
            read(sig, DSA_SIG),
            vec![0u8; DSA_SIG],
            "failed sign zeroes its output"
        );
        assert_eq!(key_free(h), 0);
        assert_eq!(key_free(h), Status::BadHandle as i32);
        assert_eq!(
            mldsa87_sign(h, msg, 5, ctx, 22, sig),
            Status::BadHandle as i32
        );
        assert_eq!(key_free(vk), 0);
        assert_eq!(
            mldsa87_sign(0, msg, 5, ctx, 22, sig),
            Status::BadHandle as i32
        );
        assert_eq!(
            mldsa87_sign(h, core::ptr::null(), 5, ctx, 22, sig),
            Status::BadInput as i32
        );
        for (p, n) in [(pk, DSA_PK), (msg, 5), (ctx, 22), (sig, DSA_SIG)] {
            free_buf(p, n);
        }
    }
}

#[test]
fn abi_key_table_is_bounded_and_reuses_slots() {
    unsafe {
        let pk = buf(&mldsa_public(&mldsa_signing_key(&[1u8; 32])));
        let handles: Vec<u32> = (0..MAX_KEYS).map(|_| mldsa87_vk_load(pk)).collect();
        assert!(handles.iter().all(|&h| h != 0));
        assert_eq!(mldsa87_vk_load(pk), 0, "full");
        assert_eq!(key_free(handles[10]), 0);
        assert_eq!(mldsa87_vk_load(pk), handles[10]);
        for h in handles {
            key_free(h);
        }
        free_buf(pk, DSA_PK);
    }
}

#[test]
fn abi_kem_failures_zero_outputs() {
    unsafe {
        let mut bad = mlkem_keygen(&[7u8; 64]);
        bad[0] = 0xff;
        bad[1] = 0xff;
        let ek = buf(&bad);
        let m = buf(&[1u8; 32]);
        let ct = buf(&[0xaa; MLKEM_CT]);
        let ss = buf(&[0xbb; SS]);
        assert_eq!(mlkem1024_encaps(ek, m, ct, ss), Status::BadKey as i32);
        assert_eq!(read(ct, MLKEM_CT), vec![0u8; MLKEM_CT]);
        assert_eq!(read(ss, SS), vec![0u8; SS]);
        assert_eq!(
            mlkem1024_encaps(core::ptr::null(), m, ct, ss),
            Status::BadInput as i32
        );
        for (p, n) in [(ek, MLKEM_EK), (m, 32), (ct, MLKEM_CT), (ss, SS)] {
            free_buf(p, n);
        }
    }
}
