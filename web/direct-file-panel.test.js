import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDirectFilePanel, saveFileCopy } from './direct-file-panel.js';
vi.mock('./i18n.js', () => ({ t: (key, values) => key + (values ? JSON.stringify(values) : '') }));
afterEach(() => vi.unstubAllGlobals());

function fixture(extra = {}) {
    const frames = [], nodes = {}, doc = { activeElement: null, getElementById: id => nodes[id], createElement: () => node() };
    function node() {
        const attrs = {}, value = { children: [], dataset: {}, hidden: false, disabled: false, textContent: '', parent: null,
            append(...children) { children.forEach(child => { child.parent = this; this.children.push(child); }); },
            replaceChildren() { this.children.forEach(child => { child.parent = null; }); this.children = []; },
            remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); },
            setAttribute(key, val) { attrs[key] = val; }, getAttribute: key => attrs[key], removeAttribute(key) { delete attrs[key]; },
            focus() { doc.activeElement = this; }, click: vi.fn(),
            addEventListener(key, fn) { this[key] = fn; }, removeEventListener(key) { delete this[key]; },
            closest(selector) { return selector === '[data-direct-action]' && this.dataset.directAction || selector === '[data-direct-transfer]' && this.dataset.directTransfer ? this : this.parent?.closest(selector); },
        }; return value;
    }
    nodes['direct-file-transfers'] = node(); nodes['direct-file-hint'] = node(); nodes['direct-file-storage'] = node(); nodes['direct-file-compact'] = node();
    let peer = 'bob'; const data = { bob: [], carol: [] };
    const service = { list: vi.fn(peer => data[peer]), restorePeer: vi.fn(async () => true), action: vi.fn(async () => ({ ok: true })),
        resend: vi.fn(async () => ({ ok: true })), readSource: vi.fn(),
        releaseSource: vi.fn(async () => ({ ok: true })), reselect: vi.fn(async () => ({ ok: true })), discardCheckpoint: vi.fn(async () => ({ ok: true })),
        usage: vi.fn(async () => ({ count: 0, bytes: 0, perScopeLimit: 10 })) };
    service.clearPast = vi.fn(async () => ({ ok: true, archived: 1 }));
    vi.stubGlobal('requestAnimationFrame', fn => frames.push(fn));
    const onError = vi.fn(), openHistory = vi.fn(), confirmRelease = vi.fn(async () => true), confirmCheckpointDiscard = vi.fn(async () => true), confirmCompact = vi.fn(async () => true), onCompacted = vi.fn(),
        confirmRecovery = vi.fn(async () => true), confirmRecoveryDiscard = vi.fn(async () => true),
        panel = createDirectFilePanel({ service, getPeer: () => peer, doc, onError, openHistory, confirmRelease, confirmCheckpointDiscard, confirmCompact, onCompacted, confirmRecovery, confirmRecoveryDiscard, ...extra });
    const root = nodes['direct-file-transfers'], flush = () => frames.splice(0).forEach(fn => fn());
    const item = (id = 'one') => ({ offer: { transferId: id, file: { name: '<plain>.txt', size: 1000 } },
        role: 'recipient', phase: 'waiting-peer', bytes: 0, received: false, sourceAvailable: false });
    const button = action => root.children[0].children[3].children.find(node => node.dataset.directAction === action);
    return { panel, service, root, data, item, button, flush, doc, onError, openHistory, confirmRelease, confirmCheckpointDiscard, confirmCompact, onCompacted,
        confirmRecovery, confirmRecoveryDiscard, compact: nodes['direct-file-compact'], storage: nodes['direct-file-storage'], peer: value => { peer = value; } };
}
describe('direct-file card ownership and keyboard lifecycle', () => {
    it('offers recovery only for a completed original with missing bytes and keeps Stop available during work', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), archived: true, role: 'sender', phase: 'delivered', delivered: true,
            recoveryEligible: true, recoveryRequester: true, recoveryAttempts: 0 }];
        await h.panel.changed(); h.flush(); expect(h.button('recover').hidden).toBe(false);
        await h.root.click({ target: h.button('recover') }); expect(h.service.action).toHaveBeenCalledWith('one', 'recover', { current: expect.any(Function) });
        h.data.bob[0].recoveryRequestLive = true; h.data.bob[0].busy = true; h.data.bob[0].recoveryBusy = true; h.panel.refresh(); h.flush();
        expect(h.button('recover').hidden).toBe(true); expect(h.button('repair-stop').hidden).toBe(false); expect(h.button('repair-stop').disabled).toBe(false);
        expect(h.button('history').hidden).toBe(true);
    });
    it('passes the displayed request identity to consent and fences a delayed dialog after navigation', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), recoveryCanApprove: true, recoveryRequestId: 'request-1' }];
        await h.panel.changed(); h.flush();
        await h.root.click({ target: h.button('repair-allow') });
        expect(h.confirmRecovery).toHaveBeenCalledOnce(); expect(h.service.action).toHaveBeenCalledWith('one', 'repair-allow', { current: expect.any(Function), requestId: 'request-1' });
        let resolve; h.confirmRecovery.mockImplementation(() => new Promise(done => { resolve = done; }));
        const pending = h.root.click({ target: h.button('repair-allow') }); h.peer('carol'); await h.panel.changed(); resolve(true); await pending;
        expect(h.service.action).toHaveBeenCalledTimes(1);
    });
    it('confirms recovery progress discard while leaving the original checkpoint actions separate', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), recoveryCheckpointPresent: true, recoveryCheckpointComplete: true }];
        await h.panel.changed(); h.flush(); expect(h.button('repair-save').hidden).toBe(false); expect(h.button('repair-discard').hidden).toBe(false);
        await h.root.click({ target: h.button('repair-discard') }); expect(h.confirmRecoveryDiscard).toHaveBeenCalledOnce();
        expect(h.service.action).toHaveBeenCalledWith('one', 'repair-discard', expect.objectContaining({ current: expect.any(Function) }));
        expect(h.service.discardCheckpoint).not.toHaveBeenCalled();
    });
    it('shows explicit availability updates for the source owner and preserves current view fencing', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), role: 'sender', canReportAvailability: true, sourceReportKnown: true, sourceStatus: 'available' }];
        await h.panel.changed(); h.flush(); expect(h.button('availability').hidden).toBe(false); expect(h.button('retry-availability').hidden).toBe(true);
        expect(h.root.children[0].children[2].textContent).toContain('directFiles.sourceReportedAvailable');
        await h.root.click({ target: h.button('availability') }); expect(h.service.action).toHaveBeenCalledWith('one', 'availability', { current: expect.any(Function) });
        h.data.bob[0].availabilityPending = true; h.panel.refresh(); h.flush();
        expect(h.button('availability').hidden).toBe(true); expect(h.button('retry-availability').hidden).toBe(false);
        expect(h.root.children[0].children[2].textContent).toContain('directFiles.availabilityPending');
        await h.root.click({ target: h.button('retry-availability') }); expect(h.service.action).toHaveBeenLastCalledWith('one', 'retry-availability', { current: expect.any(Function) });
        h.data.bob[0].availabilityPending = false; h.data.bob[0].availabilityLimited = true; h.panel.refresh(); h.flush();
        expect(h.button('availability').hidden).toBe(true); expect(h.root.children[0].children[2].textContent).toContain('directFiles.availabilityLimit');
    });
    it('shows stale or unavailable source observations without removing explicit recipient acceptance', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), sourceReportKnown: true, sourceStatus: 'unavailable' }];
        await h.panel.changed(); h.flush(); expect(h.button('accept').hidden).toBe(false); expect(h.button('availability').hidden).toBe(true);
        expect(h.root.children[0].children[2].textContent).toContain('directFiles.sourceReportedUnavailable');
        const card = h.root.children[0]; h.data.bob[0].sourceStatus = 'unknown'; h.panel.refresh(); h.flush();
        expect(h.root.children[0]).toBe(card); expect(h.root.children[0].children[2].textContent).toContain('directFiles.sourceReportExpired');
        h.data.bob[0].phase = 'saved'; h.panel.refresh(); h.flush(); expect(h.root.children[0].children[2].textContent).not.toContain('directFiles.sourceReport');
    });
    it('compacts only after explicit confirmation and refreshes journal usage without replacing cards', async () => {
        const h = fixture(); h.data.bob = [h.item()]; await h.panel.changed(); h.flush(); const card = h.root.children[0];
        await h.compact.click(); h.flush(); expect(h.confirmCompact).toHaveBeenCalledOnce(); expect(h.service.clearPast).toHaveBeenCalledWith('bob', expect.objectContaining({ current: expect.any(Function) }));
        expect(h.onCompacted).toHaveBeenCalledWith({ ok: true, archived: 1 }); expect(h.root.children[0]).toBe(card);
        h.confirmCompact.mockResolvedValue(false); await h.compact.click(); expect(h.service.clearPast).toHaveBeenCalledTimes(1);
        h.data.bob[0].journalBusy = true; h.panel.refresh(); h.flush();
        expect(h.button('cancel').disabled).toBe(true); expect(h.button('cancel').getAttribute('aria-disabled')).toBe('true');
    });
    it('keeps delayed compaction confirmation scoped to its initiating view and removes listeners on destroy', async () => {
        const h = fixture(); await h.panel.changed(); h.flush(); let resolve;
        h.confirmCompact.mockImplementation(() => new Promise(done => { resolve = done; }));
        const clicking = h.compact.click(); h.peer('carol'); await h.panel.changed(); resolve(true); await clicking;
        expect(h.service.clearPast).not.toHaveBeenCalled(); expect(h.onCompacted).not.toHaveBeenCalled();
        h.panel.destroy(); expect(h.compact.click).toBeUndefined(); expect(h.compact.hidden).toBe(true);
    });
    it('shows cleanup failure without announcing success or hiding saved cards', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), archived: true, phase: 'interrupted', sessionId: 'old' }];
        await h.panel.changed(); h.flush(); h.service.clearPast.mockResolvedValue({ ok: false, reason: 'archive_full' });
        await h.compact.click(); h.flush(); expect(h.onError).toHaveBeenCalledWith('archive_full'); expect(h.onCompacted).not.toHaveBeenCalled();
        expect(h.button('cancel').hidden).toBe(true); expect(h.button('resume').hidden).toBe(true);
    });
    it('offers explicit resume for an interrupted accepted prefix and protects pending end controls from cleanup', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), phase: 'interrupted', sessionId: 'accepted', checkpointPresent: true, checkpointBytes: 100 }];
        await h.panel.changed(); h.flush(); expect(h.button('resume').hidden).toBe(false);
        await h.root.click({ target: h.button('resume') }); expect(h.service.action).toHaveBeenCalledWith('one', 'resume');
        h.data.bob[0] = { ...h.data.bob[0], phase: 'waiting-reconnect', reconnectPending: true }; h.panel.refresh(); h.flush();
        expect(h.button('resume').hidden).toBe(true); expect(h.button('retry').hidden).toBe(false);
        h.data.bob[0] = { ...h.data.bob[0], phase: 'cancelled', endPending: true }; h.panel.refresh(); h.flush();
        expect(h.button('discard-checkpoint').hidden).toBe(true);
    });
    it('offers Finish saving only for a complete verified checkpoint and never calls a partial file Saved', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), phase: 'interrupted', checkpointPresent: true, checkpointBytes: 100 }]; await h.panel.changed(); h.flush();
        expect(h.button('checkpoint').hidden).toBe(true); expect(h.button('discard-checkpoint').hidden).toBe(false);
        expect(h.root.children[0].children[2].textContent).toContain('directFiles.checkpointProgress');
        h.data.bob[0].checkpointComplete = true; h.panel.refresh(); h.flush();
        expect(h.button('checkpoint').hidden).toBe(false); expect(h.root.children[0].children[2].textContent).toContain('directFiles.checkpointComplete');
        await h.root.click({ target: h.button('checkpoint') }); expect(h.service.action).toHaveBeenCalledWith('one', 'checkpoint');
        h.data.bob[0].checkpointDamaged = true; h.panel.refresh(); h.flush();
        expect(h.button('checkpoint').hidden).toBe(true); expect(h.root.children[0].children[2].textContent).toContain('directFiles.checkpointDamaged');
    });
    it('requires a current confirmation to discard retained progress and prevents duplicate prompts', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), phase: 'interrupted', checkpointPresent: true }]; await h.panel.changed(); h.flush();
        h.confirmCheckpointDiscard.mockResolvedValueOnce(false); await h.root.click({ target: h.button('discard-checkpoint') }); expect(h.service.discardCheckpoint).not.toHaveBeenCalled();
        let approve; h.confirmCheckpointDiscard.mockImplementationOnce(() => new Promise(resolve => { approve = resolve; }));
        const pending = h.root.click({ target: h.button('discard-checkpoint') }); await h.root.click({ target: h.button('discard-checkpoint') });
        expect(h.confirmCheckpointDiscard).toHaveBeenCalledTimes(2); h.peer('carol'); await h.panel.changed(); approve(true); await pending;
        expect(h.service.discardCheckpoint).not.toHaveBeenCalled();
        h.peer('bob'); await h.panel.changed(); h.flush(); await h.root.click({ target: h.button('discard-checkpoint') });
        expect(h.service.discardCheckpoint).toHaveBeenCalledWith('one', { current: expect.any(Function) });
    });
    it('keeps live receive actions separate from restored progress and counts unfinished downloads', async () => {
        const h = fixture(); h.service.usage.mockResolvedValue({ count: 0, bytes: 0, perScopeLimit: 10, checkpoints: { count: 2, limit: 8, perScopeLimit: 2 } });
        h.data.bob = [{ ...h.item(), phase: 'waiting-storage', checkpointPresent: true, checkpointComplete: true, liveSession: true }];
        await h.panel.changed(); h.flush(); await Promise.resolve();
        expect(h.button('checkpoint').hidden).toBe(true); expect(h.button('discard-checkpoint').hidden).toBe(true); expect(h.button('retry').hidden).toBe(false);
        expect(h.storage.textContent).toContain('directFiles.checkpointUsage'); expect(h.storage.textContent).toContain('"count":2');
        expect(h.storage.textContent).not.toContain('limit'); expect(h.storage.hidden).toBe(false);
    });
    it('shows no storage section when nothing is stored', async () => {
        const h = fixture(); h.service.usage.mockResolvedValue({ count: 0, bytes: 0, perScopeLimit: 10, journal: { outgoing: 0, incoming: 0 } });
        h.data.bob = [];
        await h.panel.changed(); h.flush(); await Promise.resolve();
        expect(h.storage.hidden).toBe(true);
    });
    it('reports large-file storage on this device only when there is some', async () => {
        const h = fixture(); h.service.usage.mockResolvedValue({ count: 0, bytes: 0, perScopeLimit: 10, largeFiles: { count: 2, bytes: 3 * 1024 * 1024 } });
        h.data.bob = [h.item()];
        await h.panel.changed(); h.flush(); await Promise.resolve();
        expect(h.storage.textContent).toContain('directFiles.largeFilesUsage');
        expect(h.storage.textContent).toContain('"count":2');
        const g = fixture(); g.service.usage.mockResolvedValue({ count: 0, bytes: 0, perScopeLimit: 10, largeFiles: { count: 0, bytes: 0 } });
        g.data.bob = [g.item()];
        await g.panel.changed(); g.flush(); await Promise.resolve();
        expect(g.storage.textContent).not.toContain('directFiles.largeFilesUsage');
        expect(h.storage.textContent).not.toContain('directFiles.storageMayBeCleared');
        const r = fixture(); r.service.usage.mockResolvedValue({ count: 0, bytes: 0, perScopeLimit: 10, largeFiles: { count: 1, bytes: 5, persisted: false } });
        r.data.bob = [r.item()];
        await r.panel.changed(); r.flush(); await Promise.resolve();
        expect(r.storage.textContent).toContain('directFiles.storageMayBeCleared');
    });
    it('preserves focused controls during progress and moves focus to status when the action ends', async () => {
        const h = fixture(); h.data.bob = [h.item()]; await h.panel.changed(); h.flush();
        const accept = h.button('accept'); accept.focus(); h.data.bob[0].busy = true; h.panel.refresh(); h.flush();
        expect(h.button('accept')).toBe(accept); expect(h.doc.activeElement).toBe(accept);
        expect(accept.disabled).toBe(false); expect(accept.getAttribute('aria-disabled')).toBe('true');
        await h.root.click({ target: accept }); expect(h.service.action).not.toHaveBeenCalled();
        h.data.bob[0] = { ...h.data.bob[0], phase: 'connecting', sessionId: 'sid', busy: false }; h.panel.refresh(); h.flush();
        expect(accept.hidden).toBe(true); expect(h.doc.activeElement).toBe(h.root.children[0].children[2]);
        expect(h.root.children[0].children[0].textContent).toBe('<plain>.txt');
    });
    it('clears the old conversation immediately while the next local inventory is loading', async () => {
        const h = fixture(); h.data.bob = [h.item()]; await h.panel.changed(); h.flush();
        let finish; h.service.restorePeer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        h.peer('carol'); const pending = h.panel.changed(); expect(h.root.children).toEqual([]); expect(h.root.hidden).toBe(true);
        h.peer('bob'); await h.panel.changed(); h.flush(); finish(false); await pending;
        expect(h.onError).not.toHaveBeenCalled(); expect(h.root.children).toHaveLength(1);
    });
    it('keeps cancellation available while local I/O is busy', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), phase: 'waiting-storage', busy: true }]; await h.panel.changed(); h.flush();
        expect(h.button('cancel').disabled).toBe(false); expect(h.button('retry').disabled).toBe(true);
        await h.root.click({ target: h.button('cancel') }); expect(h.service.action).toHaveBeenCalledWith('one', 'cancel');
    });
    it('does not create a cancellation while a confirmed cache removal is in progress', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), role: 'sender', phase: 'failed', busy: true, removingSource: true }]; await h.panel.changed(); h.flush();
        expect(h.button('cancel').disabled).toBe(true);
        await h.root.click({ target: h.button('cancel') }); expect(h.service.action).not.toHaveBeenCalled();
    });
    it('explains a history refusal and opens the relevant preference', async () => {
        const h = fixture(); h.data.bob = [h.item()]; await h.panel.changed(); h.flush();
        h.service.action.mockResolvedValue({ ok: false, reason: 'history_disabled' }); await h.root.click({ target: h.button('accept') });
        expect(h.openHistory).toHaveBeenCalledTimes(1); expect(h.onError).toHaveBeenCalledWith('history_disabled');
    });
    it('does not repaint a replacement panel from a queued frame after destruction', async () => {
        const h = fixture(); h.data.bob = [h.item()]; h.panel.refresh(); h.panel.destroy(); h.flush();
        expect(h.root.children).toEqual([]); expect(h.root.hidden).toBe(true); expect(h.service.list).not.toHaveBeenCalled();
    });
    it('requires confirmation for cleanup and ignores approval after navigating away', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), phase: 'delivered', historySaved: true, retainedSource: true }]; await h.panel.changed(); h.flush();
        h.confirmRelease.mockResolvedValueOnce(false); await h.root.click({ target: h.button('release') }); expect(h.service.releaseSource).not.toHaveBeenCalled();
        let approve; h.confirmRelease.mockImplementationOnce(() => new Promise(resolve => { approve = resolve; }));
        const pending = h.root.click({ target: h.button('release') }); h.peer('carol'); await h.panel.changed(); approve(true); await pending;
        expect(h.service.releaseSource).not.toHaveBeenCalled();
        h.peer('bob'); await h.panel.changed(); h.flush(); await h.root.click({ target: h.button('release') });
        expect(h.service.releaseSource).toHaveBeenCalledWith('one', { current: expect.any(Function) });
    });
    it('opens a file picker for a missing source and rejects a result from an old conversation', async () => {
        const h = fixture(); h.data.bob = [{ ...h.item(), role: 'sender' }]; await h.panel.changed(); h.flush();
        const input = h.root.children[0].children[4]; await h.root.click({ target: h.button('reselect') }); expect(input.click).toHaveBeenCalledTimes(1);
        input.files = [new Blob(['file'])]; h.peer('carol'); await h.panel.changed(); await input.onchange(); expect(h.service.reselect).not.toHaveBeenCalled();
        h.peer('bob'); await h.panel.changed(); h.flush(); const freshInput = h.root.children[0].children[4];
        await h.root.click({ target: h.button('reselect') }); freshInput.files = [new Blob(['file'])]; await freshInput.onchange();
        expect(h.service.reselect).toHaveBeenCalledWith('one', expect.any(Blob), { current: expect.any(Function) });
    });
    it('does not show stale cache usage in another conversation', async () => {
        const h = fixture(); let finish;
        h.service.usage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })); await h.panel.changed(); h.flush();
        h.service.usage.mockResolvedValueOnce({ count: 7, bytes: 99, perScopeLimit: 10 }); h.peer('carol'); await h.panel.changed(); h.flush();
        await Promise.resolve(); expect(h.storage.textContent).toContain('"count":7');
        finish({ count: 3, bytes: 22, perScopeLimit: 10 }); await Promise.resolve(); expect(h.storage.textContent).toContain('"count":7');
    });
    it('defers peer restoration without emitting storage_failed until context is ready and retries automatically', async () => {
        const h = fixture();
        let ready = false;
        h.service.ready = () => ready;
        h.data.bob = [h.item()];
        await h.panel.changed();
        expect(h.service.restorePeer).not.toHaveBeenCalled();
        expect(h.onError).not.toHaveBeenCalled();
        ready = true;
        h.panel.refresh(); h.flush();
        await Promise.resolve();
        expect(h.service.restorePeer).toHaveBeenCalledWith('bob');
        expect(h.onError).not.toHaveBeenCalled();
    });
    it('marks a removed large file as not available on this device', async () => {
        const h = fixture();
        h.data.bob = [{ ...h.item(), role: 'recipient', stream: true, phase: 'saved', received: true, sourceAvailable: true }];
        await h.panel.changed(); h.flush();
        expect(h.root.children[0].children[2].textContent).not.toContain('file.unavailable');
        h.data.bob = [{ ...h.item(), role: 'recipient', stream: true, phase: 'saved', received: true, sourceAvailable: false }];
        h.panel.refresh(); h.flush();
        expect(h.root.children[0].children[2].textContent).toContain('file.unavailable');
    });
    it('shows specific failure reasons and displays verified route labels only while active', async () => {
        const h = fixture();
        h.data.bob = [{ ...h.item(), phase: 'failed', reason: 'connection_failed', liveSession: false, route: 'unknown' }];
        await h.panel.changed(); h.flush();
        expect(h.root.children[0].children[2].textContent).toContain('directFiles.connectionFailed');
        h.data.bob = [{ ...h.item(), phase: 'transferring', bytes: 50, liveSession: true, route: 'direct' }];
        h.panel.refresh(); h.flush();
        expect(h.root.children[0].children[2].textContent).toContain('directFiles.routeDirect');
        h.data.bob = [{ ...h.item(), phase: 'transferring', bytes: 50, liveSession: true, route: 'unknown' }];
        h.panel.refresh(); h.flush();
        expect(h.root.children[0].children[2].textContent).not.toContain('directFiles.routeDirect');
        expect(h.root.children[0].children[2].textContent).not.toContain('directFiles.routeRelayed');
    });
});

