// Replace my keys: this account's signed room entries (message proofs, delete
// tombstones, signed changes such as reactions and deletes) are listed while the
// old signer is published and signed again with the new one. Planted or changed
// entries signed by the old signer are never signed again or accepted.
import { describe, it, expect, beforeEach } from 'vitest';
import { createRoomResign, signedEntries, entrySigner, RESIGN_LIMITS } from './room-resign.js';
import { appendOps, deleteOps, dayFileAt, messageIriAt, parseLongChatJsonLd, verifyLongChatMessages, P } from './longchat.js';
import { changeOps, applyMessageChanges } from './room-changes.js';
import { signLongChat, signLongChatDelete, signLongChatChange, signRoomPins, verifyRoomPins } from './dmsig.js';
import { CONTAINS_PRED } from './ldn.js';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58encode(bytes) {
    let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
    const digits = [0];
    for (let i = zeros; i < bytes.length; i++) {
        let carry = bytes[i];
        for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
        while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    let s = ''; for (let k = 0; k < zeros; k++) s += '1';
    for (let q = digits.length - 1; q >= 0; q--) s += B58[digits[q]];
    return s;
}
async function makeSigner() {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const mc = new Uint8Array(2 + raw.length); mc[0] = 0xed; mc[1] = 0x01; mc.set(raw, 2);
    return { privKey: kp.privateKey, signerDid: 'did:key:z' + b58encode(mc) };
}

const ALICE = 'https://alice.pod/profile/card#me';
const BOB = 'https://bob.pod/profile/card#me';
const rootOf = (webId) => new URL(webId).origin + '/';
const OWN = 'https://alice.pod/proxion/rooms/r1/';
const FOREIGN = 'https://bob.pod/proxion/rooms/r2/';
const DAY = '2026-12-20T10:00:00.000Z';

// A fake Solid pod: day files as JSON-LD node maps, containers listed from the
// day files, PATCH (SPARQL INSERT DATA) with If-Match on the ETag.
function unescapeLiteral(s) {
    return s.replace(/\\(["\\nrt])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t' })[c] || c);
}
function createPod() {
    const files = new Map();   // url -> { nodes: Map(id -> node), version }
    const raw = new Map();     // url -> { text, version }: plain JSON files (pins.json)
    const log = [];
    const control = { failPatch: 0, conflictOnce: false, unreadable: new Set() };
    const file = (url) => {
        if (!files.has(url)) files.set(url, { nodes: new Map(), version: 1 });
        return files.get(url);
    };
    function addTriple(url, triple) {
        const m = /^<([^>]*)> (a|<[^>]*>) (.*) \.$/.exec(triple.trim());
        if (!m) throw Error('unparsed triple ' + triple);
        const [, s, p, o] = m;
        const doc = file(url);
        if (!doc.nodes.has(s)) doc.nodes.set(s, { '@id': s });
        const node = doc.nodes.get(s);
        if (p === 'a') { node['@type'] = [...(node['@type'] || []), o.slice(1, -1)]; return; }
        const pred = p.slice(1, -1);
        let value;
        if (o.startsWith('<')) value = { '@id': o.slice(1, -1) };
        else if (o.startsWith('"')) value = { '@value': unescapeLiteral(/^"((?:[^"\\]|\\.)*)"/.exec(o)[1]) };
        else value = { '@value': Number(o) };
        node[pred] = [...(node[pred] || []), value];
    }
    const write = (url, triples) => { for (const t of triples) addTriple(url, t); file(url).version++; };
    const etag = (url) => `"${files.get(url).version}-application/ld+json"`;
    const response = (status, body = '', headers = {}) => ({
        ok: status >= 200 && status < 300, status, text: async () => body,
        headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    });
    async function fetch(url, opts = {}) {
        const method = opts.method || 'GET';
        log.push({ method, url, headers: opts.headers || {} });
        if (control.unreadable.has(url) || [...control.unreadable].some(prefix => prefix.endsWith('/') && url.startsWith(prefix))) return response(503);
        if (method === 'GET' && url.endsWith('/')) {
            const kids = new Set();
            for (const key of files.keys()) {
                if (!key.startsWith(url)) continue;
                const rest = key.slice(url.length), cut = rest.indexOf('/');
                kids.add(url + (cut >= 0 ? rest.slice(0, cut + 1) : rest));
            }
            if (!kids.size) return response(404);
            return response(200, JSON.stringify([{ '@id': url, [CONTAINS_PRED]: [...kids].map(id => ({ '@id': id })) }]));
        }
        if (raw.has(url) || (method === 'PUT' && url.endsWith('.json'))) {
            const doc = raw.get(url);
            const tag = doc && `"${doc.version}-application/json"`;
            if (method === 'GET') return doc ? response(200, doc.text, { etag: tag }) : response(404);
            if (method === 'PUT') {
                if (opts.headers?.['If-Match'] !== tag) return response(412);
                raw.set(url, { text: opts.body, version: doc.version + 1 });
                return response(205);
            }
        }
        if (method === 'GET') {
            if (!files.has(url)) return response(404);
            return response(200, JSON.stringify([...files.get(url).nodes.values()]), { etag: etag(url) });
        }
        if (method === 'PATCH') {
            if (!files.has(url)) return response(404);
            if (control.failPatch > 0) { control.failPatch--; return response(503); }
            if (control.conflictOnce) { control.conflictOnce = false; write(url, []); return response(412); }
            if (opts.headers?.['If-Match'] !== etag(url)) return response(412);
            const body = /INSERT DATA \{\n([\s\S]*)\n\}/.exec(opts.body)[1];
            write(url, body.split('\n').map(line => line.trim()).filter(Boolean));
            return response(205);
        }
        return response(405);
    }
    const putRaw = (url, text) => raw.set(url, { text, version: (raw.get(url)?.version || 0) + 1 });
    return { files, raw, putRaw, fetch, write, log, control, json: (url) => [...files.get(url).nodes.values()] };
}

async function postMessage(pod, container, id, maker, signer, content = 'hello ' + id) {
    const iri = messageIriAt(container, id, DAY);
    const msg = { id: iri, created: DAY, content, maker, from_display_name: '' };
    const proof = await signLongChat(msg, signer.privKey, signer.signerDid);
    pod.write(dayFileAt(container, DAY), appendOps({ channelIri: container + 'index.ttl#this', messageIri: iri, content, createdIso: DAY, makerIri: maker, proof }).inserts);
    return iri;
}
async function tombstone(pod, container, iri, signer, deletedIso = '2026-12-20T11:00:00.000Z') {
    const proof = await signLongChatDelete({ iri, deletedIso }, signer.privKey, signer.signerDid);
    pod.write(dayFileAt(container, DAY), deleteOps({ messageIri: iri, deletedIso, proof }).inserts);
}
let changeCount = 0;
async function change(pod, container, target, actor, kind, content, signer) {
    const op = { id: `${dayFileAt(container, DAY)}#change-${++changeCount}`, target, actor, kind, content,
        created: new Date(Date.parse('2026-12-20T12:00:00.000Z') + changeCount).toISOString(), previous: '' };
    op.proof = await signLongChatChange(op, signer.privKey, signer.signerDid);
    pod.write(dayFileAt(container, DAY), changeOps(op).inserts);
    return op;
}

// What another member sees: messages and changes checked against the signers published now.
async function memberView(pod, container, published, owner = ALICE) {
    const json = pod.json(dayFileAt(container, DAY));
    const trust = { fetchPeerSigner: async (root) => ({ signer: published[root] }), peerPodRoot: rootOf, ownerWebId: owner };
    const messages = await verifyLongChatMessages(parseLongChatJsonLd(json), trust);
    await applyMessageChanges(messages, json, trust);
    return Object.fromEntries(messages.map(m => [m.message_id, m]));
}

function memoryStorage() {
    const map = new Map();
    return { get length() { return map.size; }, key: (i) => [...map.keys()][i] ?? null,
        getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

describe('room re-sign after Replace my keys', () => {
    let pod, oldSigner, newSigner, bobSigner, attacker, published, current, resign, storage;
    beforeEach(async () => {
        pod = createPod();
        [oldSigner, newSigner, bobSigner, attacker] = await Promise.all([makeSigner(), makeSigner(), makeSigner(), makeSigner()]);
        published = { [rootOf(ALICE)]: oldSigner.signerDid, [rootOf(BOB)]: bobSigner.signerDid };
        current = oldSigner;
        storage = memoryStorage();
        resign = createRoomResign({ fetch: pod.fetch, getWebId: () => ALICE, getSigner: () => current,
            fetchPeerSigner: async (root) => ({ signer: published[root] }), peerPodRoot: rootOf,
            isOwnContainer: (c) => c.startsWith(rootOf(ALICE)), storage });
    });
    const replace = () => { current = newSigner; published[rootOf(ALICE)] = newSigner.signerDid; };

    it('lists only this account\'s entries that verify for the published signer', async () => {
        const mine = await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        const bobs = await postMessage(pod, OWN, 'm2', BOB, bobSigner);
        await tombstone(pod, OWN, mine, oldSigner);
        await change(pod, OWN, bobs, ALICE, 'react', '👍', oldSigner);
        await change(pod, OWN, bobs, BOB, 'react', '🎉', bobSigner);
        await postMessage(pod, OWN, 'm3', ALICE, attacker);   // not the published signer
        const entries = signedEntries(pod.json(dayFileAt(OWN, DAY)), ALICE);
        expect(entries.map(e => e.kind).sort()).toEqual(['change', 'delete', 'message', 'message']);
        const result = await resign.prepare([{ container: OWN }]);
        expect(result).toMatchObject({ ok: true, files: 1, entries: 3, skipped: 0, truncated: false });
        expect(await resign.pending()).toBe(1);
    });

    it('signs messages, delete tombstones and reactions again, so another member still sees them', async () => {
        const kept = await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        const gone = await postMessage(pod, OWN, 'm2', ALICE, oldSigner, 'private text');
        const bobs = await postMessage(pod, OWN, 'm3', BOB, bobSigner);
        await tombstone(pod, OWN, gone, oldSigner);
        await change(pod, OWN, bobs, ALICE, 'react', '👍', oldSigner);
        const edited = await postMessage(pod, OWN, 'm4', ALICE, oldSigner, 'first');
        await change(pod, OWN, edited, ALICE, 'edit', 'second', oldSigner);
        const changeDeleted = await postMessage(pod, OWN, 'm5', ALICE, oldSigner, 'also private');
        await change(pod, OWN, changeDeleted, ALICE, 'delete', '', oldSigner);
        const before = await memberView(pod, OWN, published);
        expect(before.m2.deleted && before.m5.deleted && before.m1.sender_verified).toBe(true);

        expect((await resign.prepare([{ container: OWN }])).ok).toBe(true);
        replace();
        // Without the re-sign the old proofs no longer count.
        const unsigned = await memberView(pod, OWN, published);
        expect([unsigned.m1.sender_verified, unsigned.m2.deleted, unsigned.m5.deleted, unsigned.m3.reactions['👍']]).toEqual([false, false, false, undefined]);
        expect(unsigned.m4.content).toBe('first');

        expect(await resign.resignPending()).toEqual({ done: 8, left: 0 });
        const patch = pod.log.filter(r => r.method === 'PATCH');
        expect(patch).toHaveLength(1);
        expect(patch[0].headers['If-Match']).toMatch(/^"\d+-/);
        const after = await memberView(pod, OWN, published);
        expect(after.m1.sender_verified).toBe(true);
        expect(after.m2).toMatchObject({ deleted: true, content: '' });
        expect(after.m5).toMatchObject({ deleted: true, content: '' });
        expect(after.m3.reactions).toEqual({ '👍': [ALICE] });
        expect(after.m4.content).toBe('second');
        expect(after.m3.sender_verified).toBe(true);
        expect(kept).toBeTruthy();
        expect(await resign.pending()).toBe(0);
        // Nothing is listed twice: a second run has nothing to do.
        expect(await resign.resignPending()).toEqual({ done: 0, left: 0 });
    });

    it('re-signs in rooms on another pod this account writes to, and skips one it cannot read', async () => {
        const mine = await postMessage(pod, FOREIGN, 'f1', ALICE, oldSigner);
        await tombstone(pod, FOREIGN, mine, oldSigner);
        pod.control.unreadable.add('https://carol.pod/proxion/rooms/r3/');
        const result = await resign.prepare([{ container: FOREIGN }, { container: 'https://carol.pod/proxion/rooms/r3/' }]);
        expect(result).toMatchObject({ ok: true, files: 1, entries: 2, skipped: 1 });
        replace();
        await resign.resignPending();
        const view = await memberView(pod, FOREIGN, published, BOB);
        expect(view.f1.deleted).toBe(true);
    });

    it('keeps entries still waiting from an earlier replace, and a cancelled replace lists nothing new', async () => {
        const iri = await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        await tombstone(pod, OWN, iri, oldSigner);
        await resign.prepare([{ container: OWN }]);
        replace();
        pod.control.failPatch = 1;
        expect(await resign.resignPending()).toEqual({ done: 0, left: 1 });
        // A second replace before the pod took the first one.
        await postMessage(pod, OWN, 'm2', ALICE, newSigner);
        expect(await resign.prepare([{ container: OWN }])).toMatchObject({ ok: true, entries: 1 });
        expect(await resign.pending()).toBe(2);
        await resign.cancel();
        expect(await resign.pending()).toBe(1);
        const third = await makeSigner();
        current = third; published[rootOf(ALICE)] = third.signerDid;
        expect(await resign.resignPending()).toEqual({ done: 2, left: 0 });
        expect((await memberView(pod, OWN, published)).m1).toMatchObject({ deleted: true, sender_verified: true });
    });

    it('stops when this account\'s own pod cannot be read, and when the published signer is unknown', async () => {
        await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        pod.control.unreadable.add(OWN);
        expect(await resign.prepare([{ container: OWN }])).toMatchObject({ ok: false, reason: 'unavailable' });
        pod.control.unreadable.clear();
        delete published[rootOf(ALICE)];
        expect(await resign.prepare([{ container: OWN }])).toMatchObject({ ok: false, reason: 'unavailable' });
    });

    it('never signs again or accepts a planted entry signed by the old signer', async () => {
        await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        const victim = await postMessage(pod, OWN, 'm2', BOB, bobSigner);
        await resign.prepare([{ container: OWN }]);
        // Whoever holds the stolen backup plants entries after the list was made.
        const planted = await postMessage(pod, OWN, 'p1', ALICE, oldSigner, 'forged');
        await tombstone(pod, OWN, planted, oldSigner);
        await change(pod, OWN, victim, ALICE, 'react', '💩', oldSigner);
        replace();
        await resign.resignPending();
        const view = await memberView(pod, OWN, published);
        expect(view.m1.sender_verified).toBe(true);
        expect(view.p1).toMatchObject({ sender_verified: false, deleted: false });
        expect(view.m2.reactions).toEqual({});
        // The reading hook does not accept it either.
        const plantedEntry = signedEntries(pod.json(dayFileAt(OWN, DAY)), ALICE).find(e => e.subject === planted && e.kind === 'message');
        expect(await resign.accepts(plantedEntry, oldSigner.signerDid)).toBe(false);
    });

    it('does not sign an entry whose bytes changed since it was listed', async () => {
        const iri = await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        await tombstone(pod, OWN, iri, oldSigner);
        await resign.prepare([{ container: OWN }]);
        // The owner's Write rewrote the tombstone's date (another payload, same proof).
        const node = pod.files.get(dayFileAt(OWN, DAY)).nodes.get(iri);
        node[P.dateDeleted] = [{ '@value': '2026-12-20T11:30:00.000Z' }];
        node[P.content] = [{ '@value': 'changed' }];
        pod.write(dayFileAt(OWN, DAY), []);
        replace();
        expect(await resign.resignPending()).toEqual({ done: 0, left: 0 });
        expect(pod.log.some(r => r.method === 'PATCH')).toBe(false);
        const view = await memberView(pod, OWN, published);
        expect(view.m1).toMatchObject({ deleted: false, sender_verified: false });
    });

    it('waits while the listed signer is still current, retries a lost If-Match race, and keeps what the pod refused', async () => {
        const iri = await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        await tombstone(pod, OWN, iri, oldSigner);
        await resign.prepare([{ container: OWN }]);
        expect(await resign.resignPending()).toEqual({ done: 0, left: 1 });
        replace();
        pod.control.failPatch = 1;
        expect(await resign.resignPending()).toEqual({ done: 0, left: 1 });
        pod.control.conflictOnce = true;
        expect(await resign.resignPending()).toEqual({ done: 2, left: 0 });
        expect((await memberView(pod, OWN, published)).m1.deleted).toBe(true);
    });

    it('reads a listed entry as before until it is signed again, only for the listed signer', async () => {
        const iri = await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        await tombstone(pod, OWN, iri, oldSigner);
        await resign.prepare([{ container: OWN }]);
        current = newSigner;
        published[rootOf(ALICE)] = newSigner.signerDid;
        pod.control.failPatch = 100;
        const json = pod.json(dayFileAt(OWN, DAY));
        const entries = signedEntries(json, ALICE);
        const del = entries.find(e => e.kind === 'delete');
        expect(await entrySigner(del)).toBe(oldSigner.signerDid);
        expect(await resign.accepts(del, oldSigner.signerDid)).toBe(true);
        expect(await resign.accepts(del, attacker.signerDid)).toBe(false);
        const own = await verifyLongChatMessages(parseLongChatJsonLd(json), {
            fetchPeerSigner: async (root) => ({ signer: published[root] }), peerPodRoot: rootOf,
            acceptRetired: (entry, signer) => resign.accepts(entry, signer) });
        expect(own[0]).toMatchObject({ deleted: true, sender_verified: true });
    });

    it('signs the pins of an own room again, only while the file is the listed one', async () => {
        const target = await postMessage(pod, OWN, 'm1', ALICE, oldSigner);
        const snapshot = { v: 1, index: OWN + 'pins.json', owner: ALICE, revision: 'rev1', updated: '2026-12-20T13:00:00.000Z',
            pins: [{ target, created: '2026-12-20T13:00:00.000Z', id: 'pin1' }] };
        pod.putRaw(OWN + 'pins.json', JSON.stringify({ ...snapshot, proof: await signRoomPins(snapshot, oldSigner.privKey, oldSigner.signerDid) }));
        // A joined room's pins belong to its owner: not listed.
        const foreignPins = { ...snapshot, index: FOREIGN + 'pins.json' };
        pod.putRaw(FOREIGN + 'pins.json', JSON.stringify({ ...foreignPins, proof: await signRoomPins(foreignPins, oldSigner.privKey, oldSigner.signerDid) }));
        await postMessage(pod, FOREIGN, 'f1', ALICE, oldSigner);
        expect(await resign.prepare([{ container: OWN }, { container: FOREIGN }])).toMatchObject({ ok: true, files: 3 });
        replace();
        expect(await resign.resignPending()).toEqual({ done: 3, left: 0 });
        const put = pod.log.filter(r => r.method === 'PUT');
        expect(put.map(r => [r.url, r.headers['If-Match']])).toEqual([[OWN + 'pins.json', '"1-application/json"']]);
        const saved = JSON.parse(pod.raw.get(OWN + 'pins.json').text);
        expect({ ...saved, proof: undefined }).toEqual({ ...snapshot, proof: undefined });
        expect(await verifyRoomPins(saved)).toBe(newSigner.signerDid);

        // Pins planted (or changed) after the list was made are not signed again.
        current = oldSigner; published[rootOf(ALICE)] = oldSigner.signerDid;
        pod.putRaw(OWN + 'pins.json', JSON.stringify({ ...snapshot, proof: await signRoomPins(snapshot, oldSigner.privKey, oldSigner.signerDid) }));
        await resign.prepare([{ container: OWN }]);
        const planted = { ...snapshot, revision: 'rev2', pins: [] };
        pod.putRaw(OWN + 'pins.json', JSON.stringify({ ...planted, proof: await signRoomPins(planted, oldSigner.privKey, oldSigner.signerDid) }));
        replace();
        await resign.resignPending();
        expect(await verifyRoomPins(JSON.parse(pod.raw.get(OWN + 'pins.json').text))).toBe(oldSigner.signerDid);
    });

    it('bounds the work and keeps the list sealed', async () => {
        for (let i = 0; i < 5; i++) await postMessage(pod, OWN, 'b' + i, ALICE, oldSigner);
        const small = createRoomResign({ fetch: pod.fetch, getWebId: () => ALICE, getSigner: () => current,
            fetchPeerSigner: async (root) => ({ signer: published[root] }), peerPodRoot: rootOf, storage,
            limits: { ...RESIGN_LIMITS, entries: 3 } });
        expect(await small.prepare([{ container: OWN }])).toMatchObject({ ok: true, entries: 3, truncated: true });
        const sealer = {
            tag: async (s) => 'T' + s.length,
            seal: async (value, purpose, tag) => 'sealed:' + JSON.stringify({ value, purpose, tag }),
            open: async (raw, purpose, tag) => { const o = JSON.parse(raw.slice(7)); return o.purpose === purpose && o.tag === tag ? o.value : null; },
        };
        expect(await small.reseal(null, sealer)).toBe(true);
        small.setSealer(sealer);
        expect([...Array(storage.length).keys()].map(i => storage.key(i))).toEqual(['proxion_room_resign_s:T' + ('room-resign:' + ALICE).length]);
        expect(storage.getItem(storage.key(0)).startsWith('sealed:')).toBe(true);
        expect(await small.pending()).toBe(1);
        small.setSealer(null, { required: true });
        expect(await small.prepare([{ container: OWN }])).toMatchObject({ ok: false, reason: 'locked' });
    });
});
