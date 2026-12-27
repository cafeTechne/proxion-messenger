// Browser key backup settings (key-backup-ui.js) with a stand-in document, a
// fake pod and a fast stand-in for Argon2id; the v2 format itself is covered
// with the real Argon2id in key-backup.test.js.
import { describe, it, expect, vi } from 'vitest';
import { createKeyBackupUi, buildAccountSection, backupFileName, KeyBackupUnavailableError, KEPT_KEY_NAME } from './key-backup-ui.js';
import { decryptBackup, accountSection, retiredXwingSeeds, parseEnvelope, b64u } from './key-backup.js';
import { ed25519FromSeed, x25519FromSeed } from './seed-keys.js';

const WEBID = 'https://alice.pod.example/profile/card#me';
const ROOT = 'https://alice.pod.example/';
const rand = (n) => b64u(crypto.getRandomValues(new Uint8Array(n)));

// Same call shape as argon2-wasm.js; SHA-256 keeps the tests fast.
const fakeArgon2 = vi.fn(async (pass, salt) => {
    const both = new Uint8Array(pass.length + salt.length);
    both.set(pass); both.set(salt, pass.length);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', both));
});

function element(id) {
    const attrs = {};
    return {
        id, hidden: false, disabled: false, checked: false, value: '', textContent: '', style: {}, listeners: {},
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
        fire(type, extra = {}) { for (const fn of this.listeners[type] || []) fn({ target: this, preventDefault() {}, ...extra }); },
        setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return attrs[k] ?? null; }, removeAttribute(k) { delete attrs[k]; },
        insertAdjacentElement() {}, focused: false, focus() { this.focused = true; },
    };
}
function makeDoc() {
    const els = {};
    return {
        els,
        getElementById: (id) => (els[id] ||= element(id)),
        createElement: () => element(''),
    };
}
function memoryStorage() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)),
        setItemDurable: async (k, v) => { m.set(k, String(v)); }, removeItem: (k) => m.delete(k), map: m };
}

let fixedKeys = null;
async function account({ includePeers } = {}) {
    fixedKeys ||= { ed25519_seed: rand(32), x25519_priv: rand(32), xwing_seed: rand(32), mldsa87_seed: rand(32) };
    return buildAccountSection({ webId: WEBID, podRoot: ROOT, keys: { ...fixedKeys },
        pubs: { xwing: fixedPubs.xwing, mldsa87: fixedPubs.mldsa87 },
        peers: includePeers ? { 'https://bob.example/profile/card#me': { x25519: rand(32), verified: true } } : null });
}
const fixedPubs = { xwing: rand(1665), mldsa87: rand(2592) };

function fakePod(overrides = {}) {
    return {
        save: vi.fn(async () => ({ ok: true, etag: '"e1"' })),
        load: vi.fn(async () => ({ envelope: '{}', etag: '"e0"' })),
        remove: vi.fn(async () => ({ ok: true, existed: true })),
        scheduleRefresh: vi.fn(async (producer) => { await producer(); return { ok: true, etag: '"e2"' }; }),
        cancelRefresh: vi.fn(),
        ...overrides,
    };
}

function fixture(options = {}) {
    const doc = makeDoc();
    const storage = options.storage || memoryStorage();
    const pod = options.pod || fakePod();
    const download = vi.fn();
    const showToast = vi.fn();
    const showCopyModal = options.showCopyModal === undefined ? null : options.showCopyModal;
    const confirmAnswer = options.confirm ?? true;
    const showConfirm = vi.fn((msg, onOk, onCancel) => (confirmAnswer ? onOk() : onCancel()));
    const collectAccount = vi.fn(options.collectAccount || account);
    const ui = createKeyBackupUi({ doc, pod, argon2: fakeArgon2, collectAccount, storage, showToast, showCopyModal, showConfirm, download,
        ...(options.collectRetired ? { collectRetired: options.collectRetired } : {}),
        canKeepKey: options.canKeepKey || (() => true), enabled: options.enabled || (() => true), now: () => new Date(2026, 11, 26),
        ...(options.mayRefresh ? { mayRefresh: options.mayRefresh } : {}) });
    ui.wire();
    const el = (id) => doc.getElementById(id);
    const click = (id) => el(id).fire('click');
    return { ui, doc, el, click, pod, storage, download, showToast, showCopyModal, showConfirm, collectAccount };
}
const settle = () => new Promise((r) => setTimeout(r, 0));
async function untilIdle(h) { for (let i = 0; i < 50 && h.el('key-backup-modal-status').textContent.endsWith('…'); i++) await settle(); }

