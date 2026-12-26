// notify-channel.js: which sender can wake this session while Proxion is closed.
//
//   'pod-webpush' the pod's storage description advertises a WebPushChannel2023
//                 subscription service (web mode only)
//   'gateway'     a reachable gateway serves a VAPID key, so it sends web push
//   'none'        nothing can, or the probe failed
//
// Read-only and bounded: a HEAD on the storage root, one GET of the storage
// description it links (same origin, 64 KiB cap), a timeout on both. Any error
// maps to 'none'. JSON-LD only; no remote contexts are fetched.
import { parseLinkHeader } from './acl.js';
import { storageBytes } from './pod-capacity.js';
import { isPrivateHost } from './push.js';

const SOLID = 'http://www.w3.org/ns/solid/terms#';
export const NOTIFY = 'http://www.w3.org/ns/solid/notifications#';
export const WEBPUSH_CHANNEL = NOTIFY + 'WebPushChannel2023';
const TIMEOUT_MS = 5000;
const MAX_NODES = 1000;

function contextMap(...contexts) {
    const out = {};
    for (const c of contexts.flat()) if (c && typeof c === 'object' && !Array.isArray(c)) Object.assign(out, c);
    return out;
}

// Expand a JSON-LD term or compact IRI with the inline context. Unknown terms
// stay as written; a bare word under no @vocab resolves to nothing.
function expandTerm(value, ctx, base, vocab) {
    if (typeof value !== 'string' || !value) return null;
    const mapped = ctx[value]?.['@id'] ?? ctx[value];
    if (typeof mapped === 'string' && mapped !== value) value = mapped;
    if (/^https?:\/\//.test(value)) return value;
    const colon = value.indexOf(':');
    if (colon > 0) {
        const ns = ctx[value.slice(0, colon)]?.['@id'] ?? ctx[value.slice(0, colon)];
        if (typeof ns === 'string') return ns + value.slice(colon + 1);
    }
    if (vocab && typeof ctx['@vocab'] === 'string' && !value.includes('/')) return ctx['@vocab'] + value;
    if (base) { try { return new URL(value, base).href; } catch { return null; } }
    return null;
}

// The IRIs a property's values point at ({"@id": ...} objects or strings).
function refs(raw, ctx, source) {
    const out = [];
    for (const v of [raw].flat()) {
        const id = v && typeof v === 'object' ? v['@id'] : v;
        const iri = expandTerm(id, ctx, source, true);
        if (iri) out.push(iri);
    }
    return out;
}

// Channel types advertised for the storage *root* in a storage description
// document: notify:subscription services on the storage node, each with its
// notify:channelType. Returns null for a document that is not a description.
export function parseNotifyChannels(document, root, source = root) {
    const nodes = Array.isArray(document) ? document : document?.['@graph'] || [document];
    if (!Array.isArray(nodes) || nodes.length > MAX_NODES) return null;
    const docCtx = Array.isArray(document) ? {} : contextMap(document?.['@context']);
    const props = new Map();
    for (const node of nodes) {
        if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
        const ctx = { ...docCtx, ...contextMap(node['@context']) };
        let id; try { id = new URL(expandTerm(node['@id'] ?? node.id, ctx, source, false) ?? '', source).href; } catch { continue; }
        const entry = props.get(id) || { types: [], subscriptions: [], channelTypes: [] };
        for (const [key, raw] of Object.entries(node)) {
            const prop = key === '@type' || key === 'type' ? '@type' : expandTerm(key, ctx, null, true);
            if (prop === '@type' || prop === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type') entry.types.push(...refs(raw, ctx, source));
            else if (prop === NOTIFY + 'subscription') entry.subscriptions.push(...refs(raw, ctx, source));
            else if (prop === NOTIFY + 'channelType') entry.channelTypes.push(...refs(raw, ctx, source));
        }
        props.set(id, entry);
    }
    const storage = props.get(root);
    if (!storage) return null;
    const origin = new URL(root).origin;
    const channels = new Set();
    for (const sub of storage.subscriptions) {
        let url; try { url = new URL(sub); } catch { continue; }
        if (url.origin !== origin) continue; // the pod's own subscription service only
        for (const type of props.get(url.href)?.channelTypes || []) channels.add(type);
    }
    return [...channels];
}

function boundedSignal(signal, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const onAbort = () => ctl.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) ctl.abort();
    return { signal: ctl.signal, done: () => { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); } };
}

