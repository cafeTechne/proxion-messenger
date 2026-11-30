import { describe, it, expect, beforeEach } from 'vitest';
import {
    CODE_ALPHABET, generateRecoveryCode, normalizeRecoveryCode,
    passphraseFromInput, createRecovery, recoveryErrorKey, importErrorKey,
} from './recovery.js';

describe('generateRecoveryCode', () => {
    it('does not wire or open gateway recovery when the host cannot provide it', () => {
        const recovery = createRecovery({ enabled: () => false });
        // No document or gateway exists in the static browser host.
        expect(() => recovery.wireRecovery()).not.toThrow();
        expect(() => recovery.openKitModal()).not.toThrow();
    });
    it('matches the XXXX-XXXX-XXXX-XXXX-XXXX format', () => {
        const re = new RegExp(`^([${CODE_ALPHABET}]{4}-){4}[${CODE_ALPHABET}]{4}$`);
        for (let i = 0; i < 50; i++) expect(generateRecoveryCode()).toMatch(re);
    });

    it('never contains ambiguous characters', () => {
        const banned = /[01ILOU]/;
        for (let i = 0; i < 50; i++) expect(generateRecoveryCode()).not.toMatch(banned);
    });

    it('generates distinct codes', () => {
        const seen = new Set();
        for (let i = 0; i < 100; i++) seen.add(generateRecoveryCode());
        expect(seen.size).toBe(100);
    });

    it('uses the whole alphabet over many draws (no biased truncation)', () => {
        const seen = new Set();
        for (let i = 0; i < 200; i++) {
            for (const c of generateRecoveryCode().replace(/-/g, '')) seen.add(c);
        }
        expect(seen.size).toBe(CODE_ALPHABET.length);
    });
});

describe('normalizeRecoveryCode', () => {
    it('canonicalizes case and separators', () => {
        expect(normalizeRecoveryCode('abcd-efgh-jkmn-pqrs-tvwx'))
            .toBe('ABCD-EFGH-JKMN-PQRS-TVWX');
        expect(normalizeRecoveryCode('ABCD EFGH JKMN PQRS TVWX'))
            .toBe('ABCD-EFGH-JKMN-PQRS-TVWX');
        expect(normalizeRecoveryCode('abcdefghjkmnpqrstvwx'))
            .toBe('ABCD-EFGH-JKMN-PQRS-TVWX');
    });

    it('round-trips generated codes', () => {
        for (let i = 0; i < 20; i++) {
            const code = generateRecoveryCode();
            expect(normalizeRecoveryCode(code.toLowerCase())).toBe(code);
        }
    });

    it('rejects non-code input (wrong length or ambiguous chars)', () => {
        expect(normalizeRecoveryCode('my secret passphrase')).toBeNull();
        expect(normalizeRecoveryCode('')).toBeNull();
        expect(normalizeRecoveryCode(null)).toBeNull();
        // Right length, but O and I are not in the alphabet.
        expect(normalizeRecoveryCode('OOOO-IIII-JKMN-PQRS-TVWX')).toBeNull();
    });
});

describe('passphraseFromInput', () => {
    it('canonicalizes code-shaped input', () => {
        expect(passphraseFromInput('abcd efgh jkmn pqrs tvwx'))
            .toBe('ABCD-EFGH-JKMN-PQRS-TVWX');
    });
    it('passes free-form passphrases through verbatim', () => {
        expect(passphraseFromInput('correct horse battery staple'))
            .toBe('correct horse battery staple');
    });
});

// ── Modal flow (DOM stubs, same style as onboarding.test.js) ────────────────
let els;
function mkEl(over = {}) {
    const el = {
        value: '', textContent: '', checked: false, disabled: false,
        style: {}, classList: { add() {}, remove() {} },
        handlers: {},
        addEventListener(ev, fn) { this.handlers[ev] = fn; },
        focus() {}, click() {}, ...over,
    };
    return el;
}

beforeEach(() => {
    els = {};
    global.document = {
        getElementById: (id) => (els[id] ||= mkEl()),
        querySelector: () => null,
    };
    const store = {};
    global.localStorage = {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: (k) => { delete store[k]; },
    };
});

describe('recovery-kit modal', () => {
    it('openKitModal shows a fresh code with download disabled until confirmed', () => {
        const recovery = createRecovery({ showToast: () => {}, showPromptModal: async () => null });
        recovery.wireRecovery({});
        recovery.openKitModal();

        const code = els['recovery-code-display'].textContent;
        expect(code).toMatch(/^([2-9A-HJKMNP-TV-Z]{4}-){4}[2-9A-HJKMNP-TV-Z]{4}$/);
        expect(els['recovery-confirm-saved'].checked).toBe(false);
        expect(els['recovery-download-btn'].disabled).toBe(true);
        expect(els['recovery-kit-modal'].style.display).toBe('flex');

        // Confirming the checkbox enables download.
        els['recovery-confirm-saved'].handlers['change']({ target: { checked: true } });
        expect(els['recovery-download-btn'].disabled).toBe(false);

        // Cancel clears the displayed code (shown only once).
        els['recovery-cancel-btn'].handlers['click']();
        expect(els['recovery-kit-modal'].style.display).toBe('none');
        expect(els['recovery-code-display'].textContent).toBe('');
    });

    it('regenerates a different code on each open', () => {
        const recovery = createRecovery({ showToast: () => {}, showPromptModal: async () => null });
        recovery.openKitModal();
        const first = els['recovery-code-display'].textContent;
        recovery.openKitModal();
        expect(els['recovery-code-display'].textContent).not.toBe(first);
    });
});