describe('buildAccountSection', () => {
    it('recomputes the classical public keys from the seeds and leaves peers out by default', async () => {
        const keys = { ed25519_seed: rand(32), x25519_priv: rand(32), xwing_seed: rand(32), mldsa87_seed: rand(32) };
        const s = await buildAccountSection({ webId: WEBID, podRoot: ROOT, keys, pubs: fixedPubs });
        const dec = (v) => Uint8Array.from(atob(v.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - v.length % 4) % 4)), c => c.charCodeAt(0));
        expect(s.pubs.ed25519).toBe(b64u((await ed25519FromSeed(dec(keys.ed25519_seed))).pubBytes));
        expect(s.pubs.x25519).toBe((await x25519FromSeed(dec(keys.x25519_priv))).pub);
        expect(s).toMatchObject({ type: 'browser-account', webId: WEBID, podRoot: ROOT, epoch: 0, keys });
        expect(Object.hasOwn(s, 'peers')).toBe(false);
    });

    it('refuses missing keys and drops peers whose cached keys are malformed', async () => {
        const keys = { ed25519_seed: rand(32), x25519_priv: null, xwing_seed: rand(32), mldsa87_seed: rand(32) };
        await expect(buildAccountSection({ webId: WEBID, podRoot: ROOT, keys, pubs: fixedPubs })).rejects.toBeInstanceOf(KeyBackupUnavailableError);
        await expect(buildAccountSection({ webId: WEBID, podRoot: ROOT, keys: { ...keys, x25519_priv: rand(32) }, pubs: { xwing: null, mldsa87: fixedPubs.mldsa87 } }))
            .rejects.toBeInstanceOf(KeyBackupUnavailableError);
        const peers = { good: { x25519: rand(32), xwing: rand(1665), verified: true }, short: { x25519: rand(31), verified: true }, noXwing: { x25519: rand(32), xwing: 'x', verified: 'yes' } };
        const s = await buildAccountSection({ webId: WEBID, podRoot: ROOT, keys: { ...keys, x25519_priv: rand(32) }, pubs: fixedPubs, peers });
        expect(Object.keys(s.peers).sort()).toEqual(['good', 'noXwing']);
        expect(s.peers.noXwing).toEqual({ x25519: peers.noXwing.x25519, verified: false });
    });

    it('names downloads by date', () => {
        expect(backupFileName(new Date(2026, 0, 5))).toBe('proxion-key-backup-20260105.json');
    });
});

