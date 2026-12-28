// podroomio.js: pod room I/O (Long Chat, room descriptor, members, type index)
// over an injected fetch.
//
// A pod room is a Solid Long Chat in its owner's pod that members append to.
// The browser build runs this over its Solid session (pod.js wraps one
// instance). The desktop app runs another instance over its gateway's pod
// bridge (crossrooms.js), so a room hosted in either build reads and writes the
// same way, with the same proofs.
//
//   createPodRoomIo({ fetch, isLoggedIn, storageRoot, webId, getSigner, fetchPeerSigner })
//     fetch(url, opts)        -> Response-like ({ ok, status, headers.get, text, json })
//     isLoggedIn()            -> whether the fetch is authenticated
//     storageRoot()           -> our pod storage root (ends with '/'), or null
//     webId()                 -> our WebID, or null
//     getSigner()             -> { privKey, signerDid } for Long Chat proofs, or null
//     fetchPeerSigner(root)   -> a maker's published signer (podio podFetchPeerSigner)
//     acceptRetired(entry, signer) -> optional: an entry listed before a key replace (room-resign.js)
//     retiredSigners()        -> optional: the signers of those entries (a Set)

import { parsePoll, POLL_EMOJI } from './polls.js';
import { createPodPins } from './room-pins.js';
import { isPeerPodRootAllowed } from './ssrf.js';
import {
    chatRootUrl, indexUrlAt, channelIriAt, dayFileAt, messageIriAt,
    buildIndexTurtle, appendOps, buildChatAcl, roomIdFromChatContainer,
    parseLongChatJsonLd, verifyLongChatMessages, createProofBudget,
} from './longchat.js';
import { signLongChat, signLongChatChange } from './dmsig.js';
import { applyMessageChanges, changeOps, isReactionChange, isRoomReaction, MAX_SEALED_EDIT_BYTES } from './room-changes.js';
import { peerPodRootFromWebId } from './webdm.js';
import {
    buildEmptyTypeIndex, buildRegisterPatch, buildDeregisterPatch,
    parsePublicTypeIndex, parseRegisteredContainers,
} from './typeindex.js';
import { parseRoomDescriptor } from './roomdesc.js';
import { accessControlUrl, detectAclModel, buildAcpAcr } from './acl.js';
import { publicReadAclBody } from './podio.js';
import { parseInboxListing } from './ldn.js';
import { isStrongEtag } from './room-membership.js';

export const SAFE_ID_RE = /^[\w-]{1,128}$/;
// Foreign Long Chat reads are on attacker-supplied URLs and bodies: bound how
// large a day file we parse.
export const MAX_CHAT_DAY_BYTES = 512 * 1024;
const MAX_POD_JSON_BYTES = 65536;
const MAX_POD_LISTING_BYTES = 512 * 1024;

