// The production bundle (scripts/bundle-web.mjs): reproducible bytes, and a
// service worker SHELL that lists exactly what the bundle serves.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleWeb, shellList, ENTRIES } from './scripts/bundle-web.mjs';

const WEB = fileURLToPath(new URL('.', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'proxion-bundle-test-'));
const a = join(work, 'a'), b = join(work, 'b');

function digests(dir, base = dir, out = {}) {
    for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) digests(path, base, out);
        else out[path.slice(base.length + 1)] = createHash('sha256').update(readFileSync(path)).digest('hex');
    }
    return out;
}

let first;
beforeAll(async () => {
    first = await bundleWeb(WEB, a);
    await bundleWeb(WEB, b);
}, 60000);
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('web bundle', () => {
    it('gives the same bytes for the same input', () => {
        expect(digests(b)).toEqual(digests(a));
    });

    it('keeps the entry names and splits the rest into chunks', () => {
        for (const entry of ENTRIES) expect(first.outputs).toContain(entry);
        expect(first.outputs.filter(f => !ENTRIES.includes(f)).every(f => /^chunk-[A-Z0-9]+\.js$/.test(f))).toBe(true);
    });

    it('keeps the wasm Workers and their modules', () => {
        for (const name of ['argon2-worker.js', 'argon2.wasm', 'pq-worker.js', 'pq.wasm']) {
            expect(existsSync(join(a, name)), name).toBe(true);
        }
        for (const name of ['argon2.wasm', 'pq.wasm']) expect(readFileSync(join(a, name))).toEqual(readFileSync(join(WEB, name)));
        // The PQ Worker imports only chunks the bundle serves, never pq.bundle.js.
        const worker = readFileSync(join(a, 'pq-worker.js'), 'utf8');
        const imports = [...worker.matchAll(/from\s*"\.\/([^"]+)"/g)].map(m => m[1]);
        for (const name of imports) expect(existsSync(join(a, name)), name).toBe(true);
        expect(worker).not.toContain('pq.bundle.js');
        expect(worker).toContain('pq.wasm');
    });

    it('serves no bundled source module', () => {
        for (const gone of ['applock-gate.js', 'applock-ui.js', 'i18n.js', 'e2e.js', 'pq.bundle.js', 'opfs-stream-sink.js']) {
            expect(existsSync(join(a, gone))).toBe(false);
        }
    });

    it('precaches every bundle output and nothing the bundle lacks', () => {
        const sw = readFileSync(join(a, 'sw.js'), 'utf8');
        const shell = shellList(sw);
        for (const out of first.outputs) expect(shell).toContain(out);
        for (const url of shell) if (url !== './') expect(existsSync(join(a, url)), url).toBe(true);
        expect(new Set(shell).size).toBe(shell.length);
        expect(sw).toMatch(/const CACHE = "proxion-shell-v\d+-bundle";/);
        const required = JSON.parse(/const SHELL_REQUIRED = (\[[^\]]*\]);/.exec(sw)[1]);
        for (const url of required) expect(shell).toContain(url);
    });

    it('has every script index.html loads', () => {
        const html = readFileSync(join(a, 'index.html'), 'utf8');
        const scripts = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map(m => m[1]);
        expect(scripts).toContain('boot.js');
        for (const src of scripts) expect(existsSync(join(a, src)), src).toBe(true);
    });
});
