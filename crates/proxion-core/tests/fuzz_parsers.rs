//! Seeded mutation loops over every parser: each input must give `Err` (or a
//! clean `Ok` for a valid one), never a panic.

use proxion_core::descriptor::{verify_descriptor, verify_pq_sig_binding, GatewaySigner};
use proxion_core::envelope::{open_envelope, parse_outer, seal, InboundKey};
use proxion_core::{b64, didkey, json, pq_kem, vault};
use serde_json::{json, Map, Value};

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn bytes(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| self.next() as u8).collect()
    }
    fn mutate(&mut self, data: &[u8]) -> Vec<u8> {
        let mut d = data.to_vec();
        match self.below(5) {
            0 => {
                let n = 1 + self.below(6);
                for _ in 0..n {
                    if !d.is_empty() {
                        let i = self.below(d.len());
                        d[i] = self.next() as u8;
                    }
                }
            }
            1 => d.truncate(self.below(d.len() + 1)),
            2 => {
                let n = 1 + self.below(40);
                let extra = self.bytes(n);
                let at = self.below(d.len() + 1);
                d.splice(at..at, extra);
            }
            3 => {
                if !d.is_empty() {
                    let i = self.below(d.len());
                    d[i] ^= 1 << self.below(8);
                }
            }
            _ => {
                let n = self.below(d.len() + 2);
                d = self.bytes(n);
            }
        }
        d
    }
    fn junk(&mut self) -> Value {
        match self.below(12) {
            0 => Value::Null,
            1 => Value::Bool(self.below(2) == 1),
            2 => json!(0),
            3 => json!(1),
            4 => json!(-1),
            5 => json!(1u64 << 40),
            6 => json!(u64::MAX),
            7 => json!(1.0),
            8 => json!(""),
            9 => json!("AAAA"),
            10 => json!([]),
            _ => json!({}),
        }
    }
}

fn inner() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("type".into(), json!("dm"));
    m.insert("text".into(), json!("hello"));
    m
}

const DID: &str = "did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd";

#[test]
fn envelope_open_never_panics() {
    let (public, seed) = pq_kem::kem1024_keypair(Some(&[0x40; 32])).unwrap();
    let keys = |_| {
        Some(InboundKey {
            seed: &seed[..],
            public: &public,
        })
    };
    let valid = seal(&inner(), "/relay", DID, 7, &public, 0, Some(&[9u8; 16])).unwrap();
    assert_eq!(open_envelope(&valid, DID, keys).unwrap().1, inner());
    let vbox = b64::decode(valid["box"].as_str().unwrap()).unwrap();
    let mut rng = Rng(649);
    for _ in 0..3000 {
        let m = rng.mutate(&vbox);
        let mut o = valid.clone();
        o["box"] = Value::String(b64::encode(&m));
        assert!(m == vbox || open_envelope(&o, DID, keys).is_err());
    }
    for _ in 0..3000 {
        let mut o = Map::new();
        for _ in 0..rng.below(7) {
            let k = ["pxe", "epoch", "eph", "box", "adm", "x"][rng.below(6)];
            o.insert(k.into(), rng.junk());
        }
        let o = Value::Object(o);
        assert!(parse_outer(&o).is_err());
        assert!(open_envelope(&o, DID, keys).is_err());
    }
    // mutated JSON text of a valid outer
    let text = serde_json::to_vec(&valid).unwrap();
    for _ in 0..3000 {
        if let Some(v) = json::parse_strict(&rng.mutate(&text)) {
            let _ = open_envelope(&v, DID, keys);
        }
    }
}

