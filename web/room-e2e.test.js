import { describe, it, expect } from 'vitest';
import { kem1024KeyPair } from './pq-kem.js';
import { loadKem } from './pq-wasm.js';
import { createRoomEpochKey, wrapRoomKey, unwrapRoomKey, encryptRoomMessage, decryptRoomMessage, parseRoomE2eContent,
    roomE2eSettings, epochsForNewMember, ROOM_E2E_PREFIX } from './room-e2e.js';

const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('room encryption settings', () => {
    it('is on by default with history from the join, and validates choices', () => {
        expect(roomE2eSettings()).toEqual({ e2e: true, history: 'from_join' });
        expect(roomE2eSettings({ e2e: false, history: 'shared' })).toEqual({ e2e: false, history: 'shared' });
        expect(() => roomE2eSettings({ history: 'forever' })).toThrow();
        expect(() => roomE2eSettings({ e2e: 'yes' })).toThrow();
        expect(epochsForNewMember(3, 'from_join')).toEqual([3]);
        expect(epochsForNewMember(2, 'shared')).toEqual([0, 1, 2]);
    });
});

describe('epoch key wraps', () => {
    it('opens only for the addressed device, room and epoch', async () => {
        const bob = kem1024KeyPair(), carol = kem1024KeyPair(), key = createRoomEpochKey();
        const wrap = await wrapRoomKey({ roomId: 'room-1', epoch: 2, key, device: 'did:key:bob', xwingPub: b64u(bob.publicKey) });
        expect(JSON.stringify(wrap)).not.toContain(b64u(key));
        const open = options => unwrapRoomKey(wrap, { roomId: 'room-1', epoch: 2, device: 'did:key:bob', xwingSecret: bob.secretKey, ...options });
        expect(await open()).toEqual(key);
        expect(await open({ xwingSecret: carol.secretKey })).toBeNull();
        expect(await open({ roomId: 'room-2' })).toBeNull();
        expect(await open({ epoch: 3 })).toBeNull();
        expect(await open({ device: 'did:key:carol' })).toBeNull();
        expect(await unwrapRoomKey({ ...wrap, key: wrap.key.slice(0, -2) + 'AA' }, { roomId: 'room-1', epoch: 2, device: 'did:key:bob', xwingSecret: bob.secretKey })).toBeNull();
        await expect(wrapRoomKey({ roomId: 'room-1', epoch: 2, key: key.slice(1), device: 'd', xwingPub: bob.publicKey })).rejects.toThrow();
    });

    it('opens with a loaded device key, the way e2e.js holds it', async () => {
        const bob = kem1024KeyPair(), key = createRoomEpochKey();
        const wrap = await wrapRoomKey({ roomId: 'room-1', epoch: 2, key, device: 'did:key:bob', xwingPub: bob.publicKey });
        const loaded = await loadKem(bob.secretKey);
        const binding = { roomId: 'room-1', epoch: 2, device: 'did:key:bob' };
        expect(await unwrapRoomKey(wrap, { ...binding, decapsulate: ct => loaded.decapsulate(ct) })).toEqual(key);
        loaded.release();
        expect(await unwrapRoomKey(wrap, { ...binding, decapsulate: ct => loaded.decapsulate(ct) })).toBeNull();
    });
});

describe('room messages', () => {
    it('round trips and binds room, epoch, message and sender', async () => {
        const key = createRoomEpochKey(), keys = { 4: key };
        const body = { text: 'meet at 6', reply_to_id: null };
        const content = await encryptRoomMessage({ roomId: 'room-1', epoch: 4, key, messageId: 'm1', sender: 'https://a.example/profile/card#me', body });
        expect(content.startsWith(ROOM_E2E_PREFIX)).toBe(true); expect(content).not.toContain('meet');
        const read = options => decryptRoomMessage(content, { roomId: 'room-1', messageId: 'm1', sender: 'https://a.example/profile/card#me', keyFor: async epoch => keys[epoch], ...options });
        expect(await read()).toEqual(body);
        expect(await read({ messageId: 'm2' })).toBeNull();
        expect(await read({ sender: 'https://evil.example/profile/card#me' })).toBeNull();
        expect(await read({ roomId: 'room-2' })).toBeNull();
        expect(await read({ keyFor: async () => createRoomEpochKey() })).toBeNull();
        expect(await read({ keyFor: async () => null })).toBeNull();
        const parsed = parseRoomE2eContent(content);
        const tampered = ROOM_E2E_PREFIX + JSON.stringify({ ...parsed, epoch: 5 });
        expect(await decryptRoomMessage(tampered, { roomId: 'room-1', messageId: 'm1', sender: 'https://a.example/profile/card#me', keyFor: async () => key })).toBeNull();
        expect(parseRoomE2eContent('plain text')).toBeNull();
        expect(parseRoomE2eContent(ROOM_E2E_PREFIX + JSON.stringify({ ...parsed, extra: 1 }))).toBeNull();
    });
    it('handles a message at the size limit and refuses a larger one', async () => {
        const key = createRoomEpochKey(), base = { roomId: 'r', epoch: 0, key, messageId: 'm', sender: 's' };
        const body = { text: 'x'.repeat(256 * 1024 - 20) };
        const content = await encryptRoomMessage({ ...base, body });
        expect(await decryptRoomMessage(content, { roomId: 'r', messageId: 'm', sender: 's', keyFor: async () => key })).toEqual(body);
        await expect(encryptRoomMessage({ ...base, body: { text: 'x'.repeat(256 * 1024) } })).rejects.toThrow('too large');
    });
});
