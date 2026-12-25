import { exclusive } from './sealed-store.js';
// Durable, content-free evidence that this account/device consumed an exact DM
// envelope. Never deduplicate by a sender-controlled message id or URL alone.
export const MAX_DM_RECEIPTS = 4096;
function receiptUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) return null;
    try {
        const url = new URL(value), name = url.pathname.split('/').at(-1);
        return value === url.href && ['https:', 'http:'].includes(url.protocol)
            && !url.username && !url.password && !url.search && !url.hash && !/[%\\\s?#]/.test(value)
            && url.pathname.endsWith('/proxion/dm-inbox/' + name) && /^[\w~-][\w.~-]{0,254}$/.test(name) ? value : null;
    } catch { return null; }
}
export async function dmEnvelopeFingerprint(envelope) {
    const canonical = value => {
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    };
    const bytes = new TextEncoder().encode(canonical(envelope));
    if (bytes.length > 131072) throw Error('oversized DM receipt');
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
}

// Under App Lock each row is sealed: the row key and the scope index are HMAC
// tags, and the scope, digest, locator and commit are sealed. Only whether a
// receipt was acknowledged and when stay readable, so the cap and eviction run
// without opening rows. While locked every operation refuses.
const PURPOSE = 'dm-receipt';
export function createDmReceiptStore(dbApi = globalThis.indexedDB, { max = MAX_DM_RECEIPTS } = {}) {
    if (!Number.isInteger(max) || max < 1 || max > MAX_DM_RECEIPTS) throw Error('invalid receipt cap');
    let sealer = null, required = false;
    const validScope = scope => !!dbApi && typeof scope === 'string' && !!scope && scope.length <= 8192;
    async function operation(scope, mode, work) {
        const db = await new Promise((resolve, reject) => {
            if (!validScope(scope)) { reject(Error('receipt storage unavailable')); return; }
            const request = dbApi.open('proxion-dm-receipts-v1', 1);
            request.onupgradeneeded = () => {
                const store = request.result.createObjectStore('receipts', { keyPath: 'key' });
                store.createIndex('scope', 'scope');
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction('receipts', mode), store = tx.objectStore('receipts');
                let result;
                work(store, value => { result = value; });
                tx.oncomplete = () => resolve(result);
                tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
            });
        } finally { db.close(); }
    }
    const key = (scope, fingerprint) => {
        if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) throw Error('receipt must be a SHA-256 digest');
        return JSON.stringify([scope, fingerprint]);
    };
    // The sealer for this call; throws while locked.
    const codec = () => {
        const s = sealer;
        if (required && !s) throw Error('receipt storage locked');
        return s;
    };
    const tagScope = (s, scope) => s ? s.tag('dm-receipt-scope:' + scope) : scope;
    const tagKey = (s, scope, fingerprint) => { const plain = key(scope, fingerprint); return s ? s.tag('dm-receipt:' + plain) : plain; };
    async function openRow(s, row) {
        if (!row) return null;
        if (row.sealed === undefined) return row;
        if (!s) return null;
        const inner = await s.open(row.sealed, PURPOSE, row.key).catch(() => null);
        return inner && typeof inner === 'object' ? { ...row, ...inner } : null;
    }
    async function makeRow(s, { scope, fingerprint, acknowledged, at, url, commit }) {
        const rowKey = await tagKey(s, scope, fingerprint);
        const extra = { ...(url ? { url } : {}), ...(commit ? { commit: structuredClone(commit) } : {}) };
        if (!s) return { key: rowKey, scope, fingerprint, acknowledged, at, ...extra };
        return { key: rowKey, scope: await tagScope(s, scope), acknowledged, at, sealed: await s.seal({ scope, fingerprint, ...extra }, PURPOSE, rowKey) };
    }
    const scopeRows = (scope, tag) => operation(scope, 'readonly', (store, done) => {
        const request = store.index('scope').getAll(tag); request.onsuccess = () => done(request.result);
    });
    const getRow = (scope, rowKey) => operation(scope, 'readonly', (store, done) => {
        const request = store.get(rowKey); request.onsuccess = () => done(request.result || null);
    });
    const putRow = (scope, row) => operation(scope, 'readwrite', (store, done) => { store.put(row); done(true); });
    // Read, open, then write: serialized so no other write lands in between.
    const serial = work => exclusive('proxion-dm-receipts', work);
    async function openedUnacknowledged(scope) {
        const s = codec(), rows = await scopeRows(scope, await tagScope(s, scope));
        return (await Promise.all(rows.filter(row => !row.acknowledged).map(row => openRow(s, row)))).filter(Boolean);
    }
    return {
        setSealer(next, { required: req = !!next } = {}) { sealer = next || null; required = !!next || !!req; },
        has: async (scope, fingerprint) => {
            const s = codec(), rowKey = await tagKey(s, scope, fingerprint);
            return !!await getRow(scope, rowKey);
        },
        hasSpace: async scope => {
            const s = codec(), rows = await scopeRows(scope, await tagScope(s, scope));
            return rows.filter(row => !row.acknowledged).length < max;
        },
        pending: async (scope, { after = '', limit = 8 } = {}) => {
            if (!Number.isInteger(limit) || limit < 1 || limit > 16) throw Error('invalid reconciliation limit');
            const rows = (await openedUnacknowledged(scope)).filter(row => receiptUrl(row.url))
                .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
            const start = rows.findIndex(row => row.fingerprint > after);
            return rows.slice(start < 0 ? 0 : start, (start < 0 ? 0 : start) + limit)
                .map(({ fingerprint, url }) => ({ fingerprint, url }));
        },
        remember: async (scope, fingerprint, url = null, commit = null) => {
            const s = codec(), rowKey = await tagKey(s, scope, fingerprint), tag = await tagScope(s, scope);
            return serial(async () => {
                const prior = await openRow(s, await getRow(scope, rowKey));
                const knownUrl = receiptUrl(url) || receiptUrl(prior?.url);
                const row = await makeRow(s, { scope, fingerprint, acknowledged: false, at: Date.now(), url: knownUrl, commit });
                return operation(scope, 'readwrite', (store, done) => {
                    const request = store.index('scope').getAll(tag);
                    request.onsuccess = () => {
                        const rows = request.result;
                        if (!rows.some(item => item.key === rowKey) && rows.length >= max) {
                            const oldest = rows.filter(item => item.acknowledged).sort((a, b) => a.at - b.at)[0];
                            if (!oldest) { done(false); return; }
                            store.delete(oldest.key);
                        }
                        store.put(row); done(true);
                    };
                });
            });
        },
        /** Read-only: every receipt (acknowledged or not, any scope) whose drop URL is listed. */
        listForUrls: async urls => {
            const wanted = new Set(urls), s = codec();
            if (!wanted.size) return [];
            const all = await operation('all', 'readonly', (store, done) => { const r = store.getAll(); r.onsuccess = () => done(r.result); });
            const opened = await Promise.all(all.map(async row => ({ row, inner: await openRow(s, row) })));
            return opened.filter(({ inner }) => inner && wanted.has(inner.url))
                .map(({ row, inner }) => ({ fingerprint: inner.fingerprint, url: inner.url, acknowledged: !!row.acknowledged }));
        },
        pendingCommits: async scope => (await openedUnacknowledged(scope)).filter(row => row.commit).map(row => row.commit),
        confirmCommit: async (scope, fingerprint, event) => {
            const s = codec(), rowKey = await tagKey(s, scope, fingerprint);
            return serial(async () => {
                const raw = await getRow(scope, rowKey), commit = (await openRow(s, raw))?.commit;
                if (!commit || event.v !== 1 || ['queue_id', 'from_webid', 'message_id', 'envelope_digest', 'receive_id']
                    .some(field => commit[field] !== event[field])) return false;
                return putRow(scope, { ...raw, acknowledged: true, at: Date.now() });
            });
        },
        acknowledge: async (scope, fingerprint) => {
            const s = codec(), rowKey = await tagKey(s, scope, fingerprint);
            return serial(() => operation(scope, 'readwrite', (store, done) => {
                const request = store.get(rowKey);
                request.onsuccess = () => {
                    if (request.result) store.put({ ...request.result, acknowledged: true, at: Date.now() });
                    done(true);
                };
            }));
        },
        acknowledgeMissing: async (scope, fingerprint, url) => {
            const s = codec(), rowKey = await tagKey(s, scope, fingerprint);
            return serial(async () => {
                const raw = await getRow(scope, rowKey), row = await openRow(s, raw);
                const matches = !!(row && !row.acknowledged && receiptUrl(url) && row.url === url);
                if (matches) await putRow(scope, { ...raw, acknowledged: true, at: Date.now() });
                return matches;
            });
        },
        /** Re-stores every row from `from` to `to` (the same sealer at unlock seals only plain rows). */
        reseal: (from, to) => serial(async () => {
            const all = await operation('all', 'readonly', (store, done) => { const r = store.getAll(); r.onsuccess = () => done(r.result); });
            const ops = [];
            for (const raw of all) {
                if (raw.sealed !== undefined && from && from === to) continue;
                const row = await openRow(from || null, raw);
                if (!row || typeof row.scope !== 'string' || typeof row.fingerprint !== 'string') throw Error('reseal-unreadable');
                ops.push({ del: raw.key, put: await makeRow(to || null, row) });
            }
            if (!ops.length) return true;
            return operation('all', 'readwrite', (store, done) => {
                for (const op of ops) { store.delete(op.del); store.put(op.put); }
                done(true);
            });
        }),
    };
}
