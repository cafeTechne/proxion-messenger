// Replace my keys (docs/KEY_BACKUP.md, "Replacing keys"): this account's signed
// entries in room day files (YYYY/MM/DD/chat.ttl), signed again for the new
// signer.
//
// Entries: a message's proof (sec:proofValue, or px:resignProof from an earlier
// replace), a delete tombstone's px:deleteProof, and a signed change
// (px:changePayload: edit, delete, reaction, vote). Day files are shared by all
// members, who only hold Append, so nothing is rewritten: signing again appends
// one statement per entry with the same fields under the new signer (a second
// px:resignProof, px:deleteProof or px:changePayload on the same node), in one
// PATCH per day file with If-Match, so it lands only on the version just read.
//
// `prepare(rooms)` runs before the new keys are stored, while the old signer is
// still published: it reads the day files of each room, keeps the entries of
// this account whose proof verifies for the published signer, and stores a
// sealed list of day file URL, signer and the SHA-256 of each entry's exact
// signed fields and proof. `resignPending()` signs exactly those entries again
// with the current signer, each only while it is still in the file unchanged;
// what the pod does not take stays listed and is tried again at a later start.
// `accepts()` lets this browser read a listed entry before it is signed again.
// An entry signed by the old signer that is not listed is never accepted.
//
// The pins of this account's own rooms (pins.json, one owner-signed file) are
// listed the same way as room key files (room-e2e-keys.js): URL, ETag, SHA-256
// of the exact bytes and signer, and signed again with PUT If-Match while they
// are byte for byte the listed file.
import { parseLongChatJsonLd, P, iriRef, escapeTurtleLiteral, proofSignerOf } from './longchat.js';
import { parseMessageChanges, CHANGE_PAYLOAD } from './room-changes.js';
import {
    verifyLongChatProof, verifyLongChatDeleteProof, verifyLongChatChange,
    signLongChat, signLongChatDelete, signLongChatChange, signRoomPins, verifyRoomPins,
} from './dmsig.js';
import { normalizePinSnapshot } from './room-pins.js';
import { parseInboxListing } from './ldn.js';
import { buildN3Patch, buildSparqlUpdate, patchFormatFor, MAX_CHAT_DAY_BYTES } from './podroomio.js';

const PREFIX = 'proxion_room_resign:';
const SEALED_PREFIX = 'proxion_room_resign_s:';
const PURPOSE = 'room-resign';
// Bounds on the work of one replace. Rooms are read newest day first; what is
// past a bound is not listed and keeps its old proof.
export const RESIGN_LIMITS = Object.freeze({
    rooms: 200, daysPerRoom: 400, days: 1500, bytes: 48 * 1024 * 1024, entries: 4000, parallel: 4, attempts: 3,
});
const MAX_LISTING_BYTES = 512 * 1024;
const MAX_PINS_BYTES = 65536;
const PINS = 'pins.json';
const fail = (reason, status = 0) => ({ ok: false, reason, status });

async function sha256(text) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
const sorted = value => Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));

/** The hash an entry is listed under: its kind, node, signed fields and proof. */
export function entryHash({ kind, subject, payload, proof }) {
    return sha256(JSON.stringify([kind, subject, sorted(payload), proof]));
}

const messagePayload = m => ({ id: m.iri, created: m.timestamp || '', content: m.content || '',
    maker: m.from_webid, from_display_name: m.from_display_name || '' });

/**
 * The signed entries of `me` in a parsed day file (JSON-LD), proofs not yet
 * checked: messages by `me`, every delete tombstone (a room owner deletes
 * others' messages too; the signer check keeps only this account's), and
 * changes whose actor is `me`. With `signers`, only proofs that name one of
 * them are kept, so values planted on the node cost no signature check.
 */