describe('passphrase transport (never in the URL)', () => {
    let calls;
    function mockFetch() {
        calls = [];
        global.fetch = (url, opts) => {
            calls.push({ url, opts });
            return Promise.resolve({
                ok: true, status: 200,
                blob: async () => ({}),
                json: async () => ({ valid: true }),
            });
        };
    }

    it('sends the download passphrase in the x-proxion-passphrase header', async () => {
        mockFetch();
        // Anchor + object-URL plumbing for the download path.
        global.document.createElement = () => ({ href: '', download: '', click() {} });
        global.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
        const recovery = createRecovery({ showToast: () => {}, showPromptModal: async () => null });
        recovery.wireRecovery({});
        recovery.openKitModal();
        const code = els['recovery-code-display'].textContent;
        await els['recovery-download-btn'].handlers['click']();

        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('/backup');
        expect(calls[0].url).not.toContain('passphrase=');
        expect(calls[0].opts.headers['x-proxion-passphrase']).toBe(code);
    });

    it('sends the restore passphrase in a header, keeping dry_run in the query', async () => {
        mockFetch();
        const file = { arrayBuffer: async () => new ArrayBuffer(4) };
        const recovery = createRecovery({ showToast: () => {}, showPromptModal: async () => 'MYPASSPHRASE' });
        recovery.wireRecovery({ getSocket: () => null });

        // Verify (dry-run) path.
        await els['settings-verify-input'].handlers['change']({ target: { files: [file], value: '' } });
        expect(calls[0].url).toBe('/restore?dry_run=1');
        expect(calls[0].url).not.toContain('passphrase=');
        expect(calls[0].opts.headers['x-proxion-passphrase']).toBe('MYPASSPHRASE');

        // Restore path.
        await els['settings-restore-input'].handlers['change']({ target: { files: [file], value: '' } });
        expect(calls[1].url).toBe('/restore');
        expect(calls[1].url).not.toContain('passphrase=');
        expect(calls[1].opts.headers['x-proxion-passphrase']).toBe('MYPASSPHRASE');
    });
});

describe('backup / restore error copy', () => {
    it('maps statuses to friendly keys, never the raw status', () => {
        expect(recoveryErrorKey('restore', 401)).toBe('restore.needPassphrase');
        expect(recoveryErrorKey('restore', 403)).toBe('restore.localOnly');
        expect(recoveryErrorKey('restore', 429)).toBe('recovery.tooManyAttempts');
        expect(recoveryErrorKey('restore', 500)).toBe('restore.failedGeneric');
        expect(recoveryErrorKey('restore', null)).toBe('restore.failedGeneric');
        expect(recoveryErrorKey('backup', 401)).toBe('backup.needPassphrase');
        expect(recoveryErrorKey('backup', 403)).toBe('backup.localOnly');
        expect(recoveryErrorKey('backup', 429)).toBe('recovery.tooManyAttempts');
        expect(recoveryErrorKey('backup', 500)).toBe('backup.failedGeneric');
        expect(recoveryErrorKey('verify', 400)).toBe('recovery.verifyFailed');
        expect(recoveryErrorKey('verify', 403)).toBe('restore.localOnly');
    });

    it('shows a failed restore as an error toast without the status code', async () => {
        global.fetch = () => Promise.resolve({ ok: false, status: 429, json: async () => ({}) });
        const toasts = [];
        const recovery = createRecovery({ showToast: (m, type) => toasts.push([m, type]), showPromptModal: async () => 'PP' });
        recovery.wireRecovery({ getSocket: () => null });
        const file = { arrayBuffer: async () => new ArrayBuffer(4) };
        await els['settings-restore-input'].handlers['change']({ target: { files: [file], value: '' } });
        expect(toasts).toEqual([['recovery.tooManyAttempts', 'error']]);
    });
});

describe('importErrorKey', () => {
    it('never passes the server text through', () => {
        expect(importErrorKey(400, 'invalid_import_file')).toBe('import.notAnExport');
        expect(importErrorKey(409, 'restore_kit_first')).toBe('import.restoreKitFirst');
        expect(importErrorKey(403, 'recovery_forbidden_over_tunnel')).toBe('import.localOnly');
        expect(importErrorKey(429, 'rate_limited')).toBe('recovery.tooManyAttempts');
        expect(importErrorKey(null, undefined)).toBe('import.failedGeneric');
        expect(importErrorKey(500, 'Expecting value: line 1 column 1 (char 0)')).toBe('import.failedGeneric');
    });
});

it('does not report an already-downloaded recovery kit as failed when its reminder flag cannot save', async () => {
    global.fetch=async()=>({ok:true,blob:async()=>({})});
    global.document.createElement=()=>({click(){}});
    global.URL={createObjectURL:()=> 'blob:kit', revokeObjectURL(){}};
    const original=global.localStorage;
    global.localStorage={setItem(){throw Error('quota');}};
    const toasts=[];
    try {
        const recovery=createRecovery({showToast:(...args)=>toasts.push(args)});
        recovery.wireRecovery({}); recovery.openKitModal();
        await els['recovery-download-btn'].handlers.click();
        expect(toasts).toContainEqual(['backup.downloaded','success']);
        expect(els['recovery-kit-modal'].style.display).toBe('none');
    } finally {global.localStorage=original;}
});
