// Destination-scoped write refusals. Reads and deletion remain available so an
// owner can inspect and reclaim storage without waking automatic send retries.
const refusals = new WeakSet();
const KEY = 'proxion_storage_blocks_v1';
const WRITE = new Set(['POST', 'PUT', 'PATCH']);
export const isStorageRefusal = response => response?.status === 507 || refusals.has(response);

export function storageDestination(value, ownRoot) {
    try {
        const url = new URL(typeof value === 'string' ? value : value.url);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
        url.search = ''; url.hash = '';
        if (ownRoot && url.href.startsWith(ownRoot)) return ownRoot;
        const index = url.pathname.indexOf('/proxion/');
        return index >= 0 ? url.origin + url.pathname.slice(0, index + 1) : url.href;
    } catch { return null; }
}

async function quotaRefusal(response) {
    if (response?.status === 507) return true;
    if (response?.status !== 413 || !response.clone) return false;
    const copy = response.clone();
    if (Number(copy.headers?.get('content-length')) > 4096 || !copy.body?.getReader) return false;
    const reader = copy.body.getReader(), parts = []; let size = 0, timeout;
    try {
        const read = async () => {
            while (true) {
                const part = await reader.read(); if (part.done) break;
                size += part.value.byteLength; if (size > 4096) return false;
                parts.push(part.value);
            }
            const bytes = new Uint8Array(size); let offset = 0;
            for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
            return /\bquota\b[^\n]{0,80}\bexceed(?:ed|s)?\b|\bstorage\b[^\n]{0,40}\b(?:full|exhausted)\b/i.test(new TextDecoder().decode(bytes));
        };
        return await Promise.race([read(), new Promise(resolve => { timeout = setTimeout(() => resolve(false), 1500); })]);
    } catch { return false; }
    finally { clearTimeout(timeout); reader.cancel().catch(() => {}); }
}

export function createPodStorage({ getContext, onChange = () => {}, store = null }) {
    let scope = null, sessionKey = null, blocked = new Map(), epoch = 0;
    const snapshot = () => [...blocked.values()].map(row => ({ ...row }));
    function persist() { try { store?.setItem(KEY, JSON.stringify({ scope, rows: snapshot() })); } catch { /* Session still retains refusals. */ } }
    function sync() {
        const ctx = getContext(), next = ctx ? ctx.actor + '\n' + ctx.root : null;
        if (next === scope && sessionKey === ctx?.session) return ctx;
        sessionKey = ctx?.session;
        scope = next; epoch++; blocked = new Map();
        try {
            const saved = JSON.parse(store?.getItem(KEY) || 'null');
            if (scope && saved?.scope === scope && Array.isArray(saved.rows)) for (const row of saved.rows.slice(0, 64)) {
                if (typeof row.destination === 'string' && row.destination.length <= 2048 && storageDestination(row.destination) === row.destination)
                    blocked.set(row.destination, { destination: row.destination, own: row.destination === ctx.root });
            }
        } catch { /* Bad local metadata does not prevent sending. */ }
        onChange(snapshot()); return ctx;
    }
    function canWrite(url) { const ctx = sync(); return !blocked.has(storageDestination(url, ctx?.root)); }
    function retry() { sync(); epoch++; blocked.clear(); persist(); onChange([]); }
    function wrap(fetch) {
        return async (url, options = {}) => {
            const ctx = sync(), stamp = epoch, capturedScope = scope;
            const current = () => { sync(); return epoch === stamp && scope === capturedScope; };
            const method = String(options.method || url?.method || 'GET').toUpperCase();
            const writing = WRITE.has(method), destination = storageDestination(url, ctx?.root);
            if (writing && !canWrite(url)) return new Response(null, { status: 507 });
            const response = await fetch(url, options);
            if (!current() || !ctx || !writing || !destination) return response;
            if (await quotaRefusal(response)) {
                refusals.add(response);
                if (!current()) return response;
                if (!blocked.has(destination)) {
                    // Bound metadata without discarding an already blocked destination.
                    if (blocked.size < 64) blocked.set(destination, { destination, own: destination === ctx?.root });
                    persist(); onChange(snapshot());
                }
            }
            return response;
        };
    }
    return { wrap, sync, retry, canWrite, snapshot: () => { sync(); return snapshot(); } };
}