describe('key backup dialog', () => {
    it('shows a grouped code and enables saving only after the user confirms storing it', () => {
        const h = fixture();
        h.click('key-backup-create-btn');
        expect(h.el('key-backup-modal').style.display).toBe('flex');
        expect(h.el('key-backup-code').textContent).toMatch(/^([2-9A-HJKMNP-TV-Z]{4}-){6}[2-9A-HJKMNP-TV-Z]{4}$/);
        expect(h.el('key-backup-save-btn').disabled).toBe(true);
        expect(h.el('key-backup-download-btn').disabled).toBe(true);
        expect(h.el('key-backup-peers').checked).toBe(false);
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        expect(h.el('key-backup-save-btn').disabled).toBe(false);
        expect(h.el('key-backup-download-btn').disabled).toBe(false);
        h.click('key-backup-close-btn');
        expect(h.el('key-backup-code').textContent).toBe('');
        expect(h.el('key-backup-modal').style.display).toBe('none');
    });

    it('downloads a file that opens with the shown code and holds no peers by default', async () => {
        const h = fixture();
        h.click('key-backup-create-btn');
        const code = h.el('key-backup-code').textContent;
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.downloadFile();
        expect(h.download).toHaveBeenCalledTimes(1);
        const [, envelope, name] = h.download.mock.calls[0];
        expect(name).toBe('proxion-key-backup-20261226.json');
        const opened = await decryptBackup({ envelope, secret: code, argon2: fakeArgon2, expectWebId: WEBID });
        expect(accountSection(opened).keys).toEqual(fixedKeys);
        expect(Object.hasOwn(accountSection(opened), 'peers')).toBe(false);
        expect(h.collectAccount).toHaveBeenCalledWith({ includePeers: false });
        expect(h.el('key-backup-modal-status').textContent).toBe('keyBackup.downloaded');
        expect(h.pod.save).not.toHaveBeenCalled();
    });

    it('saves to the pod and downloads the same backup with one key derivation, and keeps the derived key sealed', async () => {
        const h = fixture();
        h.click('key-backup-create-btn');
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        fakeArgon2.mockClear();
        await h.ui.saveToPod();
        await h.ui.downloadFile();
        expect(fakeArgon2).toHaveBeenCalledTimes(1);
        expect(h.pod.save).toHaveBeenCalledTimes(1);
        expect(h.pod.save.mock.calls[0][0]).toBe(h.download.mock.calls[0][1]);
        const kept = JSON.parse(h.storage.getItem(KEPT_KEY_NAME));
        expect(kept).toMatchObject({ v: 1, secret: 'code', peers: false, webId: WEBID, m: 65536, t: 3, p: 1 });
        expect(kept.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
        // Closing the dialog wipes the in-memory key, not the kept copy.
        h.click('key-backup-close-btn');
        expect(h.storage.getItem(KEPT_KEY_NAME)).not.toBe(null);
    });

    it('asks before replacing an existing pod copy and writes with its etag', async () => {
        const save = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'conflict', status: 412 }).mockResolvedValue({ ok: true, etag: '"e1"' });
        const h = fixture({ pod: fakePod({ save }) });
        h.click('key-backup-create-btn');
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.saveToPod();
        expect(h.showConfirm).toHaveBeenCalledTimes(1);
        expect(h.showConfirm.mock.calls[0][3]).toMatchObject({ title: 'keyBackup.replaceTitle', danger: true });
        expect(h.pod.load).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[1][1]).toEqual({ etag: '"e0"' });
        expect(h.el('key-backup-modal-status').textContent).toBe('keyBackup.saved');
    });

    it('leaves an existing pod copy alone when the user declines to replace it', async () => {
        const save = vi.fn(async () => ({ ok: false, reason: 'conflict', status: 412 }));
        const h = fixture({ pod: fakePod({ save }), confirm: false });
        h.click('key-backup-create-btn');
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.saveToPod();
        expect(save).toHaveBeenCalledTimes(1);
        expect(h.pod.load).not.toHaveBeenCalled();
        expect(h.storage.getItem(KEPT_KEY_NAME)).toBe(null);
    });

    it('reports a failed save without keeping the key', async () => {
        const h = fixture({ pod: fakePod({ save: vi.fn(async () => ({ ok: false, reason: 'acl' })) }) });
        h.click('key-backup-create-btn');
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.saveToPod();
        expect(h.el('key-backup-modal-status').textContent).toBe('keyBackup.saveFailed');
        expect(h.storage.getItem(KEPT_KEY_NAME)).toBe(null);
    });

    it('says when the keys cannot be backed up yet', async () => {
        const h = fixture({ collectAccount: async () => { throw new KeyBackupUnavailableError(); } });
        h.click('key-backup-create-btn');
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await h.ui.downloadFile();
        expect(h.download).not.toHaveBeenCalled();
        expect(h.el('key-backup-modal-status').textContent).toBe('keyBackup.keysUnavailable');
    });

    it('uses a passphrase only when it meets the 12-char minimum and matches, reports short input, and submits on Enter', async () => {
        const h = fixture();
        h.click('key-backup-create-btn');
        h.click('key-backup-use-passphrase');
        expect(h.el('key-backup-code-step').hidden).toBe(true);
        expect(h.el('key-backup-passphrase-step').hidden).toBe(false);
        expect(h.el('key-backup-passphrase-rule').textContent).toBe('applock.passphraseRule');

        // Short passphrases show a field error and keep Save / Download disabled, even when repeated.
        h.el('key-backup-passphrase').value = 'short'; h.el('key-backup-passphrase').fire('input');
        h.el('key-backup-passphrase-repeat').value = 'short'; h.el('key-backup-passphrase-repeat').fire('input');
        expect(h.el('key-backup-save-btn').disabled).toBe(true);
        expect(h.el('key-backup-download-btn').disabled).toBe(true);
        expect(h.el('key-backup-passphrase').getAttribute('aria-invalid')).toBe('true');
        expect(h.el('key-backup-passphrase-error').textContent).toBe('applock.passphraseTooShort');
        h.el('key-backup-passphrase-repeat').fire('keydown', { key: 'Enter' });
        await settle();
        expect(h.pod.save).not.toHaveBeenCalled();

        // Valid length clears the error, mismatch still blocks, matching enables and Enter submits.
        h.el('key-backup-passphrase').value = 'correct horse'; h.el('key-backup-passphrase').fire('input');
        expect(h.el('key-backup-passphrase').getAttribute('aria-invalid')).toBe(null);
        expect(h.el('key-backup-passphrase-error').textContent).toBe('');
        h.el('key-backup-passphrase-repeat').value = 'correct hors'; h.el('key-backup-passphrase-repeat').fire('input');
        expect(h.el('key-backup-save-btn').disabled).toBe(true);
        expect(h.el('key-backup-passphrase-repeat').getAttribute('aria-invalid')).toBe('true');
        h.el('key-backup-passphrase-repeat').value = 'correct horse'; h.el('key-backup-passphrase-repeat').fire('input');
        expect(h.el('key-backup-save-btn').disabled).toBe(false);
        expect(h.el('key-backup-download-btn').disabled).toBe(false);
        await h.ui.downloadFile();
        const envelope = h.download.mock.calls[0][1];
        expect(parseEnvelope(envelope).header).toMatchObject({ secret: 'passphrase', t: 4 });
        await expect(decryptBackup({ envelope, secret: 'correct horse', argon2: fakeArgon2 })).resolves.toBeTruthy();

        // Enter on repeat submits to the pod when valid.
        h.el('key-backup-passphrase-repeat').fire('keydown', { key: 'Enter' });
        for (let i = 0; i < 50 && h.el('key-backup-modal-status').textContent !== 'keyBackup.saved'; i++) await settle();
        expect(h.pod.save).toHaveBeenCalledTimes(1);

        // Back to a code: the passphrase fields and errors are cleared.
        h.click('key-backup-use-code');
        expect(h.el('key-backup-passphrase').value).toBe('');
        expect(h.el('key-backup-passphrase').getAttribute('aria-invalid')).toBe(null);
        expect(h.el('key-backup-save-btn').disabled).toBe(true);
    });

    it('includes contacts and verification marks only when asked', async () => {
        const h = fixture();
        h.click('key-backup-create-btn');
        const code = h.el('key-backup-code').textContent;
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        h.el('key-backup-peers').checked = true;
        await h.ui.downloadFile();
        expect(h.collectAccount).toHaveBeenCalledWith({ includePeers: true });
        const opened = await decryptBackup({ envelope: h.download.mock.calls[0][1], secret: code, argon2: fakeArgon2 });
        expect(Object.keys(accountSection(opened).peers)).toEqual(['https://bob.example/profile/card#me']);
    });

    it('does nothing in a build without browser key backup', () => {
        const h = fixture({ enabled: () => false });
        h.click('key-backup-create-btn');
        expect(h.el('key-backup-modal').style.display).toBeUndefined();
        expect(h.ui.isOpen()).toBe(false);
    });

    it('does not keep the derived key when storage is not sealed', async () => {
        const h = fixture({ canKeepKey: () => false });
        h.click('key-backup-create-btn');
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.saveToPod();
        expect(h.pod.save).toHaveBeenCalledTimes(1);
        expect(h.storage.getItem(KEPT_KEY_NAME)).toBe(null);
    });
});

