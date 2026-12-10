// Hybrid post-quantum key encapsulation: X-Wing (ML-KEM-768 + X25519,
// draft-connolly-cfrg-xwing-kem). Shared secrets stay safe if either ML-KEM or
// X25519 holds, so recorded traffic is not readable later by a quantum computer
// as long as ML-KEM stands. The gateway implements the same construction in
// `proxion_messenger_core/pq_kem.py`; both are checked against the IETF and NIST
// vectors in `test-vectors/pq-kem.json`.
import { xwing } from './pq.bundle.js';

export const XWING = Object.freeze({ seed: 32, publicKey: 1216, cipherText: 1120, sharedSecret: 32 });

const random = length => crypto.getRandomValues(new Uint8Array(length));
function bytes(value, length, label) {
    if (!(value instanceof Uint8Array) || value.length !== length) throw Error(`Invalid X-Wing ${label}`);
    return value;
}

/** A key pair; the secret key is the 32-byte seed. */
export function xwingKeyPair(seed = random(XWING.seed)) {
    const { publicKey, secretKey } = xwing.keygen(bytes(seed, XWING.seed, 'seed'));
    return { publicKey, secretKey };
}

/** Encapsulates to `publicKey`. `eseed` (64 bytes) is only for known-answer tests. */
export function xwingEncapsulate(publicKey, eseed = undefined) {
    bytes(publicKey, XWING.publicKey, 'public key');
    const { cipherText, sharedSecret } = eseed === undefined
        ? xwing.encapsulate(publicKey)
        : xwing.encapsulate(publicKey, bytes(eseed, 64, 'encapsulation seed'));
    return { cipherText, sharedSecret };
}

/** The shared secret for `cipherText`; a tampered ciphertext yields an unrelated secret. */
export function xwingDecapsulate(cipherText, secretKey) {
    return xwing.decapsulate(bytes(cipherText, XWING.cipherText, 'ciphertext'), bytes(secretKey, XWING.seed, 'secret key'));
}
