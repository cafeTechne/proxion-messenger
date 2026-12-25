// Room keys for native gateway rooms, carried as room messages so they travel
// wherever the room's messages do (live, history, other gateways):
//
//   [proxion-room-keyreq:v1]{v, room, device, xwing_pub, xwing_sig, device_certs}
//       a member device announces its X-Wing key (device-signed, cert chain to
//       the member's account; see device-xwing.js)
//   [proxion-room-keys:v1]{v, room, owner, epoch, history, wraps: {device: wrap}, proof}
//       the owner's device wraps the epoch key to verified member devices
//
// Only the room owner's own device (its did:key is the room's creator) issues
// keys, so the gateway, which can relay or drop these messages, cannot plant a
// key it holds. A device stores only its own wraps; the epoch key is unwrapped
// with the device's X-Wing secret when needed.
import { createRoomEpochKey, wrapRoomKey, encryptRoomMessage, decryptRoomMessage, parseRoomE2eContent,
    epochsForNewMember, roomE2eSettings, ROOM_E2E_VERSION } from './room-e2e.js';
import { signRoomKeys, signRoomKeysPq, verifyRoomKeys, ROOM_KEYS_PQ_CONTEXT } from './dmsig.js';
import { verifiedDeviceXwing, signedDeviceXwing } from './device-xwing.js';

export const KEYREQ_PREFIX = '[proxion-room-keyreq:v1]';
export const KEYS_PREFIX = '[proxion-room-keys:v1]';
export const NATIVE_ROOM_ROTATE_MS = 7 * 24 * 3600 * 1000;
const WRAPS_PER_MESSAGE = 5, MAX_CONTROL = 32768, MAX_DEVICES = 400;
// A gateway refuses room messages over 16 KiB (_gateway_rooms.py). Each wrap is
// about 2.4 KB and an ML-DSA-87 signature with its key adds about 9.6 KB, so a
// post-quantum signed message holds only a few wraps.
export const MAX_ROOM_MESSAGE_BYTES = 16384;
const utf8Length = s => new TextEncoder().encode(s).length;
const PLAIN_PREFIX = 'proxion_nroom_e2e:';
const SEALED_PREFIX = 'proxion_nroom_e2e_s:';
const storeKey = roomId => PLAIN_PREFIX + roomId;

export function isRoomKeyControl(content) {
    return typeof content === 'string' && (content.startsWith(KEYREQ_PREFIX) || content.startsWith(KEYS_PREFIX));
}

function parseControl(content, prefix) {
    if (typeof content !== 'string' || !content.startsWith(prefix) || content.length > MAX_CONTROL) return null;
    try { const value = JSON.parse(content.slice(prefix.length)); return value && typeof value === 'object' ? value : null; }
    catch { return null; }
}

