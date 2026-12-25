// Member-only discovery on the room owner's pod. The roster has a separate,
// owner-controlled resource; writable beacons never establish room membership.
import { accessControlUrl, detectAclModel, buildAcpAcr } from './acl.js';
import { isStrongEtag } from './room-membership.js';
import { validateWebId, SAFE_ID_RE } from './podroomio.js';
import { peerPodRootFromWebId } from './webdm.js';
import { isPeerPodRootAllowed } from './ssrf.js';
import { sha256Hex } from './podio.js';
import { parseInboxListing } from './ldn.js';
import { signRoomVoice, verifyRoomVoice } from './dmsig.js';

export const ROOM_VOICE_LIMIT = 8;
export const ROOM_VOICE_TTL = 20000;
export function roomVoiceUrls(room) {
    if (!room || !SAFE_ID_RE.test(room.roomId) || !validateWebId(room.owner)) return null;
    const root = peerPodRootFromWebId(room.owner);
    if (!root || room.container !== `${root}proxion/rooms/${room.roomId}/`) return null;
    return { roster: `${root}rooms/${room.roomId}/voice.json`, beacons: `${room.container}voice/` };
}
export function validVoicePresence(doc, room, now = Date.now()) {
    return doc?.v === 1 && doc.kind === 'presence' && doc.roomId === room.roomId && doc.owner === room.owner
        && validateWebId(doc.webid) && typeof doc.session === 'string' && SAFE_ID_RE.test(doc.session)
        && Number.isSafeInteger(doc.started) && Number.isSafeInteger(doc.updated)
        && doc.started <= doc.updated && doc.started > 0 && doc.updated > now - ROOM_VOICE_TTL
        && doc.updated <= now + 5000 && doc.active === true;
}