describe('deleting the pod copy', () => {
    it('deletes after confirmation and forgets the kept key', async () => {
        const h = fixture();
        h.storage.setItem(KEPT_KEY_NAME, JSON.stringify({ v: 1, key: rand(32), salt: rand(16) }));
        await h.ui.removePodCopy();
        expect(h.showConfirm.mock.calls[0][0]).toBe('keyBackup.deleteBody');
        expect(h.pod.cancelRefresh).toHaveBeenCalled();
        expect(h.pod.remove).toHaveBeenCalledTimes(1);
        expect(h.storage.getItem(KEPT_KEY_NAME)).toBe(null);
        expect(h.el('key-backup-status').textContent).toBe('keyBackup.deleted');
    });

    it('says when there was no pod copy, and keeps everything when declined or failed', async () => {
        const none = fixture({ pod: fakePod({ remove: vi.fn(async () => ({ ok: true, existed: false })) }) });
        await none.ui.removePodCopy();
        expect(none.el('key-backup-status').textContent).toBe('keyBackup.noPodCopy');

        const declined = fixture({ confirm: false });
        await declined.ui.removePodCopy();
        expect(declined.pod.remove).not.toHaveBeenCalled();

        const failed = fixture({ pod: fakePod({ remove: vi.fn(async () => ({ ok: false, reason: 'unavailable' })) }) });
        failed.storage.setItem(KEPT_KEY_NAME, JSON.stringify({ v: 1, key: rand(32), salt: rand(16) }));
        await failed.ui.removePodCopy();
        expect(failed.el('key-backup-status').textContent).toBe('keyBackup.deleteFailed');
        expect(failed.storage.getItem(KEPT_KEY_NAME)).not.toBe(null);
    });
});

