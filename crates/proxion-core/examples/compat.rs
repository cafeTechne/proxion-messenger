//! Compatibility helper for the Python cross-check
//! (proxion-messenger-core/tests/test_rust_core_compat.py).
//!
//! Reads one JSON request per line on stdin and writes one JSON reply per
//! line on stdout. Binary values are hex, except envelope fields, which keep
//! their wire form. A refusal is `{"error": true}`.

use std::io::{self, BufRead, Write};

use proxion_core::descriptor::{verify_descriptor, verify_pq_sig_binding, GatewaySigner};
use proxion_core::envelope::{admission_tag, open_envelope, seal, InboundKey};
use proxion_core::{b64, json, pq_kem, vault};
use serde_json::{json, Value};

fn hex(v: &Value) -> Option<Vec<u8>> {
    let s = v.as_str()?;
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn handle(req: &Value) -> Option<Value> {
    let label = || {
        req["label"]
            .as_str()
            .and_then(|l| vault::Label::new(l).ok())
    };
    match req["op"].as_str()? {
        "seal_pxs1" => {
            let blob =
                vault::seal_bytes(&hex(&req["data"])?, &hex(&req["dek"])?, &label()?).ok()?;
            Some(json!({ "blob": to_hex(&blob) }))
        }
        "open_pxs1" => {
            let data =
                vault::open_bytes(&hex(&req["blob"])?, &hex(&req["dek"])?, &label()?).ok()?;
            Some(json!({ "data": to_hex(&data) }))
        }
        "seal_bound" => {
            let s = vault::DataSealer::new(&hex(&req["dek"])?).ok()?;
            let blob = s
                .seal(&hex(&req["data"])?, &label()?, req["bind"].as_str()?)
                .ok()?;
            Some(json!({ "blob": to_hex(&blob) }))
        }
        "open_bound" => {
            let s = vault::DataSealer::new(&hex(&req["dek"])?).ok()?;
            let data = s
                .open(&hex(&req["blob"])?, &label()?, req["bind"].as_str()?)
                .ok()?;
            Some(json!({ "data": to_hex(&data) }))
        }
        "subkey" => {
            let k = vault::subkey(&hex(&req["dek"])?, &label()?).ok()?;
            Some(json!({ "key": to_hex(&k[..]) }))
        }
        "kem_keypair" => {
            let (public, _) = pq_kem::kem1024_keypair(Some(&hex(&req["seed"])?)).ok()?;
            Some(json!({ "pub": to_hex(&public) }))
        }
        "kem_encap" => {
            let (ct, ss) = pq_kem::kem1024_encapsulate(&hex(&req["pub"])?).ok()?;
            Some(json!({ "ct": to_hex(&ct), "ss": to_hex(&ss[..]) }))
        }
        "kem_decap" => {
            let ss = pq_kem::kem1024_decapsulate(&hex(&req["ct"])?, &hex(&req["seed"])?).ok()?;
            Some(json!({ "ss": to_hex(&ss[..]) }))
        }
        "seal_pxe1" => {
            let adm = match &req["adm"] {
                Value::Null => None,
                v => Some(hex(v)?),
            };
            let outer = seal(
                req["inner"].as_object()?,
                req["route"].as_str()?,
                req["did"].as_str()?,
                u32::try_from(req["epoch"].as_u64()?).ok()?,
                &hex(&req["pub"])?,
                u8::try_from(req["eph"].as_u64()?).ok()?,
                adm.as_deref(),
            )
            .ok()?;
            Some(json!({ "outer": outer }))
        }
        "open_pxe1" => {
            let seed = hex(&req["seed"])?;
            let public = hex(&req["pub"])?;
            let epoch = req["epoch"].as_u64()?;
            let (route, inner) = open_envelope(&req["outer"], req["did"].as_str()?, |e| {
                (u64::from(e) == epoch).then_some(InboundKey {
                    seed: &seed,
                    public: &public,
                })
            })
            .ok()?;
            Some(json!({ "route": route, "inner": inner }))
        }
        "dumps" => {
            let raw = json::dumps_compact(&req["value"])?;
            Some(json!({ "text": String::from_utf8(raw.to_vec()).ok()? }))
        }
        "identity" => {
            let s = GatewaySigner::from_ed25519_seed(&hex(&req["ed_seed"])?)?;
            Some(json!({
                "did": s.did,
                "pq_sig_pub": b64::encode(&s.pq_sig_pub()),
                "pq_sig_bind": s.pq_sig_binding()?,
            }))
        }
        "build_descriptor" => {
            let s = GatewaySigner::from_ed25519_seed(&hex(&req["ed_seed"])?)?;
            let d = s
                .build_descriptor(
                    u32::try_from(req["epoch"].as_u64()?).ok()?,
                    req["not_before"].as_i64()?,
                    req["not_after"].as_i64()?,
                    &hex(&req["pub"])?,
                )
                .ok()?;
            Some(json!({ "descriptor": d }))
        }
        "verify_descriptor" => {
            let last = req["last_epoch"]
                .as_u64()
                .and_then(|l| u32::try_from(l).ok());
            let (epoch, public) = verify_descriptor(
                &req["descriptor"],
                req["did"].as_str()?,
                &hex(&req["pq_sig_pub"])?,
                req["now"].as_i64()?,
                last,
            )
            .ok()?;
            Some(json!({ "epoch": epoch, "pub": to_hex(&public) }))
        }
        "admission_tag" => {
            let key: [u8; 32] = hex(&req["key"])?.try_into().ok()?;
            let epoch = u32::try_from(req["epoch"].as_u64()?).ok()?;
            Some(json!({ "adm": to_hex(&admission_tag(&key, epoch, &hex(&req["box"])?)) }))
        }
        "verify_binding" => Some(json!({
            "ok": verify_pq_sig_binding(req["did"].as_str()?, &req["pq_sig_pub"], &req["pq_sig_bind"])
        })),
        _ => None,
    }
}

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let mut out = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(req) => handle(&req).unwrap_or_else(|| json!({ "error": true })),
            Err(_) => json!({ "error": true }),
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}
