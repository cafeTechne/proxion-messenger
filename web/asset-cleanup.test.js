import { describe, it, expect, vi } from 'vitest';
import { createAssetCleanup, storedAssetUrl } from './asset-cleanup.js';
const root = 'https://pod.example/alice/', url = root + 'proxion/rooms/room/asset-a-0.json';
const row = { url, name: 'asset-a-0.json', etag: '"v1"', size: 2 };
function fixture() {
    let active = true;
    const fetch = vi.fn(async (_url, options) => new Response(options.method === 'HEAD' || options.method === 'DELETE' ? null : '{}', { headers: { ETag: row.etag } }));
    return { fetch, cleanup: createAssetCleanup({ root, fetch, current: () => active }), stop: () => { active = false; } };
}
describe('explicit versioned own-pod file cleanup', () => {
    it('rechecks the selected version and deletes only with its strong precondition', async () => {
        const h = fixture(); expect(await h.cleanup.remove('room', row)).toEqual({ ok: true });
        expect(h.fetch.mock.calls.map(([, options]) => options.method)).toEqual(['HEAD', 'DELETE']);
        expect(h.fetch.mock.calls[1][1]).toMatchObject({ headers: { 'If-Match': '"v1"' }, redirect: 'error' });
    });
    it.each(['index.ttl', 'members.jsonld', '.acl', '.acr', 'files/', '../asset-a-0.json', 'files/m/secret.acl', 'files/m/..', 'files/m/a%2fb', 'files/m/a?x=1', 'asset-a-0.json#other'])('refuses protected or malformed resource %s', async path => {
        const h = fixture(), bad = root + 'proxion/rooms/room/' + path;
        expect(storedAssetUrl(root, 'room', bad)).toBe(false);
        expect((await h.cleanup.remove('room', { ...row, url: bad })).ok).toBe(false); expect(h.fetch).not.toHaveBeenCalled();
    });
    it.each([null, '*', 'W/"weak"', '"v1"\r\nX: y'])('refuses unversioned or malformed version %s', async etag => {
        const h = fixture(); expect((await h.cleanup.remove('room', { ...row, etag })).ok).toBe(false); expect(h.fetch).not.toHaveBeenCalled();
    });
    it('does not delete another owner\'s file, a changed file, or a changed account', async () => {
        const h = fixture(); expect((await h.cleanup.remove('room', { ...row, url: url.replace('/alice/', '/bob/') })).ok).toBe(false);
        h.fetch.mockResolvedValueOnce(new Response(null, { headers: { ETag: '"v2"' } }));
        expect(await h.cleanup.remove('room', row)).toMatchObject({ reason: 'changed' }); expect(h.fetch).toHaveBeenCalledTimes(1);
        h.fetch.mockImplementationOnce(async () => { h.stop(); return new Response(null, { headers: { ETag: row.etag } }); });
        expect(await h.cleanup.remove('room', row)).toMatchObject({ reason: 'context_changed' }); expect(h.fetch).toHaveBeenCalledTimes(2);
    });
    it('keeps a conditional-delete conflict distinct from success', async () => {
        const h = fixture(); h.fetch.mockResolvedValueOnce(new Response(null, { headers: { ETag: row.etag } })).mockResolvedValueOnce(new Response(null, { status: 412 }));
        expect(await h.cleanup.remove('room', row)).toMatchObject({ ok: false, reason: 'changed' });
    });
    it('downloads exact bytes only for the selected version', async () => {
        const h = fixture(); const result = await h.cleanup.download('room', row);
        expect(result.ok).toBe(true); expect(new TextDecoder().decode(result.bytes)).toBe('{}');
        expect(h.fetch.mock.calls[0][1].headers['If-Match']).toBe(row.etag);
        h.fetch.mockResolvedValueOnce(new Response('new', { headers: { ETag: '"v2"' } }));
        expect((await h.cleanup.download('room', row)).ok).toBe(false);
    });
    it('does not silently treat a text-only bridge response as original binary bytes', async () => {
        const h = fixture(); h.fetch.mockResolvedValueOnce({ ok: true, status: 200, headers: new Headers({ ETag: row.etag }), text: async () => 'lossy' });
        expect(await h.cleanup.download('room', row)).toMatchObject({ reason: 'unsupported' });
    });
});