describe('background refresh of the pod copy', () => {
    async function savedFixture(options) {
        const h = fixture(options);
        h.click('key-backup-create-btn');
        const code = h.el('key-backup-code').textContent;
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.saveToPod();
        h.click('key-backup-close-btn');
        await untilIdle(h);
        return { ...h, code };
    }

    it('does nothing when this browser did not save a pod copy', async () => {
        const h = fixture();
        expect(await h.ui.keysMayHaveChanged()).toBe(null);
        expect(h.collectAccount).not.toHaveBeenCalled();
        expect(h.pod.scheduleRefresh).not.toHaveBeenCalled();
    });

    it('skips the pod when nothing in the backup changed', async () => {
        const h = await savedFixture();
        expect(await h.ui.keysMayHaveChanged()).toEqual({ ok: true, unchanged: true });
        expect(h.pod.scheduleRefresh).not.toHaveBeenCalled();
    });

    it('re-encrypts changed keys under the kept key, so the original code still opens it', async () => {
        const h = await savedFixture();
        const before = h.storage.getItem(KEPT_KEY_NAME);
        fixedKeys = { ...fixedKeys, xwing_seed: rand(32) };
        let envelope;
        h.pod.scheduleRefresh.mockImplementation(async (producer) => { envelope = await producer(); return { ok: true, etag: '"e2"' }; });
        fakeArgon2.mockClear();
        expect((await h.ui.keysMayHaveChanged()).ok).toBe(true);
        const opened = await decryptBackup({ envelope, secret: h.code, argon2: fakeArgon2 });
        expect(accountSection(opened).keys.xwing_seed).toBe(fixedKeys.xwing_seed);
        expect(JSON.parse(h.storage.getItem(KEPT_KEY_NAME)).digest).not.toBe(JSON.parse(before).digest);
        expect(await h.ui.keysMayHaveChanged()).toEqual({ ok: true, unchanged: true });
    });

    it('keeps the replaced X-Wing seeds in their own section, and refreshes when they change', async () => {
        let retired = [rand(32), rand(32)];
        const h = await savedFixture({ collectRetired: async () => retired });
        const saved = await decryptBackup({ envelope: h.pod.save.mock.calls[0][0], secret: h.code, argon2: fakeArgon2 });
        expect(saved.sections.map(s => s.type)).toEqual(['browser-account', 'browser-retired-xwing']);
        expect(retiredXwingSeeds(saved)).toEqual(retired);
        expect(await h.ui.keysMayHaveChanged()).toEqual({ ok: true, unchanged: true });
        retired = [rand(32), ...retired];
        let envelope;
        h.pod.scheduleRefresh.mockImplementation(async (producer) => { envelope = await producer(); return { ok: true, etag: '"e2"' }; });
        expect((await h.ui.keysMayHaveChanged()).ok).toBe(true);
        expect(retiredXwingSeeds(await decryptBackup({ envelope, secret: h.code, argon2: fakeArgon2 }))).toEqual(retired);
        // None kept: no section, and the digest is the account section's as before.
        const plain = await savedFixture({ collectRetired: async () => [] });
        const opened = await decryptBackup({ envelope: plain.pod.save.mock.calls[0][0], secret: plain.code, argon2: fakeArgon2 });
        expect(opened.sections.map(s => s.type)).toEqual(['browser-account']);
    });

    it('forgets the kept key when the pod copy was deleted elsewhere, and never recreates it', async () => {
        const h = await savedFixture();
        fixedKeys = { ...fixedKeys, mldsa87_seed: rand(32) };
        h.pod.scheduleRefresh.mockResolvedValue({ ok: false, reason: 'missing' });
        expect(await h.ui.keysMayHaveChanged()).toEqual({ ok: false, reason: 'missing' });
        expect(h.storage.getItem(KEPT_KEY_NAME)).toBe(null);
        expect(h.pod.save).toHaveBeenCalledTimes(1);
    });

    it('leaves the pod copy alone while the keys were restored on another device', async () => {
        let may = true;
        const h = await savedFixture({ mayRefresh: async () => may });
        const kept = h.storage.getItem(KEPT_KEY_NAME);
        fixedKeys = { ...fixedKeys, xwing_seed: rand(32) };
        may = false;
        h.collectAccount.mockClear();
        expect(await h.ui.keysMayHaveChanged()).toBe(null);
        expect(h.collectAccount).not.toHaveBeenCalled();
        expect(h.pod.scheduleRefresh).not.toHaveBeenCalled();
        // Superseded between scheduling and the debounced run: the run writes nothing.
        may = true;
        let produced;
        h.pod.scheduleRefresh.mockImplementation(async (producer) => {
            may = false;
            try { produced = await producer(); } catch (err) { produced = err; }
            return { ok: false, reason: 'unavailable' };
        });
        expect(await h.ui.keysMayHaveChanged()).toEqual({ ok: false, reason: 'unavailable' });
        expect(produced).toBeInstanceOf(KeyBackupUnavailableError);
        expect(h.pod.save).toHaveBeenCalledTimes(1);
        expect(h.storage.getItem(KEPT_KEY_NAME)).toBe(kept);
    });
});