export function createNativeRoomKeys({ getDevice, getSigner, getPqSigner = null, getChain = () => [], myXwingPub, openWrap, send,
    storage = globalThis.localStorage, now = () => Date.now() }) {
    const keys = new Map(), queues = new Map(), cache = new Map();
    let _sealer = null, _sealRequired = false;

    function load(roomId) {
        if (_sealRequired && !_sealer) return null;
        if (_sealer) return cache.get(roomId) || null;
        try { const s = JSON.parse(storage?.getItem(storeKey(roomId)) || 'null'); if (s && typeof s === 'object') return s; } catch { /* corrupt */ }
        return null;
    }
    async function save(roomId, state) {
        if (_sealRequired && !_sealer) throw Error('Room keys locked');
        if (_sealer) {
            cache.set(roomId, state);
            try {
                const tag = await _sealer.tag(roomId);
                storage?.setItem(SEALED_PREFIX + tag, await _sealer.seal({ roomId, state }, 'native-room-keys', tag));
            } catch { /* storage off */ }
            return;
        }
        try { storage?.setItem(storeKey(roomId), JSON.stringify(state)); } catch { /* storage off */ }
    }
    function serial(roomId, run) {
        const next = (queues.get(roomId) || Promise.resolve()).catch(() => {}).then(run);
        queues.set(roomId, next);
        next.finally(() => { if (queues.get(roomId) === next) queues.delete(roomId); }).catch(() => {});
        return next;
    }
    const isOwner = state => !!state && state.owner === getDevice();

    async function keyFor(roomId, epoch) {
        const id = roomId + '\n' + epoch;
        if (keys.has(id)) return keys.get(id);
        const wrap = load(roomId)?.wraps?.[epoch];
        const key = wrap ? await openWrap(wrap, { roomId, epoch, device: getDevice() }) : null;
        if (key) keys.set(id, key);
        return key;
    }

    /** {e2e, epoch, ready} for a room as this device knows it. */
    function status(roomId) {
        const state = load(roomId);
        if (!state?.e2e) return { e2e: false };
        return { e2e: true, epoch: state.epoch, ready: !!state.wraps?.[state.epoch], owner: state.owner };
    }

    async function keyreqContent(roomId) {
        const xwingPub = await myXwingPub(), signer = getSigner();
        if (!xwingPub || !signer?.privKey) return null;
        const rec = await signedDeviceXwing({ device: getDevice(), xwingPub, privKey: signer.privKey });
        return rec && KEYREQ_PREFIX + JSON.stringify({ v: ROOM_E2E_VERSION, room: roomId, device: getDevice(), ...rec, device_certs: getChain() });
    }
    /** A member device asks for the room key (on join, or when it has no key for the current epoch). */
    async function announce(roomId) {
        const content = await keyreqContent(roomId);
        if (content) await send(roomId, content);
        return !!content;
    }

    async function postWraps(roomId, state, epoch, key, devices) {
        const signer = getSigner();
        if (!signer?.privKey) throw Error('no_signer');
        const pq = typeof getPqSigner === 'function' ? await getPqSigner() : null;
        const wrapped = [];
        for (const { device, xwingPub } of devices) {
            const wrap = await wrapRoomKey({ roomId, epoch, key, device, xwingPub });
            if (device === getDevice()) state.wraps[epoch] = wrap;
            wrapped.push([device, wrap]);
        }
        const encode = async entries => {
            const record = { v: ROOM_E2E_VERSION, room: roomId, owner: state.owner, epoch, history: state.history, wraps: Object.fromEntries(entries) };
            const proof = await signRoomKeys(record, signer.privKey, signer.signerDid);
            if (!proof) throw Error('no_signer');
            const out = { ...record, proof };
            if (pq?.pub && typeof pq.sign === 'function') {
                const pq_sig = await signRoomKeysPq(record, bytes => pq.sign(bytes, ROOM_KEYS_PQ_CONTEXT));
                if (pq_sig) { out.pq_pub = pq.pub; out.pq_sig = pq_sig; }
            }
            return KEYS_PREFIX + JSON.stringify(out);
        };
        // Wraps are near equal in size, so the count that fit last time is tried first.
        let per = WRAPS_PER_MESSAGE;
        for (let i = 0; i < wrapped.length;) {
            let take = Math.min(per, wrapped.length - i), content = await encode(wrapped.slice(i, i + take));
            while (utf8Length(content) > MAX_ROOM_MESSAGE_BYTES && take > 1) content = await encode(wrapped.slice(i, i + --take));
            if (utf8Length(content) > MAX_ROOM_MESSAGE_BYTES) throw Error('keys_too_large');
            await send(roomId, content);
            per = take; i += take;
        }
        const issued = state.issued[epoch] ||= [];
        for (const { device } of devices) if (!issued.includes(device)) issued.push(device);
    }
    const memberDevices = (state, members) => Object.entries(state.devices || {})
        .filter(([account]) => members.includes(account))
        .flatMap(([, list]) => Object.entries(list).map(([device, xwingPub]) => ({ device, xwingPub })));

    async function newEpoch(roomId, state, epoch, members) {
        const key = createRoomEpochKey();
        const own = { device: getDevice(), xwingPub: await myXwingPub() };
        const devices = [own, ...memberDevices(state, members).filter(d => d.device !== own.device)];
        Object.assign(state, { epoch, rotated: now(), holders: members.slice() });
        await postWraps(roomId, state, epoch, key, devices);
        keys.set(roomId + '\n' + epoch, key);
        await save(roomId, state);
    }

    /** The owner turns encryption on for a room it just created. */
    function create(roomId, { history = 'from_join' } = {}) {
        roomE2eSettings({ history });
        return serial(roomId, async () => {
            const state = { e2e: 1, owner: getDevice(), history, epoch: 0, wraps: {}, devices: {}, issued: {} };
            await newEpoch(roomId, state, 0, []);
        });
    }

    /**
     * Take in one room message. Key controls update the keyring and return
     * {control: true}; anything else returns {control: false}.
     */
    async function receive(roomId, { content, from_webid: from } = {}, { members = null } = {}) {
        const req = parseControl(content, KEYREQ_PREFIX);
        if (req) { await serial(roomId, () => onKeyreq(roomId, req, from, members)); return { control: true }; }
        const rec = parseControl(content, KEYS_PREFIX);
        if (rec) { await serial(roomId, () => onKeys(roomId, rec, from)); return { control: true }; }
        return { control: false };
    }

    async function onKeyreq(roomId, req, account, members) {
        const state = load(roomId);
        // Only accounts in the member list get a key: a device the gateway invents
        // would have to appear there, where every member can see it.
        if (!isOwner(state) || req.room !== roomId || typeof account !== 'string' || !account) return;
        if (!Array.isArray(members) || !members.includes(account)) return;
        const xwingPub = await verifiedDeviceXwing(account, { device_id: req.device, xwing_pub: req.xwing_pub, xwing_sig: req.xwing_sig, device_certs: req.device_certs });
        if (!xwingPub) return;
        const list = state.devices[account] ||= {};
        const changed = list[req.device] !== xwingPub;
        if (Object.values(state.devices).reduce((n, l) => n + Object.keys(l).length, 0) >= MAX_DEVICES && changed && !(req.device in list)) return;
        list[req.device] = xwingPub;
        const epochs = epochsForNewMember(state.epoch, state.history);
        const holders = state.holders || [];
        if (!holders.includes(account)) state.holders = [...holders, account];
        for (const epoch of epochs) {
            if (!changed && state.issued[epoch]?.includes(req.device)) continue;
            const key = await keyFor(roomId, epoch);
            if (key) await postWraps(roomId, state, epoch, key, [{ device: req.device, xwingPub }]);
        }
        await save(roomId, state);
    }

    async function onKeys(roomId, rec, from) {
        if (rec.v !== ROOM_E2E_VERSION || rec.room !== roomId || !Number.isSafeInteger(rec.epoch) || rec.epoch < 0) return;
        if (from !== rec.owner) return;
        try { roomE2eSettings({ history: rec.history }); } catch { return; }
        const signer = await verifyRoomKeys(rec);
        if (!signer || signer !== rec.owner) return;
        const state = load(roomId) || { e2e: 1, owner: rec.owner, history: rec.history, epoch: rec.epoch, wraps: {}, devices: {}, issued: {} };
        if (state.owner !== rec.owner) return;
        state.e2e = 1;
        state.epoch = Math.max(state.epoch ?? 0, rec.epoch);
        const mine = rec.wraps?.[getDevice()];
        if (mine && !isOwner(state)) state.wraps[rec.epoch] = mine;
        else if (mine && isOwner(state)) state.wraps[rec.epoch] ||= mine;
        await save(roomId, state);
    }

    /** Message content to send: plain for an unencrypted room, sealed otherwise. Throws when the key is missing. */
    async function seal(roomId, messageId, sender, text) {
        const state = load(roomId);
        if (!state?.e2e) return text;
        const key = await keyFor(roomId, state.epoch);
        if (!key) throw Error('room_key_unavailable');
        return encryptRoomMessage({ roomId, epoch: state.epoch, key, messageId, sender, body: { text } });
    }

    async function open(roomId, { content, message_id: messageId, from_webid: sender }) {
        if (!parseRoomE2eContent(content)) return { text: content, encrypted: false };
        const body = await decryptRoomMessage(content, { roomId, messageId, sender, keyFor: epoch => keyFor(roomId, epoch) });
        return typeof body?.text === 'string' ? { text: body.text, encrypted: true } : { text: null, encrypted: true, locked: true };
    }

    /** Owner: rotate when a key holder left, or weekly. `members` are the current member accounts. */
    function sync(roomId, members) {
        return serial(roomId, async () => {
            const state = load(roomId);
            if (!isOwner(state) || !Array.isArray(members)) return { rotated: false };
            const removed = (state.holders || []).some(account => account !== state.owner && !members.includes(account));
            for (const account of Object.keys(state.devices)) if (!members.includes(account)) delete state.devices[account];
            if (!removed && now() - (state.rotated || 0) < NATIVE_ROOM_ROTATE_MS) { await save(roomId, state); return { rotated: false }; }
            await newEpoch(roomId, state, state.epoch + 1, members.filter(a => a !== state.owner).concat(state.owner));
            return { rotated: true, epoch: state.epoch };
        });
    }

    async function forget(roomId) {
        for (const id of [...keys.keys()]) if (id.startsWith(roomId + '\n')) keys.delete(id);
        cache.delete(roomId);
        try {
            if (_sealer) storage?.removeItem(SEALED_PREFIX + await _sealer.tag(roomId));
            else storage?.removeItem(storeKey(roomId));
        } catch { /* storage off */ }
    }

    async function setSealer(sealer, { required = !!sealer } = {}) {
        _sealer = sealer || null;
        _sealRequired = !!sealer || !!required;
        cache.clear();
        if (!_sealer) { keys.clear(); return; }
        if (!storage) return;
        const lsKeys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(Boolean);
        for (const k of lsKeys) {
            if (!k.startsWith(SEALED_PREFIX)) continue;
            const tag = k.slice(SEALED_PREFIX.length);
            try {
                const opened = await _sealer.open(storage.getItem(k), 'native-room-keys', tag);
                if (opened?.roomId && opened?.state) cache.set(opened.roomId, opened.state);
            } catch { /* ignore unreadable */ }
        }
    }

    // With the same sealer for both, only room states still stored plain are
    // sealed, and the cache is reloaded so they are found.
    async function reseal(from, to) {
        if (!storage) return true;
        const leftovers = !!from && from === to;
        const lsKeys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(Boolean);
        const items = [];
        for (const k of lsKeys) {
            if (k.startsWith(PLAIN_PREFIX)) {
                const roomId = k.slice(PLAIN_PREFIX.length);
                let state = null;
                try { state = JSON.parse(storage.getItem(k) || 'null'); } catch { state = null; }
                if (!state || typeof state !== 'object') throw Error('native-room-keys-reseal-unreadable');
                items.push({ oldKey: k, roomId, state });
            } else if (k.startsWith(SEALED_PREFIX)) {
                if (leftovers) continue;
                if (!from) throw Error('native-room-keys-reseal-locked');
                const tag = k.slice(SEALED_PREFIX.length);
                const opened = await from.open(storage.getItem(k), 'native-room-keys', tag);
                if (!opened?.roomId || !opened?.state) throw Error('native-room-keys-reseal-unreadable');
                items.push({ oldKey: k, roomId: opened.roomId, state: opened.state });
            }
        }
        for (const { oldKey, roomId, state } of items) {
            if (to) {
                const tag = await to.tag(roomId);
                const nextKey = SEALED_PREFIX + tag;
                storage.setItem(nextKey, await to.seal({ roomId, state }, 'native-room-keys', tag));
                if (oldKey !== nextKey) storage.removeItem(oldKey);
            } else {
                const nextKey = storeKey(roomId);
                storage.setItem(nextKey, JSON.stringify(state));
                if (oldKey !== nextKey) storage.removeItem(oldKey);
            }
        }
        if (leftovers && items.length && _sealer === to) {
            for (const { roomId, state } of items) if (!cache.has(roomId)) cache.set(roomId, state);
        }
        return true;
    }

    return { status, announce, create, receive, seal, open, sync, forget, keyFor, setSealer, reseal };
}
