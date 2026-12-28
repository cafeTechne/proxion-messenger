// Restoring a browser key backup (key-backup-restore.js): opening and checking
// a backup with a fast stand-in for Argon2id and real seed-derived public keys,
// and the restore dialog with a stand-in document. The E2E side (keys stored,
// sessions dropped, epoch published, peers) is in e2e-key-restore.test.js.
import { describe, it, expect, vi } from 'vitest';
import {
    derivePublicKeys, comparePublished, nextEpoch, openForRestore, applyRestore, createKeyBackupRestore,
} from './key-backup-restore.js';
import { encryptBackup, generateRecoveryCode, b64u, KeyBackupError, KeyBackupAccountMismatchError } from './key-backup.js';
import { buildAccountSection } from './key-backup-ui.js';
import { t } from './i18n.js';

const WEBID = 'https://alice.pod.example/profile/card#me';
const ROOT = 'https://alice.pod.example/';
const rand = (n) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const fakeArgon2 = vi.fn(async (pass, salt) => {
    const both = new Uint8Array(pass.length + salt.length);
    both.set(pass); both.set(salt, pass.length);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', both));
});

let made = null;
async function backup({ webId = WEBID, epoch = 0, peers = null, secretKind = 'code', secret, pubs } = {}) {
    made ||= await (async () => {
        const keys = { ed25519_seed: rand(32), x25519_priv: rand(32), xwing_seed: rand(32), mldsa87_seed: rand(32) };
        return { keys, pubs: await derivePublicKeys(keys) };
    })();
    const section = await buildAccountSection({ webId, podRoot: ROOT, epoch, keys: { ...made.keys },
        pubs: pubs || { xwing: made.pubs.xwing, mldsa87: made.pubs.mldsa87 }, peers });
    const code = generateRecoveryCode();
    const envelope = await encryptBackup({ plaintextObject: { sections: [section] }, secret: secret ?? code.normalised, secretKind, argon2: fakeArgon2 });
    return { envelope, code: code.formatted, section };
}

