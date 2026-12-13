// Native gateway rooms, end to end: opens sealed room content in gateway events
// before the app sees them, takes in room key controls (native-room-keys.js),
// and seals outgoing text. Rooms the gateway flags e2e (set by the creator) are
// never sent in plain text from here, even before this device has a key.
import { isRoomKeyControl, KEYREQ_PREFIX } from './native-room-keys.js';
import { parseRoomE2eContent } from './room-e2e.js';

export const NATIVE_ROOM_LOCKED = '[could not decrypt]';
const ROOM_SOURCES = new Set(['room', 'local_room', 'relay']);
const editBinding = messageId => messageId + '#edit';

export function createNativeRoomE2e({ keys, getAccount, getDevice, requestMembers, onKeysChanged = () => {} }) {
    const members = new Map(), pending = new Map(), flagged = new Set(), announced = new Set();
    const isOwner = roomId => keys.status(roomId).owner === getDevice();
    const encrypted = roomId => flagged.has(roomId) || keys.status(roomId).e2e;

    function noteRooms(list) {
        for (const room of Array.isArray(list) ? list : []) {
            const id = room?.id || room?.room_id;
            if (id && room.e2e === true && !room.pod_room) flagged.add(id);
        }
    }

    async function announceIfNeeded(roomId) {
        const state = keys.status(roomId);
        if (state.ready || !encrypted(roomId)) return;
        const tag = roomId + ':' + (state.epoch ?? '-');
        if (announced.has(tag)) return;
        announced.add(tag);
        try { await keys.announce(roomId); } catch { announced.delete(tag); }
    }

    async function takeControl(roomId, msg) {
        const before = keys.status(roomId);
        const keyreq = msg.content.startsWith(KEYREQ_PREFIX);
        if (keyreq && isOwner(roomId) && !members.get(roomId)?.includes(msg.from_webid)) {
            // Not in the member list we know: ask the gateway, and retry when it answers.
            const queue = pending.get(roomId) || [];
            if (queue.length < 50) queue.push(msg);
            pending.set(roomId, queue);
            requestMembers(roomId);
            return;
        }
        await keys.receive(roomId, msg, { members: members.get(roomId) || [] });
        const after = keys.status(roomId);
        if (after.e2e) flagged.add(roomId);
        if (after.ready && (!before.ready || before.epoch !== after.epoch)) onKeysChanged(roomId);
        else if (!keyreq) await announceIfNeeded(roomId);
    }

    async function openOne(roomId, msg, { binding } = {}) {
        if (typeof msg?.content !== 'string') return msg;
        if (!parseRoomE2eContent(msg.content)) return msg;
        const opened = await keys.open(roomId, { ...msg, message_id: binding || msg.message_id });
        if (opened.locked) announceIfNeeded(roomId).catch(() => {});
        return { ...msg, content: opened.locked ? NATIVE_ROOM_LOCKED : opened.text, room_sealed: true, ...(opened.locked ? { room_locked: true } : {}) };
    }

    async function inMessage(roomId, msg) {
        if (isRoomKeyControl(msg.content)) { await takeControl(roomId, msg); return null; }
        return openOne(roomId, msg);
    }

    /** The event to dispatch, or null to drop it. Non-room events pass through unchanged. */
    async function inbound(event) {
        switch (event?.type) {
        case 'message': {
            const roomId = event.thread_id || event.room_id;
            if (!roomId || !ROOM_SOURCES.has(event.source) || typeof event.content !== 'string') return event;
            return inMessage(roomId, event);
        }
        case 'local_history': {
            const roomId = event.thread_id, list = Array.isArray(event.messages) ? event.messages : [];
            if (!roomId || !list.some(m => isRoomKeyControl(m?.content) || parseRoomE2eContent(m?.content))) return event;
            const ordered = list.map((m, i) => [m, i]).sort(([a, i], [b, j]) => String(a?.timestamp || '').localeCompare(String(b?.timestamp || '')) || i - j);
            for (const [m] of ordered) if (isRoomKeyControl(m?.content)) await takeControl(roomId, m);
            const out = [];
            for (const m of list) if (!isRoomKeyControl(m?.content)) out.push(await openOne(roomId, m));
            return { ...event, messages: out };
        }
        case 'message_edited': {
            const roomId = event.thread_id;
            if (!roomId || typeof event.new_content !== 'string' || !parseRoomE2eContent(event.new_content)) return event;
            const opened = await openOne(roomId, { content: event.new_content, from_webid: event.from_webid || event.edited_by }, { binding: editBinding(event.message_id) });
            return { ...event, new_content: opened.content, room_sealed: true };
        }
        case 'pins': {
            const roomId = String(event.thread_id || '').startsWith('room:') ? event.thread_id.slice(5) : null;
            if (!roomId || !Array.isArray(event.pins)) return event;
            return { ...event, pins: await Promise.all(event.pins.map(p => openOne(roomId, p))) };
        }
        case 'rooms': noteRooms((event.rooms || []).filter(r => r?.local === true)); return event;
        case 'room_joined': case 'room_created':
            noteRooms([event]);
            if (event.e2e === true && event.type === 'room_joined') announceIfNeeded(event.room_id).catch(() => {});
            return event;
        case 'room_members': {
            const roomId = event.room_id;
            if (!roomId || !Array.isArray(event.members)) return event;
            const list = event.members.map(m => m?.webid).filter(w => typeof w === 'string');
            members.set(roomId, list);
            const queue = pending.get(roomId) || [];
            pending.delete(roomId);
            for (const msg of queue) if (list.includes(msg.from_webid)) await keys.receive(roomId, msg, { members: list }).catch(() => {});
            if (isOwner(roomId)) await keys.sync(roomId, list).catch(err => console.warn('[room-e2e] key rotation failed:', err));
            return event;
        }
        case 'room_member_joined': case 'room_member_left': case 'member_kicked': case 'member_banned':
            if (event.room_id && isOwner(event.room_id)) requestMembers(event.room_id);
            return event;
        default: return event;
        }
    }

    /** Text to send to a native room: unchanged when it is not encrypted. Throws room_key_unavailable. */
    async function seal(roomId, messageId, text, { edit = false } = {}) {
        if (!encrypted(roomId)) return text;
        if (!keys.status(roomId).ready) { announceIfNeeded(roomId).catch(() => {}); throw Error('room_key_unavailable'); }
        return keys.seal(roomId, edit ? editBinding(messageId) : messageId, getAccount(), text);
    }

    /** The creator turns encryption on right after the gateway created the room. */
    async function created(roomId, { history = 'from_join' } = {}) {
        flagged.add(roomId);
        await keys.create(roomId, { history });
        requestMembers(roomId);
    }

    return { inbound, seal, created, encrypted, noteRooms };
}
