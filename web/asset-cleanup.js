import { inventoryRoot } from './asset-inventory.js';
import { storageBytes } from './pod-capacity.js';

export const strongStorageEtag = value => typeof value === 'string' && /^"[\x21\x23-\x7e]{1,200}"$/.test(value);
const ROOM = /^[A-Za-z0-9_-]{1,128}$/;
export function storedAssetUrl(root, roomId, url) {
    const base = inventoryRoot(root);
    if (!base || !ROOM.test(roomId || '') || typeof url !== 'string' || !url.startsWith(base + roomId + '/')) return false;
    const path = url.slice((base + roomId + '/').length);
    return /^asset-[A-Za-z0-9_-]{1,160}\.json$/.test(path)
        || /^files\/[A-Za-z0-9_-]{1,128}\.webm$/.test(path)
        || /^files\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9._-]{1,255}$/.test(path)
            && !/(?:^|\/)\.{1,2}$|\.(?:acl|acr)$/i.test(path);
}

export function createAssetCleanup({ root, fetch, current = () => true, signal }) {
    const failure = reason => ({ ok: false, reason });
    function valid(roomId, row) { return current() && storedAssetUrl(root, roomId, row?.url) && strongStorageEtag(row?.etag); }
    async function remove(roomId, row) {
        if (!valid(roomId, row)) return failure('invalid');
        try {
            const head = await fetch(row.url, { method: 'HEAD', redirect: 'error', cache: 'no-store', signal });
            if (!current()) return failure('context_changed');
            if (!head.ok || head.headers?.get('etag') !== row.etag) return failure('changed');
            const response = await fetch(row.url, { method: 'DELETE', redirect: 'error', signal, headers: { 'If-Match': row.etag } });
            if (!current()) return failure('context_changed');
            if (response.status === 412) return failure('changed');
            return response.ok ? { ok: true } : failure('unavailable');
        } catch { return failure(current() ? 'unavailable' : 'context_changed'); }
    }
    async function download(roomId, row) {
        if (!valid(roomId, row)) return failure('invalid');
        // This is the selected stored resource, not a reconstructed attachment.
        const cap = 16 * 1024 * 1024;
        if (row.size > cap) return failure('limit');
        try {
            const response = await fetch(row.url, { redirect: 'error', cache: 'no-store', signal, headers: { 'If-Match': row.etag } });
            if (!current()) return failure('context_changed');
            if (response.status === 412 || response.headers?.get('etag') !== row.etag) return failure('changed');
            if (!response.arrayBuffer && !response.body?.getReader) return failure('unsupported');
            const bytes = await storageBytes(response, current, cap);
            if (row.size !== null && row.size !== bytes.length) return failure('changed');
            return current() ? { ok: true, bytes } : failure('context_changed');
        } catch { return failure(current() ? 'unavailable' : 'context_changed'); }
    }
    return { remove, download };
}
