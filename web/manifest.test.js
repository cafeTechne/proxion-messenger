import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'));

function pngSize(path) {
    const b = readFileSync(path);
    expect(b.subarray(1, 4).toString()).toBe('PNG');
    return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`;
}

describe('web app manifest', () => {
    it('has a stable id and installable fields', () => {
        expect(manifest.id).toBe('./');
        expect(manifest.start_url).toBe('./');
        expect(manifest.scope).toBe('./');
        expect(manifest.display).toBe('standalone');
        expect(manifest.name && manifest.short_name).toBeTruthy();
    });

    it('lists icon files that exist with the declared PNG sizes', () => {
        for (const icon of manifest.icons) {
            const path = join(here, icon.src);
            expect(existsSync(path), icon.src).toBe(true);
            if (icon.type === 'image/png') expect(pngSize(path), icon.src).toBe(icon.sizes);
        }
    });

    it('keeps maskable icons separate from the plain ones', () => {
        const purposes = manifest.icons.map(i => i.purpose.split(' '));
        expect(purposes.every(p => p.length === 1)).toBe(true);
        const maskablePng = manifest.icons.find(i => i.purpose === 'maskable' && i.type === 'image/png');
        expect(maskablePng?.sizes).toBe('512x512');
        expect(manifest.icons.some(i => i.purpose === 'any' && i.sizes === '192x192' && i.type === 'image/png')).toBe(true);
    });

    it('precaches every PNG icon in the service worker shell', () => {
        const sw = readFileSync(join(here, 'sw.js'), 'utf8');
        for (const icon of manifest.icons.filter(i => i.type === 'image/png')) expect(sw).toContain(`"${icon.src}"`);
    });

    it('lists wide and narrow screenshots that exist with matching PNG sizes and stay out of the precache shell', () => {
        expect(Array.isArray(manifest.screenshots)).toBe(true);
        const factors = new Set(manifest.screenshots.map(s => s.form_factor));
        expect(factors.has('wide')).toBe(true);
        expect(factors.has('narrow')).toBe(true);
        const sw = readFileSync(join(here, 'sw.js'), 'utf8');
        for (const shot of manifest.screenshots) {
            const path = join(here, shot.src);
            expect(existsSync(path), shot.src).toBe(true);
            expect(shot.type, shot.src).toBe('image/png');
            expect(shot.label, shot.src).toBeTruthy();
            expect(pngSize(path), shot.src).toBe(shot.sizes);
            expect(sw, shot.src).not.toContain(`"${shot.src}"`);
        }
    });
});
