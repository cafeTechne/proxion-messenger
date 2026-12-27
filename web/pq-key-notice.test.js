// pq-key-notice.test.js: a contact's post-quantum signing key changed.
import { describe, it, expect, beforeEach } from 'vitest';
import { createPqKeyNotice } from './pq-key-notice.js';

function node(tag) {
    const n = {
        tagName: tag, children: [], dataset: {}, hidden: false, textContent: '', className: '', innerHTML: '',
        _click: null,
        append(...c) { n.children.push(...c); },
        replaceChildren() { n.children = []; },
        addEventListener(type, fn) { if (type === 'click') n._click = fn; },
        click() { n._click?.(); },
    };
    return n;
}
function all(n) { return [n, ...n.children.flatMap(all)]; }
function text(n) { return all(n).map(c => c.textContent).join(' '); }
const button = (n, action) => all(n).find(c => c.dataset.action === action);

const ALICE = 'did:key:z6MkAlice';
const EVENT = { type: 'peer_pq_key_changed', peer_did: ALICE, pq_sig_pub: 'NEWKEY', fingerprint: 'ab12cd34' };

let sent, toasts, confirms, compared, openedDms, bar, active, scope;
function make() {
    sent = []; toasts = []; confirms = []; compared = []; openedDms = [];
    bar = node('div'); bar.hidden = true;
    const doc = {
        getElementById: (id) => (id === 'pq-key-bar' ? bar : null),
        createElement: node,
        createTextNode: (s) => ({ textContent: s, children: [], dataset: {} }),
    };
    const socket = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
    return createPqKeyNotice({
        getSocket: () => socket,
        getScope: () => scope,
        showConfirm: (msg, onOk, onCancel, opts) => confirms.push({ msg, onOk, opts }),
        showToast: (m, kind, opts) => toasts.push([m, kind, opts]),
        getActivePeer: () => active,
        resolveName: () => 'Alice',
        compareSafetyNumber: (did) => compared.push(did),
        openPeerDm: (did) => openedDms.push(did),
        doc,
    });
}

beforeEach(() => { global.WebSocket = { OPEN: 1 }; active = null; scope = 'a'; });

describe('post-quantum key change notice', () => {
    it('shows a persistent alert on that contact only, with the new fingerprint', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(EVENT);
        expect(bar.hidden).toBe(false);
        const s = text(bar);
        expect(s).toContain('ab12cd34');
        expect(s).toContain('pqkey.notice');
        expect(s).toContain('pqkey.warning');
        active = 'did:key:z6MkBob';
        n.renderBar(active);
        expect(bar.hidden).toBe(true);
        active = ALICE;
        n.renderBar(active);
        expect(bar.hidden).toBe(false);
    });

    it('toasts once per new key with a warning action that opens that contact DM', () => {
        const n = make();
        n.handleChanged(EVENT);
        n.handleChanged(EVENT);
        expect(toasts).toHaveLength(1);
        expect(toasts[0][0]).toBe('pqkey.toast');
        expect(toasts[0][1]).toBe('warning');
        expect(toasts[0][2]?.action?.label).toBe('dmMedia.openConversation');
        toasts[0][2].action.onClick();
        expect(openedDms).toEqual([ALICE]);
        n.handleChanged({ ...EVENT, pq_sig_pub: 'OTHER' });
        expect(toasts.length).toBe(2);
    });

    it('ignores malformed events', () => {
        const n = make();
        active = ALICE;
        n.handleChanged({ type: 'peer_pq_key_changed', peer_did: ALICE });
        n.handleChanged(null);
        expect(bar.hidden).toBe(true);
        expect(toasts).toEqual([]);
    });

    it('compare opens the safety number for that contact and is styled heavier than accept', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(EVENT);
        const compareBtn = button(bar, 'compare');
        const acceptBtn = button(bar, 'accept');
        expect(compareBtn.className).toContain('btn--slate');
        expect(acceptBtn.className).toContain('btn--outline');
        compareBtn.click();
        expect(compared).toEqual([ALICE]);
    });

    it('accept asks first, then sends the key it was shown', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(EVENT);
        button(bar, 'accept').click();
        expect(sent).toEqual([]);
        expect(confirms[0].opts.danger).toBe(true);
        confirms[0].onOk();
        expect(sent).toEqual([{ cmd: 'accept_peer_pq_key', peer_did: ALICE, expected_pq_sig_pub: 'NEWKEY' }]);
    });

    it('a newer key replaces the one a stale confirmation was for', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(EVENT);
        button(bar, 'accept').click();
        n.handleChanged({ ...EVENT, pq_sig_pub: 'NEWER' });
        confirms[0].onOk();
        expect(sent).toEqual([]);
    });

    it('clears the notice when the gateway confirms the accept', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(EVENT);
        n.handleAccepted({ type: 'peer_pq_key_accepted', peer_did: ALICE, accepted: true });
        expect(bar.hidden).toBe(true);
        expect(toasts.at(-1).slice(0, 2)).toEqual(['pqkey.accepted', undefined]);
    });

    it('keeps the notice and says so when the accept was refused', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(EVENT);
        n.handleAccepted({ type: 'peer_pq_key_accepted', peer_did: ALICE, accepted: false });
        expect(bar.hidden).toBe(false);
        expect(toasts.at(-1)[0]).toBe('common.updateFailed');
    });

    it('drops everything when the account scope changes', () => {
        const n = make();
        active = ALICE;
        n.handleChanged(EVENT);
        scope = 'b';
        n.renderBar(active);
        expect(bar.hidden).toBe(true);
    });
});

describe('gateway event routing', () => {
    it('contact events hand the key events to the notice', async () => {
        const { createContactEvents } = await import('./events-contacts.js');
        const calls = [];
        const pqKeyNotice = { handleChanged: (e) => calls.push(['changed', e.peer_did]), handleAccepted: (e) => calls.push(['accepted', e.peer_did]) };
        const handle = createContactEvents({ pqKeyNotice });
        handle({ type: 'peer_pq_key_changed', peer_did: ALICE });
        handle({ type: 'peer_pq_key_accepted', peer_did: ALICE });
        expect(calls).toEqual([['changed', ALICE], ['accepted', ALICE]]);
    });
});
