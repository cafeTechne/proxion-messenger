import { describe, it, expect, vi } from 'vitest';
import { createAssetInventoryUi } from './asset-inventory-ui.js';
const root = 'https://pod.example/alice/', base = root + 'proxion/rooms/';
const listing = (url, children) => JSON.stringify({ '@id': url, '@type': 'http://www.w3.org/ns/ldp#BasicContainer',
    'http://www.w3.org/ns/ldp#contains': children.map(child => ({ '@id': child })) });
function fixture(options = {}) {
    let actor = 'alice', open = true;
    const elements = {};
    const doc = { getElementById: id => elements[id] ||= { hidden: false, disabled: false, innerHTML: '', textContent: '', value: '',
        replaceChildren() { this.innerHTML = ''; this.textContent = ''; }, addEventListener(type, fn) { this[type] = fn; } } };
    const fetch = vi.fn(async (url, options) => {
        if (options.method === 'HEAD') return new Response(null, { headers: { 'content-length': '12', ETag: '"v1"' } });
        if (url === base) return new Response(listing(base, ['room/']));
        if (url === base + 'room/') return new Response(listing(url, ['asset-a-0.json', 'files/']));
        return new Response(listing(url, []));
    });
    const ui = createAssetInventoryUi({ doc, ...options, getRoomName: () => '<img src=x>', getReferences: options.getReferences || (() => [base + 'room/asset-a-0.json']),
        getContext: () => {
            const captured = actor;
            return open ? { actor, root, fetch, current: () => open && actor === captured } : null;
        } });
    return { ui, fetch, elements, el: id => doc.getElementById('asset-inventory-' + id), switchAccount: () => { actor = 'bob'; }, close: () => { open = false; ui.reset(); } };
}
describe('stored room file review controls', () => {
    it('renders escaped names and honest references without mutating on review', async () => {
        const h = fixture(); await h.ui.refresh();
        expect(h.el('rooms').innerHTML).toContain('&lt;img src=x&gt;');
        expect(h.el('results').innerHTML).toContain('asset-a-0.json');
        expect(h.el('results').innerHTML).toContain('inventory.referenced');
        expect(h.el('results').innerHTML).toContain('data-asset-inventory-path="files/"');
        expect(h.el('results').innerHTML).toContain('data-asset-remove');
        expect(h.fetch.mock.calls.every(([, options]) => !options.method || options.method === 'HEAD')).toBe(true);
    });
    it('requires consent even for a file without a verified reference', async () => {
        const confirmRemove = vi.fn(async () => false), h = fixture({ confirmRemove, getReferences: () => [] });
        await h.ui.refresh(); await h.ui.act(0, true);
        expect(confirmRemove).toHaveBeenCalledTimes(1);
        expect(h.fetch.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(false);
    });
    it('binds accepted consent to the same account and listing', async () => {
        let finish;
        const h = fixture({ confirmRemove: () => new Promise(resolve => { finish = resolve; }) });
        await h.ui.refresh(); const pending = h.ui.act(0, true);
        h.switchAccount(); h.ui.sync(); finish(true); await pending;
        expect(h.fetch.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(false);
        expect(h.el('results').innerHTML).toBe('');
    });
    it('refreshes only after a conditional deletion succeeds and never on duplicate clicks', async () => {
        const onRemoved = vi.fn(), h = fixture({ confirmRemove: async () => true, onRemoved });
        await h.ui.refresh(); const pending = h.ui.act(0, true); await h.ui.act(0, true); await pending;
        const calls = h.fetch.mock.calls.filter(([, options]) => options.method === 'DELETE');
        expect(calls).toHaveLength(1); expect(calls[0][1].headers['If-Match']).toBe('"v1"'); expect(onRemoved).toHaveBeenCalledTimes(1);
        expect(h.el('status').textContent).toBe('storage.removed');
    });
    it('keeps a failed removal visible for review', async () => {
        const h = fixture({ confirmRemove: async () => true }); await h.ui.refresh();
        const previous = h.fetch.getMockImplementation();
        h.fetch.mockImplementation((url, options) => options.method === 'DELETE' ? new Response(null, { status: 412 }) : previous(url, options));
        await h.ui.act(0, true); expect(h.el('status').textContent).toBe('storage.changed');
        expect(h.el('results').innerHTML).toContain('asset-a-0.json');
    });
    it('does not paint removal success into another account during the refresh', async () => {
        const h = fixture({ confirmRemove: async () => true }); await h.ui.refresh();
        const previous = h.fetch.getMockImplementation(); let deleted = false;
        h.fetch.mockImplementation(async (url, options) => {
            if (options.method === 'DELETE') { deleted = true; return new Response(null, { status: 204 }); }
            if (deleted && !options.method) { h.switchAccount(); h.ui.sync(); }
            return previous(url, options);
        });
        await h.ui.act(0, true);
        expect(deleted).toBe(true); expect(h.el('status').textContent).toBe(''); expect(h.el('results').innerHTML).toBe('');
    });
    it('opens legacy folders and returns to the selected room', async () => {
        const h = fixture(); await h.ui.refresh();
        h.el('results').click({ target: { closest: () => ({ dataset: { assetInventoryPath: 'files/' } }) } });
        await vi.waitFor(() => expect(h.el('path').textContent).toBe('room/files/'));
        expect(h.el('up').disabled).toBe(false);
        h.el('up').click();
        await vi.waitFor(() => expect(h.el('path').textContent).toBe('room/'));
    });
    it('ignores late results after account changes and aborts requests on close', async () => {
        const h = fixture(); let finish;
        h.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = h.ui.refresh();
        const signal = h.fetch.mock.calls[0][1].signal;
        h.switchAccount(); h.ui.sync();
        expect(signal.aborted).toBe(true);
        finish(new Response(listing(base, ['old-room/']))); await pending;
        expect(h.el('results').innerHTML).toBe(''); expect(h.el('rooms').innerHTML).toBe('');
        await h.ui.refresh(); h.close();
        expect(h.el('results').innerHTML).toBe('');
    });
    it('shows a failure rather than an empty-success state when listing is denied', async () => {
        const h = fixture(); h.fetch.mockResolvedValue(new Response(null, { status: 403 }));
        await h.ui.refresh();
        expect(h.el('status').textContent).toBe('inventory.failed');
        expect(h.el('browser').hidden).toBe(true);
    });
});
