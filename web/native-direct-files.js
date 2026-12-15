// Direct file transfers with native (did:key) contacts on another gateway.
// The account is the gateway DID that peers know us by; the device is this
// client's DID. Controls travel as ratchet-encrypted frames the gateway relays
// to exactly one device and never stores (`native_direct_control`); bytes go
// over WebRTC like every other direct transfer. Nothing falls back to gateway
// custody.
import { createDirectFileStore } from './direct-file-store.js';
import { createDirectFileDmTransport } from './direct-file-dm.js';
import { createDirectFiles } from './direct-files.js';
import { createDiskStreamSink } from './direct-file-stream.js';
import { directFileAccount } from './direct-file-protocol.js';

export const NATIVE_DIRECT_FRAME_KEYS = Object.freeze(['content', 'e2e', 'nonce', 'msg_num', 'key_header', 'ratchet_pub', 'pn',
    'x25519_pub', 'kem', 'pq_pub', 'pq_ct', 'pq_ref']);
const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{40,60}$/;

// Gateway request/response pairing for capability queries and control relays.
export function createNativeDirectLink({ send, timeoutMs = 15000, now = Date.now } = {}) {
    const waiting = new Map();
    let counter = 0;
    function request(kind, id, frame) {
        const key = kind + ':' + id;
        waiting.get(key)?.resolve(null);
        return new Promise(resolve => {
            const timer = setTimeout(() => { if (waiting.get(key)?.resolve === done) waiting.delete(key); resolve(null); }, timeoutMs);
            function done(value) { clearTimeout(timer); resolve(value); }
            waiting.set(key, { resolve: done });
            if (send(frame) === false) { waiting.delete(key); done(null); }
        });
    }
    return {
        capability(threadId, expectedPub) {
            const id = 'nd-' + now().toString(36) + '-' + (++counter);
            return request('cap', id, { cmd: 'native_media_capability', cert_id: threadId, request_id: id, expected_pub: expectedPub, native_direct_v: 1 });
        },
        control(threadId, toDevice, messageId, frame) {
            return request('ctl', messageId, { cmd: 'native_direct_control', cert_id: threadId, message_id: messageId, to_device_id: toDevice, frame });
        },
        // Returns true when the event belonged to this link.
        handle(event) {
            const key = event?.type === 'native_media_capability_result' && event.native_direct_v === 1 ? 'cap:' + event.request_id
                : event?.type === 'native_direct_control_result' ? 'ctl:' + event.message_id : null;
            const entry = key && waiting.get(key);
            if (!entry) return false;
            waiting.delete(key); entry.resolve(event); return true;
        },
        reset() { for (const entry of waiting.values()) entry.resolve(null); waiting.clear(); },
    };
}

