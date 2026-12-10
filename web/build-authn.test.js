import { it, expect } from 'vitest';
import { mkdtemp, mkdir, copyFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyAuthBundleFiles, verifyPqBundleFiles } from './scripts/build-authn.mjs';

it('rejects a changed served bundle instead of trusting an old provenance file', async () => {
    const web = fileURLToPath(new URL('.', import.meta.url));
    await verifyAuthBundleFiles(web);
    const dir = await mkdtemp(join(tmpdir(), 'proxion-bundle-'));
    try {
        await mkdir(join(dir, 'vendor-src'));
        for (const file of ['solid-authn.bundle.js', 'solid-authn.provenance.json', 'package-lock.json', 'vendor-src/solid-authn.js']) await copyFile(join(web, file), join(dir, file));
        await appendFile(join(dir, 'solid-authn.bundle.js'), '\n// stale output\n');
        await expect(verifyAuthBundleFiles(dir)).rejects.toThrow('solid-authn.bundle.js');
    } finally { await rm(dir, { recursive: true, force: true }); }
});

it('checks the post-quantum bundle against its locked sources', async () => {
    const web = fileURLToPath(new URL('.', import.meta.url));
    await verifyPqBundleFiles(web);
    const dir = await mkdtemp(join(tmpdir(), 'proxion-pq-bundle-'));
    try {
        await mkdir(join(dir, 'vendor-src'));
        for (const file of ['pq.bundle.js', 'pq.provenance.json', 'package-lock.json', 'vendor-src/pq.js']) await copyFile(join(web, file), join(dir, file));
        await appendFile(join(dir, 'pq.bundle.js'), '\n// swapped primitive\n');
        await expect(verifyPqBundleFiles(dir)).rejects.toThrow('pq.bundle.js');
    } finally { await rm(dir, { recursive: true, force: true }); }
});
