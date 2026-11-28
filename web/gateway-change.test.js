// gateway-change.test.js: reviewing a contact's unproven gateway address change.
import { describe, it, expect, beforeEach } from 'vitest';
import { createGatewayChanges } from './gateway-change.js';

// A small DOM stand-in: enough for createElement/append/replaceChildren and
// click handlers on the rendered buttons.
function node(tag) {
    const n = {
        tagName: tag, children: [], dataset: {}, hidden: false, textContent: '', className: '',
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

const ALICE = 'did:key:z6MkAlice';
const CHANGE = { peer_did: ALICE, display_name: 'Alice', old_url: 'https://a1.example', new_url: 'https://a2.example' };

let sent, toasts, confirms, bar, active;
function make() {
    sent = []; toasts = []; confirms = [];
    bar = node('div'); bar.hidden = true;
    const doc = { getElementById: (id) => (id === 'gateway-change-bar' ? bar : null), createElement: node };
    const socket = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
    return createGatewayChanges({
        getSocket: () => socket,
        showConfirm: (msg, onOk, onCancel, opts) => confirms.push({ msg, onOk, opts }),
        showToast: (m) => toasts.push(m),
        getActivePeer: () => active,
        doc,
    });
}

beforeEach(() => { global.WebSocket = { OPEN: 1 }; active = null; });

describe('gateway address change review', () => {
    it('shows the old and new address and a warning on the contact DM only', () => {
        const g = make();
        active = ALICE;
        g.handleChangesEvent([CHANGE]);
        expect(bar.hidden).toBe(false);
        const s = text(bar);
        expect(s).toContain('https://a1.example');
        expect(s).toContain('https://a2.example');
        expect(s).toContain('gwchange.warning');
        g.renderBar('did:key:z6MkBob');
        expect(bar.hidden).toBe(true);
        expect(bar.children).toEqual([]);
    });

    it('approving asks first, warns, and only then sends the command', () => {
        const g = make();
        active = ALICE;
        g.handleChangesEvent([CHANGE]);
        all(bar).find(n => n.dataset.action === 'approve').click();
        expect(sent).toEqual([]);
        expect(confirms).toHaveLength(1);
        expect(confirms[0].opts.danger).toBe(true);
        confirms[0].onOk();
        expect(sent).toEqual([{ cmd: 'approve_peer_gateway_change', peer_did: ALICE, expected_new_url: CHANGE.new_url }]);
    });

    it('reject sends the command for that contact', () => {
        const g = make();
        active = ALICE;
        g.handleChangesEvent([CHANGE]);
        all(bar).find(n => n.dataset.action === 'reject').click();
        expect(sent).toEqual([{ cmd: 'reject_peer_gateway_change', peer_did: ALICE, expected_new_url: CHANGE.new_url }]);
    });

    it('the gateway list is authoritative: a resolved change disappears', () => {
        const g = make();
        active = ALICE;
        g.handleChangesEvent([CHANGE]);
        g.handleChangesEvent([]);
        expect(bar.hidden).toBe(true);
        expect(g.get(ALICE)).toBeNull();
        g.approve(ALICE);
        g.reject(ALICE);
        expect(confirms).toEqual([]);
        expect(sent).toEqual([]);
    });

    it('announces each pending change once and ignores malformed rows', () => {
        const g = make();
        g.handleChangesEvent([CHANGE, null, { peer_did: 5 }]);
        g.handleChangesEvent([CHANGE]);
        expect(toasts).toEqual(['gwchange.toast']);
        expect(g.get(ALICE).new_url).toBe('https://a2.example');
    });

    it('confirms the outcome', () => {
        const g = make();
        g.handleResult({ type: 'peer_gateway_change_approved', approved: true });
        g.handleResult({ type: 'peer_gateway_change_rejected', rejected: true });
        g.handleResult({ type: 'peer_gateway_change_approved', approved: false });
        expect(toasts).toEqual(['gwchange.approved', 'gwchange.rejected']);
    });
});

describe('deferred gateway review ownership', () => {
    function fixture() {
        let scope='a',socket={readyState:1,send:vi.fn()};
        const callbacks=[],toast=vi.fn();const doc={getElementById:()=>null};
        const changes=createGatewayChanges({getSocket:()=>socket,getScope:()=>scope,showConfirm:(_,ok)=>callbacks.push(ok),showToast:toast,doc});
        changes.handleChangesEvent([CHANGE]);
        return {changes,callbacks,toast,socket,changeScope:()=>{scope='b';},replaceSocket:()=>{socket={readyState:1,send:vi.fn()};return socket;}};
    }
    it('never sends a confirmation in a replacement account',()=>{
        const f=fixture();f.changes.approve(ALICE);f.changeScope();f.callbacks[0]();expect(f.socket.send).not.toHaveBeenCalled();
    });
    it('never sends a confirmation through a replacement socket',()=>{
        const f=fixture();f.changes.approve(ALICE);const socket=f.replaceSocket();f.callbacks[0]();expect(socket.send).not.toHaveBeenCalled();
    });
    it('does not approve a different proposal that arrived during confirmation',()=>{
        const f=fixture();f.changes.approve(ALICE);f.changes.handleChangesEvent([{...CHANGE,new_url:'https://third.example'}]);
        f.callbacks[0]();expect(f.socket.send).not.toHaveBeenCalled();
    });
    it('includes the reviewed URL in an accepted command',()=>{
        const f=fixture();f.changes.approve(ALICE);f.callbacks[0]();
        expect(JSON.parse(f.socket.send.mock.calls[0][0])).toMatchObject({expected_new_url:CHANGE.new_url});
    });
    it('reports offline rejection and allows retry',()=>{
        const f=fixture();f.toast.mockClear();f.socket.readyState=3;f.changes.reject(ALICE);
        expect(f.toast).toHaveBeenCalledWith('common.updateFailed');expect(f.changes.get(ALICE)).toBeTruthy();
        f.socket.readyState=1;f.changes.reject(ALICE);expect(f.socket.send).toHaveBeenCalledOnce();
    });
    it('contains a synchronous send failure',()=>{
        const f=fixture();f.socket.send.mockImplementation(()=>{throw Error('closed');});
        expect(()=>f.changes.reject(ALICE)).not.toThrow();expect(f.toast).toHaveBeenCalledWith('common.updateFailed');
    });
    it('reports an unapproved result for a pending contact',()=>{
        const f=fixture();f.changes.handleResult({type:'peer_gateway_change_approved',peer_did:ALICE,approved:false});
        expect(f.toast).toHaveBeenCalledWith('common.updateFailed');
    });
});

describe('gateway review reset',()=>{
    it('cancels its own open confirmation and clears retained account data',()=>{
        const cancel=vi.fn();const review=createGatewayChanges({getSocket:()=>null,showConfirm:()=>cancel,doc:{getElementById:()=>null}});
        review.handleChangesEvent([CHANGE]);review.approve(ALICE);review.reset();
        expect(cancel).toHaveBeenCalledOnce();expect(review.get(ALICE)).toBeNull();
    });
});

it('ignores malformed discovery snapshots without losing a valid proposal', () => {
    const g = make(); g.handleChangesEvent([CHANGE]);
    g.handleChangesEvent({ peer_did: ALICE }); expect(g.get(ALICE)).toEqual(CHANGE);
});
it('an intervening proposal change invalidates an old confirmation even if the URL changes back', () => {
    const g = make(); g.handleChangesEvent([CHANGE]); g.approve(ALICE); const stale = confirms[0].onOk;
    g.handleChangesEvent([{ ...CHANGE, new_url: 'https://intervening.example' }]);
    g.handleChangesEvent([CHANGE]); stale(); expect(sent).toEqual([]);
    g.approve(ALICE); confirms[1].onOk(); expect(sent).toHaveLength(1);
});

it('keeps an unchanged review valid across a repeated authoritative snapshot', () => {
    const g = make(); g.handleChangesEvent([CHANGE]); g.approve(ALICE);
    g.handleChangesEvent([{ ...CHANGE }]); confirms[0].onOk(); expect(sent).toHaveLength(1);
});
