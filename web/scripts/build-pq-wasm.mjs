// build-pq-wasm.mjs: build web/pq.wasm (ML-KEM-1024, ML-DSA-87) from
// crates/proxion-pq-wasm.
//
//   node scripts/build-pq-wasm.mjs           rebuild, write pq.wasm + .sha256
//   node scripts/build-pq-wasm.mjs --check   rebuild and fail unless it matches
//                                            the committed binary and hash
//
// Built with WebAssembly SIMD (simd128): about twice as fast for ML-DSA, and
// every engine the app supports has it. Where it does not validate, the Worker
// fails to start and pq-wasm.js uses noble instead. P-384 field arithmetic
// uses 32-bit limbs (cpubits): wasm has no 64x64->128 multiply, so 64-bit
// limbs are slower there. Reproducible: see wasm-build.mjs.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashLine as line, main } from './wasm-build.mjs';

export const WASM_NAME = 'pq.wasm';
export const FLAGS = ['-Ctarget-feature=+simd128', '--cfg', 'cpubits="32"'];
export const hashLine = (bytes) => line(bytes, WASM_NAME);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main({ crate: 'proxion-pq-wasm', lib: 'proxion_pq_wasm', out: WASM_NAME, flags: FLAGS });
}
