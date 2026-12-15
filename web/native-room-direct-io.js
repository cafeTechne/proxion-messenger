// Native (gateway) room direct transfers: the io that createRoomDirectFiles
// needs, with the gateway's member list as the room authority. An offer is an
// ordinary room message carrying only metadata (sealed like any other message
// in an encrypted room). Signaling travels as `room_direct_control`, which the
// gateway hands to one device of one member and never stores. Each control is
// signed by the sending device, and that device must be the one the gateway
// says sent it.
import { signRoomDirectControl, verifyRoomDirectControl } from './dmsig.js';
import { DIRECT_CONTROL_BYTES, directFilePrincipal } from './direct-file-protocol.js';
import { ROOM_DIRECT_FILE_PREFIX, decodeRoomDirectFileControl, validRoomId } from './room-direct-file.js';

export const NATIVE_ROOM_CONTROL_TYPE = 'native_room_direct_control';
const ROSTER_MAX_AGE = 5000;
const CLOCK_SKEW = 5 * 60 * 1000;
const encoder = new TextEncoder();

export function createNativeRoomDirectFileIo({
    getSession,      // () => { ready, id, webId } for the account the gateway knows us as
    getSigner,       // () => { privKey, signerDid } for this device
    readMembers,     // async roomId => array of member ids, or null when unavailable
    publishOffer,    // async (roomId, encodedControl) => boolean
    sendControl,     // async frame => boolean (the gateway's delivered flag)
    isBlocked = () => false,
    now = Date.now,
}) {
    const rooms = new Map();    // roomId -> verified snapshot
    const devices = new Map();  // member id -> Set of device DIDs seen speaking for it
    let controller = null;

    const sessionCurrent = captured => {
        const cur = getSession?.();
        return Boolean(captured?.ready && cur?.ready && cur.id === captured.id && cur.webId === captured.webId);
    };
    const self = () => {
        const s = getSession?.(), signer = getSigner?.();
        return s?.ready && signer?.signerDid ? directFilePrincipal({ webId: s.webId, deviceId: signer.signerDid }) : null;
    };
    const noteDevice = (webId, deviceId) => {
        if (!directFilePrincipal({ webId, deviceId })) return;
        if (!devices.has(webId)) devices.set(webId, new Set());
        devices.get(webId).add(deviceId);
    };

    async function refreshRoom(roomId, captured, { fresh = false } = {}) {
        if (!validRoomId(roomId) || !sessionCurrent(captured)) return { ok: false, reason: 'account_changed' };
        const cached = rooms.get(roomId);
        if (!fresh && cached && now() - cached.at < ROSTER_MAX_AGE) {
            return cached.members.includes(captured.webId) ? { ok: true, room: cached } : { ok: false, reason: 'not_member' };
        }
        const members = await readMembers(roomId).catch(() => null);
        if (!sessionCurrent(captured)) return { ok: false, reason: 'account_changed' };
        if (!Array.isArray(members)) { rooms.delete(roomId); return { ok: false, reason: 'unavailable' }; }
        const snapshot = { roomId, owner: null, members: [...new Set(members.filter(m => typeof m === 'string' && m))],
            closed: false, verified: true, at: now() };
        const previous = rooms.get(roomId);
        rooms.set(roomId, snapshot);
        for (const gone of previous?.members || []) if (!snapshot.members.includes(gone)) controller?.revokeMember(roomId, gone);
        if (!snapshot.members.includes(captured.webId)) {
            controller?.revokeMember(roomId, captured.webId);
            return { ok: false, reason: 'not_member' };
        }
        return { ok: true, room: snapshot };
    }

    async function publishRoomOffer(roomId, encodedControl) {
        const captured = getSession?.(), me = self();
        if (!me || typeof encodedControl !== 'string' || encoder.encode(encodedControl).byteLength > DIRECT_CONTROL_BYTES) return false;
        const parsed = decodeRoomDirectFileControl(encodedControl, { now: now() });
        if (!parsed || parsed.kind !== 'room-offer' || parsed.roomId !== roomId
            || parsed.from.webId !== me.webId || parsed.from.deviceId !== me.deviceId) return false;
        const auth = await refreshRoom(roomId, captured, { fresh: true });
        if (!auth.ok) return false;
        return Boolean(await publishOffer(roomId, encodedControl) && sessionCurrent(captured));
    }

    async function sendPeerControl(to, encodedControl) {
        const captured = getSession?.(), signer = getSigner?.(), me = self();
        if (!me || !signer?.privKey) throw Error('Session unavailable');
        if (!directFilePrincipal(to) || isBlocked(to.webId)) throw Error('Peer blocked or invalid');
        if (typeof encodedControl !== 'string' || encoder.encode(encodedControl).byteLength > DIRECT_CONTROL_BYTES) throw Error('Invalid room control');
        const parsed = decodeRoomDirectFileControl(encodedControl, { now: now() });
        if (!parsed || parsed.from.webId !== me.webId || parsed.from.deviceId !== me.deviceId) throw Error('Control principal mismatch');
        const timestamp = now();
        const envelope = { v: 1, type: NATIVE_ROOM_CONTROL_TYPE, room_id: parsed.roomId, transfer_id: parsed.transferId,
            from_webid: me.webId, from_device_id: me.deviceId, to_webid: to.webId, to_device_id: to.deviceId,
            control: encodedControl, timestamp };
        const sig = await signRoomDirectControl(envelope, signer.privKey, signer.signerDid);
        if (!sig || !sessionCurrent(captured)) throw Error('Signing failed');
        const delivered = await sendControl({ cmd: 'room_direct_control', room_id: parsed.roomId, to_webid: to.webId,
            to_device_id: to.deviceId, control: encodedControl, proof: { sig, timestamp } });
        if (!delivered) throw Error('Peer control not delivered');
        return true;
    }

    // A `room_direct_control` event from our gateway.
    async function receiveControl(event) {
        const captured = getSession?.(), me = self();
        if (!me || !controller || !event || typeof event !== 'object') return false;
        const { room_id: roomId, from_webid: fromWebId, from_device_id: fromDevice, control, proof } = event;
        if (!validRoomId(roomId) || typeof control !== 'string' || encoder.encode(control).byteLength > DIRECT_CONTROL_BYTES) return false;
        if (!directFilePrincipal({ webId: fromWebId, deviceId: fromDevice }) || isBlocked(fromWebId) || fromWebId === me.webId) return false;
        if (!proof || typeof proof.sig !== 'string' || !Number.isSafeInteger(proof.timestamp)
            || Math.abs(now() - proof.timestamp) > CLOCK_SKEW) return false;
        const parsed = decodeRoomDirectFileControl(control, { now: now() });
        if (!parsed || parsed.roomId !== roomId || parsed.from.webId !== fromWebId || parsed.from.deviceId !== fromDevice) return false;
        const envelope = { v: 1, type: NATIVE_ROOM_CONTROL_TYPE, room_id: roomId, transfer_id: parsed.transferId,
            from_webid: fromWebId, from_device_id: fromDevice, to_webid: me.webId, to_device_id: me.deviceId,
            control, timestamp: proof.timestamp, proof: proof.sig };
        if (await verifyRoomDirectControl(envelope) !== fromDevice) return false;
        const auth = await refreshRoom(roomId, captured);
        if (!auth.ok || !auth.room.members.includes(fromWebId) || !sessionCurrent(captured)) return false;
        noteDevice(fromWebId, fromDevice);
        return controller.receiveControl(control, { webId: fromWebId, deviceId: fromDevice });
    }

    // A room message the gateway attributes to `from_webid` (decrypted first in an encrypted room).
    async function ingestRoomMessage(roomId, message) {
        const captured = getSession?.();
        if (!self() || !controller || typeof message?.content !== 'string' || !message.content.startsWith(ROOM_DIRECT_FILE_PREFIX)) return false;
        if (typeof message.from_webid !== 'string' || isBlocked(message.from_webid)) return false;
        const parsed = decodeRoomDirectFileControl(message.content, { now: now() });
        if (!parsed || parsed.kind !== 'room-offer' || parsed.roomId !== roomId || parsed.from.webId !== message.from_webid) return false;
        const auth = await refreshRoom(roomId, captured);
        if (!auth.ok || !auth.room.members.includes(message.from_webid) || !sessionCurrent(captured)) return false;
        noteDevice(parsed.from.webId, parsed.from.deviceId);
        return controller.receiveControl(parsed, { webId: parsed.from.webId, deviceId: parsed.from.deviceId });
    }

    async function prepareOffer(roomId) {
        const captured = getSession?.();
        if (!self()) return { ok: false, reason: 'account_changed' };
        return refreshRoom(roomId, captured, { fresh: true });
    }

    async function prepareDownload(offer, { sourcePrincipal = null } = {}) {
        const captured = getSession?.();
        if (!self() || !offer?.roomId || !offer?.from?.webId) return { ok: false, reason: 'account_changed' };
        const auth = await refreshRoom(offer.roomId, captured, { fresh: true });
        if (!auth.ok) return auth;
        if (!auth.room.members.includes(offer.from.webId)) return { ok: false, reason: 'sender_removed' };
        if (sourcePrincipal?.webId && !auth.room.members.includes(sourcePrincipal.webId)) return { ok: false, reason: 'sender_removed' };
        return auth;
    }

    return {
        bindController(bound) { controller = bound; return bound; },
        getSelf: self,
        getRoom: roomId => rooms.get(roomId) || null,
        getLiveSigners: webId => {
            const me = self();
            const set = new Set(devices.get(webId) || []);
            if (me && webId === me.webId) set.add(me.deviceId);
            return set;
        },
        isBlocked,
        publishRoomOffer,
        sendPeerControl,
        receiveControl,
        ingestRoomMessage,
        prepareOffer,
        prepareDownload,
        reset() { rooms.clear(); devices.clear(); },
    };
}
