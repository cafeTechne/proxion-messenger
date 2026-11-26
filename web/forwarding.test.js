import { describe, it, expect, vi } from 'vitest';
import { createForwarding } from './forwarding.js';
function fixture(overrides = {}) {
    let scope = 'alice', socket = {}, revision = 0, view = { id: 'source', type: 'dm', peerWebid: 'bob' };
    let source = { kind: 'text', messageId: 'original', threadId: 'source', text: 'hello' };
    let targets = [{ id: 'destination', type: 'dm', peerWebId: 'carol' }];
    const options = { getScope: () => scope, getSocket: () => socket, getView: () => view, getViewRevision: () => revision,
        sourceFor: () => source, getTargets: () => targets, loadSource: vi.fn(async row => ({ text: row.text })),
        openDestination: vi.fn(target => { view = { id: target.id, type: target.type, peerWebid: target.peerWebId }; revision++; return true; }),
        sendCopy: vi.fn(async request => { if (!request.current()) throw Error('stale'); request.onAdmitted(); return { queued: true }; }),
        onUnavailable: vi.fn(), newId: () => 'new-copy', ...overrides };
    const controller = createForwarding(options);
    return { controller, options, begin: () => controller.begin('original'), account: () => { scope = 'eve'; },
        reconnect: () => { socket = {}; }, leaveAndReturn: () => { revision += 2; }, edit: () => { source = { ...source, text: 'changed' }; },
        remove: () => { source = null; }, removeTarget: () => { targets = []; }, retarget: () => { targets = [{ ...targets[0], peerWebId: 'mallory' }]; } };
}
describe('scoped destination forwarding', () => {
    it('reads the actual source before selecting the destination and creates one independent copy', async () => {
        const h = fixture(), selection = h.begin();
        expect(selection.targets[0].peerWebId).toBe('carol');
        const result = await selection.send('destination');
        expect(result).toEqual({ queued: true, navigated: true, id: 'new-copy' });
        expect(h.options.loadSource.mock.invocationCallOrder[0]).toBeLessThan(h.options.openDestination.mock.invocationCallOrder[0]);
        const request = h.options.sendCopy.mock.calls[0][0];
        expect(request.payload.text).toBe('hello'); expect(request.target.peerWebId).toBe('carol');
        expect(await selection.send('destination')).toEqual({ queued: false, navigated: true });
        expect(h.options.sendCopy).toHaveBeenCalledOnce();
    });
    it.each(['account', 'reconnect', 'leaveAndReturn', 'edit', 'remove', 'removeTarget', 'retarget'])('refuses a stale %s before reading or sending', async change => {
        const h = fixture(), selection = h.begin(); h[change]();
        expect((await selection.send('destination')).queued).toBe(false);
        expect(h.options.sendCopy).not.toHaveBeenCalled(); expect(h.options.openDestination).not.toHaveBeenCalled();
    });
    it('ignores late source bytes after account/view replacement and locks repeated activation', async () => {
        let release; const h = fixture({ loadSource: vi.fn(() => new Promise(resolve => { release = resolve; })) });
        const selection = h.begin(), pending = selection.send('destination');
        expect((await selection.send('destination')).queued).toBe(false);
        h.leaveAndReturn(); release({ blob: new Blob(['private bytes']) });
        expect((await pending).queued).toBe(false); expect(h.options.openDestination).not.toHaveBeenCalled();
        expect(h.options.sendCopy).not.toHaveBeenCalled();
    });
    it('retains a durably admitted copy after an interrupted delivery without offering another picker attempt', async () => {
        const h = fixture({ sendCopy: vi.fn(async request => { request.onAdmitted(); throw Error('lost acknowledgement'); }) });
        const selection = h.begin(); expect((await selection.send('destination')).queued).toBe(true);
        expect(h.options.onUnavailable).not.toHaveBeenCalled(); expect((await selection.send('destination')).queued).toBe(false);
    });
    it('does not send when an existing thread opens with another peer identity', async () => {
        let view = { id: 'source', type: 'dm', peerWebid: 'bob' }, revision = 0;
        const h = fixture({ getView: () => view, getViewRevision: () => revision,
            openDestination: () => { view = { id: 'destination', type: 'dm', peerWebid: 'mallory' }; revision++; return true; } });
        expect((await h.begin().send('destination')).queued).toBe(false);
        expect(h.options.sendCopy).not.toHaveBeenCalled();
    });
    it('cancels outstanding picker work and refuses invalid/missing sources', async () => {
        const h = fixture(), selection = h.begin(); h.controller.cancel();
        expect((await selection.send('destination')).queued).toBe(false);
        h.remove(); expect(h.begin()).toBeNull();
    });
});