export function signedEntries(json, me, signers = null) {
    const out = [];
    const named = proof => !signers || signers.includes(proofSignerOf(proof));
    for (const m of parseLongChatJsonLd(json)) {
        if (!m.iri) continue;
        if (m.from_webid === me) {
            for (const proof of (m.proofs || []).filter(named)) out.push({ kind: 'message', subject: m.iri, payload: messagePayload(m), proof });
        }
        for (const deletedIso of m.deleted_ats || []) {
            for (const proof of (m.delete_proofs || []).filter(named)) out.push({ kind: 'delete', subject: m.iri, payload: { iri: m.iri, deletedIso }, proof });
        }
    }
    for (const change of parseMessageChanges(json)) {
        if (change.actor !== me || !named(change.proof)) continue;
        const { proof, ...payload } = change;
        out.push({ kind: 'change', subject: change.id, payload, proof });
    }
    return out;
}

/** The signer did:key an entry's proof verifies for, or null. */
export async function entrySigner({ kind, payload, proof }) {
    try {
        if (kind === 'message') return await verifyLongChatProof(payload, proof);
        if (kind === 'delete') return await verifyLongChatDeleteProof(payload, proof);
        if (kind === 'change') return await verifyLongChatChange({ ...payload, proof });
    } catch { /* not a valid proof */ }
    return null;
}

async function signEntry({ kind, payload }, signer) {
    if (kind === 'message') return signLongChat(payload, signer.privKey, signer.signerDid);
    if (kind === 'delete') return signLongChatDelete(payload, signer.privKey, signer.signerDid);
    return signLongChatChange(payload, signer.privKey, signer.signerDid);
}

/** The statement that adds the new proof to the entry's node. */
function resignTriple({ kind, subject, payload }, proof) {
    if (kind === 'change') {
        return `${iriRef(subject)} ${iriRef(CHANGE_PAYLOAD)} "${escapeTurtleLiteral(JSON.stringify({ ...payload, proof }))}" .`;
    }
    const predicate = kind === 'message' ? P.resignProof : P.deleteProof;
    return `${iriRef(subject)} ${iriRef(predicate)} "${escapeTurtleLiteral(proof)}" .`;
}