describe('changing the code of the pod copy', () => {
    const settleOpen = async (h) => { h.click('key-backup-change-btn'); for (let i = 0; i < 5; i++) await settle(); };

    it('says so and opens nothing when the pod has no copy, or cannot be read', async () => {
        const h = fixture({ pod: fakePod({ load: vi.fn(async () => null) }) });
        await settleOpen(h);
        expect(h.ui.isOpen()).toBe(false);
        expect(h.el('key-backup-status').textContent).toBe('keyBackup.noPodCopy');
        const g = fixture({ pod: fakePod({ load: vi.fn(async () => ({ error: 'unavailable' })) }) });
        await settleOpen(g);
        expect(g.ui.isOpen()).toBe(false);
        expect(g.el('key-backup-status').textContent).toBe('keyBackup.podUnavailable');
    });

    it('re-encrypts the pod copy under a new code with If-Match on its etag, and updates the kept key', async () => {
        const h = fixture();
        // A first save from this browser, with contacts: the kept key and its choice.
        h.click('key-backup-create-btn');
        const oldCode = h.el('key-backup-code').textContent;
        h.el('key-backup-peers').checked = true;
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.saveToPod();
        h.click('key-backup-close-btn');
        const keptBefore = JSON.parse(h.storage.getItem(KEPT_KEY_NAME));
        h.pod.save.mockClear(); h.pod.load.mockClear();

        await settleOpen(h);
        expect(h.ui.isOpen()).toBe(true);
        expect(h.el('key-backup-title').textContent).toBe('keyBackup.changeCode');
        expect(h.el('key-backup-change-note').hidden).toBe(false);
        expect(h.el('key-backup-download-btn').hidden).toBe(true);
        expect(h.el('key-backup-peers').checked).toBe(true);   // the kept choice
        const newCode = h.el('key-backup-code').textContent;
        expect(newCode).not.toBe(oldCode);
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.saveToPod();
        expect(h.showConfirm).not.toHaveBeenCalled();
        expect(h.pod.save).toHaveBeenCalledTimes(1);
        const [envelope, opts] = h.pod.save.mock.calls[0];
        expect(opts).toEqual({ etag: '"e0"' });
        expect(h.el('key-backup-modal-status').textContent).toBe('keyBackup.codeChanged');
        // The new code opens it, the old one does not.
        const opened = await decryptBackup({ envelope, secret: newCode, argon2: fakeArgon2, expectWebId: WEBID });
        expect(Object.keys(accountSection(opened).peers)).toEqual(['https://bob.example/profile/card#me']);
        await expect(decryptBackup({ envelope, secret: oldCode, argon2: fakeArgon2 })).rejects.toThrow();
        const keptAfter = JSON.parse(h.storage.getItem(KEPT_KEY_NAME));
        expect(keptAfter.key).not.toBe(keptBefore.key);
        expect(keptAfter.salt).not.toBe(keptBefore.salt);
        expect(keptAfter.peers).toBe(true);
        // Downloading is not offered in this mode, and closing restores the create dialog.
        await h.ui.downloadFile();
        expect(h.download).not.toHaveBeenCalled();
        h.click('key-backup-close-btn');
        expect(h.el('key-backup-title').textContent).toBe('keyBackup.create');
        expect(h.el('key-backup-download-btn').hidden).toBe(false);
        expect(h.el('key-backup-change-note').hidden).toBe(true);
    });

    it('takes a passphrase too, retries once on a conflict, and never creates a pod copy', async () => {
        const save = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'conflict', status: 412 }).mockResolvedValue({ ok: true, etag: '"e3"' });
        const load = vi.fn().mockResolvedValueOnce({ envelope: '{}', etag: '"e0"' })
            .mockResolvedValueOnce({ envelope: '{}', etag: '"e0"' }).mockResolvedValueOnce({ envelope: '{}', etag: '"e2"' });
        const h = fixture({ pod: fakePod({ save, load }) });
        await settleOpen(h);
        h.click('key-backup-use-passphrase');
        h.el('key-backup-passphrase').value = 'correct horse battery';
        h.el('key-backup-passphrase-repeat').value = 'correct horse battery';
        h.el('key-backup-passphrase-repeat').fire('input');
        await h.ui.saveToPod();
        expect(save.mock.calls.map((c) => c[1])).toEqual([{ etag: '"e0"' }, { etag: '"e2"' }]);
        expect(parseEnvelope(save.mock.calls[1][0]).header.secret).toBe('passphrase');
        expect(h.el('key-backup-modal-status').textContent).toBe('keyBackup.codeChanged');
        expect(JSON.parse(h.storage.getItem(KEPT_KEY_NAME)).secret).toBe('passphrase');

        // Deleted meanwhile: nothing is written and nothing kept.
        const gone = fixture({ pod: fakePod({ load: vi.fn().mockResolvedValueOnce({ envelope: '{}', etag: '"e0"' }).mockResolvedValue(null) }) });
        await settleOpen(gone);
        gone.el('key-backup-confirm').checked = true; gone.el('key-backup-confirm').fire('change');
        await gone.ui.saveToPod();
        expect(gone.pod.save).not.toHaveBeenCalled();
        expect(gone.el('key-backup-modal-status').textContent).toBe('keyBackup.noPodCopy');
        expect(gone.storage.getItem(KEPT_KEY_NAME)).toBe(null);
    });

    it('deletes without asking again when the caller already asked', async () => {
        const h = fixture();
        expect(await h.ui.removePodCopy({ ask: false })).toEqual({ ok: true, existed: true });
        expect(h.showConfirm).not.toHaveBeenCalled();
    });

    it('reports pod presence, retries pod load failures, and checks before confirming delete', async () => {
        const load = vi.fn()
            .mockResolvedValueOnce({ error: 'unavailable' })
            .mockResolvedValueOnce({ envelope: '{}', etag: '"e0"' })
            .mockResolvedValueOnce(null);
        const h = fixture({ pod: fakePod({ load }) });

        await h.ui.refreshStatus();
        expect(h.el('key-backup-presence').textContent).toBe('keyBackup.podUnavailable');
        expect(h.el('key-backup-presence').getAttribute('role')).toBe('alert');
        expect(h.el('key-backup-presence-retry').hidden).toBe(false);

        h.click('key-backup-presence-retry');
        for (let i = 0; i < 5; i++) await settle();
        expect(h.el('key-backup-presence').textContent).toBe('keyBackup.podPresent');
        expect(h.el('key-backup-presence').getAttribute('role')).toBe('status');
        expect(h.el('key-backup-presence-retry').hidden).toBe(true);

        // Delete checks the pod first and does not ask when no pod copy exists.
        await h.ui.removePodCopy();
        expect(h.showConfirm).not.toHaveBeenCalled();
        expect(h.pod.remove).not.toHaveBeenCalled();
        expect(h.el('key-backup-status').textContent).toBe('keyBackup.noPodCopy');
        expect(h.el('key-backup-presence').textContent).toBe('keyBackup.podAbsent');
    });

    it('disables Change code while checking the pod and offers Retry on pod-load error', async () => {
        let resolveLoad;
        const load = vi.fn()
            .mockImplementationOnce(() => new Promise((r) => { resolveLoad = r; }))
            .mockResolvedValueOnce({ envelope: '{}', etag: '"e0"' });
        const h = fixture({ pod: fakePod({ load }) });
        const pending = h.ui.openChange();
        expect(h.el('key-backup-change-btn').disabled).toBe(true);
        expect(h.el('key-backup-status').textContent).toBe('keyBackup.checking');
        resolveLoad({ error: 'unavailable' });
        await pending;
        expect(h.el('key-backup-change-btn').disabled).toBe(false);
        expect(h.el('key-backup-status').textContent).toBe('keyBackup.podUnavailable');
        expect(h.el('key-backup-status').getAttribute('role')).toBe('alert');
        expect(h.el('key-backup-retry-btn').hidden).toBe(false);

        h.click('key-backup-retry-btn');
        for (let i = 0; i < 5; i++) await settle();
        expect(h.ui.isOpen()).toBe(true);
        expect(h.el('key-backup-retry-btn').hidden).toBe(true);
    });

    it('reports change-mode save failure with alert role and focuses Copy code on open', async () => {
        const h = fixture({ pod: fakePod({ save: vi.fn(async () => ({ ok: false, reason: 'unavailable' })) }) });
        await h.ui.openChange();
        expect(h.el('key-backup-copy-btn').focused).toBe(true);
        h.el('key-backup-confirm').checked = true; h.el('key-backup-confirm').fire('change');
        await h.ui.saveToPod();
        expect(h.el('key-backup-modal-status').textContent).toBe('keyBackup.changeSaveFailed');
        expect(h.el('key-backup-modal-status').getAttribute('role')).toBe('alert');
    });

    it('falls back to copy modal or error toast when clipboard copy fails', async () => {
        vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn(async () => { throw Error('denied'); }) } });
        try {
            const showCopyModal = vi.fn();
            const withModal = fixture({ showCopyModal });
            withModal.click('key-backup-create-btn');
            const code = withModal.el('key-backup-code').textContent;
            withModal.click('key-backup-copy-btn');
            await settle();
            expect(showCopyModal).toHaveBeenCalledWith(code);

            const withoutModal = fixture();
            withoutModal.click('key-backup-create-btn');
            withoutModal.click('key-backup-copy-btn');
            await settle();
            expect(withoutModal.showToast).toHaveBeenCalledWith('keyBackup.copyFailed', 'error');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
