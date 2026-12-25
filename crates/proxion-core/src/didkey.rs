//! did:key for Ed25519 (`did:key:z` + base58btc(0xed 0x01 || 32-byte key)), as `didkey.py`.

const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MULTICODEC_ED25519_PUB: [u8; 2] = [0xed, 0x01];
/// A did:key for Ed25519 is 56 characters; anything far longer is refused
/// before the quadratic base58 decode.
const MAX_DID_CHARS: usize = 128;

fn b58_decode(s: &str) -> Option<Vec<u8>> {
    let leading = s.bytes().take_while(|&b| b == b'1').count();
    let mut num: Vec<u8> = Vec::new(); // big-endian
    for c in s.bytes().skip(leading) {
        let mut carry = ALPHABET.iter().position(|&a| a == c)? as u32;
        for byte in num.iter_mut().rev() {
            carry += u32::from(*byte) * 58;
            *byte = (carry & 0xff) as u8;
            carry >>= 8;
        }
        while carry > 0 {
            num.insert(0, (carry & 0xff) as u8);
            carry >>= 8;
        }
    }
    let mut out = vec![0u8; leading];
    out.extend_from_slice(&num);
    Some(out)
}

fn b58_encode(data: &[u8]) -> String {
    let leading = data.iter().take_while(|&&b| b == 0).count();
    let mut digits: Vec<u8> = Vec::new(); // little-endian base 58
    for &b in data.iter().skip(leading) {
        let mut carry = u32::from(b);
        for d in digits.iter_mut() {
            carry += u32::from(*d) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let mut out = "1".repeat(leading);
    for &d in digits.iter().rev() {
        out.push(char::from(
            ALPHABET.get(d as usize).copied().unwrap_or(b'1'),
        ));
    }
    out
}

/// The 32-byte Ed25519 public key of a did:key, or `None`.
pub fn did_to_pub_key(did: &str) -> Option<[u8; 32]> {
    if did.len() > MAX_DID_CHARS {
        return None;
    }
    let raw = b58_decode(did.strip_prefix("did:key:z")?)?;
    if raw.len() != 34 || raw.get(..2) != Some(&MULTICODEC_ED25519_PUB[..]) {
        return None;
    }
    raw.get(2..)?.try_into().ok()
}

pub fn pub_key_to_did(pub_key: &[u8; 32]) -> String {
    let mut raw = MULTICODEC_ED25519_PUB.to_vec();
    raw.extend_from_slice(pub_key);
    format!("did:key:z{}", b58_encode(&raw))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        for seed in 0u8..20 {
            let pk = [seed.wrapping_mul(13); 32];
            let did = pub_key_to_did(&pk);
            assert!(did.starts_with("did:key:z6Mk"));
            assert_eq!(did_to_pub_key(&did), Some(pk));
        }
        assert_eq!(did_to_pub_key("did:key:z0"), None);
        assert_eq!(did_to_pub_key("did:key:z6MkExample"), None);
        assert_eq!(did_to_pub_key("did:web:x"), None);
    }
}
