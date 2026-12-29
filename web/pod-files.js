// Files sent through the sender's pod, for when no direct connection is possible.
// The pod holds ciphertext only. The manifest (file key, name, type) travels in
// an encrypted DM, and the recipient deletes the blocks once the file is saved.
import { FILE_MIMES, isBlockedMagic, sanitizeFilename } from './e2e-secondary.js';
import { isDmPeerWebId, peerPodRootFromWebId } from './webdm.js';
import { accessControlUrl, detectAclModel } from './acl.js';
import { u8ToB64, b64ToU8 } from './util.js';

export const POD_FILE_MAX = 512 * 1024 * 1024;
export const POD_FILE_BLOCK = 4 * 1024 * 1024;
export const POD_FILE_PATH = 'proxion/files/';
const TAG = 16;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FIELDS = new Set(['v', 'id', 'name', 'mime', 'size', 'key', 'chunks', 'kind', 'spoiler']);
const encoder = new TextEncoder();
const failure = reason => ({ ok: false, reason });
const gone = status => status === 404 || status === 410;
const u8ToB64url = bytes => u8ToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlToU8 = text => b64ToU8(text.replace(/-/g, '+').replace(/_/g, '/') + '=');

export const podFileBlocks = size => Math.ceil(size / POD_FILE_BLOCK);

// Returns the manifest, or null. Carried inside a DM attachment message.
export function podFileManifest(doc) {
    return doc && doc.v === 2 && typeof doc.id === 'string' && ID.test(doc.id)
        && typeof doc.name === 'string' && doc.name && doc.name === sanitizeFilename(doc.name)
        && FILE_MIMES.has(doc.mime) && Number.isSafeInteger(doc.size) && doc.size > 0 && doc.size <= POD_FILE_MAX
        && typeof doc.key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(doc.key)
        && doc.chunks === podFileBlocks(doc.size) && doc.kind === 'file'
        && (doc.spoiler === undefined || typeof doc.spoiler === 'boolean')
        && Object.keys(doc).every(key => FIELDS.has(key)) ? doc : null;
}

// Derived from a WebID and the random id. No URL is ever taken from a message.
export function podFileContainer(webId, id) {
    if (!isDmPeerWebId(webId) || !ID.test(id || '')) return null;
    const root = peerPodRootFromWebId(webId);
    try {
        const url = new URL(root);
        if (url.href !== root || url.username || url.password || url.search || url.hash || /[%\\\s]/.test(root) || !root.endsWith('/')) return null;
        return root + POD_FILE_PATH + id + '/';
    } catch { return null; }
}

