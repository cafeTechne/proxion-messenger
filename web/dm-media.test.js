import { describe, it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { dropLegacyDmMediaDrafts, forwardDmMedia, LEGACY_DM_MEDIA_DB } from './dm-media.js';
import { createDmAttachments, prepareDmAttachment } from './dm-attachments.js';

describe('dropLegacyDmMediaDrafts', () => {
    it('deletes the legacy proxion-dm-media-v1 database without prompting', async () => {
        const db = new IDBFactory();
        const legacy = await new Promise(resolve => {
            const req = db.open(LEGACY_DM_MEDIA_DB, 2);
            req.onupgradeneeded = () => req.result.createObjectStore('drafts', { keyPath: 'key' });
            req.onsuccess = () => resolve(req.result);
        });
        await new Promise(resolve => {
            const tx = legacy.transaction('drafts', 'readwrite');
            tx.objectStore('drafts').put({ key: 'old', actor: 'alice', blob: new Blob(['old']) });
            tx.oncomplete = resolve;
        });
        legacy.close();
        expect(await dropLegacyDmMediaDrafts(db)).toBe(true);
        const names = (await db.databases()).map(entry => entry.name);
        expect(names).not.toContain(LEGACY_DM_MEDIA_DB);
    });

    it('returns false cleanly when indexedDB is unavailable', async () => {
        expect(await dropLegacyDmMediaDrafts(null)).toBe(false);
    });
});

describe('private media forwarding', () => {
    async function sourceFixture(bytes = new Blob(['private source']), metadata = { name: 'secret.txt', mime: 'text/plain', spoiler: true }) {
        const resources = new Map();
        const actor = 'https://pod.example/alice/profile/card#me';
        const peerWebId = 'https://pod.example/bob/profile/card#me';
        const fetch = async (url, options = {}) => {
            if (options.method === 'HEAD') return new Response('', { status: 200, headers: { Link: '<.acl>; rel="acl"' } });
            if (options.method === 'PUT') { resources.set(url, options.body); return new Response('', { status: 201 }); }
            const body = resources.get(url);
            return body ? new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }) : new Response('', { status: 404 });
        };
        const prepared = await prepareDmAttachment(bytes, metadata);
        const uploaded = await createDmAttachments({ fetch, getSelfWebId: () => actor }).upload(actor, prepared);
        const message = { content: uploaded.content, from_webid: actor, thread_id: peerWebId, sender_verified: true };
        const source = { actor, peerWebId, threadId: peerWebId, selfId: actor, readFetch: fetch };
        return { resources, message, source };
    }

    it('downloads and verifies legacy pod media and hands a fresh blob to the direct sender', async () => {
        const { message, source } = await sourceFixture();
        const send = vi.fn(async () => ({ ok: true }));
        expect(await forwardDmMedia({ message, source, current: () => true, send })).toBe(true);
        expect(send).toHaveBeenCalledTimes(1);
        const [blob, metadata] = send.mock.calls[0];
        expect(await blob.text()).toBe('private source');
        expect(blob.type).toBe('text/plain');
        expect(metadata).toEqual({ name: 'secret.txt', mime: 'text/plain', kind: 'file', spoiler: true });
    });

    it('preserves voice type and duration when forwarding', async () => {
        const { message, source } = await sourceFixture(
            new Blob(['voice bytes']),
            { name: 'voice.webm', mime: 'audio/webm', kind: 'voice', durationMs: 1500 },
        );
        const send = vi.fn(async () => ({ ok: true }));
        expect(await forwardDmMedia({ message, source, current: () => true, send })).toBe(true);
        expect(send.mock.calls[0][1]).toEqual({ name: 'voice.webm', mime: 'audio/webm', kind: 'voice', spoiler: false, durationMs: 1500 });
    });

    it('refuses unverified, deleted, changed-thread or unavailable sources before dispatch', async () => {
        const { resources, message, source } = await sourceFixture(), send = vi.fn();
        for (const candidate of [null, { ...message, deleted: true }, { ...message, thread_id: 'other' },
            { ...message, from_webid: 'https://pod.example/mallory/profile/card#me', sender_verified: false }]) {
            expect(await forwardDmMedia({ message: candidate, source, current: () => true, send })).toBe(false);
        }
        resources.clear();
        expect(await forwardDmMedia({ message, source, current: () => true, send })).toBe(false);
        expect(send).not.toHaveBeenCalled();
    });

    it('discards downloaded bytes when navigation or account context changes', async () => {
        const { message, source } = await sourceFixture(), original = source.readFetch, send = vi.fn(); let active = true;
        source.readFetch = async (...args) => { const result = await original(...args); active = false; return result; };
        expect(await forwardDmMedia({ message, source, current: () => active, send })).toBe(false);
        expect(send).not.toHaveBeenCalled();
    });
});
