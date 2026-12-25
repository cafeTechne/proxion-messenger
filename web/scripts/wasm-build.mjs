// wasm-build.mjs: the reproducible wasm32 build behind build-argon2-wasm.mjs
// and build-pq-wasm.mjs.
//
// The toolchain is pinned in each crate's rust-toolchain.toml (and checked
// here), dependencies come from Cargo.lock, and local paths are remapped so
// neither the checkout nor CARGO_HOME ends up in the binary. CI runs each
// script with --check, so a committed binary is provably built from its source.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = 'wasm32-unknown-unknown';

export function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

export function hashLine(bytes, name) {
    return `${sha256Hex(bytes)}  ${name}\n`;
}

function pinnedToolchain(crate) {
    const m = readFileSync(join(crate, 'rust-toolchain.toml'), 'utf8').match(/^channel\s*=\s*"([^"]+)"/m);
    if (!m) throw Error('rust-toolchain.toml has no channel');
    return m[1];
}

function cargoBin() {
    const local = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin', 'cargo');
    return existsSync(local) ? local : 'cargo';
}

function run(cwd, cmd, args, env) {
    const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    if (r.status !== 0) throw Error(`${cmd} ${args.join(' ')} failed (${r.status ?? r.error})`);
    return r.stdout;
}

// crate: directory name under crates/; lib: the cdylib's file stem; flags:
// extra rustc flags (target features), part of what --check reproduces.
function build({ crate, lib, flags = [] }) {
    const dir = resolve(WEB, '..', 'crates', crate);
    const cargo = cargoBin();
    const want = pinnedToolchain(dir);
    const rustc = run(dir, cargo === 'cargo' ? 'rustc' : join(dirname(cargo), 'rustc'), ['--version'], process.env);
    if (!rustc.startsWith(`rustc ${want} `)) throw Error(`Need rustc ${want}, found ${rustc.trim()}`);
    const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo');
    const registry = join(cargoHome, 'registry', 'src');
    const remaps = [`--remap-path-prefix=${dir}=/${crate}`, `--remap-path-prefix=${cargoHome}=/cargo`];
    if (existsSync(registry)) {
        for (const index of readdirSync(registry)) remaps.push(`--remap-path-prefix=${join(registry, index)}=/crates`);
    }
    const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: [...remaps, ...flags].join('\x1f'), SOURCE_DATE_EPOCH: '0' };
    delete env.RUSTFLAGS;
    run(dir, cargo, ['build', '--locked', '--release', '--lib', '--target', TARGET], env);
    return readFileSync(join(dir, 'target', TARGET, 'release', `${lib}.wasm`));
}

export function main(spec) {
    const check = process.argv.includes('--check');
    const bytes = build(spec);
    const name = spec.out;
    const wasmPath = join(WEB, name), hashPath = join(WEB, name + '.sha256');
    if (check) {
        const committed = existsSync(wasmPath) ? readFileSync(wasmPath) : Buffer.alloc(0);
        const hash = existsSync(hashPath) ? readFileSync(hashPath, 'utf8') : '';
        const problems = [];
        if (!committed.equals(bytes)) problems.push(`${name} differs from the rebuild (${sha256Hex(committed)} vs ${sha256Hex(bytes)})`);
        if (hash !== hashLine(bytes, name)) problems.push(`${name}.sha256 does not match the rebuild`);
        if (problems.length) {
            console.error(problems.join('\n'));
            process.exit(1);
        }
        console.log(`${name} matches its source: ${sha256Hex(bytes)} (${bytes.length} bytes)`);
        return;
    }
    writeFileSync(wasmPath, bytes);
    writeFileSync(hashPath, hashLine(bytes, name));
    console.log(`Wrote ${name}: ${sha256Hex(bytes)} (${bytes.length} bytes)`);
}
