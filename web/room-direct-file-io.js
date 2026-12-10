// Solid room direct-transfer signaling, live roster authority, and legacy
// attachment coexistence adapter (R551-01, R551-02, R551-04, R551-07, R556-01, R556-02).
import { validateWebId, SAFE_ID_RE } from './podroomio.js';
import { peerPodRootFromWebId } from './webdm.js';
import { isPeerPodRootAllowed } from './ssrf.js';
import { signRoomDirectControl, verifyRoomDirectControl } from './dmsig.js';
import { parseRoomAttachment, ROOM_ASSET_PREFIX } from './room-attachments.js';
import { DIRECT_CONTROL_BYTES } from './direct-file-protocol.js';
import { pqPeers as defaultPqPeers } from './pq-peers.js';
import {
    ROOM_DIRECT_FILE_PREFIX, decodeRoomDirectFileControl,
} from './room-direct-file.js';

export const ROOM_DIRECT_DROP_TYPE = 'room_direct_file_control';
export const ROOM_DIRECT_DROP_MAX_BYTES = 16384;
const encoder = new TextEncoder();

/**
 * Parse a room Long Chat message body as either a legacy pod-chunked attachment
 * (`[proxion-attachment:v1]`, read-only compatibility) or a metadata-only direct
 * room offer (`[proxion-room-direct-file:v1]`). Never rewrites or converts messages.
 */
export function parseRoomMessageAttachment(content, { container = null, now = Date.now() } = {}) {
    if (typeof content !== 'string') return null;
    if (content.startsWith(ROOM_DIRECT_FILE_PREFIX)) {
        const offer = decodeRoomDirectFileControl(content, { now, allowExpired: true });
        if (!offer || offer.kind !== 'room-offer') return null;
        return { mode: 'direct', offer };
    }
    if (content.startsWith(ROOM_ASSET_PREFIX)) {
        const legacy = parseRoomAttachment(content, container);
        return legacy ? { mode: 'legacy-pod', manifest: legacy } : null;
    }
    return null;
}

/**
 * Create the Solid I/O and live authority adapter for `createRoomDirectFiles`.
 *
 * - Room membership and closure are checked uncached via `readRoster(room)`
 *   (owner-signed, outside the Append-writable Long Chat container) before every
 *   offer, download request, and incoming control transition.
 * - Long Chat publication accepts ONLY validated `room-offer` metadata envelopes
 *   and refuses any payload bytes, chunks, or oversized bodies.
 * - Peer-to-peer controls (`room-request`, `room-grant`, `room-refuse`,
 *   `room-signal`, `room-complete`, `room-revoke`) are Ed25519-signed under
 *   domain `proxion-room-direct-file-v1` and verified against the sender's live
 *   published pod signer DID.
 */
