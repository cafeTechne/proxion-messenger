//! Unpadded base64url, strict: alphabet only, no padding, canonical trailing bits.

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn val(c: u8) -> Option<u32> {
    match c {
        b'A'..=b'Z' => Some(u32::from(c - b'A')),
        b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
        b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

fn sym(v: u32) -> char {
    char::from(ALPHABET.get((v & 63) as usize).copied().unwrap_or(b'A'))
}

/// Encode without padding.
pub fn encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = u32::from(chunk.first().copied().unwrap_or(0));
        let b1 = u32::from(chunk.get(1).copied().unwrap_or(0));
        let b2 = u32::from(chunk.get(2).copied().unwrap_or(0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(sym(n >> 18));
        out.push(sym(n >> 12));
        if chunk.len() > 1 {
            out.push(sym(n >> 6));
        }
        if chunk.len() > 2 {
            out.push(sym(n));
        }
    }
    out
}

/// Strict decode. Accepts the empty string (callers apply their own length
/// rules); refuses padding, any other character, a length of 1 mod 4 and
/// non-zero trailing bits, so every byte string has exactly one encoding.
pub fn decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    if bytes.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3 + 2);
    for chunk in bytes.chunks(4) {
        let mut n: u32 = 0;
        for (i, &c) in chunk.iter().enumerate() {
            n |= val(c)? << (18 - 6 * i as u32);
        }
        out.push((n >> 16) as u8);
        match chunk.len() {
            4 => {
                out.push((n >> 8) as u8);
                out.push(n as u8);
            }
            3 => {
                if n & 0xFF != 0 {
                    return None;
                }
                out.push((n >> 8) as u8);
            }
            2 => {
                if n & 0xFFFF != 0 {
                    return None;
                }
            }
            _ => return None,
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_strictness() {
        for n in 0..64usize {
            let data: Vec<u8> = (0..n).map(|i| (i * 37 + 11) as u8).collect();
            let e = encode(&data);
            assert!(!e.contains('='));
            assert_eq!(decode(&e).as_deref(), Some(&data[..]));
        }
        assert_eq!(decode("AA").as_deref(), Some(&[0u8][..]));
        assert_eq!(decode("AB"), None); // non-canonical trailing bits
        assert_eq!(decode("AAA").as_deref(), Some(&[0u8, 0][..]));
        assert_eq!(decode("AAB"), None);
        assert_eq!(decode("A"), None);
        assert_eq!(decode("AA=="), None);
        assert_eq!(decode("A+/A"), None);
        assert_eq!(decode("AAAA AAA"), None);
        assert_eq!(decode("").as_deref(), Some(&[][..]));
        assert_eq!(encode(b"\xfb\xff"), "-_8");
    }
}
