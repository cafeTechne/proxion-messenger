import { describe, it, expect, vi } from 'vitest';
import { parseCapacity, readPodCapacity } from './pod-capacity.js';
import { createPodCapacityUi } from './pod-capacity-ui.js';

const root = 'https://pod.example/alice/', source = root + '.storage';
const ns = 'http://www.w3.org/ns/solid/terms#';
const document = (used = 20, limit = 100) => ({ '@id': root, [ns + 'storageUsage']: [{ '@value': used }], [ns + 'storageQuota']: [{ '@value': limit }] });
function fixture() {
    let active = true;
    const fetch = vi.fn(async (url, options) => options.method === 'HEAD'
        ? new Response(null, { headers: { Link: `<${source}>; rel="${ns}storageDescription"` } })
        : new Response(JSON.stringify(document())));
    return { fetch, current: () => active, root, stop: () => { active = false; } };
}
describe('provider capacity reports', () => {
    it.each([[0, 0, 0, 'full'], [0, 100, 100, 'ok'], [90, 100, 10, 'low'], [110, 100, 0, 'full']])('preserves zero and reports %s/%s honestly', (used, limit, remaining, level) => {
        expect(parseCapacity(document(used, limit), root)).toMatchObject({ used, limit, remaining, level });
    });
    it('reads only advertised metadata and binds it to this storage subject', async () => {
        const h = fixture(); expect(await readPodCapacity(h)).toMatchObject({ ok: true, used: 20, limit: 100, remaining: 80, source });
        expect(h.fetch.mock.calls.map(([url]) => url)).toEqual([root, source]);
        expect(h.fetch.mock.calls.every(([, options]) => options.redirect === 'error')).toBe(true);
        expect(parseCapacity({ ...document(), '@id': 'https://pod.example/bob/' }, root)).toMatchObject({ used: null, limit: null });
    });
    it('handles expanded graphs, local aliases and typed decimal byte counts', () => {
        const doc = { '@context': { s: ns, bytes: 's:storageUsage', max: { '@id': ns + 'storageQuota' } },
            '@graph': [{ '@id': root, bytes: { '@value': '42', '@type': 'http://www.w3.org/2001/XMLSchema#integer' }, max: 100 }] };
        expect(parseCapacity(doc, root)).toMatchObject({ used: 42, limit: 100, remaining: 58 });
    });
    it.each([-1, 1.2, true, '', null, '1e3', '9007199254740992'])('rejects invalid byte value %s', value => {
        expect(parseCapacity(document(value), root)).toBe(null);
    });
    it('does not invent missing values or combine conflicting reports', () => {
        expect(parseCapacity({ '@context': { solid: ns }, '@id': root, 'solid:storageUsage': 12 }, root)).toMatchObject({ used: 12, limit: null, remaining: null, level: 'unknown' });
        expect(parseCapacity([document(10), document(11)], root)).toBe(null);
        expect(parseCapacity({ '@context': { solid: 'https://unrelated.example/' }, '@id': root, 'solid:storageQuota': 9 }, root)).toMatchObject({ limit: null });
        expect(parseCapacity({ '@context': 'https://external.example/context', '@id': root, 'solid:storageQuota': 9 }, root)).toMatchObject({ limit: null });
        expect(parseCapacity({ '@context': { '@vocab': ns }, '@id': root, storageQuota: 100 }, root)).toMatchObject({ limit: 100 });
    });
    it.each([null, '<https://elsewhere.example/meta>; rel="' + ns + 'storageDescription"', '<a>; rel="' + ns + 'storageDescription", <b>; rel="' + ns + 'storageDescription"'])('leaves unavailable discovery unknown', async link => {
        const h = fixture(); h.fetch.mockResolvedValueOnce(new Response(null, { headers: link ? { Link: link } : {} }));
        expect(await readPodCapacity(h)).toMatchObject({ ok: false, limit: null, remaining: null });
        expect(h.fetch).toHaveBeenCalledTimes(1);
    });
    it('caps actual streamed metadata and cancels the reader', async () => {
        const h = fixture(), cancel = vi.fn();
        h.fetch.mockResolvedValueOnce(new Response(null, { headers: { Link: `<${source}>; rel="${ns}storageDescription"` } }))
            .mockResolvedValueOnce(new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(70000)); }, cancel })));
        expect((await readPodCapacity(h)).ok).toBe(false); expect(cancel).toHaveBeenCalled();
    });
    it('does not follow discovery or publish data after account changes', async () => {
        const h = fixture(); h.fetch.mockImplementationOnce(async () => { h.stop(); return new Response(null); });
        expect(await readPodCapacity(h)).toMatchObject({ reason: 'context_changed' }); expect(h.fetch).toHaveBeenCalledTimes(1);
    });
    it('treats unsupported representations and forbidden metadata as unknown', async () => {
        for (const response of [new Response('not json'), new Response(null, { status: 403 }), new Response('{}')]) {
            const h = fixture(); h.fetch.mockResolvedValueOnce(new Response(null, { headers: { Link: `<${source}>; rel="${ns}storageDescription"` } })).mockResolvedValueOnce(response);
            expect((await readPodCapacity(h)).remaining).toBe(null);
        }
    });
});
describe('capacity settings ownership', () => {
    it('keeps the latest refresh when an older request finishes later', async () => {
        const h = fixture(), elements = {};
        const doc = { getElementById: id => elements[id] ||= { textContent: '', addEventListener() {} } };
        const ui = createPodCapacityUi({ doc, getContext: () => ({ ...h, actor: 'alice' }) });
        let finish;
        h.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const old = ui.refresh(); await ui.refresh();
        expect(elements['pod-capacity-used'].textContent).toContain('20');
        finish(new Response(null)); await old;
        expect(elements['pod-capacity-used'].textContent).toContain('20');
    });
    it('clears old values and rejects a late response after switching accounts', async () => {
        const h = fixture(), elements = {};
        const doc = { getElementById: id => elements[id] ||= { textContent: '', addEventListener() {} } };
        let actor = 'alice', finish;
        const ui = createPodCapacityUi({ doc, getContext: () => { const captured = actor; return { ...h, actor, current: () => actor === captured }; } });
        await ui.refresh(); expect(elements['pod-capacity-used'].textContent).toContain('20');
        h.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = ui.refresh(), signal = h.fetch.mock.calls.at(-1)[1].signal;
        actor = 'bob'; ui.sync(); finish(new Response(null)); await pending;
        expect(signal.aborted).toBe(true); expect(elements['pod-capacity-used'].textContent).toBe('storage.unknown');
    });
});
