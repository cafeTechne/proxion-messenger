// ML-DSA-65 (FIPS 204) signatures, used next to Ed25519 so a message stays
// authentic even once Ed25519 can be forged. Each use passes its own context
// string, so a signature made for one purpose cannot be replayed as another.
// The gateway verifies with `cryptography` (OpenSSL 3.5); both are checked
// against the NIST vectors in `test-vectors/pq-dsa.json`.
import { ml_dsa65, ml_dsa87 } from './pq.bundle.js';

export const MLDSA65 = Object.freeze({ seed: 32, publicKey: 1952, signature: 3309 });
export const MLDSA87 = Object.freeze({ name: 'ML-DSA-87', seed: 32, publicKey: 2592, signature: 4627 });
const enc = new TextEncoder();
const context = value => typeof value === 'string' ? enc.encode(value) : value;

export function mldsaKeyPair(seed = crypto.getRandomValues(new Uint8Array(MLDSA65.seed))) {
    if (!(seed instanceof Uint8Array) || seed.length !== MLDSA65.seed) throw Error('Invalid ML-DSA seed');
    return ml_dsa65.keygen(seed);
}

// Deterministic signing (FIPS 204's deterministic variant): the same envelope
// always gets the same signature, so an exact retry after a lost acknowledgement
// resends identical bytes, as it does with Ed25519.
export function mldsaSign(secretKey, message, ctx) {
    return ml_dsa65.sign(message, secretKey, { context: context(ctx), extraEntropy: false });
}

/** Never throws: false for any malformed key, signature or mismatch. */
export function mldsaVerify(publicKey, message, signature, ctx) {
    try {
        if (!(publicKey instanceof Uint8Array) || publicKey.length !== MLDSA65.publicKey) return false;
        if (!(signature instanceof Uint8Array) || signature.length !== MLDSA65.signature) return false;
        return ml_dsa65.verify(signature, message, publicKey, { context: context(ctx) });
    } catch { return false; }
}

/** ML-DSA-87 (FIPS 204, CNSA 2.0): pub 2592 B, sig 4627 B. */
export function mldsa87KeyPair(seed = crypto.getRandomValues(new Uint8Array(MLDSA87.seed))) {
    if (!(seed instanceof Uint8Array) || seed.length !== MLDSA87.seed) throw Error('Invalid ML-DSA-87 seed');
    return ml_dsa87.keygen(seed);
}

export function mldsa87Sign(secretKey, message, ctx) {
    return ml_dsa87.sign(message, secretKey, { context: context(ctx), extraEntropy: false });
}

/** Never throws: false for any malformed key, signature or mismatch. */
export function mldsa87Verify(publicKey, message, signature, ctx) {
    try {
        if (!(publicKey instanceof Uint8Array) || publicKey.length !== MLDSA87.publicKey) return false;
        if (!(signature instanceof Uint8Array) || signature.length !== MLDSA87.signature) return false;
        return ml_dsa87.verify(signature, message, publicKey, { context: context(ctx) });
    } catch { return false; }
}