export function createRoomDirectFileIo({
    getSession,
    getSigner,
    lookupRoom,
    readRoster,
    fetchPeerSigner,
    pqPeers = defaultPqPeers,
    writeChatMessage,
    sendDrop,
    isBlocked = () => false,
    now = Date.now,
}) {
    const verifiedRooms = new Map(); // roomId -> { roomId, owner, members, closed, verified }
    const liveSigners = new Map();   // webId -> signerDid string
    let boundController = null;

    const sessionCurrent = captured => {
        const cur = getSession?.();
        return Boolean(captured?.ready && cur?.ready && captured.id === cur.id
            && captured.webId === cur.webId && captured.root === cur.root);
    };

    const selfPrincipal = () => {
        const s = getSession?.();
        const sig = getSigner?.();
        if (!s?.ready || !validateWebId(s.webId) || !sig?.signerDid) return null;
        return { webId: s.webId, deviceId: sig.signerDid };
    };

    async function refreshSigner(webId, captured) {
        if (!validateWebId(webId) || !sessionCurrent(captured)) return null;
        const peerRoot = peerPodRootFromWebId(webId);
        if (!peerRoot || !isPeerPodRootAllowed(peerRoot, captured.root)) return null;
        const doc = await fetchPeerSigner(peerRoot, { fresh: true });
        if (!sessionCurrent(captured)) return null;
        if (!doc || typeof doc.signer !== 'string' || !doc.signer.startsWith('did:key:z')) {
            liveSigners.delete(webId);
            return null;
        }
        liveSigners.set(webId, doc.signer);
        pqPeers.observe({ webId, deviceId: doc.signer }, doc.direct_file_pq_v);
        return doc.signer;
    }

    async function refreshRoomAuthority(roomId, captured = getSession?.()) {
        if (!SAFE_ID_RE.test(roomId || '') || !sessionCurrent(captured)) {
            verifiedRooms.delete(roomId);
            return { ok: false, reason: 'account_changed' };
        }
        const desc = lookupRoom?.(roomId);
        if (!desc || !validateWebId(desc.owner) || typeof desc.container !== 'string') {
            verifiedRooms.delete(roomId);
            return { ok: false, reason: 'unavailable' };
        }
        const ownerRoot = peerPodRootFromWebId(desc.owner);
        if (!ownerRoot || !isPeerPodRootAllowed(ownerRoot, captured.root)
            || desc.container !== `${ownerRoot}proxion/rooms/${roomId}/`) {
            verifiedRooms.delete(roomId);
            return { ok: false, reason: 'unavailable' };
        }
        const res = await readRoster({ roomId, owner: desc.owner, container: desc.container });
        if (!sessionCurrent(captured)) return { ok: false, reason: 'account_changed' };
        if (!res?.ok || !res.roster) {
            verifiedRooms.delete(roomId);
            if (res?.status === 401 || res?.status === 403) {
                boundController?.revokeMember(roomId, captured.webId);
                return { ok: false, reason: 'not_member' };
            }
            return { ok: false, reason: 'unavailable' };
        }
        const r = res.roster;
        if (r.roomId !== roomId || r.owner !== desc.owner || !Array.isArray(r.members)) {
            verifiedRooms.delete(roomId);
            return { ok: false, reason: 'unavailable' };
        }
        const snapshot = {
            roomId,
            owner: r.owner,
            container: desc.container,
            members: [...r.members],
            closed: Boolean(r.closed),
            verified: true,
            ...(r.historyPolicy ? { historyPolicy: r.historyPolicy } : {}),
            ...(r.joinedAt && typeof r.joinedAt === 'object' ? { joinedAt: r.joinedAt } : {}),
        };
        const previous = verifiedRooms.get(roomId);
        verifiedRooms.set(roomId, snapshot);
        if (snapshot.closed) {
            boundController?.closeRoom(roomId);
            return { ok: false, reason: 'room_closed', room: snapshot };
        }
        if (previous) {
            const currentSet = new Set(snapshot.members);
            for (const oldMember of previous.members) {
                if (!currentSet.has(oldMember)) boundController?.revokeMember(roomId, oldMember);
            }
        }
        if (!snapshot.members.includes(captured.webId)) {
            boundController?.revokeMember(roomId, captured.webId);
            return { ok: false, reason: 'not_member', room: snapshot };
        }
        return { ok: true, room: snapshot };
    }

    async function publishRoomOffer(roomId, encodedControl) {
        const captured = getSession?.();
        if (!sessionCurrent(captured) || typeof encodedControl !== 'string') return false;
        if (encoder.encode(encodedControl).byteLength > DIRECT_CONTROL_BYTES) return false;
        const parsed = decodeRoomDirectFileControl(encodedControl, { now: now() });
        if (!parsed || parsed.kind !== 'room-offer' || parsed.roomId !== roomId || parsed.from.webId !== captured.webId) {
            return false;
        }
        const auth = await refreshRoomAuthority(roomId, captured);
        if (!auth.ok || !sessionCurrent(captured)) return false;
        const ownDid = await refreshSigner(captured.webId, captured);
        if (!ownDid || ownDid !== parsed.from.deviceId || !sessionCurrent(captured)) return false;
        const written = await writeChatMessage(auth.room.container, encodedControl, auth.room.owner, roomId);
        return Boolean(written?.ok && sessionCurrent(captured));
    }

    async function sendPeerControl(toPrincipal, encodedControl) {
        const captured = getSession?.();
        const signer = getSigner?.();
        if (!sessionCurrent(captured) || !signer?.privKey || !signer?.signerDid) throw Error('Session unavailable');
        if (!toPrincipal || !validateWebId(toPrincipal.webId) || isBlocked(toPrincipal.webId)) throw Error('Peer blocked or invalid');
        const peerRoot = peerPodRootFromWebId(toPrincipal.webId);
        if (!peerRoot || !isPeerPodRootAllowed(peerRoot, captured.root)) throw Error('Peer pod disallowed');
        if (typeof encodedControl !== 'string' || encoder.encode(encodedControl).byteLength > DIRECT_CONTROL_BYTES) {
            throw Error('Invalid room control payload');
        }
        const parsed = decodeRoomDirectFileControl(encodedControl, { now: now() });
        if (!parsed || parsed.from.webId !== captured.webId || parsed.from.deviceId !== signer.signerDid) {
            throw Error('Control principal mismatch');
        }
        const envelope = {
            v: 1,
            type: ROOM_DIRECT_DROP_TYPE,
            room_id: parsed.roomId,
            transfer_id: parsed.transferId,
            from_webid: captured.webId,
            from_device_id: signer.signerDid,
            to_webid: toPrincipal.webId,
            to_device_id: toPrincipal.deviceId || '',
            control: encodedControl,
            timestamp: now(),
        };
        const proof = await signRoomDirectControl(envelope, signer.privKey, signer.signerDid);
        if (!proof || !sessionCurrent(captured)) throw Error('Signing failed');
        const signed = { ...envelope, proof };
        if (encoder.encode(JSON.stringify(signed)).byteLength > ROOM_DIRECT_DROP_MAX_BYTES) {
            throw Error('Signed room control envelope too large');
        }
        const ok = await sendDrop(peerRoot, signed);
        if (!ok) throw Error('Peer control drop failed');
        return true;
    }

    async function receivePeerDrop(rawEnvelope) {
        const captured = getSession?.();
        const self = selfPrincipal();
        if (!sessionCurrent(captured) || !self || !boundController) return false;
        let env = rawEnvelope;
        if (typeof rawEnvelope === 'string') {
            if (encoder.encode(rawEnvelope).byteLength > ROOM_DIRECT_DROP_MAX_BYTES) return false;
            try { env = JSON.parse(rawEnvelope); } catch { return false; }
        }
        if (!env || typeof env !== 'object' || env.v !== 1 || env.type !== ROOM_DIRECT_DROP_TYPE) return false;
        if (!SAFE_ID_RE.test(env.room_id || '') || typeof env.control !== 'string'
            || encoder.encode(env.control).byteLength > DIRECT_CONTROL_BYTES) return false;
        if (!validateWebId(env.from_webid) || isBlocked(env.from_webid)) return false;
        if (env.to_webid !== self.webId) return false;
        if (env.to_device_id && env.to_device_id !== self.deviceId) return false;
        if (!Number.isSafeInteger(env.timestamp) || Math.abs(now() - env.timestamp) > 5 * 60 * 1000) return false;

        const verifiedDid = await verifyRoomDirectControl(env);
        if (!verifiedDid || verifiedDid !== env.from_device_id) return false;
        const publishedDid = await refreshSigner(env.from_webid, captured);
        if (!publishedDid || publishedDid !== verifiedDid) return false;

        const auth = await refreshRoomAuthority(env.room_id, captured);
        if (!auth.ok || !auth.room.members.includes(env.from_webid)) return false;
        await refreshSigner(self.webId, captured);
        if (!sessionCurrent(captured)) return false;

        return boundController.receiveControl(env.control, {
            webId: env.from_webid,
            deviceId: verifiedDid,
        });
    }

    async function ingestRoomMessage(roomId, message) {
        const captured = getSession?.();
        if (!sessionCurrent(captured) || !boundController || !message || message.sender_verified !== true) return false;
        if (typeof message.content !== 'string' || !message.content.startsWith(ROOM_DIRECT_FILE_PREFIX)) return false;
        if (!validateWebId(message.from_webid) || isBlocked(message.from_webid)) return false;
        const parsed = decodeRoomDirectFileControl(message.content, { now: now() });
        if (!parsed || parsed.kind !== 'room-offer' || parsed.roomId !== roomId || parsed.from.webId !== message.from_webid) {
            return false;
        }
        const auth = await refreshRoomAuthority(roomId, captured);
        if (!auth.ok || !auth.room.members.includes(message.from_webid)) return false;
        const senderDid = await refreshSigner(message.from_webid, captured);
        if (!senderDid || senderDid !== parsed.from.deviceId) return false;
        await refreshSigner(captured.webId, captured);
        if (!sessionCurrent(captured)) return false;
        return boundController.receiveControl(parsed, { webId: message.from_webid, deviceId: senderDid });
    }

    async function prepareOffer(roomId) {
        const captured = getSession?.();
        const self = selfPrincipal();
        if (!sessionCurrent(captured) || !self) return { ok: false, reason: 'account_changed' };
        const auth = await refreshRoomAuthority(roomId, captured);
        if (!auth.ok) return auth;
        const ownDid = await refreshSigner(self.webId, captured);
        if (!ownDid || ownDid !== self.deviceId) return { ok: false, reason: 'signer_mismatch' };
        return { ok: true, room: auth.room };
    }

    async function prepareDownload(offer, { sourcePrincipal = null } = {}) {
        const captured = getSession?.();
        const self = selfPrincipal();
        if (!sessionCurrent(captured) || !self || !offer?.roomId || !offer?.from?.webId) {
            return { ok: false, reason: 'account_changed' };
        }
        const auth = await refreshRoomAuthority(offer.roomId, captured);
        if (!auth.ok) return auth;
        if (!auth.room.members.includes(offer.from.webId)) return { ok: false, reason: 'sender_removed' };
        const senderDid = await refreshSigner(offer.from.webId, captured);
        if (!senderDid || senderDid !== offer.from.deviceId) return { ok: false, reason: 'signer_mismatch' };
        if (sourcePrincipal?.webId && sourcePrincipal.webId !== offer.from.webId) {
            if (!auth.room.members.includes(sourcePrincipal.webId)) return { ok: false, reason: 'sender_removed' };
            const providerDid = await refreshSigner(sourcePrincipal.webId, captured);
            if (!providerDid || providerDid !== sourcePrincipal.deviceId) return { ok: false, reason: 'signer_mismatch' };
        }
        const ownDid = await refreshSigner(self.webId, captured);
        if (!ownDid || ownDid !== self.deviceId) return { ok: false, reason: 'signer_mismatch' };
        return { ok: true, room: auth.room };
    }

    function bindController(controller) {
        boundController = controller;
        return controller;
    }

    function reset() {
        verifiedRooms.clear();
        liveSigners.clear();
    }

    return {
        bindController,
        getSelf: selfPrincipal,
        getRoom: roomId => verifiedRooms.get(roomId) || null,
        getLiveSigners: webId => liveSigners.get(webId) || null,
        isBlocked,
        publishRoomOffer,
        sendPeerControl,
        receivePeerDrop,
        ingestRoomMessage,
        refreshRoomAuthority,
        prepareOffer,
        prepareDownload,
        reset,
    };
}