export function createRoomResign({ fetch, getWebId, getSigner, fetchPeerSigner, peerPodRoot, isOwnContainer = () => false,
    storage = globalThis.localStorage, limits = RESIGN_LIMITS, now = () => Date.now() }) {
    let _sealer = null, _sealRequired = false, _cache = null, _kept = [];
    const id = () => 'room-resign:' + (getWebId() || '');
    const storageKey = async () => (_sealer ? SEALED_PREFIX + await _sealer.tag(id()) : PREFIX + (getWebId() || ''));

    // The list: [{ url, signer, hashes: [hex] }], one per account.
    async function load() {
        const me = getWebId();
        if (!me) return [];
        if (_cache?.webId === me && _cache.sealer === _sealer) return _cache.files;
        let files = [];
        try {
            const key = await storageKey(), raw = storage?.getItem(key);
            if (raw) {
                let list;
                if (_sealer) {
                    const opened = await _sealer.open(raw, PURPOSE, key.slice(SEALED_PREFIX.length));
                    list = opened?.webId === me ? opened.files : null;
                } else list = JSON.parse(raw);
                files = Array.isArray(list) ? list.filter(f => f && typeof f.url === 'string' && typeof f.signer === 'string'
                    && (f.pins ? typeof f.etag === 'string' && typeof f.hash === 'string'
                        : Array.isArray(f.hashes) && f.hashes.every(h => typeof h === 'string'))) : [];
            }
        } catch { files = []; }
        _cache = { webId: me, sealer: _sealer, files };
        return files;
    }
    async function save(files) {
        if (_sealRequired && !_sealer) return false;
        const me = getWebId();
        if (!me) return false;
        const key = await storageKey();
        const list = files.filter(f => f.pins || f.hashes.length);
        _cache = { webId: me, sealer: _sealer, files: list };
        if (!list.length) { storage?.removeItem(key); return true; }
        storage?.setItem(key, _sealer
            ? await _sealer.seal({ webId: me, files: list }, PURPOSE, key.slice(SEALED_PREFIX.length))
            : JSON.stringify(list));
        return true;
    }

    async function readJson(url, accept) {
        let response;
        try { response = await fetch(url, { headers: { Accept: accept }, cache: 'no-store', redirect: 'error' }); }
        catch { return fail('unavailable'); }
        if (response.status === 404) return { ok: true, missing: true };
        if (response.status === 401 || response.status === 403) return fail('forbidden', response.status);
        if (!response.ok) return fail('unavailable', response.status);
        const text = await response.text();
        if (text.length > Math.max(MAX_CHAT_DAY_BYTES, MAX_LISTING_BYTES)) return fail('too_large');
        try {
            return { ok: true, json: JSON.parse(text), text, bytes: text.length,
                etag: response.headers?.get?.('etag') || null, acceptPatch: response.headers?.get?.('accept-patch') || null };
        } catch { return fail('invalid'); }
    }

    async function children(url, pattern) {
        const listing = await readJson(url, 'application/ld+json');
        if (!listing.ok) return listing;
        if (listing.missing) return { ok: true, urls: [] };
        const urls = parseInboxListing(listing.json, url)
            .filter(child => child.startsWith(url) && pattern.test(child.slice(url.length)))
            .sort().reverse();
        return { ok: true, urls };
    }

    // The day files of a room, newest first, at most `max`.
    async function dayFiles(container, max) {
        const out = [];
        const years = await children(container, /^\d{4}\/$/);
        if (!years.ok) return years;
        for (const year of years.urls) {
            const months = await children(year, /^\d{2}\/$/);
            if (!months.ok) return months;
            for (const month of months.urls) {
                const days = await children(month, /^\d{2}\/$/);
                if (!days.ok) return days;
                for (const day of days.urls) {
                    out.push(day + 'chat.ttl');
                    if (out.length >= max) return { ok: true, urls: out, truncated: true };
                }
            }
        }
        return { ok: true, urls: out, truncated: false };
    }

    // An owner-signed pins.json, verified like the room's members read it.
    async function readPins(container, me) {
        const file = await readJson(container + PINS, 'application/json');
        if (!file.ok || file.missing) return file;
        if (file.bytes > MAX_PINS_BYTES) return { ok: true, missing: true };
        const snapshot = normalizePinSnapshot(file.json, container, me);
        const signer = snapshot ? await verifyRoomPins(snapshot) : null;
        return { ...file, snapshot, signer, hash: await sha256(file.text) };
    }

    async function resignPins(file, signer, me) {
        const container = file.url.slice(0, -PINS.length);
        const pins = await readPins(container, me);
        if (!pins.ok) return pins.reason === 'unavailable' ? { keep: true } : { drop: true };
        if (pins.missing || pins.etag !== file.etag || pins.hash !== file.hash || pins.signer !== file.signer) return { drop: true };
        const { proof: _proof, ...snapshot } = pins.snapshot;
        const proof = await signRoomPins(snapshot, signer.privKey, signer.signerDid);
        if (!proof) return { keep: true };
        let response;
        try {
            response = await fetch(file.url, { method: 'PUT', redirect: 'error', body: JSON.stringify({ ...snapshot, proof }),
                headers: { 'Content-Type': 'application/json', 'If-Match': file.etag } });
        } catch { return { keep: true }; }
        if (response.ok) return { drop: true, done: 1 };
        return response.status === 412 || [401, 403, 404].includes(response.status) ? { drop: true } : { keep: true };
    }

    async function pool(items, worker) {
        let next = 0;
        const run = async () => { while (next < items.length) { const i = next++; await worker(items[i], i); } };
        await Promise.all(Array.from({ length: Math.min(limits.parallel, items.length) }, run));
    }

    /**
     * Before keys are replaced: list this account's signed entries in the day
     * files of `rooms` ([{ container }]), each verified against the signer
     * published now. ok:false ('unavailable') when this account's own pod
     * cannot be read, so the replace can wait; a room on another pod that
     * cannot be read is skipped. The pins of this account's own rooms are
     * listed too. Resolves { ok, files, entries, skipped, truncated }.
     */
    async function prepare(rooms) {
        const me = getWebId();
        const root = me && peerPodRoot(me);
        if (!me || !root) return fail('unavailable');
        const published = await fetchPeerSigner(root, { fresh: true }).catch(() => null);
        const trusted = published?.signer;
        if (typeof trusted !== 'string' || !trusted) return fail('unavailable');
        // Entries still waiting from an earlier replace stay listed.
        const kept = (await load()).filter(f => f.signer !== trusted);
        const files = [];
        let entries = 0, bytes = 0, days = 0, skipped = 0, truncated = false;
        const seen = new Set();
        for (const room of (rooms || []).slice(0, limits.rooms)) {
            const container = room?.container;
            if (typeof container !== 'string' || !container.endsWith('/') || seen.has(container)) continue;
            seen.add(container);
            const own = isOwnContainer(container);
            const roomDays = Math.min(limits.daysPerRoom, limits.days - days);
            if (roomDays <= 0) { truncated = true; break; }
            if (own) {
                const pins = await readPins(container, me);
                if (!pins.ok && pins.reason === 'unavailable') return fail('unavailable', pins.status);
                if (pins.ok && !pins.missing && pins.etag && pins.signer === trusted) {
                    files.push({ url: container + PINS, signer: trusted, etag: pins.etag, hash: pins.hash, pins: true });
                }
            }
            const listed = await dayFiles(container, roomDays);
            if (!listed.ok) { if (own) return fail('unavailable', listed.status); skipped++; continue; }
            if (listed.truncated) truncated = true;
            days += listed.urls.length;
            const roomFiles = [];
            let unreadable = null;
            await pool(listed.urls, async (url, index) => {
                if (unreadable || bytes >= limits.bytes || entries >= limits.entries) { truncated = true; return; }
                const day = await readJson(url, 'application/ld+json');
                // A day file that is too large or not JSON-LD is past the bounds; any
                // other failure means the room cannot be read now.
                if (!day.ok && (day.reason === 'too_large' || day.reason === 'invalid')) { truncated = true; return; }
                if (!day.ok) { unreadable = day; return; }
                if (day.missing) return;
                bytes += day.bytes;
                const hashes = [];
                for (const entry of signedEntries(day.json, me, [trusted])) {
                    if (entries + hashes.length >= limits.entries) { truncated = true; break; }
                    if (await entrySigner(entry) !== trusted) continue;
                    const hash = await entryHash(entry);
                    if (!hashes.includes(hash)) hashes.push(hash);
                }
                entries += hashes.length;
                if (hashes.length) roomFiles[index] = { url, signer: trusted, hashes };
            });
            if (unreadable) { if (own) return fail('unavailable', unreadable.status); skipped++; continue; }
            files.push(...roomFiles.filter(Boolean));
        }
        if (!(await save([...kept, ...files]))) return fail('locked');
        _kept = kept;
        return { ok: true, files: files.length, entries, skipped, truncated };
    }

    /** Forgets what `prepare` listed (the replace did not happen). */
    async function cancel() { await save(_kept); _kept = []; }

    async function resignFile(file, signer, me) {
        for (let attempt = 0; attempt < limits.attempts; attempt++) {
            const day = await readJson(file.url, 'application/ld+json');
            if (!day.ok) return day.reason === 'forbidden' || day.reason === 'too_large' || day.reason === 'invalid' ? { drop: true } : { keep: true };
            if (day.missing) return { drop: true };
            if (!day.etag) return { keep: true };
            const all = signedEntries(day.json, me, [signer.signerDid, file.signer]);
            // Entries already signed by the current signer (an earlier attempt landed).
            const done = new Set();
            for (const entry of all) {
                if (await entrySigner(entry) === signer.signerDid) done.add(JSON.stringify([entry.kind, entry.subject, sorted(entry.payload)]));
            }
            const inserts = [], matched = new Set();
            for (const entry of all) {
                const hash = await entryHash(entry);
                if (!file.hashes.includes(hash) || matched.has(hash)) continue;
                if (await entrySigner(entry) !== file.signer) continue;
                matched.add(hash);
                if (done.has(JSON.stringify([entry.kind, entry.subject, sorted(entry.payload)]))) continue;
                const proof = await signEntry(entry, signer);
                if (!proof) return { keep: true };
                inserts.push(resignTriple(entry, proof));
            }
            // A listed entry that is gone or changed is not signed again.
            if (!inserts.length) return { drop: true, done: matched.size };
            const ops = { inserts };
            const format = patchFormatFor(day.acceptPatch);
            let response;
            try {
                response = await fetch(file.url, {
                    method: 'PATCH', redirect: 'error', body: format === 'n3' ? buildN3Patch(ops) : buildSparqlUpdate(ops),
                    headers: { 'Content-Type': format === 'n3' ? 'text/n3' : 'application/sparql-update', 'If-Match': day.etag },
                });
            } catch { return { keep: true }; }
            if (response.status === 412) continue;
            if (response.ok) return { drop: true, done: matched.size };
            if ([401, 403, 404, 409, 415, 422].includes(response.status)) return { drop: true };
            return { keep: true };
        }
        return { keep: true };
    }

    /**
     * Signs the listed entries again with the current signer, one PATCH per day
     * file. A file whose listed signer is still the current one waits. A file
     * the pod did not take stays listed. Resolves { done, left }.
     */
    let resigning = null;
    function resignPending() {
        if (!resigning) resigning = (async () => {
            const me = getWebId();
            const files = await load();
            const signer = getSigner();
            if (!me || !files.length || !signer?.privKey || !signer.signerDid) return { done: 0, left: files.length };
            const left = [];
            let done = 0;
            await pool(files, async (file) => {
                if (file.signer === signer.signerDid) { left.push(file); return; }
                const result = await (file.pins ? resignPins(file, signer, me) : resignFile(file, signer, me));
                done += result.done || 0;
                if (result.keep) left.push(file);
            });
            if (getWebId() === me) await save(left);
            return { done, left: left.length };
        })().finally(() => { resigning = null; });
        return resigning;
    }

    // Read hook: a listed entry by a signer this account no longer publishes,
    // still byte for byte the one listed, reads as before until it is signed again.
    let lastNudge = 0;
    async function accepts(entry, signer) {
        if (!signer || !entry?.subject || !entry.payload || typeof entry.proof !== 'string') return false;
        const files = await load();
        if (!files.length) return false;
        const hash = await entryHash(entry);
        const listed = files.some(f => !f.pins && f.signer === signer && f.hashes.includes(hash));
        if (listed && now() - lastNudge > 60000) { lastNudge = now(); resignPending().catch(() => {}); }
        return listed;
    }

    /** The signers of the listed entries: a proof naming another needs no check. */
    async function signers() {
        return new Set((await load()).filter(f => !f.pins).map(f => f.signer));
    }

    function setSealer(sealer, { required = !!sealer } = {}) {
        _sealer = sealer || null;
        _sealRequired = !!sealer || !!required;
        _cache = null;
    }

    // With the same sealer for both, only lists still stored plain are sealed.
    async function reseal(from, to) {
        if (!storage) return true;
        const leftovers = !!from && from === to;
        const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(Boolean);
        const lists = [];
        for (const k of keys) {
            if (k.startsWith(PREFIX)) {
                try { lists.push({ oldKey: k, webId: k.slice(PREFIX.length), files: JSON.parse(storage.getItem(k)) }); }
                catch { storage.removeItem(k); }
            } else if (k.startsWith(SEALED_PREFIX)) {
                if (leftovers) continue;
                if (!from) throw Error('room-resign-reseal-locked');
                const opened = await from.open(storage.getItem(k), PURPOSE, k.slice(SEALED_PREFIX.length));
                if (!opened?.webId || !Array.isArray(opened.files)) throw Error('room-resign-reseal-unreadable');
                lists.push({ oldKey: k, webId: opened.webId, files: opened.files });
            }
        }
        for (const { oldKey, webId, files } of lists) {
            const nextKey = to ? SEALED_PREFIX + await to.tag('room-resign:' + webId) : PREFIX + webId;
            storage.setItem(nextKey, to ? await to.seal({ webId, files }, PURPOSE, nextKey.slice(SEALED_PREFIX.length)) : JSON.stringify(files));
            if (oldKey !== nextKey) storage.removeItem(oldKey);
        }
        _cache = null;
        return true;
    }

    return { prepare, cancel, resignPending, accepts, signers, setSealer, reseal, pending: async () => (await load()).length };
}
