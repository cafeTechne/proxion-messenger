// peer-key-notice.test.js: persistent in-conversation notice when a contact's
// E2E encryption key changes (show, clear, persist across reloads in sealed
// storage, dismiss, verify, account isolation, and focus restoration).
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPeerKeyNotice, PEER_KEY_CHANGED_PREFIX } from './peer-key-notice.js';
import { createSealedLocalStorage, SEALED_LOCAL_PREFIX } from './sealed-local.js';
import { createRecordSealer } from './applock-vault.js';

function memoryStorage(map = new Map()) {
    return {
        map,
        get length() { return map.size; },
        key: i => [...map.keys()][i] ?? null,
        getItem: k => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: k => { map.delete(k); },
        clear: () => map.clear(),
    };
}

function makeDoc() {
    const doc = { activeElement: null };
    function node(tag) {
        const n = {
            tagName: tag, children: [], dataset: {}, hidden: false, disabled: false,
            textContent: '', className: '', innerHTML: '', _click: null, focused: false,
            append(...c) { n.children.push(...c); },
            replaceChildren() { n.children = []; },
            addEventListener(type, fn) { if (type === 'click') n._click = fn; },
            click() { n._click?.(); },
            focus() { n.focused = true; doc.activeElement = n; },
            contains(target) { return target === n || n.children.some(c => c.contains?.(target)); },
        };
        return n;
    }
    const bar = node('div');
    bar.hidden = true;
    const input = node('textarea');
    doc.bar = bar;
    doc.input = input;
    doc.getElementById = (id) => (id === 'peer-key-bar' ? bar : id === 'message-input' ? input : null);
    doc.createElement = node;
    doc.createTextNode = (s) => ({ textContent: s, children: [], dataset: {} });
    return doc;
}

const all = (n) => [n, ...(n.children || []).flatMap(all)];
const text = (n) => all(n).map(c => c.textContent).join(' ');
const button = (n, action) => all(n).find(c => c.dataset?.action === action);

const ALICE = 'https://alice.example/profile/card#me';
const BOB = 'https://bob.example/profile/card#me';
const SEAL_KEY = new Uint8Array(32).fill(11);

let pubs, verified, toasts, compared, openedDms, active, scope, doc, storage;

function make(overrides = {}) {
    return createPeerKeyNotice({
        storage,
        scopeKey: (k) => (scope ? k + '::' + scope : k),
        getPeerPub: (p) => pubs.get(p) || null,
        isVerified: (p) => verified.get(p) === pubs.get(p) && !!pubs.get(p),
        getActivePeer: () => active,
        resolveName: (p) => (p === ALICE ? 'Alice' : p === BOB ? 'Bob' : ''),
        compareSafetyNumber: (p) => compared.push(p),
        openPeerDm: (p) => openedDms.push(p),
        showToast: (m, kind, opts) => toasts.push([m, kind, opts]),
        doc,
        ...overrides,
    });
}

beforeEach(() => {
    pubs = new Map([[ALICE, 'KEY_NEW'], [BOB, 'BOB_KEY']]);
    verified = new Map();
    toasts = [];
    compared = [];
    openedDms = [];
    active = null;
    scope = 'https://me.example/profile/card#me';
    doc = makeDoc();
    storage = memoryStorage();
});