describe('opening a backup for restore', () => {
    it('recomputes the four public keys from the seeds', async () => {
        const { section } = await backup();
        expect(await derivePublicKeys(section.keys)).toEqual(section.pubs);
        await expect(derivePublicKeys({ ...section.keys, xwing_seed: rand(31) })).rejects.toBeInstanceOf(KeyBackupError);
    });

    it('opens with the code, for the signed-in account, and picks the next epoch', async () => {
        const { envelope, code, section } = await backup({ epoch: 2 });
        const plain = await openForRestore({ envelope, secret: code.toLowerCase(), argon2: fakeArgon2, webId: WEBID });
        expect(plain).toMatchObject({ published: 'none', epoch: 3 });
        expect(plain.section.pubs).toEqual(section.pubs);
        const same = await openForRestore({ envelope, secret: code, argon2: fakeArgon2, webId: WEBID,
            published: { version: 1, pub: section.pubs.x25519, xwing_pub: section.pubs.xwing, epoch: 7 } });
        expect(same).toMatchObject({ published: 'same', epoch: 8 });
    });

    it('fails with one error for a wrong code or a bad file, and its own error for another account', async () => {
        const { envelope, code } = await backup();
        const other = generateRecoveryCode().formatted;
        await expect(openForRestore({ envelope, secret: other, argon2: fakeArgon2, webId: WEBID })).rejects.toBeInstanceOf(KeyBackupError);
        await expect(openForRestore({ envelope: '{"nope":1}', secret: code, argon2: fakeArgon2, webId: WEBID })).rejects.toBeInstanceOf(KeyBackupError);
        await expect(openForRestore({ envelope, secret: code, argon2: fakeArgon2, webId: 'https://mallory.example/card#me' }))
            .rejects.toBeInstanceOf(KeyBackupAccountMismatchError);
        // A wrong secret never reaches the account check.
        await expect(openForRestore({ envelope, secret: other, argon2: fakeArgon2, webId: 'https://mallory.example/card#me' }))
            .rejects.not.toBeInstanceOf(KeyBackupAccountMismatchError);
    });

    it('refuses a backup whose seeds do not give its public keys', async () => {
        const { envelope, code } = await backup({ pubs: { xwing: rand(1665), mldsa87: rand(2592) } });
        await expect(openForRestore({ envelope, secret: code, argon2: fakeArgon2, webId: WEBID })).rejects.toBeInstanceOf(KeyBackupError);
    });

    it('calls a backup older when the account publishes other keys', async () => {
        const { section } = await backup();
        expect(comparePublished(section, null)).toBe('none');
        expect(comparePublished(section, { pub: section.pubs.x25519 })).toBe('same');
        expect(comparePublished(section, { pub: rand(32), xwing_pub: section.pubs.xwing })).toBe('different');
        expect(comparePublished(section, { pub: section.pubs.x25519, xwing_pub: rand(1665) })).toBe('different');
        expect(nextEpoch({ epoch: 4 }, { epoch: 1 })).toBe(5);
        expect(nextEpoch({ epoch: 0 }, { epoch: 'x' })).toBe(1);
    });

    it('hands the retired X-Wing seeds of a backup to the key import', async () => {
        const { section } = await backup();
        const seeds = [rand(32), rand(32)];
        const code = generateRecoveryCode();
        const envelope = await encryptBackup({ plaintextObject: { sections: [section, { type: 'browser-retired-xwing', seeds }] },
            secret: code.normalised, secretKind: 'code', argon2: fakeArgon2 });
        const opened = await openForRestore({ envelope, secret: code.formatted, argon2: fakeArgon2, webId: WEBID });
        expect(opened.retiredXwing).toEqual(seeds);
        const imports = [];
        await applyRestore(opened, { storeIdentity: async () => {}, importKeys: async (keys, opts) => { imports.push(opts); },
            importPeers: () => 0 });
        expect(imports).toEqual([{ epoch: 1, retiredXwing: seeds }]);
        const plain = await backup();
        expect((await openForRestore({ envelope: plain.envelope, secret: plain.code, argon2: fakeArgon2, webId: WEBID })).retiredXwing).toEqual([]);
    });

    it('stores the identity, then the keys with the epoch, then peers, and forgets the kept key', async () => {
        const peers = { 'https://bob.example/card#me': { x25519: rand(32), verified: true } };
        const { section } = await backup({ peers });
        const calls = [];
        const out = await applyRestore({ section, epoch: 5 }, {
            storeIdentity: async (seed) => { calls.push(['identity', b64u(seed)]); },
            importKeys: async (keys, opts) => { calls.push(['keys', keys.x25519_priv, opts]); },
            importPeers: (p) => { calls.push(['peers', Object.keys(p)]); return 1; },
            forgetKeptKey: () => calls.push(['forget']),
        });
        expect(calls).toEqual([['identity', section.keys.ed25519_seed], ['keys', section.keys.x25519_priv, { epoch: 5, retiredXwing: [] }],
            ['peers', ['https://bob.example/card#me']], ['forget']]);
        expect(out).toEqual({ peers: 1 });
        const none = [];
        await applyRestore({ section: (await backup()).section, epoch: 1 }, { storeIdentity: async () => {}, importKeys: async () => {},
            importPeers: () => { none.push('called'); return 0; } });
        expect(none).toEqual([]);
    });
});

// ── dialog ───────────────────────────────────────────────────────────────────