export function createNativeDirectFiles({
    link, getAccount, getClientDid, getMyPub, getThreadId, peerForThread = () => null, getLocalSelf = () => null, peerPub,
    isReady = () => true, historyEnabled = () => true, sendEnabled = () => true, isPeerAllowed = () => true,
    e2e, history, store = createDirectFileStore(), streamBridge = null,
    onChange = () => {}, onOffer = () => {}, onMessage = () => {},
    PC = globalThis.RTCPeerConnection, rtcConfiguration, allowRelay = false, now = Date.now,
}) {
    let epoch = 0;
    // Chat history and views key native chats by thread ID and mark own messages
    // with the local identity; the protocol uses the peer's and our account DID.
    function toLocal(message) {
        if (!message) return message;
        const account = getAccount?.(), local = getLocalSelf?.();
        return { ...message, thread_id: getThreadId?.(message.thread_id) || message.thread_id,
            from_webid: local && message.from_webid === account ? local : message.from_webid };
    }
    function fromLocal(message) {
        if (!message) return message;
        const account = getAccount?.(), local = getLocalSelf?.();
        return { ...message, thread_id: peerForThread?.(message.thread_id) || message.thread_id,
            from_webid: local && message.from_webid === local ? account : message.from_webid };
    }
    const localHistory = history && {
        get: async id => fromLocal(await history.get(id)),
        save: (message, options) => history.save(toLocal(message), options),
        saveFile: (message, blob, options) => history.saveFile(toLocal(message), blob, options),
        ...(history.snapshot ? { snapshot: history.snapshot } : {}),
        ...(history.current ? { current: history.current } : {}),
        ...(history.restoreFile ? { restoreFile: (message, blob, options) => history.restoreFile(toLocal(message), blob, options) } : {}),
    };
    function getContext() {
        const account = getAccount?.(), did = getClientDid?.(), pub = getMyPub?.(), local = getLocalSelf?.();
        const self = directFileAccount(account) && DID.test(did || '') ? { webId: account, deviceId: did } : null;
        return { ready: Boolean(isReady() && self && pub), self,
            ...(DID.test(local || '') && local !== account ? { localWebId: local } : {}),
            pub, epoch: `${epoch}:${account || ''}:${local || ''}:${did || ''}`,
            historyEnabled: Boolean(historyEnabled()), sendEnabled: Boolean(sendEnabled()) };
    }
    async function resolvePeer(peer) {
        const threadId = getThreadId?.(peer), expected = peerPub?.(peer);
        if (!threadId || !/^[A-Za-z0-9_-]{43}$/.test(expected || '')) return { version: 0, reason: 'unsupported_peer' };
        const answer = await link.capability(threadId, expected);
        if (!answer) return { version: 0, reason: 'peer_unavailable' };
        if (answer.supported !== true || answer.peer_pub !== expected || !DID.test(answer.peer_device || '')) {
            return { version: 0, reason: 'unsupported_peer' };
        }
        return { version: 1, resumeVersion: 1, availabilityVersion: 1, recoveryVersion: 1,
            streamVersion: streamBridge ? 1 : 0, pqVersion: 1, sameGateway: Boolean(answer.same_gateway),
            principal: { webId: peer, deviceId: answer.peer_device }, pub: expected };
    }
    // The outbox's encrypted frame, minus routing and display fields, goes to
    // the device the control is addressed to (the last part of its scope).
    async function relayControl(frame, { job } = {}) {
        let device = null;
        try { device = JSON.parse(job?.controlScope || '')[4]; } catch { return false; }
        const threadId = getThreadId?.(frame?.target_webid);
        if (!threadId || !DID.test(device || '') || typeof frame?.message_id !== 'string') return false;
        const sealed = Object.fromEntries(NATIVE_DIRECT_FRAME_KEYS.filter(key => key in frame).map(key => [key, frame[key]]));
        const answer = await link.control(threadId, device, frame.message_id, sealed);
        return answer?.delivered === true;
    }
    const transport = createDirectFileDmTransport({
        getContext, store, e2e, resolvePeer, isPeerAllowed, now,
        // Gateway relays carry the post-quantum ratchet step, not the pod handshake.
        pqHandshake: () => 'steps',
        dropDm: relayControl,
    });
    async function openStreamSink({ offer }) {
        if (!streamBridge) throw Object.assign(Error('Native stream sink unavailable'), { code: 'stream_sink_unavailable' });
        const customSink = await streamBridge.openSink({ transferId: offer.transferId, fileName: offer.file.name, expectedSize: offer.file.size });
        return createDiskStreamSink({ customSink, expectedSize: offer.file.size });
    }
    const service = createDirectFiles({ getContext, store, transport, resolvePeer, history: localHistory, isPeerAllowed,
        onChange, onOffer, onMessage: message => onMessage(toLocal(message)), openStreamSink: streamBridge ? openStreamSink : null, PC, rtcConfiguration, allowRelay, now });
    return {
        service, transport, store, toLocal, fromLocal, resolvePeer, relayControl,
        // For the gateway receiver's handleControl.
        controls: { persist: packet => transport.persist(packet), ready: packet => transport.ready(packet) },
        async start() { await transport.start?.(); await service.start(); },
        stop() { epoch++; link.reset(); service.stop(); transport.stop?.(); },
    };
}
