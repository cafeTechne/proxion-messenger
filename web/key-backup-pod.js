// Pod copy of the v2 key backup (docs/KEY_BACKUP.md, "Pod copy").
//
// One resource, {podRoot}proxion/recovery/key-backup.json, inside a container
// whose access control names only the owner's WebID (no public or
// authenticated-agent grant). The container's access control is written before
// the first PUT of the file, so the file inherits owner-only access from the
// moment it exists. Writes are conditional: If-None-Match: * to create,
// If-Match: <etag> to replace, and a 412 comes back as a conflict so the caller
// can re-read instead of overwriting another device's copy.
//
// Network goes through the injected authenticated `fetch` (solidSession.fetch in
// the app); the session shape matches friendio.js and room-voice-io.js.
import { accessControlUrl, detectAclModel } from './acl.js';
import { parseEnvelope } from './key-backup.js';

export const KEY_BACKUP_CONTAINER = 'proxion/recovery/';
export const KEY_BACKUP_FILE = 'key-backup.json';
export const REFRESH_DELAY_MS = 2000;
// parseEnvelope caps the envelope at about 1.4 MB; refuse obviously larger bodies
// before reading them.
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const isWebId = (w) => typeof w === 'string' && w.length <= 2048 && /^https?:\/\/\S+$/.test(w) && !/[\s<>"{}|^`\\]/.test(w);
const isRoot = (r) => typeof r === 'string' && /^https?:\/\/\S+\/$/.test(r) && !/[\s<>"{}|^`\\]/.test(r);

export const keyBackupContainerUrl = (root) => root + KEY_BACKUP_CONTAINER;
export const keyBackupUrl = (root) => root + KEY_BACKUP_CONTAINER + KEY_BACKUP_FILE;

/** WAC ACL for the recovery container: the owner alone, on it and everything in it. */
export function ownerOnlyWacAcl(ownerWebId, containerUrl) {
    if (!isWebId(ownerWebId)) throw Error('Invalid owner WebID');
    return '@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n'
        + `<#owner> a acl:Authorization; acl:agent <${ownerWebId}>; acl:accessTo <${containerUrl}>; `
        + `acl:default <${containerUrl}>; acl:mode acl:Read, acl:Write, acl:Control.\n`;
}

/**
 * ACP access control resource for the recovery container. ACP grants add up down
 * the tree (an ancestor's acp:memberAccessControl also applies here), unlike WAC
 * where the nearest ACL replaces inherited ones. So besides allowing the owner,
 * it denies every mode to any agent that is not the owner, on the container and
 * its members; in ACP a deny overrides any allow, including inherited ones.
 * Verified against CSS with a public member grant on proxion/.
 */
export function ownerOnlyAcpAcr(ownerWebId, containerUrl) {
    if (!isWebId(ownerWebId)) throw Error('Invalid owner WebID');
    return '@prefix acp: <http://www.w3.org/ns/solid/acp#>.\n@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n\n'
        + `<> a acp:AccessControlResource; acp:resource <${containerUrl}>;\n`
        + '   acp:accessControl <#owner-ac>, <#others-ac>;\n'
        + '   acp:memberAccessControl <#owner-ac>, <#others-ac>.\n\n'
        + '<#owner-ac> a acp:AccessControl; acp:apply <#owner-policy>.\n'
        + '<#owner-policy> a acp:Policy; acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf <#owner-matcher>.\n'
        + `<#owner-matcher> a acp:Matcher; acp:agent <${ownerWebId}>.\n`
        + '<#others-ac> a acp:AccessControl; acp:apply <#others-policy>.\n'
        + '<#others-policy> a acp:Policy; acp:deny acl:Read, acl:Write, acl:Append, acl:Control;\n'
        + '   acp:allOf <#anyone>; acp:noneOf <#owner-matcher>.\n'
        + '<#anyone> a acp:Matcher; acp:agent acp:PublicAgent.\n';
}

/**
 * createKeyBackupPod({ fetch, getSession }) where getSession() returns
 * { id, webId, root, ready } for the signed-in account.
 *
 * Results:
 *   save   -> { ok: true, etag } | { ok: false, reason: 'conflict' | 'invalid' | 'acl'
 *             | 'account_changed' | 'unavailable', status? }
 *   load   -> null (no pod copy) | { envelope, etag }
 *             | { error: 'malformed' | 'account_changed' | 'unavailable', status? }
 *   remove -> { ok: true, existed } | { ok: false, reason, status? }
 *   scheduleRefresh(producer) -> Promise of the coalesced run's save result,
 *             or { ok: false, reason: 'missing' } when there is no pod copy.
 */
export function createKeyBackupPod({ fetch, getSession, delay = REFRESH_DELAY_MS,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) }) {
    const capture = () => ({ ...getSession() });
    const current = (s) => !!s?.ready && isWebId(s.webId) && isRoot(s.root) && (() => {
        const now = getSession();
        return !!now?.ready && now.id === s.id && now.webId === s.webId && now.root === s.root;
    })();
    let preparedFor = null;   // session id whose recovery container access control is written
    let known = { id: null, etag: null };   // last etag this device saw, per session
    const remember = (s, etag) => { known = { id: s.id, etag }; };
    const knownEtag = (s) => (known.id === s.id ? known.etag : null);

    async function request(url, options, s) {
        if (!current(s)) throw Error('account_changed');
        const response = await fetch(url, { cache: 'no-store', redirect: 'error', ...options });
        if (!current(s)) throw Error('account_changed');
        return response;
    }
    const why = (err) => (err?.message === 'account_changed' ? 'account_changed' : 'unavailable');

    // Create proxion/recovery/ (if missing) and write its owner-only access control.
    // Done once per session, and always before the file is first written.
    async function prepare(s) {
        if (preparedFor === s.id) return true;
        const container = keyBackupContainerUrl(s.root);
        const made = await request(container, { method: 'PUT',
            headers: { 'Content-Type': 'text/turtle', Link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' }, body: '' }, s);
        if (!(made.ok || [405, 409].includes(made.status))) return false;
        let aclUrl = container + '.acl', model = 'wac';
        const head = await request(container, { method: 'HEAD' }, s);
        const link = head.headers?.get?.('link');
        aclUrl = accessControlUrl(link, container) || aclUrl;
        model = detectAclModel(link, aclUrl) || 'wac';
        if (new URL(aclUrl).origin !== new URL(s.root).origin) return false;
        const body = model === 'acp' ? ownerOnlyAcpAcr(s.webId, container) : ownerOnlyWacAcl(s.webId, container);
        const written = await request(aclUrl, { method: 'PUT', headers: { 'Content-Type': 'text/turtle' }, body }, s);
        if (!written.ok) return false;
        preparedFor = s.id;
        return true;
    }

    async function save(envelope, { etag = null } = {}) {
        const s = capture();
        if (!current(s)) return { ok: false, reason: 'account_changed' };
        try { parseEnvelope(envelope); } catch { return { ok: false, reason: 'invalid' }; }
        try {
            if (!(await prepare(s))) return { ok: false, reason: 'acl' };
            const url = keyBackupUrl(s.root);
            const headers = { 'Content-Type': 'application/json', ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }) };
            const res = await request(url, { method: 'PUT', headers, body: envelope }, s);
            if (res.status === 412) return { ok: false, reason: 'conflict', status: 412 };
            if (!res.ok) return { ok: false, reason: 'unavailable', status: res.status };
            let next = res.headers?.get?.('etag') || null;
            if (!next) next = (await request(url, { method: 'HEAD' }, s)).headers?.get?.('etag') || null;
            remember(s, next);
            return { ok: true, etag: next };
        } catch (err) { return { ok: false, reason: why(err) }; }
    }

    async function load() {
        const s = capture();
        if (!current(s)) return { error: 'account_changed' };
        try {
            const res = await request(keyBackupUrl(s.root), { headers: { Accept: 'application/json' } }, s);
            if (res.status === 404) { remember(s, null); return null; }
            if (!res.ok) return { error: 'unavailable', status: res.status };
            if (Number(res.headers?.get?.('content-length')) > MAX_BODY_BYTES) return { error: 'malformed' };
            const envelope = await res.text();
            if (!current(s)) return { error: 'account_changed' };
            try { parseEnvelope(envelope); } catch { return { error: 'malformed' }; }
            const etag = res.headers?.get?.('etag') || null;
            remember(s, etag);
            return { envelope, etag };
        } catch (err) { return { error: why(err) }; }
    }

    async function remove() {
        const s = capture();
        if (!current(s)) return { ok: false, reason: 'account_changed' };
        try {
            const res = await request(keyBackupUrl(s.root), { method: 'DELETE' }, s);
            if (res.status === 404) { remember(s, null); return { ok: true, existed: false }; }
            if (!res.ok) return { ok: false, reason: 'unavailable', status: res.status };
            remember(s, null);
            return { ok: true, existed: true };
        } catch (err) { return { ok: false, reason: why(err) }; }
    }

    // Re-encrypt the pod copy in the background. Calls within `delay` coalesce into
    // one run with the latest producer. Only an existing pod copy is updated: a
    // refresh never creates one (the user, or another device, may have deleted it).
    let timer = null, pending = null, waiters = [];
    async function reread() {
        const read = await load();
        if (read === null) return { ok: false, reason: 'missing' };
        return read.error ? { ok: false, reason: read.error } : null;
    }
    async function refreshOnce(producer) {
        const s = capture();
        if (!knownEtag(s)) { const stop = await reread(); if (stop) return stop; }
        for (let attempt = 0; ; attempt++) {
            const envelope = await producer();
            if (typeof envelope !== 'string') return { ok: false, reason: 'invalid' };
            const etag = knownEtag(s);
            if (!etag) return { ok: false, reason: 'conflict' };
            const result = await save(envelope, { etag });
            if (result.reason !== 'conflict' || attempt) return result;
            const stop = await reread();   // another device wrote: take its etag, retry once
            if (stop) return stop;
        }
    }
    function scheduleRefresh(producer) {
        pending = producer;
        if (timer !== null) clearTimer(timer);
        const promise = new Promise((resolve) => waiters.push(resolve));
        timer = setTimer(async () => {
            timer = null;
            const run = pending, done = waiters;
            pending = null; waiters = [];
            let result;
            try { result = await refreshOnce(run); } catch { result = { ok: false, reason: 'unavailable' }; }
            for (const resolve of done) resolve(result);
        }, delay);
        return promise;
    }
    function cancelRefresh() {
        if (timer !== null) clearTimer(timer);
        timer = null; pending = null;
        const done = waiters; waiters = [];
        for (const resolve of done) resolve({ ok: false, reason: 'cancelled' });
    }

    return { save, load, remove, scheduleRefresh, cancelRefresh, url: () => keyBackupUrl(getSession().root) };
}
