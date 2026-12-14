// Hybrid post-quantum key encapsulation: MLKEM1024-P384 (ML-KEM-1024 + P-384,
// draft-irtf-cfrg-concrete-hybrid-kems, CNSA 2.0). Shared secrets stay safe if
// either ML-KEM or P-384 holds, so recorded traffic is not readable later by a
// quantum computer as long as ML-KEM stands. The gateway implements the same
// construction in `proxion_messenger_core/pq_kem.py` and a live test checks that
// both agree; ML-KEM-1024 is checked against the NIST vectors in
// `test-vectors/pq-kem.json`.
import { ml_kem1024_p384 } from './pq.bundle.js';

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
