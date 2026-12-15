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

// A room actor with an Ed25519 device key, and a WebRTC stand-in that links
// each offering peer connection to the next answering one.
export async function makeActor(name) {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const did = ed25519PubToDid(rawPub);
    const root = `https://pod.example/${name}/`;
    const webId = `${root}profile/card#me`;
    return { name, root, webId, privKey: kp.privateKey, signerDid: did };
}

export class MockChannel extends EventTarget {
    constructor(label, options = {}) {
        super();
        Object.assign(this, {
            label, protocol: options.protocol || 'proxion-room-file-v1',
            ordered: options.ordered !== false, readyState: 'connecting', bufferedAmount: 0,
        });
    }
    send(data) {
        if (this.readyState !== 'open') throw Error('Channel closed');
        if (this.peer?.readyState === 'open') {
            const ev = new Event('message'); ev.data = data;
            this.peer.onmessage?.(ev);
        }
    }
    close() {
        this.readyState = 'closed';
        if (this.peer && this.peer.readyState !== 'closed') {
            this.peer.readyState = 'closed';
            this.peer.onclose?.(new Event('close'));
        }
    }
}

export function createLinkedRtcWorld() {
    const waitingOffers = [];
    return function makePC() {
        return class LinkedPC {
            constructor() { this.sctp = { maxMessageSize: 65536 }; this.closed = false; }
            createDataChannel(label, options) {
                this.dc = new MockChannel(label, options);
                waitingOffers.push(this);
                return this.dc;
            }
            async createOffer() { return { type: 'offer', sdp }; }
            async createAnswer() { return { type: 'answer', sdp }; }
            async setLocalDescription(d) { this.localDescription = d; }
            async setRemoteDescription(d) {
                this.remoteDescription = d;
                if (d.type === 'offer') {
                    const senderPc = waitingOffers.shift();
                    if (senderPc?.dc) {
                        const recvDc = new MockChannel(senderPc.dc.label, { protocol: senderPc.dc.protocol, ordered: true });
                        senderPc.dc.peer = recvDc; recvDc.peer = senderPc.dc;
                        this.dc = recvDc;
                        this.ondatachannel?.({ channel: recvDc });
                    }
                } else if (d.type === 'answer' && this.dc?.peer) {
                    this.dc.readyState = 'open';
                    this.dc.peer.readyState = 'open';
                    queueMicrotask(() => {
                        this.dc?.peer?.onopen?.(new Event('open'));
                        this.dc?.onopen?.(new Event('open'));
                    });
                }
            }
            async addIceCandidate() {}
            async getStats() {
                return new Map([
                    ['t', { id: 't', type: 'transport', selectedCandidatePairId: 'p' }],
                    ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
                    ['l', { id: 'l', type: 'local-candidate', candidateType: 'host' }],
                    ['r', { id: 'r', type: 'remote-candidate', candidateType: 'host' }],
                ]);
            }
            close() { this.closed = true; this.dc?.close(); }
        };
    };
}
