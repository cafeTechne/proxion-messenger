// build-argon2-wasm.mjs: build web/argon2.wasm from crates/proxion-wasm.
//
//   node scripts/build-argon2-wasm.mjs           rebuild, write argon2.wasm + .sha256
//   node scripts/build-argon2-wasm.mjs --check   rebuild and fail unless it matches
//                                                the committed binary and hash
//
// The build is reproducible: the toolchain is pinned in the crate's
// rust-toolchain.toml (and checked here), dependencies come from Cargo.lock,
// and local paths are remapped so neither the checkout nor CARGO_HOME ends up
// in the binary. CI runs --check, so the committed binary is provably built
// from this source.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CRATE = resolve(WEB, '..', 'crates', 'proxion-wasm');
const TARGET = 'wasm32-unknown-unknown';
export const WASM_NAME = 'argon2.wasm';

export function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

export function hashLine(bytes) {
    return `${sha256Hex(bytes)}  ${WASM_NAME}\n`;
}

function pinnedToolchain() {
    const m = readFileSync(join(CRATE, 'rust-toolchain.toml'), 'utf8').match(/^channel\s*=\s*"([^"]+)"/m);
    if (!m) throw Error('rust-toolchain.toml has no channel');
    return m[1];
}

function cargoBin() {
    const local = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin', 'cargo');
    return existsSync(local) ? local : 'cargo';
}

function run(cmd, args, env) {
    const r = spawnSync(cmd, args, { cwd: CRATE, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    if (r.status !== 0) throw Error(`${cmd} ${args.join(' ')} failed (${r.status ?? r.error})`);
    return r.stdout;
}

function build() {
    const cargo = cargoBin();
    const want = pinnedToolchain();
    const rustc = run(cargo === 'cargo' ? 'rustc' : join(dirname(cargo), 'rustc'), ['--version'], process.env);
    if (!rustc.startsWith(`rustc ${want} `)) throw Error(`Need rustc ${want}, found ${rustc.trim()}`);
    const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo');
    const registry = join(cargoHome, 'registry', 'src');
    const remaps = [`--remap-path-prefix=${CRATE}=/proxion-wasm`, `--remap-path-prefix=${cargoHome}=/cargo`];
    if (existsSync(registry)) {
        for (const index of readdirSync(registry)) remaps.push(`--remap-path-prefix=${join(registry, index)}=/crates`);
    }
    const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: remaps.join('\x1f'), SOURCE_DATE_EPOCH: '0' };
    delete env.RUSTFLAGS;
    run(cargo, ['build', '--locked', '--release', '--lib', '--target', TARGET], env);
    return readFileSync(join(CRATE, 'target', TARGET, 'release', 'proxion_wasm.wasm'));
}

function main() {
    const check = process.argv.includes('--check');
    const bytes = build();
    const wasmPath = join(WEB, WASM_NAME), hashPath = join(WEB, WASM_NAME + '.sha256');
    if (check) {
        const committed = existsSync(wasmPath) ? readFileSync(wasmPath) : Buffer.alloc(0);
        const hash = existsSync(hashPath) ? readFileSync(hashPath, 'utf8') : '';
        const problems = [];
        if (!committed.equals(bytes)) problems.push(`${WASM_NAME} differs from the rebuild (${sha256Hex(committed)} vs ${sha256Hex(bytes)})`);
        if (hash !== hashLine(bytes)) problems.push(`${WASM_NAME}.sha256 does not match the rebuild`);
        if (problems.length) {
            console.error(problems.join('\n'));
            process.exit(1);
        }
        console.log(`${WASM_NAME} matches its source: ${sha256Hex(bytes)} (${bytes.length} bytes)`);
        return;
    }
    writeFileSync(wasmPath, bytes);
    writeFileSync(hashPath, hashLine(bytes));
    console.log(`Wrote ${WASM_NAME}: ${sha256Hex(bytes)} (${bytes.length} bytes)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
