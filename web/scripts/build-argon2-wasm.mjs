// build-argon2-wasm.mjs: build web/argon2.wasm from crates/proxion-wasm.
//
//   node scripts/build-argon2-wasm.mjs           rebuild, write argon2.wasm + .sha256
//   node scripts/build-argon2-wasm.mjs --check   rebuild and fail unless it matches
//                                                the committed binary and hash
//
// Reproducible: see wasm-build.mjs.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashLine as line, main } from './wasm-build.mjs';

export { sha256Hex } from './wasm-build.mjs';
export const WASM_NAME = 'argon2.wasm';
export const hashLine = (bytes) => line(bytes, WASM_NAME);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main({ crate: 'proxion-wasm', lib: 'proxion_wasm', out: WASM_NAME });
}
