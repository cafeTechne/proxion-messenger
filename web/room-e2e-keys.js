// Room key files in a Solid room container.
//
//   keys/current.json  { v, room, owner, epoch, history, updated, proof }
//   keys/<epoch>.json  { v, room, owner, epoch, history, created, wraps: { <webId>: wrap }, proof }
//
// Only the owner writes them, signed with the owner's published device signer, so
// a member with Append on the container cannot plant a key. Each wrap opens only
// for the member's X-Wing key (see room-e2e.js); the pod host sees who is a member
// (as it already does from the ACL) but cannot read a key.
//
// Once a room has been seen encrypted on this device it stays encrypted: a missing
// or unverifiable key file makes sending fail instead of falling back to plain text.
import { createRoomEpochKey, wrapRoomKey, encryptRoomMessage, decryptRoomMessage, parseRoomE2eContent,
    epochsForNewMember, roomE2eSettings, ROOM_E2E_VERSION } from './room-e2e.js';
import { signRoomKeys, signRoomKeysPq, verifyRoomKeys, ROOM_KEYS_PQ_CONTEXT } from './dmsig.js';

const MAX_KEY_FILE = 512 * 1024, MAX_MEMBERS = 200;   // the gateway pod bridge allows 512 KiB
export const ROOM_KEY_ROTATE_MS = 7 * 24 * 3600 * 1000;
const stickyKey = container => 'proxion_room_e2e:' + container;
const STICKY_PREFIX = 'proxion_room_e2e:';
const SEALED_STICKY_PREFIX = 'proxion_room_e2e_s:';
const RESIGN_PREFIX = 'proxion_room_keys_resign:';
const RESIGN_SEALED_PREFIX = 'proxion_room_keys_resign_s:';
const fail = (reason, status = 0) => ({ ok: false, reason, status });