// Web mode: does the pod at `root` offer WebPushChannel2023?
export async function probePodChannel({ root, fetch, current = () => true, signal, timeoutMs = TIMEOUT_MS }) {
    let base;
    try { base = new URL(root); } catch { return 'none'; }
    if (!/^https?:$/.test(base.protocol) || base.username || base.password || typeof fetch !== 'function') return 'none';
    const bounded = boundedSignal(signal, timeoutMs);
    try {
        const head = await fetch(base.href, { method: 'HEAD', cache: 'no-store', redirect: 'error', signal: bounded.signal });
        if (!current() || !head?.ok) return 'none';
        const links = parseLinkHeader(head.headers?.get('link')).filter(l => l.rel === SOLID + 'storageDescription');
        const targets = [...new Set(links.map(l => new URL(l.uri, base).href))];
        if (targets.length !== 1) return 'none';
        const url = new URL(targets[0]);
        if (url.origin !== base.origin || url.username || url.password) return 'none';
        url.hash = '';
        const res = await fetch(url.href, { headers: { Accept: 'application/ld+json' }, cache: 'no-store', redirect: 'error', signal: bounded.signal });
        const bytes = await storageBytes(res, current);
        const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!current()) return 'none';
        const channels = parseNotifyChannels(doc, base.href, url.href);
        return channels?.includes(WEBPUSH_CHANNEL) ? 'pod-webpush' : 'none';
    } catch {
        return 'none';
    } finally { bounded.done(); }
}

// Gateway mode: a gateway on a public origin that serves a VAPID key sends web
// push. A loopback or private origin keeps the old 'in-app-only' reading.
export async function probeGatewayChannel({ origin, vapidUrl, fetch, signal, timeoutMs = TIMEOUT_MS }) {
    try { if (isPrivateHost(new URL(origin).hostname)) return 'none'; } catch { return 'none'; }
    if (typeof fetch !== 'function') return 'none';
    const bounded = boundedSignal(signal, timeoutMs);
    try {
        const res = await fetch(vapidUrl, { cache: 'no-store', signal: bounded.signal });
        if (!res?.ok) return 'none';
        const bytes = await storageBytes(res, () => true, 4096);
        const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        return typeof body?.publicKey === 'string' && body.publicKey.length > 20 ? 'gateway' : 'none';
    } catch {
        return 'none';
    } finally { bounded.done(); }
}

export function probeNotifyChannel({ mode, root, origin, vapidUrl, fetch, current, signal, timeoutMs }) {
    return mode === 'web'
        ? probePodChannel({ root, fetch, current, signal, timeoutMs })
        : probeGatewayChannel({ origin, vapidUrl, fetch, signal, timeoutMs });
}

// One probe per session scope (mode, account, root). getContext returns
// { scope, mode, root, origin, vapidUrl, fetch } or null; onChange fires when a
// probe for the scope still current settles.
export function createNotifyChannel({ getContext, onChange = () => {}, probe = probeNotifyChannel }) {
    let scope = null, result = null, pending = null;
    function get() {
        const ctx = getContext();
        if (!ctx) return null;
        if (ctx.scope !== scope) { pending?.abort(); pending = null; scope = ctx.scope; result = null; }
        if (result || pending) return result;
        const ctl = new AbortController(), mine = ctx.scope;
        pending = ctl;
        const current = () => scope === mine && pending === ctl;
        Promise.resolve(probe({ ...ctx, current, signal: ctl.signal })).catch(() => 'none').then((value) => {
            if (!current()) return;
            pending = null;
            result = ['pod-webpush', 'gateway'].includes(value) ? value : 'none';
            onChange(result);
        });
        return null;
    }
    function reset() { pending?.abort(); pending = null; scope = null; result = null; }
    return { get, reset };
}