// The recipient may read, and may write so it can delete what it has saved.
export function podFileAcl(container, owner, reader, model = 'wac') {
    if (!isDmPeerWebId(owner) || !isDmPeerWebId(reader) || /[<>"\s]/.test(owner + reader)) throw Error('invalid file access');
    if (model === 'acp') {
        const part = (name, agent, modes) => `<#${name}-ac> a acp:AccessControl; acp:apply <#${name}-policy>.\n`
            + `<#${name}-policy> a acp:Policy; acp:allow ${modes}; acp:anyOf <#${name}-matcher>.\n`
            + `<#${name}-matcher> a acp:Matcher; acp:agent <${agent}>.\n`;
        return '@prefix acp: <http://www.w3.org/ns/solid/acp#>.\n@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n'
            + `<> a acp:AccessControlResource; acp:resource <${container}>; acp:accessControl <#owner-ac>, <#peer-ac>; acp:memberAccessControl <#owner-ac>, <#peer-ac>.\n`
            + part('owner', owner, 'acl:Read, acl:Write, acl:Control') + part('peer', reader, 'acl:Read, acl:Write');
    }
    const rule = (name, agent, modes) => `<#${name}> a acl:Authorization; acl:agent <${agent}>; acl:accessTo <${container}>; acl:default <${container}>; acl:mode ${modes}.\n`;
    return '@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n' + rule('owner', owner, 'acl:Read, acl:Write, acl:Control') + rule('peer', reader, 'acl:Read, acl:Write');
}

const cipherKey = (raw, use) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [use]);
// One random key per file, so the block number is a safe unique IV. The id,
// block number and size are authenticated: blocks cannot be moved or cut off.
function parameters(manifest, index) {
    const iv = new Uint8Array(12); new DataView(iv.buffer).setUint32(8, index);
    return { name: 'AES-GCM', iv, additionalData: encoder.encode(JSON.stringify(['proxion-pod-file-v2', manifest.id, index, manifest.chunks, manifest.size])) };
}

async function ensureContainer({ fetch, container, owner, reader, current }) {
    const made = await fetch(container, { method: 'PUT', redirect: 'error', headers: {
        'Content-Type': 'text/turtle', Link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' }, body: '' });
    if (!current() || !(made.ok || made.status === 409 || made.status === 412)) return false;
    const head = await fetch(container, { method: 'HEAD', redirect: 'error', cache: 'no-store' });
    if (!current() || !head.ok) return false;
    const link = head.headers?.get('link'), acl = accessControlUrl(link, container) || container + '.acl';
    // A crafted Link must not turn this into an unrelated access change.
    if (![container + '.acl', container + '.acr'].includes(acl)) return false;
    const grant = await fetch(acl, { method: 'PUT', redirect: 'error', headers: { 'Content-Type': 'text/turtle' },
        body: podFileAcl(container, owner, reader, detectAclModel(link, acl) || 'wac') });
    return current() && grant.ok;
}

export async function removePodFile({ fetch, webId, id, chunks }) {
    const container = podFileContainer(webId, id);
    if (!container) return false;
    try {
        for (let index = 0; index < chunks; index++) {
            const done = await fetch(`${container}b-${index}`, { method: 'DELETE', redirect: 'error' });
            if (!done.ok && !gone(done.status)) return false;
        }
        const done = await fetch(container, { method: 'DELETE', redirect: 'error' });
        return done.ok || gone(done.status);
    } catch { return false; }
}

// Encrypts and uploads one block at a time. `announce` is the manifest to send.
export async function uploadPodFile({ fetch, owner, reader, blob, name, mime, spoiler = false, current = () => true, onProgress = () => {}, id = crypto.randomUUID() }) {
    if (!blob || blob.size > POD_FILE_MAX) return failure('limit');
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const manifest = podFileManifest({ v: 2, id, name: sanitizeFilename(name || 'file'), mime, size: blob.size, key: u8ToB64url(raw),
        chunks: podFileBlocks(blob.size || 0), kind: 'file', spoiler: spoiler === true });
    const container = podFileContainer(owner, id);
    if (!manifest || !container || !isDmPeerWebId(reader)) return failure('invalid');
    const discard = async reason => { await removePodFile({ fetch, webId: owner, id, chunks: manifest.chunks }); return failure(reason); };
    try {
        if (!await ensureContainer({ fetch, container, owner, reader, current })) return discard(current() ? 'storage_unavailable' : 'context_changed');
        const key = await cipherKey(raw, 'encrypt');
        for (let index = 0; index < manifest.chunks; index++) {
            if (!current()) return discard('context_changed');
            const plain = new Uint8Array(await blob.slice(index * POD_FILE_BLOCK, (index + 1) * POD_FILE_BLOCK).arrayBuffer());
            if (index === 0 && isBlockedMagic(plain)) return discard('invalid');
            const sealed = new Uint8Array(await crypto.subtle.encrypt(parameters(manifest, index), key, plain));
            const sent = await fetch(`${container}b-${index}`, { method: 'PUT', redirect: 'error', headers: { 'Content-Type': 'application/octet-stream' }, body: sealed });
            if (!sent.ok) return discard([413, 507].includes(sent.status) ? 'pod_full' : 'upload_failed');
            onProgress(Math.round((index + 1) * 100 / manifest.chunks));
        }
        return current() ? { ok: true, manifest } : discard('context_changed');
    } catch { return discard('unavailable'); }
}

// Hands each decrypted block to `write(offset, bytes)` in order.
export async function downloadPodFile({ fetch, sender, manifest, write, current = () => true, onProgress = () => {} }) {
    const container = podFileManifest(manifest) && podFileContainer(sender, manifest.id);
    if (!container) return failure('invalid');
    try {
        const key = await cipherKey(b64urlToU8(manifest.key), 'decrypt');
        for (let index = 0; index < manifest.chunks; index++) {
            if (!current()) return failure('context_changed');
            const response = await fetch(`${container}b-${index}`, { redirect: 'error', cache: 'no-store' });
            if (gone(response.status)) return failure('gone');
            if (!response.ok) return failure('unavailable');
            const length = Math.min(POD_FILE_BLOCK, manifest.size - index * POD_FILE_BLOCK);
            const sealed = new Uint8Array(await response.arrayBuffer());
            if (sealed.length !== length + TAG) return failure('integrity');
            let plain;
            try { plain = new Uint8Array(await crypto.subtle.decrypt(parameters(manifest, index), key, sealed)); }
            catch { return failure('integrity'); }
            await write(index * POD_FILE_BLOCK, plain);
            onProgress(Math.round((index + 1) * 100 / manifest.chunks));
        }
        return current() ? { ok: true } : failure('context_changed');
    } catch { return failure('unavailable'); }
}