export function createRoomVoiceIo({ fetch, getSession, getSigner, fetchPeerSigner }) {
    const capture = () => ({ ...getSession() });
    const current = s => s?.ready && getSession().ready && s.id === getSession().id
        && s.webId === getSession().webId && s.root === getSession().root;
    const safe = (room, s) => current(s) && roomVoiceUrls(room)
        && isPeerPodRootAllowed(peerPodRootFromWebId(room.owner), s.root);
    const failure = (status = 0) => ({ ok: false, status });

    async function request(url, options, s) {
        if (!current(s)) throw Error('account_changed');
        const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000), ...options });
        if (!current(s)) throw Error('account_changed');
        return response;
    }
    async function readJson(url, s, max = 65536) {
        try {
            const res = await request(url, { headers: { Accept: 'application/ld+json, application/json' } }, s);
            if (!res.ok) return failure(res.status);
            if (Number(res.headers?.get('content-length')) > max) return failure();
            let text;
            if (res.body?.getReader) {
                const reader = res.body.getReader(), decoder = new TextDecoder();
                let size = 0; text = '';
                try {
                    for (;;) {
                        const chunk = await reader.read();
                        if (chunk.done) break;
                        size += chunk.value.byteLength;
                        if (size > max) { await reader.cancel(); return failure(); }
                        text += decoder.decode(chunk.value, { stream: true });
                    }
                    text += decoder.decode();
                } finally { reader.releaseLock(); }
            } else text = await res.text();
            if (!current(s) || new TextEncoder().encode(text).length > max) return failure();
            return { ok: true, doc: JSON.parse(text), etag: res.headers?.get('etag') };
        } catch { return failure(); }
    }
    async function sign(doc, s) {
        const signer = getSigner();
        if (!current(s) || !signer?.privKey || !signer.signerDid) return null;
        const proof = await signRoomVoice(doc, signer.privKey, signer.signerDid);
        return current(s) && proof ? { ...doc, proof } : null;
    }
    async function authentic(doc, webid, s) {
        const signer = await verifyRoomVoice(doc);
        if (!signer || !current(s) || !validateWebId(webid)
            || !isPeerPodRootAllowed(peerPodRootFromWebId(webid), s.root)) return false;
        const published = await fetchPeerSigner(peerPodRootFromWebId(webid));
        return current(s) && published?.signer === signer;
    }
    async function policy(url, members, owner, modes, s, version) {
        for (let attempt = 0; attempt < 5; attempt++) {
            const head = await request(url, { method: 'HEAD' }, s);
            const link = head.headers?.get('link');
            const acl = accessControlUrl(link, url) || url + '.acl';
            if (new URL(acl).origin !== new URL(s.root).origin) return false;
            const model = detectAclModel(link, acl) || 'wac';
            const aclHead = await request(acl, { method: 'HEAD' }, s);
            const headers = { 'Content-Type': 'text/turtle' };
            if (aclHead.status === 404) headers['If-None-Match'] = '*';
            else if (aclHead.ok && isStrongEtag(aclHead.headers?.get('etag'))) headers['If-Match'] = aclHead.headers.get('etag');
            else return false;
            if (version && !await version.check()) return false;
            const inherited = url.endsWith('/') ? `acl:default <${url}>; ` : '';
            let body = model === 'acp' ? buildAcpAcr(owner, members, url, modes)
                : '@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n'
                    + `<#owner> a acl:Authorization; acl:agent <${owner}>; acl:accessTo <${url}>; ${inherited}acl:mode acl:Read, acl:Write, acl:Control.\n`
                    + (members.length ? `<#members> a acl:Authorization; acl:agent ${members.map(w => `<${w}>`).join(', ')}; acl:accessTo <${url}>; ${inherited}acl:mode ${modes}.\n` : '');
            if (version) body += `\n<#version> <https://proxion.dev/vocab/v1#descriptorVersion> ${JSON.stringify(version.etag)}.\n`;
            const saved = await request(acl, { method: 'PUT', headers, body }, s);
            if (saved.status === 412) continue;
            return saved.ok;
        }
        return false;
    }
    async function provision(desc, version = null) {
        const s = capture(), room = { roomId: desc.room_id, owner: desc.owner, container: `${s.root}proxion/rooms/${desc.room_id}/` };
        if (!safe(room, s) || s.webId !== desc.owner || version && !isStrongEtag(version.etag)) return false;
        const urls = roomVoiceUrls(room);
        const members = desc.closed ? [desc.owner] : [...new Set(desc.members.filter(m => !m.banned).map(m => m.webid))];
        if (members.length > 500 || !members.every(validateWebId)) return false;
        try {
            if (version && !await version.check()) return false;
            const made = await request(urls.beacons, { method: 'PUT', headers: { 'Content-Type': 'text/turtle', 'If-None-Match': '*',
                Link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' }, body: '' }, s);
            if (!(made.ok || [405, 409, 412].includes(made.status))) return false;
            if (!made.ok && !(await request(urls.beacons, { method: 'HEAD' }, s)).ok) return false;
            // Write no member data into a public/writable roster resource. Its
            // owner-only parent applies until the explicit read policy is saved.
            const roster = await sign({ v: 1, kind: 'roster', roomId: room.roomId, owner: room.owner,
                members, closed: !!desc.closed, revision: version?.etag || crypto.randomUUID(), limit: ROOM_VOICE_LIMIT }, s);
            if (!roster) return false;
            const previous = await request(urls.roster, { method: 'HEAD' }, s);
            const headers = { 'Content-Type': 'application/json' };
            if (previous.status === 404) headers['If-None-Match'] = '*';
            else if (previous.ok && isStrongEtag(previous.headers?.get('etag'))) headers['If-Match'] = previous.headers.get('etag');
            else return false;
            if (version && !await version.check()) return false;
            const stored = await request(urls.roster, { method: 'PUT', headers, body: JSON.stringify(roster) }, s);
            if (!stored.ok) return false;
            if (!await policy(urls.roster, members.filter(w => w !== desc.owner), desc.owner, 'acl:Read', s, version)) return false;
            return await policy(urls.beacons, members.filter(w => w !== desc.owner), desc.owner, 'acl:Read, acl:Write', s, version);
        } catch { return false; }
    }
    async function readRoster(room) {
        const s = capture(); if (!safe(room, s)) return failure();
        const result = await readJson(roomVoiceUrls(room).roster, s);
        if (!result.ok) return result;
        const d = result.doc;
        if (d?.v !== 1 || d.kind !== 'roster' || d.roomId !== room.roomId || d.owner !== room.owner
            || !Array.isArray(d.members) || d.members.length > 500 || !d.members.every(validateWebId)
            || !d.members.includes(room.owner) || !await authentic(d, room.owner, s)) return failure();
        return { ok: true, roster: d };
    }
    async function writePresence(room, doc) {
        const s = capture(); if (!safe(room, s) || doc.webid !== s.webId) return false;
        try {
            const published = await fetchPeerSigner(s.root);
            if (!current(s) || published?.signer !== getSigner()?.signerDid) return false;
            const signed = await sign(doc, s); if (!signed) return false;
            const url = roomVoiceUrls(room).beacons + await sha256Hex(s.webId) + '.json';
            // A leave's final beacon can land between a rejoin's read and its
            // write. On a conflict, read again and reapply the same rules
            // instead of failing the join.
            for (let attempt = 0; attempt < 3; attempt++) {
                const previous = await readJson(url, s);
                const headers = { 'Content-Type': 'application/json' };
                if (previous.status === 404) headers['If-None-Match'] = '*';
                else if (previous.ok && isStrongEtag(previous.etag)) {
                    const other = previous.doc;
                    // A delayed heartbeat or leave cannot overwrite a newer
                    // device session. Conditional replacement closes the read race.
                    if (other?.session !== doc.session && (doc.active === false
                        || other?.active === true && other.started >= doc.started)) return false;
                    // A heartbeat still in flight never revives a session that left.
                    if (other?.session === doc.session && other.active === false && doc.active) return false;
                    headers['If-Match'] = previous.etag;
                } else return false;
                const saved = await request(url, { method: 'PUT', headers, body: JSON.stringify(signed) }, s);
                if (saved.status !== 412) return saved.ok;
            }
            return false;
        } catch { return false; }
    }
    async function readPeers(room, roster) {
        const s = capture(); if (!safe(room, s)) return failure();
        const url = roomVoiceUrls(room).beacons, listing = await readJson(url, s, 512 * 1024);
        if (!listing.ok) return listing;
        const listed = new Set(parseInboxListing(listing.doc, url));
        // Only current roster members have a valid beacon slot. Retained old
        // or fabricated files cannot consume a fixed first-page read budget.
        const urls = (await Promise.all(roster.members.map(async webid => url + await sha256Hex(webid) + '.json'))).filter(u => listed.has(u));
        const peers = [];
        for (let n = 0; n < urls.length; n += 8) {
            await Promise.all(urls.slice(n, n + 8).map(async address => {
                const result = await readJson(address, s), doc = result.doc;
                if (!result.ok || !validVoicePresence(doc, room) || !roster.members.includes(doc.webid)
                    || address !== url + await sha256Hex(doc.webid) + '.json' || !await authentic(doc, doc.webid, s)) return;
                peers.push(doc);
            }));
        }
        return current(s) ? { ok: true, peers } : failure();
    }
    async function signSignal(doc) { return sign(doc, capture()); }
    async function verifySignal(doc) { return authentic(doc, doc?.from_webid, capture()); }
    return { provision, readRoster, readPeers, writePresence, signSignal, verifySignal };
}