#[test]
fn json_and_text_parsers_never_panic() {
    let mut rng = Rng(7);
    let seeds: [&[u8]; 4] = [
        br#"{"a":[1,2.5,-0,1e400,"\ud800",{"b":null}],"c":"\u00e9"}"#,
        br#"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]"#,
        b"{\"route\":\"/relay\",\"t\":\"x\"}",
        b"\xef\xbb\xbf{}",
    ];
    for i in 0..20000 {
        let data = rng.mutate(seeds[i % seeds.len()]);
        if let Some(v) = json::parse_strict(&data) {
            let _ = json::dumps_compact(&v);
            let _ = json::canonical(&v);
            let _ = json::too_deep(&v, 32);
        }
        let text = String::from_utf8_lossy(&data);
        let _ = b64::decode(&text);
        let _ = didkey::did_to_pub_key(&format!("did:key:z{text}"));
        let _ = vault::vault_id_from_b64u(&text);
        let _ = vault::Label::new(&text);
    }
    let deep = format!("{}1{}", "[".repeat(5000), "]".repeat(5000));
    assert!(json::parse_strict(deep.as_bytes()).is_none());
}

#[test]
fn vault_open_never_panics() {
    let dek = [5u8; 32];
    let lab = vault::Label::new("outbox").unwrap();
    let blob = vault::seal_bytes(b"payload", &dek, &lab).unwrap();
    let sealer = vault::DataSealer::new(&dek).unwrap();
    let bound = sealer.seal(b"payload", &lab, "outbox.json").unwrap();
    let mut rng = Rng(11);
    for _ in 0..5000 {
        let m = rng.mutate(&blob);
        assert!(m == blob || vault::open_bytes(&m, &dek, &lab).is_err());
        let m = rng.mutate(&bound);
        assert!(m == bound || sealer.open(&m, &lab, "outbox.json").is_err());
    }
}

#[test]
fn kem_never_panics() {
    let (public, seed) = pq_kem::kem1024_keypair(None).unwrap();
    let (ct, _) = pq_kem::kem1024_encapsulate(&public).unwrap();
    let mut rng = Rng(13);
    for _ in 0..1500 {
        let _ = pq_kem::kem1024_decapsulate(&rng.mutate(&ct), &seed[..]);
        let _ = pq_kem::kem1024_encapsulate(&rng.mutate(&public));
        let n = rng.below(40);
        let _ = pq_kem::kem1024_keypair(Some(&rng.bytes(n)));
    }
}

#[test]
fn descriptor_verify_never_panics() {
    let signer = GatewaySigner::from_ed25519_seed(&[1u8; 32]).unwrap();
    let (public, _) = pq_kem::kem1024_keypair(Some(&[2u8; 32])).unwrap();
    let now = 1_767_229_200;
    let desc = signer
        .build_descriptor(3, now - 10, now + 1000, &public)
        .unwrap();
    let pq_pub = signer.pq_sig_pub();
    assert!(verify_descriptor(&desc, &signer.did, &pq_pub, now, None).is_ok());
    let binding = signer.pq_sig_binding().unwrap();
    let pq_pub_b64 = Value::String(b64::encode(&pq_pub));
    assert!(verify_pq_sig_binding(&signer.did, &pq_pub_b64, &binding));
    let mut rng = Rng(17);
    let keys: Vec<String> = desc.as_object().unwrap().keys().cloned().collect();
    for _ in 0..1500 {
        let mut d = desc.clone();
        let k = &keys[rng.below(keys.len())];
        match rng.below(3) {
            0 => d[k] = rng.junk(),
            1 => {
                d[k] = match d[k].as_str() {
                    Some(s) => Value::String(
                        String::from_utf8_lossy(&rng.mutate(s.as_bytes())).into_owned(),
                    ),
                    None => rng.junk(),
                }
            }
            _ => {
                d.as_object_mut().unwrap().remove(k);
            }
        }
        if d == desc {
            continue;
        }
        assert!(
            verify_descriptor(&d, &signer.did, &pq_pub, now, None).is_err(),
            "{k}"
        );
        let mut b = binding.clone();
        let bk = ["v", "ed25519", "mldsa87"][rng.below(3)];
        b[bk] = match b[bk].as_str() {
            Some(s) => {
                Value::String(String::from_utf8_lossy(&rng.mutate(s.as_bytes())).into_owned())
            }
            None => rng.junk(),
        };
        if b != binding {
            assert!(!verify_pq_sig_binding(&signer.did, &pq_pub_b64, &b));
        }
    }
}
