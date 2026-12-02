import { ed25519PubToDid } from '../callsec.js';
import { directFileConversation } from '../direct-file-protocol.js';
export const now = Date.now();
export const uuid = value => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
export const alice = { webId: 'https://pod.example/alice/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(1)) };
export const bob = { webId: 'https://pod.example/bob/profile/card#me', deviceId: ed25519PubToDid(new Uint8Array(32).fill(2)) };
export const sdp = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ' + Array(32).fill('AA').join(':') + '\r\na=sctp-port:5000\r\n';
export async function offer(over = {}) {
    const bytes = new TextEncoder().encode('direct bytes stay local');
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return { v: 1, kind: 'offer', eventId: uuid(1), transferId: uuid(2), conversationId: await directFileConversation(alice, bob),
        from: { ...alice }, to: { ...bob }, createdAt: now, expiresAt: now + 3600000,
        file: { name: 'note.txt', mime: 'text/plain', size: bytes.length, digest, kind: 'file', spoiler: false }, ...over };
}
export function control(base, kind, data = {}) {
    const { file, ...common } = base;
    const inbound = ['accept', 'decline', 'receipt'].includes(kind);
    return { ...common, kind, eventId: uuid(3), offerEventId: base.eventId,
        from: inbound ? bob : alice, to: inbound ? alice : bob,
        expiresAt: now + (kind === 'signal' ? 120000 : kind === 'lease' ? 60000 : 3600000), ...data };
}
