// "Replace my keys" (key-replace.js): one confirmation with a required check,
// the epoch above both copies, the flag across the reload, and the two offers
// afterwards (delete the old pod copy, make a new backup). Nothing else.
import { describe, it, expect, vi } from 'vitest';
import { createKeyReplace, replaceEpoch } from './key-replace.js';

function element(id) {
    const attrs = {};
    return {
        id, hidden: false, disabled: false, textContent: '', listeners: {},
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
        fire(type) { for (const fn of this.listeners[type] || []) fn({ target: this }); },
        setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return attrs[k] ?? null; }, removeAttribute(k) { delete attrs[k]; },
    };
}
function makeDoc() { const els = {}; return { els, getElementById: (id) => (els[id] ||= element(id)) }; }
function memorySession() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), map: m };
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

function fixture({ answers = [], published = { pub: 'P', epoch: 2 }, local = 0, readFails = false, replaceFails = false, podCopy = true, session = memorySession() } = {}) {
    const doc = makeDoc();
    const queue = [...answers];
    const showConfirm = vi.fn((msg, ok, cancel) => ((queue.length ? queue.shift() : true) ? ok() : cancel()));
    const keys = { ed25519_seed: 'e', x25519_priv: 'x', xwing_seed: 'w', mldsa87_seed: 'm' };
    const replace = vi.fn(async () => { if (replaceFails) throw Error('storage'); });
    const deps = {
        doc, session, showConfirm, replace,
        newKeys: vi.fn(() => keys),
        readPublished: vi.fn(async () => { if (readFails) throw Error('offline'); return published; }),
        localEpoch: () => local,
        reload: vi.fn(),
        hasPodCopy: vi.fn(async () => podCopy),
        removePodCopy: vi.fn(async () => ({ ok: true, existed: true })),
        openBackup: vi.fn(),
        showSettings: vi.fn(),
    };
    const ui = createKeyReplace(deps);
    ui.wire();
    return { ui, ...deps, keys, status: () => doc.getElementById('key-backup-status').textContent };
}

describe('replaceEpoch', () => {
    it('is one above the published and the local epoch', () => {
        expect(replaceEpoch(null, 0)).toBe(1);
        expect(replaceEpoch({ epoch: 4 }, 1)).toBe(5);
        expect(replaceEpoch({ epoch: 1 }, 6)).toBe(7);
        expect(replaceEpoch({ epoch: 'x' }, -3)).toBe(1);
    });
});

describe('replacing keys', () => {
    it('asks once with a required check that names the consequences, then stores new keys and reloads', async () => {
        const h = fixture({ published: { pub: 'P', epoch: 2 }, local: 1 });
        expect(await h.ui.start()).toBe(true);
        expect(h.showConfirm).toHaveBeenCalledTimes(1);
        const [body, , , opts] = h.showConfirm.mock.calls[0];
        expect(body).toBe('keyReplace.confirmBody');
        expect(opts).toMatchObject({ title: 'keyReplace.confirmTitle', confirmLabel: 'keyReplace.verb', checkLabel: 'keyReplace.confirmCheck', danger: true });
        expect(h.replace).toHaveBeenCalledWith(h.keys, { epoch: 3 });
        expect(h.session.getItem('proxion_keys_replaced')).toBe('1');
        expect(h.reload).toHaveBeenCalledTimes(1);
        expect(h.status()).toBe('keyReplace.reloading');
    });

    it('changes nothing when declined, when the pod cannot be read, or when storing fails', async () => {
        const no = fixture({ answers: [false] });
        expect(await no.ui.start()).toBe(false);
        expect(no.readPublished).not.toHaveBeenCalled();
        expect(no.replace).not.toHaveBeenCalled();
        const offline = fixture({ readFails: true });
        offline.doc.getElementById('key-backup-retry-btn').hidden = false;
        expect(await offline.ui.start()).toBe(false);
        expect(offline.replace).not.toHaveBeenCalled();
        expect(offline.status()).toBe('keyReplace.failed');
        expect(offline.doc.getElementById('key-backup-status').getAttribute('role')).toBe('alert');
        expect(offline.doc.getElementById('key-backup-retry-btn').hidden).toBe(true);
        expect(offline.doc.getElementById('key-replace-btn').disabled).toBe(false);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const broken = fixture({ replaceFails: true });
        expect(await broken.ui.start()).toBe(false);
        expect(broken.reload).not.toHaveBeenCalled();
        expect(broken.session.getItem('proxion_keys_replaced')).toBe(null);
        expect(broken.status()).toBe('keyReplace.failed');
        expect(broken.doc.getElementById('key-backup-status').getAttribute('role')).toBe('alert');
    });

    it('starts from Settings and from the notice, which opens Settings first', async () => {
        const h = fixture();
        h.doc.getElementById('key-clone-replace').fire('click');
        await settle();
        expect(h.showSettings).toHaveBeenCalledTimes(1);
        expect(h.replace).toHaveBeenCalledTimes(1);
        h.doc.getElementById('key-replace-btn').fire('click');
        await settle();
        expect(h.replace).toHaveBeenCalledTimes(2);
        expect(h.showSettings).toHaveBeenCalledTimes(1);
    });

    it('after the reload offers to delete the old pod copy and to back up the new keys, once', async () => {
        const session = memorySession();
        session.setItem('proxion_keys_replaced', '1');
        const h = fixture({ session, answers: [true, true] });
        expect(await h.ui.resume()).toBe(true);
        expect(h.showConfirm.mock.calls.map((c) => c[3].title)).toEqual(['keyReplace.deleteOldTitle', 'keyReplace.backupTitle']);
        expect(h.removePodCopy).toHaveBeenCalledTimes(1);
        expect(h.openBackup).toHaveBeenCalledTimes(1);
        expect(await h.ui.resume()).toBe(false);   // the flag is gone
        expect(h.showConfirm).toHaveBeenCalledTimes(2);
    });

    it('keeps the pod copy and skips the backup when declined, and asks nothing about a pod copy that is not there', async () => {
        const session = memorySession();
        session.setItem('proxion_keys_replaced', '1');
        const h = fixture({ session, answers: [false, false] });
        await h.ui.resume();
        expect(h.removePodCopy).not.toHaveBeenCalled();
        expect(h.openBackup).not.toHaveBeenCalled();
        const s2 = memorySession();
        s2.setItem('proxion_keys_replaced', '1');
        const g = fixture({ session: s2, podCopy: false });
        await g.ui.resume();
        expect(g.showConfirm.mock.calls.map((c) => c[3].title)).toEqual(['keyReplace.backupTitle']);
        // Without the flag (any ordinary start), nothing is offered.
        const quiet = fixture();
        expect(await quiet.ui.resume()).toBe(false);
        expect(quiet.showConfirm).not.toHaveBeenCalled();
    });
});
