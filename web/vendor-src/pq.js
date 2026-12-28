// Post-quantum primitives served as one pinned, provenance-checked bundle.
// MLKEM1024-P384 (draft-irtf-cfrg-concrete-hybrid-kems, CNSA 2.0), with
// ML-KEM-1024 (FIPS 203) exported for the known-answer tests.
export { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
export { ml_kem1024_p384 } from '@noble/post-quantum/hybrid.js';
// P-384 alone, for the hybrid's curve half next to the wasm ML-KEM (pq-worker.js).
export { p384 } from '@noble/curves/nist.js';
// ML-DSA-87 (FIPS 204) signatures, used next to Ed25519.
export { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
// Argon2id (RFC 9106) for the app-lock passphrase.
export { argon2idAsync } from '@noble/hashes/argon2.js';
// AES-256-GCM and HMAC-SHA-384 that run synchronously, for records encrypted
// inside a database transaction (direct-file-db.js).
export { gcm } from '@noble/ciphers/aes.js';
export { hmac } from '@noble/hashes/hmac.js';
export { sha384 } from '@noble/hashes/sha2.js';