function element(id) {
    const attrs = {};
    return {
        id, hidden: false, disabled: false, value: '', textContent: '', type: 'text', style: {}, listeners: {},
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
        fire(type, extra = {}) { for (const fn of this.listeners[type] || []) fn({ target: this, preventDefault() {}, ...extra }); },
        setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return attrs[k] ?? null; },
        hasAttribute(k) { return k in attrs; }, removeAttribute(k) { delete attrs[k]; },
        toggleAttribute(k, on) { if (on) attrs[k] = ''; else delete attrs[k]; return on; },
        focus() {}, click() {},
    };
}
function makeDoc() {
    const els = {};
    return { els, getElementById: (id) => (els[id] ||= element(id)) };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

function fixture({ pod = null, loadPodCopy = null, local = false, published = null, confirm = () => true } = {}) {
    const doc = makeDoc();
    const apply = vi.fn(async () => ({ peers: 0 }));
    const onRestored = vi.fn();
    const asked = [];
    const askedOpts = [];
    const showConfirm = vi.fn((msg, onOk, onCancel, opts) => { asked.push(opts.title); askedOpts.push({ msg, ...opts }); (confirm(opts.title) ? onOk : onCancel)(); });
    const r = createKeyBackupRestore({ doc, argon2: fakeArgon2, loadPodCopy: loadPodCopy || (async () => pod), readPublished: async () => published,
        webId: () => WEBID, hasLocalKeys: async () => local, apply, showConfirm, onRestored });
    r.wire();
    const el = (id) => doc.getElementById(id);
    const type = (value) => { el('key-restore-secret').value = value; el('key-restore-secret').fire('input'); };
    return { r, doc, el, type, apply, onRestored, asked, askedOpts };
}
const file = (text) => ({ size: text.length, text: async () => text });

describe('restore dialog', () => {
    it('offers nothing when this browser has keys or the pod has no backup', async () => {
        expect(await fixture({ local: true, pod: { envelope: (await backup()).envelope } }).r.offerAtSignIn()).toBe('skipped');
        expect(await fixture({ pod: null }).r.offerAtSignIn()).toBe('skipped');
        expect(await fixture({ pod: { error: 'unavailable' } }).r.offerAtSignIn()).toBe('skipped');
    });

    it('at sign-in offers the pod copy next to Start fresh, as a required choice', async () => {
        const { envelope } = await backup();
        const h = fixture({ pod: { envelope } });
        const offered = h.r.offerAtSignIn();
        await settle();
        expect(h.el('key-restore-modal').style.display).toBe('flex');
        expect(h.el('key-restore-modal').hasAttribute('data-modal-persistent')).toBe(true);
        expect(h.el('key-restore-pod-btn').hidden).toBe(false);
        expect(h.el('key-restore-cancel-btn').textContent).toBe(t('keyRestore.startFresh'));
        expect(h.el('key-restore-close-btn').hidden).toBe(true);
        expect(h.el('key-restore-intro').textContent).toBe(t('keyRestore.introSignIn'));
        h.el('key-restore-cancel-btn').fire('click');
        expect(await offered).toBe('fresh');
        expect(h.asked).toEqual([t('keyRestore.startFreshTitle')]);
        expect(h.askedOpts[0]).toMatchObject({ danger: true, confirmLabel: t('keyRestore.startFreshVerb') });
        expect(h.el('key-restore-modal').hasAttribute('data-modal-persistent')).toBe(false);
        expect(h.apply).not.toHaveBeenCalled();
    });

    it('keeps the sign-in restore dialog open when Start fresh confirmation is cancelled', async () => {
        const { envelope } = await backup();
        const h = fixture({ pod: { envelope }, confirm: () => false });
        let settled = null;
        h.r.offerAtSignIn().then((v) => { settled = v; });
        await settle();
        h.el('key-restore-cancel-btn').fire('click');
        await settle();
        expect(h.asked).toEqual([t('keyRestore.startFreshTitle')]);
        expect(settled).toBe(null);
        expect(h.r.isOpen()).toBe(true);
        expect(h.el('key-restore-modal').style.display).toBe('flex');
    });

    it('asks for the secret the header names, says plainly when it is wrong, and restores with the right one', async () => {
        const { envelope, code } = await backup();
        const h = fixture({ pod: { envelope } });
        const offered = h.r.offerAtSignIn();
        await settle();
        h.el('key-restore-pod-btn').fire('click');
        expect(h.el('key-restore-secret-step').hidden).toBe(false);
        expect(h.el('key-restore-secret-label').textContent).toBe(t('keyRestore.code'));
        expect(h.el('key-restore-secret').type).toBe('text');
        expect(h.el('key-restore-submit-btn').disabled).toBe(true);
        h.type(generateRecoveryCode().formatted);
        h.el('key-restore-submit-btn').fire('click');
        await settle();
        expect(h.el('key-restore-status').textContent).toBe(t('keyRestore.wrongCode'));
        expect(h.el('key-restore-status').getAttribute('role')).toBe('alert');
        expect(h.el('key-restore-secret').getAttribute('aria-invalid')).toBe('true');
        expect(h.el('key-restore-secret').getAttribute('aria-describedby')).toBe('key-restore-status');
        expect(h.apply).not.toHaveBeenCalled();
        h.type(code);
        expect(h.el('key-restore-secret').getAttribute('aria-invalid')).toBe(null);
        h.el('key-restore-secret').fire('keydown', { key: 'Enter' });
        expect(await offered).toBe('restored');
        expect(h.apply).toHaveBeenCalledTimes(1);
        expect(h.apply.mock.calls[0][0]).toMatchObject({ published: 'none', epoch: 1 });
        expect(h.asked).toEqual([]);   // nothing to replace, nothing older
        expect(h.onRestored).toHaveBeenCalledWith('signin', expect.anything());
    });

    it('names a passphrase backup and another account\'s backup', async () => {
        const { envelope } = await backup({ webId: 'https://other.example/card#me', secretKind: 'passphrase', secret: 'correct horse battery' });
        const h = fixture();
        h.r.openFromSettings();
        await settle();
        expect(h.el('key-restore-pod-btn').hidden).toBe(true);
        await h.r.fromFile(file('not json'));
        expect(h.el('key-restore-status').textContent).toBe(t('keyRestore.notBackup'));
        await h.r.fromFile(file(envelope));
        expect(h.el('key-restore-secret-label').textContent).toBe(t('keyBackup.passphrase'));
        expect(h.el('key-restore-secret').type).toBe('password');
        h.type('wrong horse');
        await h.r.submit();
        expect(h.el('key-restore-status').textContent).toBe(t('keyRestore.wrongPassphrase'));
        h.type('correct horse battery');
        await h.r.submit();
        expect(h.el('key-restore-status').textContent).toBe(t('keyRestore.otherAccount'));
        expect(h.apply).not.toHaveBeenCalled();
    });

    it('from Settings asks before replacing this browser\'s keys, and warns first about older keys', async () => {
        const { envelope, code } = await backup();
        const published = { version: 1, pub: rand(32), epoch: 2 };
        const no = fixture({ pod: { envelope }, local: true, published, confirm: (title) => title === t('keyRestore.olderTitle') });
        no.r.openFromSettings();
        await settle();
        no.r.fromPod();
        no.type(code);
        await no.r.submit();
        expect(no.asked).toEqual([t('keyRestore.olderTitle'), t('keyRestore.replaceTitle')]);
        expect(no.apply).not.toHaveBeenCalled();

        const yes = fixture({ pod: { envelope }, local: true, published });
        yes.r.openFromSettings();
        await settle();
        yes.r.fromPod();
        yes.type(code);
        await yes.r.submit();
        expect(yes.apply).toHaveBeenCalledTimes(1);
        expect(yes.apply.mock.calls[0][0]).toMatchObject({ published: 'different', epoch: 3 });
        expect(yes.onRestored).toHaveBeenCalledWith('settings', expect.anything());
        expect(yes.el('key-restore-status').textContent).toBe(t('keyRestore.reloading'));

        const older = fixture({ pod: { envelope }, published, confirm: () => false });
        older.r.openFromSettings();
        await settle();
        older.r.fromPod();
        older.type(code);
        await older.r.submit();
        expect(older.asked).toEqual([t('keyRestore.olderTitle')]);
        expect(older.apply).not.toHaveBeenCalled();
    });

    it('goes back from the secret to the choice, and reports a failed store', async () => {
        const { envelope, code } = await backup();
        const h = fixture({ pod: { envelope } });
        h.apply.mockRejectedValueOnce(Error('disk'));
        const offered = h.r.offerAtSignIn();
        await settle();
        h.r.fromPod();
        expect(h.el('key-restore-cancel-btn').textContent).toBe(t('ui.back'));
        h.el('key-restore-cancel-btn').fire('click');
        expect(h.el('key-restore-choose-step').hidden).toBe(false);
        expect(h.r.isOpen()).toBe(true);
        h.r.fromPod();
        h.type(code);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await h.r.submit();
        warn.mockRestore();
        expect(h.el('key-restore-status').textContent).toBe(t('keyRestore.failed'));
        h.el('key-restore-cancel-btn').fire('click');
        h.el('key-restore-cancel-btn').fire('click');
        expect(await offered).toBe('fresh');
    });

    it('close() clears secret input and closes the dialog without starting fresh at sign-in', async () => {
        const { envelope } = await backup();
        const s = fixture({ pod: { envelope } });
        const settingsPromise = s.r.openFromSettings();
        await settle();
        s.r.fromPod();
        s.type('secret-code');
        s.r.close();
        expect(await settingsPromise).toBe('cancelled');
        expect(s.r.isOpen()).toBe(false);
        expect(s.el('key-restore-secret').value).toBe('');
        expect(s.el('key-restore-modal').style.display).toBe('none');

        const si = fixture({ pod: { envelope } });
        let settled = null;
        si.r.offerAtSignIn().then((v) => { settled = v; });
        await settle();
        si.r.fromPod();
        si.type('secret-code');
        si.r.close();
        await settle();
        expect(settled).toBe(null);
        expect(si.r.isOpen()).toBe(false);
        expect(si.el('key-restore-secret').value).toBe('');
        expect(si.el('key-restore-modal').style.display).toBe('none');
    });

    it('shows pod-unavailable error with Retry in Settings and closes via header close button', async () => {
        const { envelope } = await backup();
        const loadPodCopy = vi.fn()
            .mockResolvedValueOnce({ error: 'unavailable' })
            .mockResolvedValueOnce({ envelope });
        const h = fixture({ loadPodCopy });
        const pending = h.r.openFromSettings();
        await settle();
        expect(h.el('key-restore-close-btn').hidden).toBe(false);
        expect(h.el('key-restore-pod-btn').hidden).toBe(true);
        expect(h.el('key-restore-status').textContent).toBe(t('keyBackup.podUnavailable'));
        expect(h.el('key-restore-status').getAttribute('role')).toBe('alert');
        expect(h.el('key-restore-retry-btn').hidden).toBe(false);

        h.el('key-restore-retry-btn').fire('click');
        await settle();
        expect(h.el('key-restore-pod-btn').hidden).toBe(false);
        expect(h.el('key-restore-retry-btn').hidden).toBe(true);
        expect(h.el('key-restore-status').textContent).toBe('');

        // From the secret step, header close button still closes the Settings dialog.
        h.r.fromPod();
        h.el('key-restore-close-btn').fire('click');
        expect(await pending).toBe('cancelled');
        expect(h.r.isOpen()).toBe(false);
    });
});

describe('signing in where the account already publishes keys', () => {
    it('warns before new keys replace them, even with no backup', async () => {
        const h = fixture({ pod: null, published: { version: 1, pub: 'x' } });
        const offered = h.r.offerAtSignIn();
        await settle();
        expect(h.el('key-restore-intro').textContent).toBe(t('keyRestore.introReplace'));
        expect(h.el('key-restore-pod-btn').hidden).toBe(true);
        expect(h.el('key-restore-retry-btn').hidden).toBe(false);
        h.el('key-restore-cancel-btn').fire('click');
        expect(await offered).toBe('fresh');
        expect(h.askedOpts[0]).toMatchObject({ danger: true });
    });
});
