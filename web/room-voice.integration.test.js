import { describe, expect, it } from 'vitest';
import { createRoomVoiceIo } from './room-voice-io.js';
import { createPodIo } from './podio.js';
import { createPodRoomIo } from './podroomio.js';
import { buildRoomDescriptor } from './roomdesc.js';
import { ed25519PubToDid } from './callsec.js';
import { startCss, provisionAccount, makeAuthSession } from './scripts/css-harness.mjs';

describe.skipIf(process.env.PROXION_LIVE_POD !== '1')('real Solid room voice resources', () => {
    it.each(['wac', 'acp'])('keeps membership authoritative and revokes voice access under %s', async accessControl => {
        const server = await startCss({ accessControl });
        try {
            const users = [];
            for (const name of ['owner', 'member', 'outsider']) {
                const account = await provisionAccount(server.url, { email: `voice-${name}-${Date.now()}@test.example`, password: 'fixture-password-123', label: name });
                const auth = await makeAuthSession(account);
                const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
                const signerDid = ed25519PubToDid(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
                const pod = createPodIo({ fetch: (...args) => auth.fetch(...args), isLoggedIn: () => true,
                    webId: () => account.webId, storageRoot: () => account.storageRoot });
                expect(await pod.podPublishSigner(signerDid, null, { requirePublic: true })).toBe(true);
                const io = createRoomVoiceIo({ fetch: (...args) => auth.fetch(...args),
                    getSession: () => ({ id: name, webId: account.webId, root: account.storageRoot, ready: true }),
                    getSigner: () => ({ privKey: keys.privateKey, signerDid }), fetchPeerSigner: pod.podFetchPeerSigner });
                users.push({ account, auth, io });
            }
            const [owner, member, outsider] = users;
            const room = { roomId: 'gaming', owner: owner.account.webId, container: owner.account.storageRoot + 'proxion/rooms/gaming/' };
            const roomIo = createPodRoomIo({ fetch: (...args) => owner.auth.fetch(...args), isLoggedIn: () => true,
                webId: () => owner.account.webId, storageRoot: () => owner.account.storageRoot });
            const desc = buildRoomDescriptor({ roomId: room.roomId, owner: room.owner, members: [room.owner, member.account.webId] });
            expect(await roomIo.podWriteRoomDescriptor(desc)).toBe(true);
            expect(await owner.io.provision(desc)).toBe(true);
            const roster = await member.io.readRoster(room);
            expect(roster.ok).toBe(true); expect(roster.roster.members).toContain(member.account.webId);
            expect((await outsider.io.readRoster(room)).ok).toBe(false);
            const now = Date.now(), presence = { v: 1, kind: 'presence', roomId: room.roomId, owner: room.owner,
                webid: member.account.webId, session: 'join-1', started: now, updated: now, active: true };
            expect(await member.io.writePresence(room, presence)).toBe(true);
            expect((await owner.io.readPeers(room, roster.roster)).peers.map(p => p.webid)).toEqual([member.account.webId]);
            expect(await outsider.io.writePresence(room, { ...presence, webid: outsider.account.webId })).toBe(false);
            const rewrite = await member.auth.fetch(owner.account.storageRoot + 'rooms/gaming/voice.json', {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...roster.roster, members: [member.account.webId] }) });
            expect(rewrite.status).toBe(403);
            expect(await owner.io.provision({ ...desc, members: desc.members.filter(m => m.webid === room.owner) })).toBe(true);
            expect((await member.io.readRoster(room)).status).toBe(403);
            expect(await member.io.writePresence(room, presence)).toBe(false);
            const closed = { ...desc, closed: true };
            expect(await owner.io.provision(closed)).toBe(true);
            expect((await owner.io.readRoster(room)).roster.closed).toBe(true);
        } finally { server.stop(); }
    }, 90000);
});