describe('peer E2E key change notice', () => {
    it('shows in that contact DM only, hides on other threads, and reappears on return', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(ALICE);
        expect(doc.bar.hidden).toBe(false);
        const s = text(doc.bar);
        expect(s).toContain('keyChange.notice');
        expect(s).toContain('keyChange.detail');

        active = BOB;
        n.renderBar(active);
        expect(doc.bar.hidden).toBe(true);

        active = null; // room or welcome
        n.renderBar(active);
        expect(doc.bar.hidden).toBe(true);

        active = ALICE;
        n.renderBar(active);
        expect(doc.bar.hidden).toBe(false);
    });

    it('toasts once per new key with a warning action that opens that contact DM', () => {
        const n = make();
        n.handleChanged(ALICE);
        n.handleChanged(ALICE);
        expect(toasts).toHaveLength(1);
        expect(toasts[0][0]).toBe('keyChange.toast');
        expect(toasts[0][1]).toBe('warning');
        expect(toasts[0][2]?.action?.label).toBe('dmMedia.openConversation');
        toasts[0][2].action.onClick();
        expect(openedDms).toEqual([ALICE]);

        pubs.set(ALICE, 'KEY_NEWER');
        n.handleChanged(ALICE);
        expect(toasts).toHaveLength(2);
    });

    it('compare button opens verify modal for that contact and is styled heavier than dismiss', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(ALICE);
        const compareBtn = button(doc.bar, 'compare');
        const dismissBtn = button(doc.bar, 'dismiss');
        expect(compareBtn.className).toContain('btn--slate');
        expect(dismissBtn.className).toContain('btn--outline');
        compareBtn.click();
        expect(compared).toEqual([ALICE]);
        // Opening the verify modal without confirming keeps the notice visible.
        expect(doc.bar.hidden).toBe(false);
    });

    it('dismiss clears the notice, removes persisted state, and restores keyboard focus', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(ALICE);
        const dismissBtn = button(doc.bar, 'dismiss');
        dismissBtn.focus();
        dismissBtn.click();
        expect(doc.bar.hidden).toBe(true);
        expect(n.hasPending(ALICE)).toBe(false);
        expect(doc.activeElement).toBe(doc.input);

        // Reopening the DM keeps it cleared.
        n.renderBar(ALICE);
        expect(doc.bar.hidden).toBe(true);

        // A later key change brings the notice back.
        pubs.set(ALICE, 'KEY_THIRD');
        n.handleChanged(ALICE);
        expect(doc.bar.hidden).toBe(false);
    });

    it('clears when the contact is verified for the new key', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(ALICE);
        expect(doc.bar.hidden).toBe(false);

        verified.set(ALICE, 'KEY_NEW');
        n.clear(ALICE);
        expect(doc.bar.hidden).toBe(true);
        expect(n.hasPending(ALICE)).toBe(false);

        // Even if verified without calling clear(), renderBar clears the stale record.
        pubs.set(ALICE, 'KEY_FOURTH');
        n.handleChanged(ALICE);
        expect(doc.bar.hidden).toBe(false);
        verified.set(ALICE, 'KEY_FOURTH');
        n.renderBar(ALICE);
        expect(doc.bar.hidden).toBe(true);
        expect(storage.getItem(PEER_KEY_CHANGED_PREFIX + ALICE + '::' + scope)).toBe(null);
    });

    it('persists across reloads in sealed appStorage without leaking plaintext to disk', async () => {
        const disk = memoryStorage();
        const storeA = createSealedLocalStorage({ backing: () => disk, win: null });
        storeA.activate();
        await storeA.setSealer(await createRecordSealer(SEAL_KEY));

        active = ALICE;
        const first = make({ storage: storeA });
        first.handleChanged(ALICE);
        await storeA.flush();

        // Disk holds only sealed records; neither peer id nor public key appears plain.
        const dump = JSON.stringify([...disk.map.entries()]);
        expect(dump).not.toContain(ALICE);
        expect(dump).not.toContain('KEY_NEW');
        expect(dump).not.toContain(PEER_KEY_CHANGED_PREFIX);
        expect([...disk.map.keys()].every(k => k.startsWith(SEALED_LOCAL_PREFIX))).toBe(true);

        // Simulate reload: fresh sealed store + fresh notice instance over the same disk.
        const storeB = createSealedLocalStorage({ backing: () => disk, win: null });
        storeB.activate();
        await storeB.setSealer(await createRecordSealer(SEAL_KEY));
        const docB = makeDoc();
        const second = make({ storage: storeB, doc: docB });
        expect(second.hasPending(ALICE)).toBe(true);
        second.renderBar(ALICE);
        expect(docB.bar.hidden).toBe(false);

        // Dismissing persists the cleared state across another reload.
        button(docB.bar, 'dismiss').click();
        await storeB.flush();
        const storeC = createSealedLocalStorage({ backing: () => disk, win: null });
        storeC.activate();
        await storeC.setSealer(await createRecordSealer(SEAL_KEY));
        const docC = makeDoc();
        const third = make({ storage: storeC, doc: docC });
        expect(third.hasPending(ALICE)).toBe(false);
        third.renderBar(ALICE);
        expect(docC.bar.hidden).toBe(true);
    });

    it('isolates pending notices across account scopes and keeps persisted state on reset', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(ALICE);
        expect(n.hasPending(ALICE)).toBe(true);

        n.reset();
        expect(doc.bar.hidden).toBe(true);
        // Reset hides the DOM bar without wiping persisted state for this account.
        expect(n.hasPending(ALICE)).toBe(true);

        scope = 'https://other.example/profile/card#me';
        expect(n.hasPending(ALICE)).toBe(false);
        n.renderBar(ALICE);
        expect(doc.bar.hidden).toBe(true);
    });

    it('ignores missing peer id or missing cached public key', () => {
        const n = make();
        n.handleChanged('');
        n.handleChanged(null);
        pubs.delete(ALICE);
        n.handleChanged(ALICE);
        expect(toasts).toEqual([]);
        expect(doc.bar.hidden).toBe(true);
    });

    it('markup in index.html uses role="status" with no inline style', () => {
        const html = readFileSync(fileURLToPath(new URL('./index.html', import.meta.url)), 'utf8');
        const m = html.match(/<div\s+id="peer-key-bar"[^>]*>/);
        expect(m).not.toBeNull();
        expect(m[0]).toContain('role="status"');
        expect(m[0]).toContain('hidden');
        expect(m[0]).not.toContain('role="alert"');
        expect(m[0]).not.toContain('style=');
    });
});
