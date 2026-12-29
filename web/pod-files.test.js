import { describe, expect, it } from 'vitest';
import { uploadPodFile, downloadPodFile, removePodFile, podFileManifest, podFileContainer, podFileAcl, POD_FILE_BLOCK, POD_FILE_MAX } from './pod-files.js';
import { parseDmAttachment, DM_ASSET_PREFIX } from './dm-attachments.js';

const alice = 'https://alice.example/profile/card#me', bob = 'https://bob.example/profile/card#me';
function pod({ fail } = {}) {
    const files = new Map(), calls = [];
    const fetch = async (url, { method = 'GET', body } = {}) => {
        calls.push(`${method} ${url}`);
        if (fail?.(method, url)) return new Response(null, { status: 507 });
        if (method === 'PUT') { files.set(url, body ?? ''); return new Response(null, { status: 201 }); }
        if (method === 'DELETE') return new Response(null, { status: files.delete(url) ? 205 : 404 });
        if (!files.has(url)) return new Response(null, { status: 404 });
        return new Response(method === 'HEAD' ? null : files.get(url), { status: 200, headers: { link: `<${url}.acl>; rel="acl"` } });
    };
    return { files, calls, fetch };
}
const bytes = size => { const out = new Uint8Array(size); for (let i = 0; i < size; i += 4096) out[i] = i / 4096 % 251; out[0] = 1; return out; };
async function send(server, size = POD_FILE_BLOCK + 5) {
    const data = bytes(size);
    const result = await uploadPodFile({ fetch: server.fetch, owner: alice, reader: bob, blob: new Blob([data]), name: 'a.pdf', mime: 'application/pdf' });
    return { data, result };
}
async function receive(server, manifest) {
    const out = new Uint8Array(manifest.size);
    const result = await downloadPodFile({ fetch: server.fetch, sender: alice, manifest, write: async (offset, part) => out.set(part, offset) });
    return { out, result };
}

describe('files through the pod', () => {
    it('round trips in blocks, stores no plaintext and grants only the recipient', async () => {
        const server = pod(), { data, result } = await send(server);
        expect(result.ok).toBe(true); expect(result.manifest.chunks).toBe(2);
        const container = podFileContainer(alice, result.manifest.id);
        expect(server.files.get(container + 'b-1').length).toBe(5 + 16);
        expect(server.files.get(container + '.acl')).toContain(bob);
        expect(server.files.get(container + '.acl')).not.toContain('agentClass');
        const { out, result: got } = await receive(server, result.manifest);
        expect(got.ok).toBe(true); expect(Buffer.from(out).equals(Buffer.from(data))).toBe(true);
        expect(parseDmAttachment(DM_ASSET_PREFIX + JSON.stringify(result.manifest))).toEqual(result.manifest);
    });
    it('rejects a changed, swapped or missing block', async () => {
        const server = pod(), { result } = await send(server), container = podFileContainer(alice, result.manifest.id);
        const first = server.files.get(container + 'b-0');
        first[7] ^= 1; expect((await receive(server, result.manifest)).result).toEqual({ ok: false, reason: 'integrity' }); first[7] ^= 1;
        server.files.set(container + 'b-1', first); expect((await receive(server, result.manifest)).result.reason).toBe('integrity');
        server.files.delete(container + 'b-0'); expect((await receive(server, result.manifest)).result.reason).toBe('gone');
    });
    it('leaves nothing behind when the pod is full', async () => {
        const server = pod({ fail: (method, url) => method === 'PUT' && url.endsWith('b-1') }), { result } = await send(server);
        expect(result).toEqual({ ok: false, reason: 'pod_full' });
        expect([...server.files.keys()].filter(url => /\/b-\d$/.test(url))).toEqual([]);
    });
    it('deletes every block and then the folder', async () => {
        const server = pod(), { result } = await send(server), { id, chunks } = result.manifest;
        expect(await removePodFile({ fetch: server.fetch, webId: alice, id, chunks })).toBe(true);
        expect(server.calls.at(-1)).toBe('DELETE ' + podFileContainer(alice, id));
        expect([...server.files.keys()].filter(url => /\/b-\d$/.test(url))).toEqual([]);
    });
    it('refuses oversize, unknown fields and URL-bearing manifests', async () => {
        const server = pod(), { result } = await send(server, 10);
        expect(podFileManifest({ ...result.manifest, url: 'https://evil.example/' })).toBeNull();
        expect(podFileManifest({ ...result.manifest, size: POD_FILE_MAX + 1 })).toBeNull();
        expect(podFileManifest({ ...result.manifest, id: '../../x' })).toBeNull();
        expect(await uploadPodFile({ fetch: server.fetch, owner: alice, reader: bob, blob: { size: POD_FILE_MAX + 1 }, name: 'a.pdf', mime: 'application/pdf' }))
            .toEqual({ ok: false, reason: 'limit' });
        expect(podFileAcl('https://alice.example/proxion/files/x/', alice, bob, 'acp')).toContain('memberAccessControl');
    });
});
