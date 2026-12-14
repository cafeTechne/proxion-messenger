// Post-quantum primitives served as one pinned, provenance-checked bundle.
// ML-KEM-768/1024 (FIPS 203), X-Wing (draft-connolly-cfrg-xwing-kem),
// and MLKEM1024-P384 (draft-irtf-cfrg-concrete-hybrid-kems, CNSA 2.0).
export { ml_kem768, ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
export { ml_kem768_x25519 as xwing, ml_kem1024_p384 } from '@noble/post-quantum/hybrid.js';
// ML-DSA-65 and ML-DSA-87 (FIPS 204) signatures, used next to Ed25519.
export { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
// Argon2id (RFC 9106) for the app-lock passphrase.
export { argon2idAsync } from '@noble/hashes/argon2.js';