async function sha256(text) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function fingerprint(pub) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-384', new TextEncoder().encode(pub)));
    return [...digest.slice(0, 24)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// Replacing keys (docs/KEY_BACKUP.md, "Replacing keys"): before new keys are
// stored, `prepareResign(containers)` reads and verifies this account's key
// files against the signer still published, and keeps a sealed list of each
// file's URL, ETag, SHA-256 and signer. `resignPending()` signs exactly those
// files again with the new signer (If-Match). Until then a listed file that is
// byte-for-byte unchanged still reads; any other file signed by a signer that
// is no longer published is rejected.
export function createRoomKeyring({ fetch, getWebId, getSigner, getPqSigner = null, fetchPeerSigner, peerPodRoot,
    peerXwing, myXwingPub, openWrap, storage = globalThis.localStorage, now = () => Date.now() }) {
    const keys = new Map(), writes = new Map();
    let _sealer = null, _sealRequired = false;
    const url = (container, name) => container + 'keys/' + name + '.json';
    const sticky = async container => {
        try {
            if (_sealer) {
                const tag = await _sealer.tag(container);
                const raw = storage?.getItem(SEALED_STICKY_PREFIX + tag);
                if (!raw) return false;
                const opened = await _sealer.open(raw, 'room-e2e-sticky', tag);
                return opened?.container === container;
            }
            return storage?.getItem(stickyKey(container)) === '1';
        } catch { return false; }
    };
    const remember = async container => {
        try {
            if (_sealRequired && !_sealer) return;
            if (_sealer) {
                const tag = await _sealer.tag(container);
                storage?.setItem(SEALED_STICKY_PREFIX + tag, await _sealer.seal({ container }, 'room-e2e-sticky', tag));
            } else {
                storage?.setItem(stickyKey(container), '1');
            }
        } catch { /* storage off */ }
    };

    async function read(container, owner, name) {
        let response;
        try { response = await fetch(url(container, name), { headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'error' }); }
        catch { return fail('unavailable'); }
        if (response.status === 404) return { ok: true, exists: false };
        if (!response.ok) return fail('unavailable', response.status);
        const text = await response.text();
        if (new TextEncoder().encode(text).length > MAX_KEY_FILE) return fail('invalid_keys');
        let record;
        try { record = JSON.parse(text); } catch { return fail('invalid_keys'); }
        if (!record || record.v !== ROOM_E2E_VERSION || record.room !== container || record.owner !== owner
            || !Number.isSafeInteger(record.epoch) || record.epoch < 0) return fail('invalid_keys');
        try { roomE2eSettings({ history: record.history }); } catch { return fail('invalid_keys'); }
        const signer = await verifyRoomKeys(record);
        if (!signer) return fail('invalid_keys');
        let published = await fetchPeerSigner(peerPodRoot(owner)).catch(() => null);
        // The owner may have replaced its keys since a cached copy was read.
        if (published?.signer !== signer) published = (await fetchPeerSigner(peerPodRoot(owner), { fresh: true }).catch(() => null)) || published;
        const etag = response.headers?.get?.('etag') || null;
        const hash = await sha256(text);
        if (published?.signer !== signer) {
            // Only a file listed when this account replaced its keys, unchanged since.
            const listed = owner === getWebId() ? (await loadResign()).find(f => f.url === url(container, name)) : null;
            if (!listed || !etag || listed.etag !== etag || listed.hash !== hash || listed.signer !== signer) {
                // The owner's own file from keys it no longer publishes. Only the
                // device whose keys are published may start over (see sync).
                const mine = owner === getWebId() && published?.signer && published.signer === getSigner()?.signerDid;
                return { ...fail('invalid_keys'), ...(mine ? { replaced: { epoch: record.epoch, history: record.history, etag } } : {}) };
            }
            resignPending().catch(() => {});
        }
        return { ok: true, exists: true, record, etag, hash, signer };
    }

    // The re-sign list: [{ url, container, name, etag, hash, signer }], sealed
    // when the app lock is set, one per account.
    const MAX_RESIGN = 2000;
    const resignId = () => 'room-keys-resign:' + (getWebId() || '');
    async function resignStorageKey(sealer = _sealer) {
        return sealer ? RESIGN_SEALED_PREFIX + await sealer.tag(resignId()) : RESIGN_PREFIX + (getWebId() || '');
    }
    async function loadResign() {
        try {
            const me = getWebId();
            if (!me) return [];
            const key = await resignStorageKey(), raw = storage?.getItem(key);
            if (!raw) return [];
            let list;
            if (_sealer) {
                const opened = await _sealer.open(raw, 'room-keys-resign', key.slice(RESIGN_SEALED_PREFIX.length));
                list = opened?.webId === me ? opened.files : null;
            } else list = JSON.parse(raw);
            return Array.isArray(list) ? list.filter(f => f && typeof f.url === 'string' && typeof f.etag === 'string'
                && typeof f.hash === 'string' && typeof f.signer === 'string') : [];
        } catch { return []; }
    }
    async function saveResign(files) {
        if (_sealRequired && !_sealer) return false;
        const key = await resignStorageKey();
        if (!files.length) { storage?.removeItem(key); return true; }
        const list = files.slice(0, MAX_RESIGN);
        storage?.setItem(key, _sealer
            ? await _sealer.seal({ webId: getWebId(), files: list }, 'room-keys-resign', key.slice(RESIGN_SEALED_PREFIX.length))
            : JSON.stringify(list));
        return true;
    }

    /**
     * Before keys are replaced: list this account's key files in `containers`,
     * each read and verified against the signer published now. ok:false
     * (reason 'unavailable') when one cannot be read, so the replace can wait.
     */
    async function prepareResign(containers) {
        const me = getWebId();
        if (!me) return fail('unavailable');
        const files = [];
        const add = (container, name, file) => {
            if (file.ok && file.exists && file.etag) files.push({ url: url(container, name), container, name, etag: file.etag, hash: file.hash, signer: file.signer });
        };
        for (const container of new Set(containers)) {
            const current = await read(container, me, 'current');
            if (!current.ok && current.reason === 'unavailable') return current;
            if (!current.ok || !current.exists) continue;
            add(container, 'current', current);
            for (let epoch = 0; epoch <= current.record.epoch && files.length < MAX_RESIGN; epoch++) {
                const file = await read(container, me, String(epoch));
                if (!file.ok && file.reason === 'unavailable') return file;
                add(container, String(epoch), file);
            }
        }
        if (!(await saveResign(files))) return fail('locked');
        return { ok: true, files: files.length };
    }

    /** Forgets the re-sign list (the replace did not happen). */
    async function cancelResign() { await saveResign([]); }

    /**
     * Signs the listed files again with the current signer, each only while it
     * is byte-for-byte what was listed. A file that changed is dropped; one the
     * pod could not take stays listed. Nothing happens while the listed signer
     * is still the current one. Resolves { done, left }.
     */
    let resigning = null;
    function resignPending() {
        if (!resigning) resigning = (async () => {
            const files = await loadResign();
            const signer = getSigner();
            if (!files.length || !signer?.signerDid) return { done: 0, left: files.length };
            const left = [];
            let done = 0;
            for (const file of files) {
                if (file.signer === signer.signerDid) { left.push(file); continue; }
                let response;
                try { response = await fetch(file.url, { headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'error' }); }
                catch { left.push(file); continue; }
                if (response.status === 404) continue;
                if (!response.ok) { left.push(file); continue; }
                const text = await response.text();
                if ((response.headers?.get?.('etag') || null) !== file.etag || await sha256(text) !== file.hash) continue;
                let record;
                try { record = JSON.parse(text); } catch { continue; }
                if (await verifyRoomKeys(record) !== file.signer) continue;
                const { proof: _proof, pq_pub: _pqPub, pq_sig: _pqSig, ...plain } = record;
                const result = await write(file.container, file.name, plain, file.etag);
                if (result.ok) done++;
                else if (result.reason !== 'conflict') left.push(file);
            }
            await saveResign(left);
            return { done, left: left.length };
        })().finally(() => { resigning = null; });
        return resigning;
    }

    // `etag` undefined creates the file; an existing file must have one so a lost race is detected.
    async function write(container, name, record, etag) {
        if (etag === null) return fail('version_unavailable');
        const signer = getSigner();
        if (!signer?.privKey || !signer.signerDid) return fail('no_signer');
        const signed = { ...record, proof: await signRoomKeys(record, signer.privKey, signer.signerDid) };
        if (!signed.proof) return fail('no_signer');
        const pq = typeof getPqSigner === 'function' ? await getPqSigner() : null;
        if (pq?.pub && typeof pq.sign === 'function') {
            const pq_sig = await signRoomKeysPq(record, bytes => pq.sign(bytes, ROOM_KEYS_PQ_CONTEXT));
            if (pq_sig) { signed.pq_pub = pq.pub; signed.pq_sig = pq_sig; }
        }
        const body = JSON.stringify(signed);
        if (new TextEncoder().encode(body).length > MAX_KEY_FILE) return fail('too_many_members');
        let response;
        try {
            response = await fetch(url(container, name), { method: 'PUT', redirect: 'error', body,
                headers: { 'Content-Type': 'application/json', ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }) } });
        } catch { return fail('unavailable'); }
        if (response.status === 412) return fail('conflict', 412);
        return response.ok ? { ok: true } : fail('unavailable', response.status);
    }

    /** { ok, e2e, epoch, history, updated } for a room; e2e rooms with an unreadable key file report ok:false. */
    async function status(container, owner) {
        if (_sealRequired && !_sealer) return fail('locked');
        const current = await read(container, owner, 'current');
        if (!current.ok) return (await sticky(container)) ? { ...current, e2e: true } : current;
        if (!current.exists) return (await sticky(container)) ? { ...fail('keys_missing'), e2e: true } : { ok: true, e2e: false };
        await remember(container);
        const { epoch, history, updated } = current.record;
        return { ok: true, e2e: true, epoch, history, updated };
    }

    async function keyFor(container, owner, epoch) {
        const me = getWebId(), id = JSON.stringify([me, container, epoch]);
        if (keys.has(id)) return keys.get(id);
        const file = await read(container, owner, String(epoch));
        if (!file.ok || !file.exists || file.record.epoch !== epoch) return null;
        const key = await openWrap(file.record.wraps?.[me], { roomId: container, epoch, device: me });
        if (key) keys.set(id, key);
        return key;
    }

    /** Message content to write: plain for an unencrypted room, sealed otherwise. Throws when an encrypted room's key is unavailable. */
    async function seal(container, owner, messageId, content) {
        const state = await status(container, owner);
        if (state.ok && !state.e2e) return content;
        if (!state.ok) throw Error('room_key_unavailable');
        const key = await keyFor(container, owner, state.epoch);
        if (!key) throw Error('room_key_unavailable');
        return encryptRoomMessage({ roomId: container, epoch: state.epoch, key, messageId, sender: getWebId(), body: { text: content } });
    }

    /** The readable text of a room message, or null with `locked` when it is encrypted and cannot be opened here. */
    async function open(container, owner, { content, message_id: messageId, from_webid: sender }) {
        if (!parseRoomE2eContent(content)) return { text: content, encrypted: false };
        const body = await decryptRoomMessage(content, { roomId: container, messageId, sender, keyFor: epoch => keyFor(container, owner, epoch) });
        return typeof body?.text === 'string' ? { text: body.text, encrypted: true } : { text: null, encrypted: true, locked: true };
    }

    // Owner side. One write at a time per room; each step re-reads and retries on a lost race.
    function serial(container, run) {
        const previous = writes.get(container) || Promise.resolve();
        const next = previous.catch(() => {}).then(run);
        writes.set(container, next);
        next.finally(() => { if (writes.get(container) === next) writes.delete(container); }).catch(() => {});
        return next;
    }

    async function wrapsFor(container, epoch, key, members, existing = {}) {
        const wraps = {};
        for (const member of members) {
            const pub = member === getWebId() ? await myXwingPub() : await peerXwing(member);
            if (!pub) { if (existing[member]) wraps[member] = existing[member]; continue; }
            const fp = await fingerprint(pub);
            wraps[member] = existing[member]?.fp === fp ? existing[member]
                : { ...await wrapRoomKey({ roomId: container, epoch, key, device: member, xwingPub: pub }), fp };
        }
        return wraps;
    }
    const memberList = members => [...new Set([getWebId(), ...members])].slice(0, MAX_MEMBERS);

    async function newEpoch(container, epoch, history, members, previousEtag) {
        const key = createRoomEpochKey(), created = new Date(now()).toISOString();
        const file = { v: ROOM_E2E_VERSION, room: container, owner: getWebId(), epoch, history, created,
            wraps: await wrapsFor(container, epoch, key, memberList(members)) };
        const saved = await write(container, String(epoch), file, undefined);
        if (!saved.ok) return saved;
        const pointer = await write(container, 'current', { v: ROOM_E2E_VERSION, room: container, owner: getWebId(), epoch, history, updated: created }, previousEtag);
        if (!pointer.ok) return pointer;
        keys.set(JSON.stringify([getWebId(), container, epoch]), key);
        remember(container);
        return { ok: true, epoch };
    }

    // The owner made new keys without restoring the old ones: nobody accepts the
    // room's key files any more. A fresh key under the current signer opens the
    // room again for later messages. Nothing from the old files is reused but
    // their number and history choice.
    async function startOver(container, { epoch, history, etag }, members) {
        let saved;
        // A rotation that stopped half way may have left the next numbers taken.
        for (let next = epoch + 1; next <= epoch + 4; next++) {
            saved = await newEpoch(container, next, history, members, etag);
            if (saved.ok || saved.reason !== 'conflict') break;
        }
        return saved;
    }

    /** Owner: turn encryption on for a new room. */
    function create(container, { history = 'from_join', members = [] } = {}) {
        roomE2eSettings({ history });
        return serial(container, async () => {
            const current = await read(container, getWebId(), 'current');
            if (!current.ok) return current;
            if (current.exists) return { ok: true, epoch: current.record.epoch };
            return newEpoch(container, 0, history, members, undefined);
        });
    }

    /** Owner: a fresh key for the remaining members (after a removal, or on schedule). */
    function rotate(container, members) {
        return serial(container, async () => {
            const current = await read(container, getWebId(), 'current');
            if (!current.ok) return current;
            if (!current.exists) return fail('not_encrypted');
            return newEpoch(container, current.record.epoch + 1, current.record.history, members, current.etag);
        });
    }

    /** Owner: give current members the keys they may read, re-wrapping for changed member keys.
     *  Rotates when a key holder is no longer a member, and a week after the last key. */
    function sync(container, members) {
        return serial(container, async () => {
            const owner = getWebId(), current = await read(container, owner, 'current');
            if (current.replaced) return startOver(container, current.replaced, members);
            if (!current.ok || !current.exists) return current.ok ? { ok: true, e2e: false } : current;
            const { epoch, history, updated } = current.record;
            if (now() - Date.parse(updated) > ROOM_KEY_ROTATE_MS) return newEpoch(container, epoch + 1, history, members, current.etag);
            const everyone = memberList(members);
            // Someone holding the current key left or was removed: they get no later key.
            const latest = await read(container, owner, String(epoch));
            if (latest.ok && latest.exists && Object.keys(latest.record.wraps || {}).some(member => !everyone.includes(member))) {
                return newEpoch(container, epoch + 1, history, members, current.etag);
            }
            let added = 0;
            for (const n of epochsForNewMember(epoch, history).reverse()) {
                const file = await read(container, owner, String(n));
                if (!file.ok || !file.exists) { if (n === epoch) return file.ok ? fail('keys_missing') : file; continue; }
                const key = await keyFor(container, owner, n);
                if (!key) { if (n === epoch) return fail('owner_key_unavailable'); continue; }
                // Earlier epochs only gain members (shared history); the current one follows membership.
                const wanted = n === epoch ? everyone : everyone.filter(member => !file.record.wraps[member]);
                const wraps = n === epoch ? await wrapsFor(container, n, key, wanted, file.record.wraps)
                    : { ...file.record.wraps, ...await wrapsFor(container, n, key, wanted) };
                const same = JSON.stringify(Object.keys(wraps).sort().map(member => [member, wraps[member].fp]))
                    === JSON.stringify(Object.keys(file.record.wraps).sort().map(member => [member, file.record.wraps[member].fp]));
                if (same) continue;
                const { proof: _proof, ...record } = file.record;
                const saved = await write(container, String(n), { ...record, wraps }, file.etag);
                if (!saved.ok) return saved;
                added++;
            }
            return { ok: true, epoch, updated: added };
        });
    }

    function setSealer(sealer, { required = !!sealer } = {}) {
        _sealer = sealer || null;
        _sealRequired = !!sealer || !!required;
        if (_sealRequired && !_sealer) keys.clear();
    }

    // With the same sealer for both, only marks still stored plain are sealed.
    async function reseal(from, to) {
        if (!storage) return true;
        const leftovers = !!from && from === to;
        const lsKeys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(Boolean);
        const items = [];
        for (const k of lsKeys) {
            if (k.startsWith(STICKY_PREFIX)) {
                if (storage.getItem(k) === '1') items.push({ oldKey: k, container: k.slice(STICKY_PREFIX.length) });
            } else if (k.startsWith(SEALED_STICKY_PREFIX)) {
                if (leftovers) continue;
                if (!from) throw Error('room-e2e-reseal-locked');
                const tag = k.slice(SEALED_STICKY_PREFIX.length);
                const opened = await from.open(storage.getItem(k), 'room-e2e-sticky', tag);
                if (!opened?.container) throw Error('room-e2e-reseal-unreadable');
                items.push({ oldKey: k, container: opened.container });
            }
        }
        // Re-sign lists ("Replacing keys"), one per account.
        const lists = [];
        for (const k of lsKeys) {
            if (k.startsWith(RESIGN_PREFIX)) {
                try { lists.push({ oldKey: k, webId: k.slice(RESIGN_PREFIX.length), files: JSON.parse(storage.getItem(k)) }); }
                catch { storage.removeItem(k); }
            } else if (k.startsWith(RESIGN_SEALED_PREFIX)) {
                if (leftovers) continue;
                if (!from) throw Error('room-e2e-reseal-locked');
                const opened = await from.open(storage.getItem(k), 'room-keys-resign', k.slice(RESIGN_SEALED_PREFIX.length));
                if (!opened?.webId || !Array.isArray(opened.files)) throw Error('room-e2e-reseal-unreadable');
                lists.push({ oldKey: k, webId: opened.webId, files: opened.files });
            }
        }
        for (const { oldKey, webId, files } of lists) {
            const id = 'room-keys-resign:' + webId;
            const nextKey = to ? RESIGN_SEALED_PREFIX + await to.tag(id) : RESIGN_PREFIX + webId;
            storage.setItem(nextKey, to ? await to.seal({ webId, files }, 'room-keys-resign', nextKey.slice(RESIGN_SEALED_PREFIX.length)) : JSON.stringify(files));
            if (oldKey !== nextKey) storage.removeItem(oldKey);
        }
        for (const { oldKey, container } of items) {
            if (to) {
                const tag = await to.tag(container);
                const nextKey = SEALED_STICKY_PREFIX + tag;
                storage.setItem(nextKey, await to.seal({ container }, 'room-e2e-sticky', tag));
                if (oldKey !== nextKey) storage.removeItem(oldKey);
            } else {
                const nextKey = stickyKey(container);
                storage.setItem(nextKey, '1');
                if (oldKey !== nextKey) storage.removeItem(oldKey);
            }
        }
        return true;
    }

    return { status, keyFor, seal, open, create, rotate, sync, forget: () => keys.clear(), setSealer, reseal,
        prepareResign, resignPending, cancelResign };
}
