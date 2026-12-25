//! JSON as the Python reference reads and writes it.
//!
//! * [`parse_strict`]: `json.loads` with duplicate keys refused (the
//!   `object_pairs_hook=_no_dupes` of the Python) and no NaN/Infinity.
//! * [`dumps_compact`]: `json.dumps(obj, separators=(",", ":"),
//!   ensure_ascii=False, allow_nan=False)`, byte for byte, keys in insertion
//!   order, floats in Python `repr` form.
//! * [`canonical`]: the signed descriptor encoding (sorted keys, ASCII only,
//!   integers, printable-ASCII strings and objects only).

use core::fmt;

use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use zeroize::Zeroizing;

/// A growable byte buffer that wipes every allocation it leaves behind, so
/// serialising a plaintext does not scatter copies through freed memory.
pub(crate) struct SecretBuf(Zeroizing<Vec<u8>>);

impl SecretBuf {
    pub(crate) fn new() -> Self {
        SecretBuf(Zeroizing::new(Vec::with_capacity(256)))
    }

    fn reserve(&mut self, extra: usize) {
        let need = self.0.len().saturating_add(extra);
        if need > self.0.capacity() {
            let mut grown = Zeroizing::new(Vec::with_capacity(
                need.max(self.0.capacity().saturating_mul(2)),
            ));
            grown.extend_from_slice(&self.0);
            self.0 = grown; // the old allocation is wiped on drop
        }
    }

    pub(crate) fn push(&mut self, b: u8) {
        self.reserve(1);
        self.0.push(b);
    }

    pub(crate) fn extend_from_slice(&mut self, s: &[u8]) {
        self.reserve(s.len());
        self.0.extend_from_slice(s);
    }

    pub(crate) fn into_inner(self) -> Zeroizing<Vec<u8>> {
        self.0
    }
}

struct Strict(Value);

impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(StrictVisitor)
    }
}

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = Strict;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("JSON")
    }
    fn visit_bool<E>(self, v: bool) -> Result<Strict, E> {
        Ok(Strict(Value::Bool(v)))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Strict, E> {
        Ok(Strict(Value::Number(v.into())))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Strict, E> {
        Ok(Strict(Value::Number(v.into())))
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Strict, E> {
        Number::from_f64(v)
            .map(|n| Strict(Value::Number(n)))
            .ok_or_else(|| E::custom("non-finite"))
    }
    fn visit_str<E>(self, v: &str) -> Result<Strict, E> {
        Ok(Strict(Value::String(v.to_owned())))
    }
    fn visit_string<E>(self, v: String) -> Result<Strict, E> {
        Ok(Strict(Value::String(v)))
    }
    fn visit_unit<E>(self) -> Result<Strict, E> {
        Ok(Strict(Value::Null))
    }
    fn visit_none<E>(self) -> Result<Strict, E> {
        Ok(Strict(Value::Null))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Strict, A::Error> {
        let mut out = Vec::new();
        while let Some(Strict(v)) = seq.next_element()? {
            out.push(v);
        }
        Ok(Strict(Value::Array(out)))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Strict, A::Error> {
        let mut out = Map::new();
        while let Some(k) = map.next_key::<String>()? {
            if out.contains_key(&k) {
                return Err(de::Error::custom("duplicate key"));
            }
            let Strict(v) = map.next_value()?;
            out.insert(k, v);
        }
        Ok(Strict(Value::Object(out)))
    }
}

/// Parse UTF-8 JSON, refusing duplicate object keys and non-finite numbers.
/// Nesting beyond serde_json's limit (128) is refused too.
pub fn parse_strict(data: &[u8]) -> Option<Value> {
    serde_json::from_slice::<Strict>(data).ok().map(|s| s.0)
}

/// Whether any array or object sits deeper than `max_depth` (the top level is depth 1).
pub fn too_deep(value: &Value, max_depth: usize) -> bool {
    deeper_than(vec![(value, 1usize)], max_depth)
}

/// [`too_deep`] for an object held as a map.
pub fn object_too_deep(map: &Map<String, Value>, max_depth: usize) -> bool {
    max_depth < 1 || deeper_than(map.values().map(|v| (v, 2usize)).collect(), max_depth)
}

fn deeper_than(mut stack: Vec<(&Value, usize)>, max_depth: usize) -> bool {
    while let Some((v, d)) = stack.pop() {
        match v {
            Value::Array(a) => {
                if d > max_depth {
                    return true;
                }
                stack.extend(a.iter().map(|x| (x, d + 1)));
            }
            Value::Object(o) => {
                if d > max_depth {
                    return true;
                }
                stack.extend(o.values().map(|x| (x, d + 1)));
            }
            _ => {}
        }
    }
    false
}

fn write_str_py(out: &mut SecretBuf, s: &str, ascii: bool) {
    out.push(b'"');
    for c in s.chars() {
        match c {
            '"' => out.extend_from_slice(b"\\\""),
            '\\' => out.extend_from_slice(b"\\\\"),
            '\n' => out.extend_from_slice(b"\\n"),
            '\r' => out.extend_from_slice(b"\\r"),
            '\t' => out.extend_from_slice(b"\\t"),
            '\u{08}' => out.extend_from_slice(b"\\b"),
            '\u{0c}' => out.extend_from_slice(b"\\f"),
            c if (c as u32) < 0x20 || (ascii && (c as u32) > 0x7e) => {
                let mut buf = [0u16; 2];
                for unit in c.encode_utf16(&mut buf) {
                    out.extend_from_slice(format!("\\u{:04x}", unit).as_bytes());
                }
            }
            c => {
                let mut buf = [0u8; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
        }
    }
    out.push(b'"');
}

/// Python `repr(float)`: shortest round-trip digits; exponent form when the
/// decimal exponent is below -4 or at least 16 (`1e+16`, `1.5e-05`), and a
/// trailing `.0` on integral values in fixed form.
pub fn python_float_repr(f: f64) -> Option<String> {
    if !f.is_finite() {
        return None;
    }
    let sci = format!("{:e}", f); // shortest round-trip digits, e.g. "-1.2345e3"
    let (neg, body) = match sci.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, sci.as_str()),
    };
    let (mant, exp) = body.split_once('e')?;
    let exp: i32 = exp.parse().ok()?;
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let mut out = String::new();
    if neg {
        out.push('-');
    }
    if !(-4..16).contains(&exp) {
        let (first, rest) = digits.split_at(1);
        out.push_str(first);
        if !rest.is_empty() {
            out.push('.');
            out.push_str(rest);
        }
        out.push('e');
        out.push(if exp < 0 { '-' } else { '+' });
        out.push_str(&format!("{:02}", exp.unsigned_abs()));
        return Some(out);
    }
    let decpt = exp + 1; // digits before the decimal point
    if decpt <= 0 {
        out.push_str("0.");
        out.push_str(&"0".repeat(decpt.unsigned_abs() as usize));
        out.push_str(&digits);
    } else {
        let decpt = decpt as usize;
        if digits.len() <= decpt {
            out.push_str(&digits);
            out.push_str(&"0".repeat(decpt - digits.len()));
            out.push_str(".0");
        } else {
            let (int, frac) = digits.split_at(decpt);
            out.push_str(int);
            out.push('.');
            out.push_str(frac);
        }
    }
    Some(out)
}

fn write_number(out: &mut SecretBuf, n: &Number) -> Option<()> {
    if let Some(u) = n.as_u64() {
        out.extend_from_slice(u.to_string().as_bytes());
    } else if let Some(i) = n.as_i64() {
        out.extend_from_slice(i.to_string().as_bytes());
    } else {
        out.extend_from_slice(python_float_repr(n.as_f64()?)?.as_bytes());
    }
    Some(())
}

fn write_compact(out: &mut SecretBuf, v: &Value) -> Option<()> {
    match v {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(n) => write_number(out, n)?,
        Value::String(s) => write_str_py(out, s, false),
        Value::Array(a) => {
            out.push(b'[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_compact(out, x)?;
            }
            out.push(b']');
        }
        Value::Object(o) => {
            out.push(b'{');
            for (i, (k, x)) in o.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_str_py(out, k, false);
                out.push(b':');
                write_compact(out, x)?;
            }
            out.push(b'}');
        }
    }
    Some(())
}

/// `json.dumps(v, separators=(",", ":"), ensure_ascii=False, allow_nan=False)`.
/// Callers bound the nesting depth first.
pub fn dumps_compact(v: &Value) -> Option<Zeroizing<Vec<u8>>> {
    let mut out = SecretBuf::new();
    write_compact(&mut out, v)?;
    Some(out.into_inner())
}

/// Largest integer magnitude the canonical encoding allows (2^53 - 1).
pub const MAX_SAFE_INT: i64 = (1 << 53) - 1;

fn printable(s: &str) -> bool {
    s.bytes().all(|b| (b' '..=b'~').contains(&b))
}

fn write_canonical(out: &mut SecretBuf, v: &Value, depth: usize) -> Option<()> {
    if depth > 64 {
        return None;
    }
    match v {
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            out.push(b'{');
            for (i, k) in keys.into_iter().enumerate() {
                if !printable(k) {
                    return None;
                }
                if i > 0 {
                    out.push(b',');
                }
                write_str_py(out, k, true);
                out.push(b':');
                write_canonical(out, o.get(k.as_str())?, depth + 1)?;
            }
            out.push(b'}');
        }
        Value::String(s) => {
            if !printable(s) {
                return None;
            }
            write_str_py(out, s, true);
        }
        Value::Number(n) => {
            let i = n.as_i64()?;
            if !(-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&i) {
                return None;
            }
            out.extend_from_slice(i.to_string().as_bytes());
        }
        _ => return None,
    }
    Some(())
}

/// The signed encoding of `relay_envelope.canonical_json`.
pub fn canonical(v: &Value) -> Option<Vec<u8>> {
    let mut out = SecretBuf::new();
    write_canonical(&mut out, v, 0)?;
    Some(out.into_inner().to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn float_repr_matches_python() {
        let cases = [
            (0.0, "0.0"),
            (-0.0, "-0.0"),
            (1.0, "1.0"),
            (0.1, "0.1"),
            (1.5, "1.5"),
            (1e16, "1e+16"),
            (1e15, "1000000000000000.0"),
            (1.5e-5, "1.5e-05"),
            (0.0001, "0.0001"),
            (1e-5, "1e-05"),
            (123456789.125, "123456789.125"),
            (1e100, "1e+100"),
            (-2.5e-300, "-2.5e-300"),
            (1767225600.123, "1767225600.123"),
            (9007199254740993.0, "9007199254740992.0"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
        ];
        for (f, want) in cases {
            assert_eq!(python_float_repr(f).unwrap(), want, "{f}");
        }
    }

    #[test]
    fn strict_parse() {
        assert!(parse_strict(br#"{"a":1,"a":2}"#).is_none());
        assert!(parse_strict(br#"{"a":{"b":1,"b":1}}"#).is_none());
        assert!(parse_strict(b"NaN").is_none());
        assert!(parse_strict(b"[Infinity]").is_none());
        assert!(parse_strict(br#"{"a":[1,2,{"c":null}]}"#).is_some());
    }

    #[test]
    fn compact_like_python() {
        let v = parse_strict(
            "{\"t\":\"a\\u0001\\\"\\\\\\n\u{7f}é\u{1F600}\",\"n\":[1,-2,0.5,true,null]}".as_bytes(),
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(dumps_compact(&v).unwrap().to_vec()).unwrap(),
            "{\"t\":\"a\\u0001\\\"\\\\\\n\u{7f}é\u{1F600}\",\"n\":[1,-2,0.5,true,null]}"
        );
    }
}
