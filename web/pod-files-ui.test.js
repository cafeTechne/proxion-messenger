import { describe, expect, it, vi } from 'vitest';
vi.mock('./sealed-local.js', () => ({ appStorage: { getItem: () => null, setItem: () => {} } }));
vi.mock('./i18n.js', () => ({ t: key => key }));
const { createPodFiles, POD_FILE_KEEP_MS } = await import('./pod-files-ui.js');

const owner = 'https://alice.example/profile/card#me', id = '11111111-1111-4111-8111-111111111111';
function setup(at, first) {
    const rows = JSON.stringify([{ id, chunks: 1, at }]), saved = { value: rows }, calls = [];
    const files = createPodFiles({ showToast: () => {}, now: () => 10 * POD_FILE_KEEP_MS, doc: { getElementById: () => null },
        storage: { getItem: () => saved.value, setItem: (_, value) => { saved.value = value; } } });
    const fetch = async (url, options = {}) => { calls.push(options.method); return new Response(null, { status: options.method === 'HEAD' ? first : 205 }); };
    return { files, fetch, calls, saved };
}

describe('clearing sent pod files', () => {
    it('keeps a file that is still waiting to be saved', async () => {
        const h = setup(10 * POD_FILE_KEEP_MS, 200); await h.files.sweep({ fetch: h.fetch, owner });
        expect(h.calls).toEqual(['HEAD']); expect(JSON.parse(h.saved.value)).toHaveLength(1);
    });
    it('removes the folder once the recipient has saved the file', async () => {
        const h = setup(10 * POD_FILE_KEEP_MS, 404); await h.files.sweep({ fetch: h.fetch, owner });
        expect(h.calls).toEqual(['HEAD', 'DELETE', 'DELETE']); expect(JSON.parse(h.saved.value)).toEqual([]);
    });
    it('removes an unclaimed file after a week', async () => {
        const h = setup(1, 200); await h.files.sweep({ fetch: h.fetch, owner });
        expect(h.calls).toEqual(['DELETE', 'DELETE']); expect(JSON.parse(h.saved.value)).toEqual([]);
    });
});
