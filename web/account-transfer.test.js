import { it, expect, vi } from 'vitest';
import { createAccountTransfer } from './account-transfer.js';

function harness(overrides = {}) {
    let scope = 'alice'; const sent = [];
    const socket = { readyState: 1, send: value => sent.push(JSON.parse(value)) };
    const deps = { getScope: () => scope, getSocket: () => socket, getUrl: path => 'https://gateway.test' + path,
        fetch: vi.fn(async () => ({ ok: true, status: 200, blob: async () => 'blob', json: async () => ({ status: 'ok', counts: { messages: 2 } }) })),
        saveBlob: vi.fn(), onFailure: vi.fn(), onImported: vi.fn(), onPending: vi.fn(), ...overrides };
    const transfer = createAccountTransfer(deps);
    return { transfer, sent, ...deps, change: () => { scope = 'bob'; },
        ticket: (extra = {}) => transfer.handleTicket({ type: 'export_ticket', ...sent.at(-1), ticket: 'secret', ...extra }) };
}
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
it.each(['export', 'import'])('completes a correlated %s with a one-time ticket', async purpose => {
    const h = harness(); const done = purpose === 'export' ? h.transfer.exportData() : h.transfer.importData({ text: async () => '{"messages":[]}' });
    expect(h.ticket()).toBe(true); expect(await done).toBe(true);
    expect(h.fetch.mock.calls[0][0]).toBe(`https://gateway.test/${purpose}?ticket=secret`);
    expect(purpose === 'export' ? h.saveBlob : h.onImported).toHaveBeenCalledOnce();
    expect(h.onPending.mock.calls).toEqual([[true], [false]]);
});
it('ignores a late old ticket after reset and retry', async () => {
    const h = harness(); const old = h.transfer.exportData(), id = h.sent[0].request_id;
    h.transfer.reset(); const next = h.transfer.exportData();
    expect(h.ticket({ request_id: id })).toBe(false); expect(h.fetch).not.toHaveBeenCalled();
    h.ticket(); expect(await old).toBe(false); expect(await next).toBe(true);
});
it('does not POST a file read after account replacement', async () => {
    let resolve; const h = harness();
    const done = h.transfer.importData({ text: () => new Promise(r => { resolve = r; }) });
    h.ticket(); await flush(); h.change(); resolve('{}');
    expect(await done).toBe(false); expect(h.fetch).not.toHaveBeenCalled(); expect(h.onImported).not.toHaveBeenCalled();
});
it.each(['fetch', 'blob'])('does not download a stale %s result', async stage => {
    let resolve; const h = harness({ fetch: vi.fn(() => stage === 'fetch' ? new Promise(r => { resolve = r; })
        : Promise.resolve({ ok: true, blob: () => new Promise(r => { resolve = r; }) })) });
    const done = h.transfer.exportData(); h.ticket(); await flush(); h.change();
    resolve(stage === 'fetch' ? { ok: true, blob: async () => 'blob' } : 'blob');
    expect(await done).toBe(false); expect(h.saveBlob).not.toHaveBeenCalled(); expect(h.onFailure).not.toHaveBeenCalled();
});
it('times out without a ticketless fallback and releases busy controls', async () => {
    vi.useFakeTimers();
    try {
        const h = harness(); const done = h.transfer.exportData(); await vi.advanceTimersByTimeAsync(5000);
        expect(await done).toBe(false); expect(h.fetch).not.toHaveBeenCalled(); expect(h.onFailure).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0); expect(h.onPending).toHaveBeenLastCalledWith(false);
    } finally { vi.useRealTimers(); }
});
it('reset releases its ticket wait immediately', async () => {
    const h = harness(); const done = h.transfer.exportData(); h.transfer.reset();
    expect(await done).toBe(false); expect(h.onFailure).not.toHaveBeenCalled();
});
it('refuses an offline import and duplicate pending operations', async () => {
    const h = harness(); const done = h.transfer.exportData();
    expect(await h.transfer.importData({ text: vi.fn() })).toBe(false);
    h.transfer.reset(); await done;
    const offline = harness({ getSocket: () => null });
    expect(await offline.transfer.importData({ text: vi.fn() })).toBe(false); expect(offline.fetch).not.toHaveBeenCalled();
});
it('does not announce an import whose response JSON arrives after account replacement', async () => {
    let resolve;
    const h = harness({ fetch: vi.fn(async () => ({ ok: true, status: 200, json: () => new Promise(r => { resolve = r; }) })) });
    const done = h.transfer.importData({ text: async () => '{}' }); h.ticket(); await flush();
    h.change(); resolve({ status: 'ok', counts: { messages: 8 } });
    expect(await done).toBe(false); expect(h.onImported).not.toHaveBeenCalled(); expect(h.onFailure).not.toHaveBeenCalled();
});
it('a stale operation finishing cannot release the replacement operation busy state', async () => {
    let resolve; const h = harness({ fetch: vi.fn(() => new Promise(r => { resolve = r; })) });
    const old = h.transfer.exportData(); h.ticket(); await flush();
    h.transfer.reset(); const next = h.transfer.exportData();
    resolve({ ok: true, blob: async () => 'old' }); expect(await old).toBe(false);
    expect(h.onPending).toHaveBeenLastCalledWith(true);
    h.transfer.reset(); expect(await next).toBe(false);
});
it.each(['throw', 'false'])('settles ticket send failure: %s', async failure => {
    const h = harness({ getSocket: () => ({ readyState: 1, send: () => {
        if (failure === 'throw') throw Error('closed'); return false;
    } }) });
    // Keep socket identity stable for the current-operation guard.
    const socket = h.getSocket(); const stable = harness({ getSocket: () => socket });
    expect(await stable.transfer.exportData()).toBe(false);
    expect(stable.onFailure).toHaveBeenCalledOnce(); expect(stable.onPending).toHaveBeenLastCalledWith(false);
});

it.each(['getUrl', 'getHeaders'])('contains %s setup failure and permits retry', async key => {
    let fail = true;
    const h = harness({ [key]: () => { if (fail) throw Error('storage denied'); return key === 'getUrl' ? 'https://gateway.test/export' : {}; } });
    await expect(h.transfer.exportData()).resolves.toBe(false);
    expect(h.sent).toEqual([]); expect(h.onFailure).toHaveBeenCalledOnce();
    fail = false; const retry = h.transfer.exportData(); h.ticket();
    expect(await retry).toBe(true); expect(h.onPending).toHaveBeenLastCalledWith(false);
});
