// Post-quantum primitives served as one pinned, provenance-checked bundle.
// ML-KEM-768 is FIPS 203; ml_kem768_x25519 is X-Wing (draft-connolly-cfrg-xwing-kem).
export { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
export { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
// ML-DSA-65 (FIPS 204) signatures, used next to Ed25519.
export { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
// Argon2id (RFC 9106) for the app-lock passphrase.
export { argon2idAsync } from '@noble/hashes/argon2.js';
