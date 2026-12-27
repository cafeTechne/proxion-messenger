import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { setupSharing } from './setup-sharing.js';

function mkEl(over = {}) {
    const listeners = {};
    return {
        style: { display: 'none' },
        textContent: '',
        value: '',
        hidden: false,
        dataset: {},
        focus: vi.fn(),
        click: vi.fn(),
        contains: () => false,
        addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
        async emit(type, ev = {}) {
            for (const fn of listeners[type] || []) await fn(ev);
        },
        ...over,
    };
}

let els;
const origDocument = globalThis.document;
const origCreateImageBitmap = globalThis.createImageBitmap;
const origJsQR = globalThis.jsQR;

function installHarness() {
    els = {
        'scan-qr-input': mkEl(),
        'scan-qr-error': mkEl(),
        'add-peer-input': mkEl(),
        'pair-scan-input': mkEl(),
        'pair-device-status': mkEl(),
        'pair-code-input': mkEl(),
    };
    const canvasCtx = {
        drawImage: vi.fn(),
        getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 })),
    };
    globalThis.document = {
        getElementById: (id) => els[id] || null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        createElement: (tag) => (tag === 'canvas' ? { width: 0, height: 0, getContext: () => canvasCtx } : mkEl()),
    };
    setupSharing({
        attachListener: () => {},
        canShareLinks: () => false,
        isCoarsePointer: () => false,
        shareLink: vi.fn(),
        showCopyModal: vi.fn(),
        showToast: vi.fn(),
        copyMyAddress: vi.fn(),
        shareInviteLink: vi.fn(),
        pairing: { startLinking: vi.fn(), approve: vi.fn(), deny: vi.fn(), beginAsNewDevice: vi.fn() },
        t: (key) => key,
    });
}

beforeEach(() => {
    installHarness();
});

afterEach(() => {
    globalThis.document = origDocument;
    if (origCreateImageBitmap === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = origCreateImageBitmap;
    if (origJsQR === undefined) delete globalThis.jsQR;
    else globalThis.jsQR = origJsQR;
});

describe('QR scan failure handling', () => {
    it('marks #scan-qr-error with role="alert" in index.html', () => {
        const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
        expect(html).toMatch(/<span[^>]*id="scan-qr-error"[^>]*role="alert"/);
    });

    it('catches createImageBitmap errors on #scan-qr-input and reports qr.notFound', async () => {
        globalThis.createImageBitmap = vi.fn(async () => { throw new Error('corrupt image'); });
        els['scan-qr-input'].value = 'bad.png';
        await els['scan-qr-input'].emit('change', { target: { files: [{ name: 'bad.png' }] } });
        expect(els['scan-qr-error'].textContent).toBe('qr.notFound');
        expect(els['scan-qr-error'].style.display).toBe('inline');
        expect(els['scan-qr-input'].value).toBe('');
    });

    it('catches createImageBitmap errors on #pair-scan-input and writes qr.notFound to #pair-device-status', async () => {
        globalThis.createImageBitmap = vi.fn(async () => { throw new Error('corrupt image'); });
        els['pair-scan-input'].value = 'bad.png';
        await els['pair-scan-input'].emit('change', { target: { files: [{ name: 'bad.png' }] } });
        expect(els['pair-device-status'].textContent).toBe('qr.notFound');
        expect(els['pair-scan-input'].value).toBe('');
    });

    it('writes qr.notFound to #pair-device-status when QR is missing or not a pairing code', async () => {
        const close = vi.fn();
        globalThis.createImageBitmap = vi.fn(async () => ({ width: 2, height: 2, close }));
        globalThis.jsQR = vi.fn(() => null);
        await els['pair-scan-input'].emit('change', { target: { files: [{ name: 'blank.png' }] } });
        expect(els['pair-device-status'].textContent).toBe('qr.notFound');
        expect(close).toHaveBeenCalledOnce();

        // Valid QR, but not pairing JSON with .code.
        els['pair-device-status'].textContent = '';
        globalThis.jsQR = vi.fn(() => ({ data: 'https://example.org/not-pairing' }));
        await els['pair-scan-input'].emit('change', { target: { files: [{ name: 'other.png' }] } });
        expect(els['pair-device-status'].textContent).toBe('qr.notFound');

        els['pair-device-status'].textContent = '';
        globalThis.jsQR = vi.fn(() => ({ data: JSON.stringify({ other: 1 }) }));
        await els['pair-scan-input'].emit('change', { target: { files: [{ name: 'nocode.png' }] } });
        expect(els['pair-device-status'].textContent).toBe('qr.notFound');
    });

    it('fills #pair-code-input and clears prior qr.notFound on a valid pairing QR', async () => {
        globalThis.createImageBitmap = vi.fn(async () => ({ width: 2, height: 2, close: vi.fn() }));
        globalThis.jsQR = vi.fn(() => ({ data: JSON.stringify({ code: 'ABCD-1234' }) }));
        els['pair-device-status'].textContent = 'qr.notFound';
        await els['pair-scan-input'].emit('change', { target: { files: [{ name: 'pair.png' }] } });
        expect(els['pair-code-input'].value).toBe('ABCD-1234');
        expect(els['pair-code-input'].focus).toHaveBeenCalledOnce();
        expect(els['pair-device-status'].textContent).toBe('');
    });
});

describe('Settings Proxion address copy wiring (item 24)', () => {
    it('renders #settings-copy-address-btn next to #settings-proxion-address in index.html', () => {
        const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
        const rowStart = html.indexOf('id="settings-address-row"');
        expect(rowStart).toBeGreaterThan(-1);
        const rowSlice = html.slice(rowStart, html.indexOf('id="settings-install-row"', rowStart));
        expect(rowSlice).toContain('class="input-row"');
        expect(rowSlice).toContain('id="settings-proxion-address"');
        expect(rowSlice).toMatch(/<button[^>]*id="settings-copy-address-btn"[^>]*data-i18n="ui\.copy"/);
    });

    it('wires #settings-copy-address-btn and #settings-proxion-address to copyMyAddress', () => {
        const attached = [];
        const copyMyAddress = vi.fn();
        setupSharing({
            attachListener: (sel, ev, fn) => attached.push([sel, ev, fn]),
            canShareLinks: () => false,
            isCoarsePointer: () => false,
            shareLink: vi.fn(),
            showCopyModal: vi.fn(),
            showToast: vi.fn(),
            copyMyAddress,
            shareInviteLink: vi.fn(),
            pairing: { startLinking: vi.fn(), approve: vi.fn(), deny: vi.fn(), beginAsNewDevice: vi.fn() },
            t: (key) => key,
        });
        expect(attached).toContainEqual(['#settings-copy-address-btn', 'click', copyMyAddress]);
        expect(attached).toContainEqual(['#settings-proxion-address', 'click', copyMyAddress]);
    });
});
