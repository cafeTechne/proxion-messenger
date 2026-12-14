// Hybrid post-quantum key encapsulation: X-Wing (ML-KEM-768 + X25519,
// draft-connolly-cfrg-xwing-kem). Shared secrets stay safe if either ML-KEM or
// X25519 holds, so recorded traffic is not readable later by a quantum computer
// as long as ML-KEM stands. The gateway implements the same construction in
// `proxion_messenger_core/pq_kem.py`; both are checked against the IETF and NIST
// vectors in `test-vectors/pq-kem.json`.
import { xwing, ml_kem1024_p384 } from './pq.bundle.js';

export const XWING = Object.freeze({ seed: 32, publicKey: 1216, cipherText: 1120, sharedSecret: 32 });
export const MLKEM1024_P384 = Object.freeze({
    name: 'MLKEM1024-P384',
    seed: 32,
    eseed: 80,
    publicKey: 1665,
    cipherText: 1665,
    sharedSecret: 32,
});

const random = length => crypto.getRandomValues(new Uint8Array(length));
function bytes(value, length, label) {
    if (!(value instanceof Uint8Array) || value.length !== length) throw Error(`Invalid ${label}`);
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
    return xwing.decapsulate(bytes(cipherText, XWING.cipherText, 'X-Wing ciphertext'), bytes(secretKey, XWING.seed, 'X-Wing secret key'));
}

/** MLKEM1024-P384 (draft-irtf-cfrg-concrete-hybrid-kems, CNSA 2.0) key pair; secret key is 32-byte seed. */
export function kem1024KeyPair(seed = random(MLKEM1024_P384.seed)) {
    const { publicKey, secretKey } = ml_kem1024_p384.keygen(bytes(seed, MLKEM1024_P384.seed, 'MLKEM1024-P384 seed'));
    return { publicKey, secretKey };
}

/** Encapsulates to `publicKey` (1665 B). `eseed` (80 B) is only for known-answer tests. */
export function kem1024Encapsulate(publicKey, eseed = undefined) {
    bytes(publicKey, MLKEM1024_P384.publicKey, 'MLKEM1024-P384 public key');
    const { cipherText, sharedSecret } = eseed === undefined
        ? ml_kem1024_p384.encapsulate(publicKey)
        : ml_kem1024_p384.encapsulate(publicKey, bytes(eseed, MLKEM1024_P384.eseed, 'MLKEM1024-P384 encapsulation seed'));
    return { cipherText, sharedSecret };
}

/** Decapsulates `cipherText` (1665 B) under 32-byte `secretKey`. */
export function kem1024Decapsulate(cipherText, secretKey) {
    return ml_kem1024_p384.decapsulate(
        bytes(cipherText, MLKEM1024_P384.cipherText, 'MLKEM1024-P384 ciphertext'),
        bytes(secretKey, MLKEM1024_P384.seed, 'MLKEM1024-P384 secret key'),
    );
}