function _sameOrigin(a, b) {
    try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

// A chat container URL must be an absolute http(s) URL ending in '/', with no
// fragment/query/whitespace or traversal. Mirrors solidchat.isValidChatContainer.
export function isValidChatContainer(url) {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url) || !url.endsWith('/')) return false;
    if (/[\s?#]/.test(url) || url.includes('..')) return false;
    try { new URL(url); return true; } catch { return false; }
}

export function validateWebId(wid) {
    if (typeof wid !== 'string') return false;
    if (/[<>"{}|\\^`\s]/.test(wid)) return false;
    try {
        const url = new URL(wid);
        return url.protocol === 'https:' || (url.protocol === 'http:'
            && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    } catch {
        return false;
    }
}

export function buildWacAcl(ownerWebId, memberWebIds, containerUrl) {
    if (!validateWebId(ownerWebId)) throw new Error('Invalid owner WebID');
    const validMembers = (memberWebIds || []).filter(validateWebId);
    const memberLines = validMembers.map((wid) => `    acl:agent <${wid}>;`).join('\n');
    const memberBlock = validMembers.length > 0
        ? `\n<#members>\n    a acl:Authorization;\n${memberLines}\n    acl:accessTo <${containerUrl}>;\n    acl:default <${containerUrl}>;\n    acl:mode acl:Read.`
        : '';
    return (
        `@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n\n` +
        `<#owner>\n    a acl:Authorization;\n    acl:agent <${ownerWebId}>;\n` +
        `    acl:accessTo <${containerUrl}>;\n    acl:default <${containerUrl}>;\n` +
        `    acl:mode acl:Read, acl:Write, acl:Control.` +
        memberBlock + '\n'
    );
}

// ── Generic RDF PATCH (R101.3) ───────────────────────────────────────────────
// N3 Patch is the Solid-Protocol-mandated PATCH format (SPARQL Update is only
// recommended), so negotiate on the resource's Accept-Patch and prefer N3 Patch
// where advertised. `inserts`/`deletes`/`where` are arrays of triple strings.
export function buildSparqlUpdate({ inserts = [], deletes = [], where = [] }) {
    if (where.length) {
        const parts = [];
        if (deletes.length) parts.push(`DELETE {\n  ${deletes.join('\n  ')}\n}`);
        if (inserts.length) parts.push(`INSERT {\n  ${inserts.join('\n  ')}\n}`);
        parts.push(`WHERE {\n  ${where.join('\n  ')}\n}`);
        return parts.join('\n') + '\n';
    }
    const ops = [];
    if (deletes.length) ops.push(`DELETE DATA {\n  ${deletes.join('\n  ')}\n}`);
    if (inserts.length) ops.push(`INSERT DATA {\n  ${inserts.join('\n  ')}\n}`);
    return ops.join(' ;\n') + '\n';
}

export function buildN3Patch({ inserts = [], deletes = [], where = [] }) {
    const clauses = ['[] a solid:InsertDeletePatch'];
    if (where.length)   clauses.push(`  solid:where { ${where.join(' ')} }`);
    if (deletes.length) clauses.push(`  solid:deletes { ${deletes.join(' ')} }`);
    if (inserts.length) clauses.push(`  solid:inserts { ${inserts.join(' ')} }`);
    return `@prefix solid: <http://www.w3.org/ns/solid/terms#>.\n` + clauses.join(';\n') + '.\n';
}

/** Prefer N3 Patch when the server advertises it in Accept-Patch, else SPARQL. Pure. */
export function patchFormatFor(acceptPatch) {
    return (acceptPatch && /text\/n3/i.test(acceptPatch)) ? 'n3' : 'sparql';
}

// Marker for a room message this device cannot open; rendering.js shows a
// localized notice in its place (the same marker DMs use, see e2e-secondary.js).
export const ROOM_UNDECRYPTABLE = '[could not decrypt]';

export function createPodRoomIo({ fetch, isLoggedIn, storageRoot, webId, getSigner = () => null, fetchPeerSigner, roomCrypto = null, acceptRetired = null, retiredSigners = null, transientRetryMs = [250, 1000] }) {
    // Writes that are safe to repeat (a whole-document rewrite, an exact
    // DELETE DATA) are retried after a gateway or pod 502/503/504 or a network
    // error, a bounded number of times, so one dropped connection does not
    // leave a room deletion half done.
    async function _retryTransient(send) {
        for (let attempt = 0; ; attempt++) {
            let res = null, error = null;
            try { res = await send(); } catch (err) { error = err; }
            const transient = error || (res && [502, 503, 504].includes(res.status));
            if (!transient || attempt >= transientRetryMs.length) {
                if (error) throw error;
                return res;
            }
            await new Promise(resolve => setTimeout(resolve, transientRetryMs[attempt]));
        }
    }
    // The owner of a room container: the caller's when given, ours for a room in our pod.
    const roomOwner = (containerUrl, owner) => owner || (_root() && String(containerUrl).startsWith(_root()) ? webId() : null);
    async function sealRoomText(containerUrl, owner, messageId, text) {
        return roomCrypto ? roomCrypto.seal(containerUrl, roomOwner(containerUrl, owner), messageId, text) : text;
    }
    async function openRoomText(containerUrl, owner, message) {
        if (!roomCrypto) return message.content;
        const opened = await roomCrypto.open(containerUrl, roomOwner(containerUrl, owner), message).catch(() => ({ text: null }));
        return typeof opened?.text === 'string' ? opened.text : ROOM_UNDECRYPTABLE;
    }
    const _loggedIn = () => { try { return !!isLoggedIn(); } catch { return false; } };
    const _root = () => storageRoot() || null;
    const _peerRootAllowed = (url) => isPeerPodRootAllowed(url, _root());   // SSRF gate

    async function _fetchJsonCapped(url, opts = {}, maxBytes = MAX_POD_JSON_BYTES) {
        const res = await fetch(url, opts);
        if (!res || !res.ok) return null;
        const len = Number(res.headers?.get?.('content-length'));
        if (Number.isFinite(len) && len > maxBytes) return null;
        if (typeof res.text === 'function') {
            const text = await res.text();
            if (text.length > maxBytes) return null;
            return JSON.parse(text);
        }
        return await res.json();
    }

    // The access-control resource for a URL and the server's model, from the Link
    // header, falling back to the WAC '.acl' convention.
    async function discoverAccessControl(resourceUrl) {
        try {
            const res = await fetch(resourceUrl, { method: 'HEAD' });
            const link = (res && res.headers && res.headers.get) ? res.headers.get('link') : null;
            const url = accessControlUrl(link, resourceUrl);
            if (url) return { url, model: detectAclModel(link, url) || 'wac' };
        } catch (_) { /* fall through to the convention */ }
        return { url: resourceUrl + '.acl', model: 'wac' };
    }

    /** PATCH an RDF resource, negotiating N3 Patch vs SPARQL Update from Accept-Patch. */
    async function podRdfPatch(resourceUrl, ops, isCurrent = () => true) {
        if (!isCurrent()) return null;
        let acceptPatch = null;
        try {
            const res = await fetch(resourceUrl, { method: 'HEAD', redirect: 'error' });
            acceptPatch = res?.headers?.get?.('accept-patch') || null;
        } catch (_) { /* default to SPARQL below */ }
        if (!isCurrent()) return null;
        const fmt = patchFormatFor(acceptPatch);
        const body = fmt === 'n3' ? buildN3Patch(ops) : buildSparqlUpdate(ops);
        const ct = fmt === 'n3' ? 'text/n3' : 'application/sparql-update';
        // A PATCH is state-changing, so it must never be replayed against a host a peer
        // pod redirects us to; refuse the redirect the way the peer read paths do.
        return fetch(resourceUrl, {
            method: 'PATCH', headers: { 'Content-Type': ct }, body, redirect: 'error',
        });
    }

    // ── Public type index (R70 D) ──
    // A chat we host is Long-Chat-readable, but another app cannot FIND it without
    // the URL unless it is registered in the pod's public type index.

    /** The public type index IRI linked from ANY WebID's profile, or null. */
    async function podReadPublicTypeIndexUrlFor(wid) {
        if (!wid || !_loggedIn()) return null;
        try {
            const json = await _fetchJsonCapped(wid, { headers: { Accept: 'application/ld+json' }, redirect: 'error' }, MAX_POD_LISTING_BYTES);
            if (!json) return null;
            const url = parsePublicTypeIndex(json, wid);
            // The publicTypeIndex value is attacker-controlled even for a legit WebID, and
            // it is fetched next with our authenticated session; only follow one that is on
            // the profile's own origin and clears the SSRF gate.
            if (!url || !_sameOrigin(url, wid) || !_peerRootAllowed(url)) return null;
            return url;
        } catch (err) {
            console.warn('[pod] podReadPublicTypeIndexUrlFor failed:', err);
            return null;
        }
    }

    /**
     * Ensure a public type index exists and is linked from the WebID card; return its
     * URL (or null if we could not establish one). Best-effort: if the profile PATCH
     * is refused, we still return the index we created so our own reads/writes work,
     * but discovery by other apps needs the profile link.
     */
    async function podEnsurePublicTypeIndex() {
        const existing = await podReadPublicTypeIndexUrlFor(webId());
        if (existing) return existing;
        const root = _root();
        const me = webId();
        if (!root || !me) return null;
        const indexUrl = `${root}settings/publicTypeIndex.ttl`;
        try {
            // Create the index document (CSS creates intermediate containers on PUT).
            // Never over an existing one: a profile read that failed must not wipe
            // the registrations other apps made there.
            const put = await fetch(indexUrl, {
                method: 'PUT',
                headers: { 'Content-Type': 'text/turtle', 'If-None-Match': '*' },
                body: buildEmptyTypeIndex(),
            });
            const existed = !!(put && put.status === 412);
            if (!existed && (!put || !put.ok)) return null;
            // Make it PUBLIC-readable: it is the *public* type index, and discovery by
            // another app/person only works if they can actually read it. Owner keeps
            // full control. Without this the index is owner-only and discovery silently
            // fails cross-identity.
            if (!existed) try {
                const { url: idxAclUrl, model } = await discoverAccessControl(indexUrl);
                await fetch(idxAclUrl, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'text/turtle' },
                    body: publicReadAclBody(model, indexUrl, me),
                });
            } catch (err) {
                console.warn('[pod] type index public ACL failed:', err);
            }
            // Link it from the profile so other apps can discover it (R101.3: N3 Patch
            // when the server advertises it, else SPARQL Update).
            try {
                await podRdfPatch(me.split('#')[0], {
                    inserts: [`<${me}> <http://www.w3.org/ns/solid/terms#publicTypeIndex> <${indexUrl}> .`],
                });
            } catch (err) {
                console.warn('[pod] type index created but profile link failed:', err);
            }
            return indexUrl;
        } catch (err) {
            console.warn('[pod] podEnsurePublicTypeIndex failed:', err);
            return null;
        }
    }

    /** Register a chat container as a meeting:LongChat instance (discoverable). */
    async function podRegisterChat(containerUrl) {
        if (!containerUrl || !_loggedIn()) return false;
        const indexUrl = await podEnsurePublicTypeIndex();
        if (!indexUrl) return false;
        try {
            const res = await fetch(indexUrl, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/sparql-update' },
                body: buildRegisterPatch({ indexUrl, containerUrl }),
            });
            return !!(res && res.ok);
        } catch (err) {
            console.warn('[pod] podRegisterChat failed:', err);
            return false;
        }
    }

    /** Remove a chat container's registration from the public type index. */
    // Owner: erase a deleted room's folder and everything in it. The descriptor
    // goes last, so a run that stops part way is picked up again. Only URLs
    // inside the room's own folder are ever removed.
    async function podEraseRoom(roomId) {
        const root = _root();
        if (!SAFE_ID_RE.test(roomId || '') || !root || !_loggedIn()) return false;
        const container = chatRootUrl(root, roomId), descriptor = container + 'room.json';
        let budget = 20000;
        const drop = async (url) => {
            const res = await fetch(url, { method: 'DELETE', redirect: 'error' });
            return res.ok || res.status === 404 || res.status === 410;
        };
        const empty = async (url, depth) => {
            // A large folder is listed again until nothing is left.
            for (let pass = 0; pass < 20 && depth < 8; pass++) {
                const res = await fetch(url, { headers: { Accept: 'application/ld+json' }, cache: 'no-store', redirect: 'error' });
                if (res.status === 404) return true;
                if (!res.ok) return false;
                const children = parseInboxListing(await res.json(), url).filter(child => child !== descriptor
                    && child !== url && child.startsWith(url) && !/(^|\/)\.\.?(\/|$)|%2e|[?#]/i.test(child.slice(url.length)));
                if (!children.length) return true;
                for (const child of children) {
                    if (--budget < 0) return false;
                    if (child.endsWith('/') && !(await empty(child, depth + 1))) return false;
                    if (!(await drop(child))) return false;
                }
            }
            return false;
        };
        try {
            return await empty(container, 0) && await drop(descriptor) && await drop(container);
        } catch (err) {
            console.warn('[pod] podEraseRoom failed:', err);
            return false;
        }
    }

    async function podDeregisterChat(containerUrl) {
        if (!containerUrl || !_loggedIn()) return false;
        const indexUrl = (await podReadPublicTypeIndexUrlFor(webId())) || (_root() && `${_root()}settings/publicTypeIndex.ttl`);
        if (!indexUrl) return true;   // no pod index to update
        try {
            const res = await _retryTransient(() => fetch(indexUrl, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/sparql-update' },
                body: buildDeregisterPatch({ indexUrl, containerUrl }),
            }));
            return !!(res && (res.ok || res.status === 404));
        } catch (err) {
            console.warn('[pod] podDeregisterChat failed:', err);
            return false;
        }
    }

    /** Chat containers registered for meeting:LongChat in our public type index. */
    async function podListRegisteredChats() {
        if (!_loggedIn()) return [];
        const owner = webId(), root = _root();
        const current = () => _loggedIn() && webId() === owner && _root() === root;
        // Creation can succeed even when the profile refuses the discovery link.
        // Read the same fallback index used by podEnsurePublicTypeIndex after a
        // reload instead of making that successful registration unreachable.
        const indexUrl = (await podReadPublicTypeIndexUrlFor(owner)) || (root && `${root}settings/publicTypeIndex.ttl`);
        if (!current()) return [];
        if (!indexUrl) return [];
        try {
            const json = await _fetchJsonCapped(indexUrl, { headers: { Accept: 'application/ld+json' }, redirect: 'error' }, MAX_POD_LISTING_BYTES);
            if (!current()) return [];
            if (!json) return [];
            return parseRegisteredContainers(json);
        } catch (err) {
            console.warn('[pod] podListRegisteredChats failed:', err);
            return [];
        }
    }

    // ── Room descriptor ──

    /**
     * Write the canonical room descriptor to rooms/{id}/room.json. Fills in the
     * Long Chat pointer from the room id when the caller omitted it, so the
     * descriptor points at the same container the type index registers.
     */
    async function podWriteRoomDescriptor(descriptor) {
        const roomId = descriptor && descriptor.room_id;
        if (!roomId || !SAFE_ID_RE.test(roomId) || !_loggedIn()) return false;
        const root = _root();
        if (!root) return false;
        const doc = { ...descriptor };
        if (!doc.long_chat) doc.long_chat = chatRootUrl(root, roomId);
        try {
            const res = await fetch(`${root}rooms/${roomId}/room.json`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(doc),
            });
            return !!(res && res.ok);
        } catch (err) {
            console.warn('[pod] podWriteRoomDescriptor failed:', err);
            return false;
        }
    }

    /** Read + parse the canonical room descriptor of a room we host, or null. */
    async function podReadRoomDescriptor(roomId) {
        if (!SAFE_ID_RE.test(roomId)) return null;
        const root = _root();
        if (!root || !_loggedIn()) return null;
        try {
            const res = await fetch(`${root}rooms/${roomId}/room.json`, {
                headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'error',
            });
            if (!res || !res.ok) return null;
            const text = await res.text();
            if (text.length > 65536) return null;
            return parseRoomDescriptor(JSON.parse(text));
        } catch (err) {
            console.warn('[pod] podReadRoomDescriptor failed:', err);
            return null;
        }
    }

    /** A fresh descriptor and its HTTP version, bound to this pod and room. */
    async function podReadRoomDescriptorVersion(roomId) {
        const root = _root();
        if (!SAFE_ID_RE.test(roomId) || !root || !_loggedIn()) return { ok: false, status: 0 };
        const url = `${root}rooms/${roomId}/room.json`;
        try {
            const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'error' });
            const status = res?.status || 0;
            if (status === 404) return { ok: true, status, roomId, url, missing: true, descriptor: null, etag: null };
            if (!res?.ok) return { ok: false, status };
            const text = await res.text();
            if (text.length > MAX_POD_JSON_BYTES) return { ok: false, status };
            const descriptor = parseRoomDescriptor(JSON.parse(text));
            if (!descriptor || descriptor.room_id !== roomId) return { ok: false, status };
            const etag = res.headers?.get?.('etag') || null;
            return { ok: true, status, roomId, url, missing: false, descriptor, etag };
        } catch {
            return { ok: false, status: 0 };
        }
    }

    /** Conditional owner write; an unavailable version never permits an overwrite. */
    async function podWriteRoomDescriptorVersion(descriptor, version) {
        const roomId = descriptor?.room_id, root = _root();
        if (!roomId || !SAFE_ID_RE.test(roomId) || !root || !_loggedIn()) return { ok: false, status: 0 };
        const url = `${root}rooms/${roomId}/room.json`;
        if (!version?.ok || version.roomId !== roomId || version.url !== url) {
            return { ok: false, status: 0, reason: 'version_unavailable' };
        }
        const headers = { 'Content-Type': 'application/json' };
        if (version.missing === true) headers['If-None-Match'] = '*';
        else if (isStrongEtag(version.etag)) headers['If-Match'] = version.etag;
        else return { ok: false, status: 0, reason: 'version_unavailable' };
        const doc = { ...descriptor };
        if (!doc.long_chat) doc.long_chat = chatRootUrl(root, roomId);
        try {
            const res = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(doc), redirect: 'error' });
            const status = res?.status || 0;
            return { ok: !!res?.ok, status, conflict: status === 412 };
        } catch {
            return { ok: false, status: 0 };
        }
    }

    /** Read a room descriptor from a specific owner's pod (not our own). */
    async function podReadRoomDescriptorAt(ownerPodRoot, roomId) {
        if (!roomId || !SAFE_ID_RE.test(roomId) || !ownerPodRoot || !_loggedIn()) return null;
        if (!_peerRootAllowed(ownerPodRoot)) return null;   // SSRF gate (defence in depth)
        try {
            const res = await fetch(`${ownerPodRoot.replace(/\/?$/, '/')}rooms/${roomId}/room.json`, { redirect: 'error' });
            if (!res || !res.ok) return null;
            const text = await res.text();
            if (text.length > 65536) return null;
            return parseRoomDescriptor(JSON.parse(text));
        } catch (err) {
            console.warn('[pod] podReadRoomDescriptorAt failed:', err);
            return null;
        }
    }

    /**
     * Enumerate the descriptors for rooms this user OWNS, by reading the public type
     * index and our own rooms/ listing. A descriptor remains discoverable if its
     * type-index registration failed. At most 5000 safe room IDs are read.
     */
    async function podListOwnedRoomDescriptors(myWebId) {
        if (!myWebId || !_loggedIn()) return [];
        const root = _root();
        const current = () => _loggedIn() && webId() === myWebId && _root() === root;
        if (!current()) return [];
        const containers = await podListRegisteredChats();
        if (!current()) return [];
        const ids = new Set(containers.map(roomIdFromChatContainer).filter(Boolean));
        // A descriptor is the durable record even if type-index registration
        // failed. Recover those rooms from our own rooms/ container as well.
        // Listing entries only supply safe IDs: every descriptor is fetched
        // from our pod, never from an arbitrary URL in the listing.
        const roomsUrl = root && `${root}rooms/`;
        if (roomsUrl) {
            try {
                const json = await _fetchJsonCapped(roomsUrl, { headers: { Accept: 'application/ld+json' }, redirect: 'error' }, MAX_POD_LISTING_BYTES);
                if (!current()) return [];
                for (const url of parseInboxListing(json, roomsUrl)) {
                    if (!url.startsWith(roomsUrl) || !url.endsWith('/')) continue;
                    const id = url.slice(roomsUrl.length, -1);
                    if (SAFE_ID_RE.test(id)) ids.add(id);
                }
            } catch { /* type-index discovery still works while listing is unavailable */ }
        }
        const out = [];
        for (const roomId of [...ids].slice(0, 5000)) {
            if (!current()) return [];
            const desc = await podReadRoomDescriptor(roomId);
            if (!current()) return [];
            if (desc && desc.owner === myWebId) out.push(desc);
        }
        return out;
    }

    async function podSetContainerAcl(containerPath, ownerWebId, memberWebIds) {
        const root = _root();
        if (!root || !_loggedIn()) return false;
        const containerUrl = root + containerPath;
        if (!containerUrl.startsWith(root)) return false;
        try {
            const { url, model } = await discoverAccessControl(containerUrl);
            // Route by the server's access-control model: ACP for ESS-style servers,
            // WAC otherwise (CSS/NSS).
            const body = model === 'acp'
                // denyBelow: false, as rooms/<id>/voice.json grants voice members its own Read.
                ? buildAcpAcr(ownerWebId, memberWebIds, containerUrl, 'acl:Read', null, { denyBelow: false })
                : buildWacAcl(ownerWebId, memberWebIds, containerUrl);
            const res = await fetch(url, {
                method: 'PUT',
                headers: { 'Content-Type': 'text/turtle' },
                body,
            });
            return !!(res && res.ok);
        } catch (err) {
            console.warn('access-control write failed:', err);
            return false;
        }
    }

    // ── Long Chat ──

    /** Create a chat channel resource if it is not there yet. Idempotent. */
    async function ensureChatIndexAt(containerUrl, title) {
        const url = indexUrlAt(containerUrl);
        try {
            const head = await fetch(url, { method: 'HEAD', redirect: 'error' });
            if (head && head.ok) return true;
        } catch { /* treat as missing and try to create it */ }
        try {
            const res = await fetch(url, {
                method: 'PUT',
                headers: { 'Content-Type': 'text/turtle' },
                body: buildIndexTurtle(title || 'Proxion room'),
                redirect: 'error',   // never follow a peer redirect off the vetted host
            });
            const ok = !!(res && res.ok);
            // Track D: the index was just created, so this is a NEW chat in our pod.
            // Register it in the public type index (once, here) so other Solid apps can
            // discover it. Only chats in OUR pod (we can only register our own storage).
            const _ownRoot = _root();
            if (ok && _ownRoot && containerUrl.startsWith(_ownRoot)) {
                podRegisterChat(containerUrl).catch(() => {});
            }
            return ok;
        } catch (err) {
            console.warn('[pod] ensureChatIndexAt failed:', err);
            return false;
        }
    }

    /**
     * Append one message to a chat at an ARBITRARY container URL, in our own pod
     * or a friend's we have Append on. Appends via PATCH the way SolidOS does, so
     * two people writing the same UTC day do not clobber each other. Returns
     * { ok, status }: a 403 from a joined room's pod means we were removed.
     */
    async function podWriteChatMessageAtResult(containerUrl, messageId, msg) {
        if (!containerUrl || !_peerRootAllowed(containerUrl) || !_loggedIn()) return { ok: false, status: 0 };
        const timestamp = msg.timestamp || new Date().toISOString();
        await ensureChatIndexAt(containerUrl, msg.room_name);
        // R101.1: if this is a reply and we know the parent's timestamp, build the
        // parent's pod IRI so the append can add sioc:has_reply.
        let replyToIri = null;
        if (msg.reply_to_id && msg.reply_to_timestamp) {
            replyToIri = messageIriAt(containerUrl, msg.reply_to_id, msg.reply_to_timestamp);
        }
        const messageIri = messageIriAt(containerUrl, messageId, timestamp);
        // An encrypted room's text is sealed before signing; the signature covers the ciphertext.
        let content;
        try { content = await sealRoomText(containerUrl, msg.room_owner, messageId, msg.content || ''); }
        catch { return { ok: false, status: 0, reason: 'room_key_unavailable' }; }
        // #4: sign the message's core fields (id, created, content, maker) with this
        // device's identity key so a reader can prove the author. Best-effort: with no
        // signer the message writes unsigned, valid Long Chat that simply cannot be
        // verified, the same as one written by another Solid chat app.
        let proof = null;
        const signer = getSigner();
        if (signer) {
            proof = await signLongChat(
                { id: messageIri, created: timestamp, content, maker: msg.from_webid || '', from_display_name: msg.from_display_name || '' },
                signer.privKey, signer.signerDid,
            );
        }
        const ops = appendOps({
            channelIri: channelIriAt(containerUrl),
            messageIri,
            content,
            createdIso: timestamp,
            makerIri: msg.from_webid || '',
            // Part B: the display name is emitted into the shared day file and
            // covered by the signature above, so a signed message's name cannot be spoofed.
            fromName: msg.from_display_name || '',
            replyToIri,
            proof,
        });
        try {
            const res = await podRdfPatch(dayFileAt(containerUrl, timestamp), ops);
            return { ok: !!(res && res.ok), status: (res && res.status) || 0, policy: !!(res && res.error) };
        } catch (err) {
            console.warn('[pod] podWriteChatMessageAt failed:', err);
            return { ok: false, status: 0 };
        }
    }

    async function podWriteChatMessageAt(containerUrl, messageId, msg) {
        return (await podWriteChatMessageAtResult(containerUrl, messageId, msg)).ok;
    }

    /**
     * Read one UTC day of a chat at an arbitrary container URL. Requested as JSON-LD
     * via content negotiation (every Solid server supports it), so no RDF parser has
     * to ship to the browser. Reads chats written by SolidOS and POD-CHAT too.
     */
    async function podReadChatDayAtResult(containerUrl, date, threadId = '', ownerWebId = null) {
        const failed = status => ({ ok: false, status, messages: [] });
        if (!containerUrl || !_peerRootAllowed(containerUrl) || !_loggedIn()) return failed(0);
        try {
            const res = await fetch(dayFileAt(containerUrl, date), {
                headers: { Accept: 'application/ld+json' },
                redirect: 'error',   // never follow a peer redirect off the vetted host
                cache: 'no-store',
            });
            if (!res || !res.ok) return failed(res?.status || 0);
            // Foreign day file: bound the body before parsing.
            const len = Number(res.headers?.get?.('content-length'));
            if (Number.isFinite(len) && len > MAX_CHAT_DAY_BYTES) return failed(0);
            let json;
            if (typeof res.text === 'function') {
                const text = await res.text();
                if (text.length > MAX_CHAT_DAY_BYTES) return failed(0);
                json = JSON.parse(text);
            } else {
                json = await res.json();
            }
            // #4/#5: parse, then authenticate each message's sec:proofValue against the
            // maker's published signer (the same trust anchor a DM uses), and honour a
            // soft-delete only when its px:deleteProof verifies for the maker or, when
            // known, the room owner. Unsigned/foreign messages stay
            // sender_verified:false; an unauthenticated tombstone leaves the message
            // visible. Nothing is dropped.
            const trust = {
                fetchPeerSigner,
                peerPodRoot: peerPodRootFromWebId,
                ownerWebId,
                // Entries listed before this browser replaced its keys (room-resign.js).
                acceptRetired,
                retiredSigners: retiredSigners ? await retiredSigners().catch(() => null) : null,
                // Extra proof checks for this day file, shared by messages and changes.
                proofBudget: createProofBudget(),
                // Sealed edits are bound to the message and its author, like the message.
                openEdit: (content, message, actor) => openRoomText(containerUrl, ownerWebId, { content, message_id: message.message_id, from_webid: actor }),
            };
            const messages = await verifyLongChatMessages(parseLongChatJsonLd(json, threadId), trust);
            // Open after the signatures are checked (they cover the ciphertext) and before
            // changes apply, so polls and edits work on the readable text.
            for (const message of messages) message.content = await openRoomText(containerUrl, ownerWebId, message);
            await applyMessageChanges(messages, json, trust);
            return { ok: true, status: res.status, messages };
        } catch (err) {
            console.warn('[pod] podReadChatDayAt failed:', err);
            return failed(0);
        }
    }

    async function podReadChatDayAt(...args) {
        return (await podReadChatDayAtResult(...args)).messages;
    }

    // Serialize reaction changes on a message. A second emoji must see the
    // previous confirmed snapshot, and queued work must stay in its session.
    const pendingReactions = new Map();
    function podChangeMessageAt(container, id, timestamp, change, owner, isCurrent = () => true) {
        if (!isReactionChange(change?.kind) && change?.kind !== 'vote') return _changeMessageAt(container, id, timestamp, change, owner, isCurrent);
        const actor = webId(), root = _root(), signer = getSigner()?.signerDid;
        const current = () => isCurrent() && webId() === actor && _root() === root && getSigner()?.signerDid === signer;
        const key = JSON.stringify([actor, root, container, id]);
        const pending = (pendingReactions.get(key) || Promise.resolve()).catch(() => {}).then(() =>
            current() ? _changeMessageAt(container, id, timestamp, change, owner, current) : { ok: false, reason: 'account_changed' });
        pendingReactions.set(key, pending);
        pending.finally(() => { if (pendingReactions.get(key) === pending) pendingReactions.delete(key); }).catch(() => {});
        return pending;
    }

    async function _changeMessageAt(containerUrl, messageId, timestamp, change, ownerWebId, isCurrent = () => true) {
        const actor = webId(), root = _root(), signer = getSigner();
        const current = () => isCurrent() && _loggedIn() && webId() === actor && _root() === root
            && getSigner()?.signerDid === signer?.signerDid;
        const fail = (reason, status = 0) => ({ ok: false, reason, status });
        if (!current() || !isValidChatContainer(containerUrl) || !_peerRootAllowed(containerUrl)
            || !SAFE_ID_RE.test(messageId || '') || !Number.isFinite(Date.parse(timestamp))) return fail('unavailable');
        if (!signer?.privKey || !signer?.signerDid || !['edit', 'delete', 'react', 'unreact', 'vote'].includes(change?.kind)) return fail('unavailable');
        const reaction = isReactionChange(change.kind), vote = change.kind === 'vote';
        const content = change.kind !== 'delete' ? String(change.content || '').trim() : '';
        if (reaction && !isRoomReaction(content)) return fail('invalid_change');
        if (vote && content !== '' && !POLL_EMOJI.includes(content)) return fail('invalid_poll');
        if (change.kind === 'edit' && (!content || new TextEncoder().encode(content).length > 16384)) return fail('invalid_change');
        const before = await podReadChatDayAtResult(containerUrl, timestamp, '', ownerWebId);
        if (!current()) return fail('account_changed');
        if (!before.ok) return fail('unavailable', before.status);
        const target = messageIriAt(containerUrl, messageId, timestamp);
        const message = before.messages.find(m => m.iri === target);
        if (!message) return fail('unavailable');
        if (!reaction && !vote && actor !== message.from_webid && !(change.kind === 'delete' && actor === ownerWebId)) return fail('forbidden', 403);
        if (message.deleted) return change.kind === 'delete' ? { ok: true, message } : fail('deleted');
        // A retry after a lost response can acknowledge the already-persisted edit.
        if (change.kind === 'edit' && message.content === content) return { ok: true, message };
        const poll = parsePoll(message.content);
        if (reaction && poll && POLL_EMOJI.includes(content)) return fail('invalid_change');
        if (vote) {
            if (!poll || !message.poll_revision) return fail('invalid_poll');
            if (change.expectedPollRevision !== message.poll_revision) return { ...fail('poll_changed'), message };
            if (content && !poll.options.some(option => option.emoji === content)) return fail('invalid_poll');
            const choice = POLL_EMOJI.find(emoji => message.reactions?.[emoji]?.includes(actor)) || '';
            if (choice === content) return { ok: true, message };
        }
        const priorVote = vote ? message.poll_vote_versions?.[actor] : null;
        const priorReaction = reaction ? message.reaction_versions?.[content]?.[actor] : null;
        if (reaction && !!priorReaction?.active === (change.kind === 'react')) return { ok: true, message };
        if (!reaction && !vote && (change.expectedRevision || '') !== (message.revision_id || '')) return fail('conflict');
        if (change.kind === 'edit' && poll && !change.allowPollReset
            && poll.options.some(option => message.reactions?.[option.emoji]?.length)) return { ...fail('poll_has_votes'), message };
        const id = `${dayFileAt(containerUrl, timestamp)}#change-${crypto.randomUUID()}`;
        let stored = content;
        if (change.kind === 'edit') {
            try { stored = await sealRoomText(containerUrl, ownerWebId, message.message_id, content); }
            catch { return fail('room_key_unavailable'); }
            if (!current()) return fail('account_changed');
            if (new TextEncoder().encode(stored).length > MAX_SEALED_EDIT_BYTES) return fail('invalid_change');
        }
        const operation = { id, target, actor, kind: change.kind, content: stored,
            created: new Date(Math.max(Date.now(), (Date.parse(vote ? priorVote?.created : reaction ? priorReaction?.created : message.edited_at) || 0) + 1)).toISOString(),
            previous: (vote ? priorVote?.id : reaction ? priorReaction?.id : message.revision_id) || '' };
        if (vote) operation.poll_revision = message.poll_revision;
        operation.proof = await signLongChatChange(operation, signer.privKey, signer.signerDid);
        if (!current()) return fail('account_changed');
        if (!operation.proof) return fail('unavailable');
        try {
            const response = await podRdfPatch(dayFileAt(containerUrl, timestamp), changeOps(operation), current);
            if (!current()) return fail('account_changed');
            if (!response?.ok) return fail('unavailable', response?.status || 0);
            const after = await podReadChatDayAtResult(containerUrl, timestamp, '', ownerWebId);
            if (!current()) return fail('account_changed');
            const saved = after.messages.find(m => m.iri === target);
            if (!after.ok || !saved) return fail('confirmation_failed', after.status);
            if (vote && saved.poll_revision !== operation.poll_revision) return { ...fail('poll_changed'), message: saved };
            const confirmed = vote ? !saved.deleted && saved.poll_vote_versions?.[actor]?.id === id
                : reaction ? !saved.deleted && saved.reaction_versions?.[content]?.[actor]?.id === id
                : change.kind === 'delete' ? saved.deleted : !saved.deleted && saved.revision_id === id;
            if (!confirmed) return fail('conflict');
            return { ok: true, message: saved };
        } catch { return fail('unavailable'); }
    }

    /**
     * Read the last `days` UTC days of a Long Chat, oldest first. Walking back a
     * bounded window is deliberate: enumerating every YYYY/MM/DD container would be
     * a request storm on a long-lived chat.
     */
    async function podReadChatRecentAt(containerUrl, days = 7, threadId = '', ownerWebId = null) {
        if (!_peerRootAllowed(containerUrl)) return [];   // SSRF gate (defence in depth)
        const out = [];
        const seen = new Set();
        const today = Date.now();
        for (let i = Math.max(0, days - 1); i >= 0; i--) {
            const when = new Date(today - i * 86400000);
            for (const m of await podReadChatDayAt(containerUrl, when, threadId, ownerWebId)) {
                if (m.message_id && seen.has(m.message_id)) continue;
                if (m.message_id) seen.add(m.message_id);
                out.push(m);
            }
        }
        return out;
    }

    /**
     * Grant a set of participants Read + Append on a chat we host, by writing the
     * container ACL. Append-only (#4): a participant can add a message but not
     * overwrite or delete an existing one. Rewriting it without someone removes them.
     */
    async function podGrantChatParticipants(containerUrl, ownerWebId, participantWebIds, version = null) {
        if (!containerUrl || !_loggedIn()) return false;
        try {
            const { url: aclUrl, model } = await discoverAccessControl(containerUrl);
            // On an ACP server (ESS) the WAC turtle would not grant anything; author an
            // ACR that gives participants Read+Append instead.
            let body = model === 'acp'
                ? buildAcpAcr(ownerWebId, participantWebIds, containerUrl, 'acl:Read, acl:Append')
                : buildChatAcl(ownerWebId, participantWebIds, containerUrl);
            if (version) {
                if (!isStrongEtag(version.etag) || typeof version.check !== 'function') return false;
                // A semantic version triple survives RDF serialization. Even an
                // unchanged participant list must invalidate older pending PUTs.
                body += `\n<#proxionVersion> <https://proxion.dev/vocab/v1#descriptorVersion> ${JSON.stringify(version.etag)} .\n`;
            }
            for (let attempt = 0; attempt < (version ? 5 : 1); attempt++) {
                const headers = { 'Content-Type': 'text/turtle' };
                if (version) {
                    const current = await fetch(aclUrl, { method: 'HEAD', cache: 'no-store', redirect: 'error' });
                    if (current?.status === 404) headers['If-None-Match'] = '*';
                    else if (current?.ok && isStrongEtag(current.headers?.get?.('etag'))) headers['If-Match'] = current.headers.get('etag');
                    else return false;
                    if (!(await version.check())) return false;
                }
                const res = await fetch(aclUrl, { method: 'PUT', headers, body, redirect: 'error' });
                if (version && res?.status === 412) continue;
                return !!res?.ok;
            }
            return false;
        } catch (err) {
            console.warn('[pod] podGrantChatParticipants failed:', err);
            return false;
        }
    }

    /**
     * The member list a room's owner keeps next to its Long Chat (members.jsonld in
     * the chat container), readable by every participant. For display only: members
     * hold Append on that container, so this is not an authority for access.
     * Returns [{ webid, role }], or null when it cannot be read.
     */
    async function podReadRoomMembersAt(containerUrl) {
        if (!isValidChatContainer(containerUrl) || !_peerRootAllowed(containerUrl) || !_loggedIn()) return null;
        try {
            const doc = await _fetchJsonCapped(containerUrl + 'members.jsonld',
                { headers: { Accept: 'application/json' }, redirect: 'error' }, MAX_POD_JSON_BYTES);
            const raw = doc && doc['px:members'];
            if (!Array.isArray(raw)) return null;
            const out = [];
            const seen = new Set();
            for (const m of raw.slice(0, 500)) {
                const wid = m && typeof m.webid === 'string' ? m.webid : '';
                if (!/^https?:\/\//.test(wid) || seen.has(wid)) continue;
                seen.add(wid);
                out.push({ webid: wid, role: typeof m.role === 'string' ? m.role : 'member' });
            }
            return out;
        } catch (err) {
            console.warn('[pod] podReadRoomMembersAt failed:', err);
            return null;
        }
    }

    /** Write the member list of a room we host (members.jsonld in its chat container). */
    async function podWriteRoomMembers(roomId, members) {
        const root = _root();
        if (!root || !_loggedIn() || !SAFE_ID_RE.test(roomId)) return false;
        try {
            const body = JSON.stringify({
                '@context': { px: 'https://proxion.dev/vocab/v1#' },
                '@type': 'px:MemberList',
                'px:roomId': roomId,
                'px:members': members,
                'px:updatedAt': new Date().toISOString(),
            });
            const res = await _retryTransient(() => fetch(`${root}proxion/rooms/${roomId}/members.jsonld`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body,
            }));
            return !!(res && res.ok);
        } catch (err) {
            console.warn('[pod] podWriteRoomMembers failed:', err);
            return false;
        }
    }

    const pins = createPodPins({ fetch,
        allowed: container => _loggedIn() && isValidChatContainer(container) && _peerRootAllowed(container),
        getWebId: webId, getSigner, fetchPeerSigner, peerPodRoot: peerPodRootFromWebId,
        getSessionId: () => JSON.stringify([webId(), _root(), _loggedIn(), getSigner()?.signerDid]),
        readDay: podReadChatDayAtResult,
    });

    return {
        podReadPinsAt: pins.readPins, podSetPinAt: pins.setPin, podReadPinnedMessageAt: pins.readMessage,
        discoverAccessControl, podRdfPatch,
        podReadPublicTypeIndexUrlFor, podEnsurePublicTypeIndex,
        podRegisterChat, podDeregisterChat, podListRegisteredChats, podEraseRoom,
        podWriteRoomDescriptor, podReadRoomDescriptor, podReadRoomDescriptorAt,
        podReadRoomDescriptorVersion, podWriteRoomDescriptorVersion,
        podListOwnedRoomDescriptors, podSetContainerAcl,
        ensureChatIndexAt, podWriteChatMessageAt, podWriteChatMessageAtResult,
        podReadChatDayAt, podReadChatDayAtResult, podChangeMessageAt, podReadChatRecentAt, podGrantChatParticipants,
        podReadRoomMembersAt, podWriteRoomMembers,
    };
}
