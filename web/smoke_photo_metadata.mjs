// Real-browser check that stripped photos still decode. A JPEG, PNG and WebP are
// drawn on a canvas, given a fake GPS metadata block, stripped, and decoded again
// with createImageBitmap; the size must match and the GPS text must be gone.
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { buildAndServeHttps } from './scripts/e2e-signin.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const executable = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!executable) skipSmoke('No Chromium configured for the photo metadata smoke.');
let served, browser, step = 'build';

try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('HTTPS build unavailable.');
    browser = await puppeteer.launch({ executablePath: executable, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(served.origin, { waitUntil: 'networkidle2' });
    step = 'strip and decode';
    const results = await page.evaluate(async () => {
        const { stripPhotoMetadata } = await import('./photo-metadata.js');
        const canvas = new OffscreenCanvas(37, 23), ctx = canvas.getContext('2d');
        ctx.fillStyle = '#3366aa'; ctx.fillRect(0, 0, 37, 23); ctx.fillStyle = '#ffcc00'; ctx.fillRect(5, 5, 10, 10);
        const gps = new TextEncoder().encode('GPS 52.5200N 13.4050E');
        const be32 = n => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
        const join = parts => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
        async function withMetadata(type) {
            const bytes = new Uint8Array(await (await canvas.convertToBlob({ type, quality: 0.9 })).arrayBuffer());
            if (type === 'image/jpeg') {
                const payload = join([new TextEncoder().encode('Exif\0\0'), new Uint8Array([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]), gps]);
                const len = payload.length + 2;
                return join([bytes.subarray(0, 2), new Uint8Array([0xff, 0xe1, len >> 8, len & 255]), payload, bytes.subarray(2)]);
            }
            if (type === 'image/png') {
                const data = join([new TextEncoder().encode('Comment\0'), gps]);
                const chunk = join([new Uint8Array(be32(data.length)), new TextEncoder().encode('tEXt'), data, new Uint8Array(4)]);
                return join([bytes.subarray(0, 33), chunk, bytes.subarray(33)]); // after IHDR
            }
            const exif = join([new TextEncoder().encode('EXIF'), new Uint8Array([gps.length & 255, 0, 0, 0]), gps, gps.length & 1 ? new Uint8Array([0]) : new Uint8Array(0)]);
            const out = join([bytes, exif]);
            new DataView(out.buffer).setUint32(4, out.length - 8, true);
            return out;
        }
        const results = {};
        for (const type of ['image/jpeg', 'image/png', 'image/webp']) {
            const input = new Blob([await withMetadata(type)], { type });
            const { blob, stripped } = await stripPhotoMetadata(input);
            const text = new TextDecoder('latin1').decode(new Uint8Array(await blob.arrayBuffer()));
            const bitmap = await createImageBitmap(blob);
            results[type] = { stripped, gpsGone: !text.includes('GPS 52.52'), width: bitmap.width, height: bitmap.height };
        }
        return results;
    });
    for (const [type, result] of Object.entries(results)) {
        assert.deepEqual(result, { stripped: true, gpsGone: true, width: 37, height: 23 }, type);
    }
    assert.deepEqual(errors, []);
    console.log('✓ Stripped JPEG, PNG and WebP photos lose their GPS block and still decode at the original size');
} catch (error) { console.error(`✗ ${step}:`, error); process.exitCode = 1; }
finally {
    await browser?.close();
    served?.server?.closeAllConnections?.();
    served?.server?.close();
    for (const dir of [served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
