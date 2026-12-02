import { parseLinkHeader } from './acl.js';
import { inventoryRoot } from './asset-inventory.js';

const SOLID = 'http://www.w3.org/ns/solid/terms#';
const CAP = 65536;

// Read actual bytes, not just the declared size. No remote JSON-LD contexts.
export async function storageBytes(response, current = () => true, cap = CAP) {
    if (!response.ok || Number(response.headers?.get('content-length')) > cap) {
        await response.body?.cancel?.(); throw Error('Storage response unavailable');
    }
    if (!response.body?.getReader) {
        const bytes = response.arrayBuffer ? new Uint8Array(await response.arrayBuffer()) : new TextEncoder().encode(await response.text());
        if (!current() || bytes.length > cap) throw Error('Storage response limit');
        return bytes;
    }
    const reader = response.body.getReader(), parts = []; let length = 0;
    try {
        while (true) {
            const part = await reader.read(); if (part.done) break;
            length += part.value.byteLength;
            if (!current() || length > cap) { await reader.cancel(); throw Error('Storage response limit'); }
            parts.push(part.value);
        }
    } finally { reader.releaseLock(); }
    if (!current()) throw Error('Storage context changed');
    const bytes = new Uint8Array(length); let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    return bytes;
}

export function parseCapacity(document, root, source = root) {
    const nodes = Array.isArray(document) ? document : document?.['@graph'] || [document];
    if (!Array.isArray(nodes) || nodes.length > 1000) return null;
    const values = { storageUsage: [], storageQuota: [] };
    const context = document?.['@context'];
    function term(key, node) {
        if (key.startsWith(SOLID)) return key;
        const contexts = [context, node?.['@context']].flat().filter(value => value && typeof value === 'object');
        const mapping = Object.assign({}, ...contexts);
        const mapped = mapping[key]?.['@id'] || mapping[key];
        if (typeof mapped === 'string') {
            if (mapped.startsWith(SOLID)) return mapped;
            key = mapped;
        }
        const [prefix, local] = key.split(':');
        const namespace = mapping[prefix]?.['@id'] || mapping[prefix];
        if (local && namespace === SOLID) return SOLID + local;
        if (!key.includes(':') && mapping['@vocab'] === SOLID) return SOLID + key;
        return null;
    }
    for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        let subject; try { subject = new URL(node['@id'] ?? node.id, source).href; } catch { continue; }
        if (subject !== root) continue;
        for (const [key, raw] of Object.entries(node)) {
            const name = term(key, node)?.slice(SOLID.length);
            if (!Object.hasOwn(values, name)) continue;
            for (const literal of [raw].flat()) {
                const value = literal && typeof literal === 'object' ? literal['@value'] : literal;
                if (!(typeof value === 'number' || typeof value === 'string') || !/^\d+$/.test(String(value))
                    || !Number.isSafeInteger(Number(value))) return null;
                values[name].push(Number(value));
            }
        }
    }
    if (Object.values(values).some(list => new Set(list).size > 1)) return null;
    const used = values.storageUsage[0] ?? null, limit = values.storageQuota[0] ?? null;
    return { used, limit, remaining: used !== null && limit !== null ? Math.max(0, limit - used) : null,
        level: used === null || limit === null ? 'unknown' : used >= limit ? 'full' : used >= limit * 0.9 ? 'low' : 'ok' };
}

export async function readPodCapacity({ root, fetch, current = () => true, signal }) {
    const unknown = reason => ({ ok: false, reason, used: null, limit: null, remaining: null, level: 'unknown' });
    if (!inventoryRoot(root) || !current()) return unknown('context_changed');
    try {
        const head = await fetch(root, { method: 'HEAD', cache: 'no-store', redirect: 'error', signal });
        if (!current()) return unknown('context_changed');
        if (!head.ok) return unknown('unavailable');
        const links = parseLinkHeader(head.headers?.get('link')).filter(link => link.rel === SOLID + 'storageDescription');
        const targets = [...new Set(links.map(link => new URL(link.uri, root).href))];
        if (targets.length !== 1) return unknown('unreported');
        const url = new URL(targets[0]);
        if (url.origin !== new URL(root).origin || url.username || url.password) return unknown('unreported');
        url.hash = '';
        const response = await fetch(url.href, { headers: { Accept: 'application/ld+json' }, cache: 'no-store', redirect: 'error', signal });
        const bytes = await storageBytes(response, current);
        const result = parseCapacity(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), root, url.href);
        if (!current()) return unknown('context_changed');
        return result ? { ok: true, ...result, source: url.href } : unknown('invalid');
    } catch { return unknown(current() ? 'unavailable' : 'context_changed'); }
}