describe('forwarding large files from their card', () => {
    it('offers Forward only for large files whose bytes are on this device', async () => {
        const onForward = vi.fn();
        const h = fixture({ onForward });
        h.data.bob = [{ ...h.item(), role: 'recipient', phase: 'saved', received: true, stream: true, sourceAvailable: true }];
        await h.panel.changed(); h.flush();
        expect(h.button('forward').hidden).toBe(false);
        await h.root.click({ target: h.button('forward') });
        expect(onForward).toHaveBeenCalledWith('one');
        h.data.bob = [{ ...h.item(), role: 'recipient', phase: 'saved', received: true, stream: true, sourceAvailable: false }];
        await h.panel.changed(); h.flush();
        expect(h.button('forward').hidden).toBe(true);
        h.data.bob = [{ ...h.item(), role: 'recipient', phase: 'saved', received: true, stream: false, sourceAvailable: true }];
        await h.panel.changed(); h.flush();
        expect(h.button('forward').hidden).toBe(true); // inline files forward from their message
        const plain = fixture();
        plain.data.bob = [{ ...plain.item(), stream: true, sourceAvailable: true }];
        await plain.panel.changed(); plain.flush();
        expect(plain.button('forward').hidden).toBe(true);
    });
});

describe('saving in an iOS Home Screen app', () => {
    const nav = share => ({ userAgent: 'iPhone', standalone: true, share, canShare: () => true });
    const lazy = () => ({ size: 3, type: 'application/pdf', lazyStored: true, stream() {}, toBlob: vi.fn(async () => new Blob(['abc'])) });
    it('uses the share sheet and never a download link', async () => {
        const share = vi.fn(async () => {}), doc = { createElement: vi.fn() };
        expect(await saveFileCopy(lazy(), 'a.pdf', { nav: nav(share), doc, key: 'one' })).toMatchObject({ ok: true, shared: true });
        expect(share.mock.calls[0][0].files[0].name).toBe('a.pdf'); expect(doc.createElement).not.toHaveBeenCalled();
    });
    it('keeps the prepared file for a second tap when the first one has expired', async () => {
        const share = vi.fn().mockRejectedValueOnce(Object.assign(Error('tap'), { name: 'NotAllowedError' })).mockResolvedValue(undefined);
        const file = lazy();
        expect(await saveFileCopy(file, 'a.pdf', { nav: nav(share), key: 'two' })).toEqual({ ok: false, needsTap: true });
        expect(await saveFileCopy(file, 'a.pdf', { nav: nav(share), key: 'two' })).toMatchObject({ ok: true });
        expect(file.toBlob).toHaveBeenCalledOnce();
    });
});
