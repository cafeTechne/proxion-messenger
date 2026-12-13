import { describe, it, expect, vi } from 'vitest';
import { createRoutedDirectFiles } from './routed-direct-files.js';

function fake(name, ids) {
    return { name, has: id => ids.includes(id), list: vi.fn(peer => [name + ':' + peer]), action: vi.fn(async id => ({ ok: true, by: name, id })),
        readSource: vi.fn(async () => ({ by: name })), ready: () => name === 'web', available: () => true, newOffersPaused: () => name === 'web',
        journalRevision: () => 2, forgetFinished: vi.fn(async () => ({ ok: true, forgotten: name === 'web' ? 1 : 2 })), setRoute: vi.fn(),
        send: vi.fn(async () => ({ ok: true, by: name })), start: vi.fn(async () => true), stop: vi.fn() };
}

describe('routed direct-file service', () => {
    it('routes by contact and by transfer, and aggregates the rest', async () => {
        const web = fake('web', ['a']), native = fake('native', ['b']);
        let nativeService = native;
        const routed = createRoutedDirectFiles({ pick: peer => peer.startsWith('did:key:') ? nativeService : web, services: () => [web, nativeService] });
        expect(routed.list('did:key:z1')).toEqual(['native:did:key:z1']);
        expect(routed.list('https://x/profile/card#me')).toEqual(['web:https://x/profile/card#me']);
        expect(await routed.send('did:key:z1', new Blob())).toMatchObject({ by: 'native' });
        expect(await routed.action('b', 'accept')).toMatchObject({ by: 'native', id: 'b' });
        expect(await routed.action('a', 'accept')).toMatchObject({ by: 'web' });
        expect(await routed.action('zzz', 'accept')).toEqual({ ok: false, reason: 'unavailable' });
        expect(await routed.readSource('zzz')).toBeNull();
        expect(routed.ready()).toBe(true); expect(routed.newOffersPaused()).toBe(false); expect(routed.journalRevision()).toBe(4);
        expect(await routed.forgetFinished({ maxAgeMs: 0 })).toEqual({ ok: true, forgotten: 3 });
        routed.setRoute({ allowRelay: true }); expect(native.setRoute).toHaveBeenCalledWith({ allowRelay: true });
        await routed.start(); expect(web.start).toHaveBeenCalled(); expect(native.start).toHaveBeenCalled();
        routed.stop(); expect(web.stop).not.toHaveBeenCalled();
        nativeService = null;
        expect(routed.list('did:key:z1')).toEqual([]);
        expect(await routed.send('did:key:z1', new Blob())).toEqual({ ok: false, reason: 'unsupported_peer' });
    });
});
