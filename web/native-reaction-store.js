import { validNativeReaction } from './native-reaction-codec.js';
import { nativeMessageIdForRef } from './native-message-ref.js';
import { exclusive, createSealedIo, resealSingleStore } from './sealed-store.js';

// Tombstones are deliberately retained. Evicting an old remove would allow a
// delayed add to resurrect it. A full store fails closed before receive ACK.
const LIMIT = 2000;
const DB = 'proxion-native-reactions-v1';
export function createNativeReactionStore({ getScope, enabled = () => true, databaseName = DB } = {}) {
    let _sealer = null, _sealRequired = false;

    const ioOpts = sealer => ({
        store: 'actions',
        purpose: 'native-reactions',
        keyField: 'key',
        sealer,
        encodeKey: async (row, s) => [
            await s.tag(row.scope),
            await s.tag(JSON.stringify([row.scope, row.threadId, row.target, row.actorWebId, row.emoji])),
        ],
        encodeIndexes: async (row, s) => ({ scope: await s.tag(row.scope) }),
        errorLabel: 'Reaction storage failed',
    });

    function openDb() {
        return new Promise((resolve, reject) => {
            let blocked = false;
            const request = indexedDB.open(databaseName, 1);
            request.onupgradeneeded = () => {
                const store = request.result.createObjectStore('actions', { keyPath: 'key' });
                store.createIndex('scope', 'scope');
            };
            request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
            request.onerror = () => reject(request.error);
            request.onblocked = () => { blocked = true; reject(Error('Reaction storage blocked')); };
        });
    }

    async function withSession(current, operation) {
        const scope = getScope();
        const valid = () => typeof scope === 'string' && !!scope && enabled() && current() && scope === getScope();
        const sealer = _sealer;
        if (!valid() || (_sealRequired && !sealer)) return false;
        return exclusive('proxion-native-reactions:' + databaseName, async () => {
            let db;
            try {
                db = await openDb();
                if (!valid()) return false;
                const result = await operation(createSealedIo(db, ioOpts(sealer)), { scope, valid, sealer });
                return valid() ? result : false;
            } catch { return false; }
            finally { db?.close(); }
        });
    }

    function target(body, context) {
        return validNativeReaction(body) ? nativeMessageIdForRef(body.ref, context) : null;
    }

    return {
        setSealer(sealer, { required = !!sealer } = {}) {
            _sealer = sealer || null;
            _sealRequired = !!sealer || !!required;
        },
        async reseal(from, to) {
            return exclusive('proxion-native-reactions:' + databaseName, async () => {
                const db = await openDb();
                try { return await resealSingleStore(db, ioOpts(null), from, to); }
                finally { db?.close(); }
            });
        },
        async apply(body, context, current = () => true) {
            const id = target(body, context);
            if (!id) return false;
            // Copy before awaiting IDB; a caller cannot mutate a queued action.
            const action = { mid: body.mid, tok: body.tok, seq: body.seq, op: body.op, emoji: body.emoji };
            const { threadId, actorWebId } = context;
            return withSession(current, async (io, { scope, valid, sealer }) => {
                const plainKey = [scope, threadId, id, actorWebId, action.emoji];
                const scopeKey = sealer ? await sealer.tag(scope) : scope;
                const rowKey = sealer ? [scopeKey, await sealer.tag(JSON.stringify(plainKey))] : plainKey;
                const previous = await io.get(rowKey);
                if (!valid()) return false;
                if (previous) {
                    if (previous.tok !== action.tok) return false;
                    if (previous.seq > action.seq) return true;
                    if (previous.seq === action.seq) {
                        if (previous.op !== action.op || previous.mid !== action.mid) return false;
                        return true;
                    }
                    return await io.write([{ put: { key: plainKey, scope, threadId, target: id, actorWebId, ...action } }]) && valid();
                }
                const count = await io.read(os => os.index('scope').count(scopeKey));
                if (!valid() || count >= LIMIT) return false;
                return await io.write([{ put: { key: plainKey, scope, threadId, target: id, actorWebId, ...action } }]) && valid();
            });
        },
        async rows(context, current = () => true) {
            // Validate the authenticated participant set even if there is no
            // retained attachment. Metadata alone must never create a bubble.
            if (!nativeMessageIdForRef({ v: 1, kind: 'native_file', id: 'probe', author: 'actor' }, context)) return false;
            const { threadId, selfWebId, peerWebId } = context;
            const result = await withSession(current, async (io, { scope, valid, sealer }) => {
                const scopeKey = sealer ? await sealer.tag(scope) : scope;
                const rawRows = await io.read(os => os.index('scope').getAll(scopeKey));
                if (!valid()) return false;
                const decoded = (await Promise.all((rawRows || []).map(r => io.decode(r)))).filter(Boolean);
                return decoded
                    .filter(row => row.threadId === threadId && [selfWebId, peerWebId].includes(row.actorWebId))
                    .map(({ key: _key, scope: _scope, ...row }) => row);
            });
            return result;
        },
    };
}
