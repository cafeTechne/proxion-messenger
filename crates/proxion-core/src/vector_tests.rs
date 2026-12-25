//! The shared vectors in proxion-messenger-core/tests/vectors/, reproduced
//! byte for byte (ML-DSA-87 signatures are hedged, so those are verified).

use serde_json::Value;

use crate::descriptor::{
    bind_message, descriptor_message, verify_descriptor, verify_pq_sig_binding, GatewaySigner,
};
use crate::envelope::{
    admission_tag, encode_inner, open_envelope, parse_outer, seal_with, InboundKey,
};
use crate::{b64, json, mldsa, pq_kem, vault};

fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn vectors(name: &str) -> Value {
    let path = format!(
        "{}/../../proxion-messenger-core/tests/vectors/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap()
}

#[test]
fn transfer_kek_vectors() {
    let v = vectors("transfer_kek.json");
    let list = v["vectors"].as_array().unwrap();
    assert!(!list.is_empty());
    for t in list {
        let vid: [u8; 16] = hex(s(t, "vault_id")).try_into().unwrap();
        let kek =
            vault::transfer_kek(&hex(s(t, "hmac_out")), &vid, &hex(s(t, "bundle_id"))).unwrap();
        assert_eq!(to_hex(&kek[..]), s(t, "kek"), "{}", s(t, "name"));
    }
}

#[test]
fn identity_vectors() {
    let v = vectors("relay_envelope.json");
    let id = &v["identity"];
    let ed_seed = hex(s(id, "ed25519_seed"));
    let seed = mldsa::derive_mldsa87_seed(&ed_seed).unwrap();
    assert_eq!(to_hex(&seed[..]), s(id, "mldsa87_seed"));
    let signer = GatewaySigner::from_ed25519_seed(&ed_seed).unwrap();
    assert_eq!(signer.did, s(id, "did"));
    assert_eq!(b64::encode(&signer.pq_sig_pub()), s(id, "pq_sig_pub"));
    assert_eq!(
        to_hex(&bind_message(&signer.did, &signer.pq_sig_pub())),
        s(id, "bind_message")
    );
    assert!(verify_pq_sig_binding(
        &signer.did,
        &id["pq_sig_pub"],
        &id["pq_sig_bind"]
    ));
    // Ed25519 is deterministic: the binding's Ed25519 half reproduces exactly.
    let ours = signer.pq_sig_binding().unwrap();
    assert_eq!(ours["ed25519"], id["pq_sig_bind"]["ed25519"]);
    assert!(verify_pq_sig_binding(&signer.did, &id["pq_sig_pub"], &ours));
    let mut bad = id["pq_sig_bind"].clone();
    bad["ed25519"] = ours["mldsa87"].clone();
    assert!(!verify_pq_sig_binding(&signer.did, &id["pq_sig_pub"], &bad));
    // Version 2 only: a missing, older or ill-typed "v" is refused.
    for v in [
        Value::from(1),
        Value::from(3),
        Value::Bool(true),
        Value::from(2.0),
    ] {
        let mut b = id["pq_sig_bind"].clone();
        b["v"] = v;
        assert!(!verify_pq_sig_binding(&signer.did, &id["pq_sig_pub"], &b));
    }
    let mut no_v = id["pq_sig_bind"].clone();
    no_v.as_object_mut().unwrap().remove("v");
    assert!(!verify_pq_sig_binding(
        &signer.did,
        &id["pq_sig_pub"],
        &no_v
    ));
}

#[test]
fn admission_vectors() {
    let v = vectors("relay_envelope.json");
    let a = &v["admission"];
    let e = v["envelopes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == a["envelope"])
        .unwrap();
    let outer = parse_outer(&e["outer"]).unwrap();
    let epoch = a["epoch"].as_u64().unwrap() as u32;
    assert_eq!(epoch, outer.epoch);
    assert_eq!(
        to_hex(&crate::prim::sha384(&outer.sealed)),
        s(a, "box_sha384")
    );
    let mut msg = b"PXE1-adm".to_vec();
    msg.extend_from_slice(&epoch.to_be_bytes());
    msg.extend_from_slice(&hex(s(a, "box_sha384")));
    assert_eq!(to_hex(&msg), s(a, "message"));
    let key: [u8; 32] = hex(s(a, "key")).try_into().unwrap();
    let tag = admission_tag(&key, epoch, &outer.sealed);
    assert_eq!(b64::encode(&tag), s(a, "adm"));
    // Bound to the key, the epoch and every byte of the box.
    assert_ne!(admission_tag(&[0u8; 32], epoch, &outer.sealed), tag);
    assert_ne!(admission_tag(&key, epoch + 1, &outer.sealed), tag);
    let mut other = outer.sealed.clone();
    *other.last_mut().unwrap() ^= 1;
    assert_ne!(admission_tag(&key, epoch, &other), tag);
}

#[test]
fn envelope_vectors() {
    let v = vectors("relay_envelope.json");
    let list = v["envelopes"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    for e in list {
        let seed = hex(s(e, "inbound_seed"));
        let (public, _) = pq_kem::kem1024_keypair(Some(&seed)).unwrap();
        assert_eq!(b64::encode(&public), s(e, "inbound_pub"));
        let kem_ct = b64::decode(s(e, "kem_ct")).unwrap();
        let ss = pq_kem::kem1024_decapsulate(&kem_ct, &seed).unwrap();
        assert_eq!(to_hex(&ss[..]), s(e, "shared_secret"));
        let inner = e["inner"].as_object().unwrap();
        let route = s(e, "route");
        let inner_json = encode_inner(inner, route).unwrap();
        assert_eq!(
            std::str::from_utf8(&inner_json).unwrap(),
            s(e, "inner_json")
        );
        let epoch = e["epoch"].as_u64().unwrap() as u32;
        let eph = e["eph"].as_u64().unwrap() as u8;
        let nonce: [u8; 12] = hex(s(e, "nonce")).try_into().unwrap();
        let did = s(e, "recipient_did");
        let sealed = seal_with(
            &inner_json,
            did,
            epoch,
            eph,
            &public,
            &kem_ct,
            &ss[..],
            &nonce,
        )
        .unwrap();
        assert_eq!(
            b64::encode(&sealed),
            e["outer"]["box"].as_str().unwrap(),
            "{}",
            s(e, "name")
        );
        let (r, got) = open_envelope(&e["outer"], did, |ep| {
            (ep == epoch).then_some(InboundKey {
                seed: &seed,
                public: &public,
            })
        })
        .unwrap();
        assert_eq!(r, route);
        assert_eq!(&got, inner);
        // the same box under another did, epoch or eph does not open
        assert!(
            open_envelope(&e["outer"], "did:key:z6MkOther", |_| Some(InboundKey {
                seed: &seed,
                public: &public
            }))
            .is_err()
        );
        let mut o = e["outer"].clone();
        o["eph"] = Value::from(1 - eph);
        assert!(open_envelope(&o, did, |_| Some(InboundKey {
            seed: &seed,
            public: &public
        }))
        .is_err());
    }
}

#[test]
fn derived_key_and_aad_vectors() {
    // _derive_key and _aad are internal; check them through the box above and
    // here against the hex values by recomputing the open path's inputs.
    let v = vectors("relay_envelope.json");
    for e in v["envelopes"].as_array().unwrap() {
        let public = b64::decode(s(e, "inbound_pub")).unwrap();
        let kem_ct = b64::decode(s(e, "kem_ct")).unwrap();
        let ss = hex(s(e, "shared_secret"));
        let key = crate::envelope::tests_support::derive_key(&ss, &kem_ct, &public);
        assert_eq!(to_hex(&key), s(e, "key"));
        let aad = crate::envelope::tests_support::aad(
            s(e, "recipient_did"),
            e["epoch"].as_u64().unwrap() as u32,
            e["eph"].as_u64().unwrap() as u8,
            &kem_ct,
            e["bucket"].as_u64().unwrap() as usize,
        );
        assert_eq!(to_hex(&aad), s(e, "aad"));
    }
}

#[test]
fn descriptor_vectors() {
    let v = vectors("relay_envelope.json");
    let d = &v["descriptor"];
    let desc = &d["descriptor"];
    let mut body = serde_json::Map::new();
    for k in [
        "v",
        "did",
        "alg",
        "epoch",
        "not_before",
        "not_after",
        "pub",
        "caps",
    ] {
        body.insert(k.into(), desc[k].clone());
    }
    let body = Value::Object(body);
    assert_eq!(
        std::str::from_utf8(&json::canonical(&body).unwrap()).unwrap(),
        s(d, "canonical_json")
    );
    assert_eq!(
        to_hex(&descriptor_message(&body).unwrap()),
        s(d, "signed_message")
    );
    let id = &v["identity"];
    let signer = GatewaySigner::from_ed25519_seed(&hex(s(id, "ed25519_seed"))).unwrap();
    let pq_pub = b64::decode(s(id, "pq_sig_pub")).unwrap();
    let now = d["now"].as_i64().unwrap();
    let (epoch, public) = verify_descriptor(desc, s(id, "did"), &pq_pub, now, None).unwrap();
    assert_eq!(epoch, 7);
    assert_eq!(b64::encode(&public), s(desc, "pub"));
    // our own descriptor over the same body: identical Ed25519 sig, verifying ML-DSA sig
    let nb = desc["not_before"].as_i64().unwrap();
    let na = desc["not_after"].as_i64().unwrap();
    let ours = signer.build_descriptor(7, nb, na, &public).unwrap();
    assert_eq!(ours["sig"], desc["sig"]);
    assert_eq!(
        verify_descriptor(&ours, s(id, "did"), &pq_pub, now, Some(7))
            .unwrap()
            .0,
        7
    );
    // refusals
    assert!(verify_descriptor(desc, s(id, "did"), &pq_pub, na + 300, None).is_err());
    assert!(verify_descriptor(desc, s(id, "did"), &pq_pub, nb - 301, None).is_err());
    assert!(verify_descriptor(desc, s(id, "did"), &pq_pub, now, Some(8)).is_err());
    assert!(verify_descriptor(desc, "did:key:z6MkOther", &pq_pub, now, None).is_err());
    for (field, value) in [
        ("v", Value::from(1)),
        ("v", Value::from(3)),
        ("v", Value::Bool(true)),
        ("v", Value::from(2.0)),
        ("epoch", Value::from(8)),
        ("epoch", Value::from(-1)),
        ("caps", serde_json::json!({"pxe": 0})),
        ("caps", serde_json::json!({})),
        ("caps", serde_json::json!({"pxe": 1, "x": 1})),
        ("caps", serde_json::json!({"pxe": true})),
        ("caps", serde_json::json!([1])),
        ("alg", Value::from("X25519")),
    ] {
        let mut bad = desc.clone();
        bad[field] = value;
        assert!(
            verify_descriptor(&bad, s(id, "did"), &pq_pub, now, None).is_err(),
            "{field}"
        );
    }
    let mut extra = desc.clone();
    extra["x"] = Value::from(1);
    assert!(verify_descriptor(&extra, s(id, "did"), &pq_pub, now, None).is_err());
}

/// Values computed with the Python reference (gateway_vault.py) and pinned here.
#[test]
fn vault_values_from_python() {
    let dek: Vec<u8> = (0u8..32).collect();
    let nonce: [u8; 12] = core::array::from_fn(|i| i as u8);
    let lab = vault::Label::new("outbox").unwrap();
    let blob = vault::seal_bytes_deterministic(b"sealed payload", &dek, &lab, &nonce);
    let want = "50585331000102030405060708090a0bd28e35e5e93538601e0ad71788592c4f06c9b9a1ac249d9023c9aa8a4ad9";
    assert_eq!(to_hex(&blob), want);
    assert_eq!(
        &vault::open_bytes(&hex(want), &dek, &lab).unwrap()[..],
        b"sealed payload"
    );
    assert_eq!(
        to_hex(&vault::sqlcipher_key(&dek).unwrap()[..]),
        "d2b09b4021d1156aebb6536a7f88d2a011185c5441c316b8db32d663a13972b6"
    );
    let vid = vault::vault_id_from_b64u("AwMDAwMDAwMDAwMDAwMDAw").unwrap();
    assert_eq!(vid, [3u8; 16]);
    assert_eq!(
        to_hex(&vault::derive_device2_kek(&[1u8; 32], &[2u8; 32], &vid).unwrap()[..]),
        "b5d1d53d5e0629f7e997f73cd5b33b74634741f4445ffe12a145d43eeac3b67e"
    );
}

/// With `--features fips` every primitive comes from the validated module.
#[cfg(feature = "fips")]
#[test]
fn fips_module_is_in_use() {
    assert!(aws_lc_rs::try_fips_mode().is_ok());
}
