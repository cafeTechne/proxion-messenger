import { dmEnvelopeFingerprint } from './dm-receipts.js';

const isDirectFileText = text => typeof text === 'string' && text.startsWith('[proxion-direct-file:');

// Only incoming encrypted text and addressed device fanout enter this reader.
export function isGatewayDmReceive(event, selfId, deviceId) {
    if (!event?.from_webid || !event.message_id) return false;
    if (event.type === 'dm_fanout') return event.to_device_id === deviceId && !!(event.payload?.e2e && event.payload.nonce);
    if (event.type === 'native_direct_control') return event.e2e === true && !!event.nonce && typeof event.from_device_id === 'string';
    return event.type === 'message' && !event.room_id && !event.file && event.e2e && !!event.nonce
        && event.from_webid !== selfId && event.from_webid !== deviceId;
}

const PQ_FIELDS = ['kem', 'pq_pub', 'pq_ct', 'pq_ref'];
const pqFields = p => Object.fromEntries(PQ_FIELDS.filter(key => typeof p?.[key] === 'string').map(key => [key, p[key]]));
const PQ_OPTION = { kem: 'kem', pq_pub: 'pqPub', pq_ct: 'pqCt', pq_ref: 'pqRef' };

// Ignore server clock/route annotations, but bind every cryptographic field and
// message identity. A changed ciphertext must never match a prior receipt.
export function gatewayDmEnvelope(event) {
    const p = event.type === 'dm_fanout' ? event.payload : event;
    return {
        type: event.type, from_webid: event.from_webid, message_id: event.message_id,
        to_device_id: event.to_device_id || '',
        ...(event.type === 'native_direct_control' ? { from_device_id: event.from_device_id } : {}),
        ...(event.type === 'dm_fanout' ? { payload: p } : {
            content: p.content, nonce: p.nonce, msg_num: p.msg_num ?? 0,
            ratchet_pub: p.ratchet_pub ?? null, pn: p.pn ?? 0,
            reply_to_id: p.reply_to_id || null, x25519_pub: p.x25519_pub || null,
            ...(p.e2e_v !== undefined ? { e2e_v: p.e2e_v } : {}),
            ...pqFields(p),
        }),
    };
}

// The server token binds the exact opaque payload. It is never an authority:
// the gateway also checks the authenticated account/device and row identity.
export function gatewayReceiveCommit(event) {
    const token = event?.receive_commit;
    if (event?.type !== 'dm_fanout' || token?.v !== 1 || !Number.isSafeInteger(token.queue_id)
        || token.queue_id < 1 || !/^[a-f0-9]{64}$/.test(token.envelope_digest || '')) return null;
    return { cmd: 'dm_receive_commit', v: 1, queue_id: token.queue_id,
        envelope_digest: token.envelope_digest, from_webid: event.from_webid, message_id: event.message_id,
        ...(event.payload?.native_ref_v === 1 ? { native_ref_v: 1 } : {}),
        ...(event.payload?.native_action_v === 1 ? { native_action_v: 1 } : {}) };
}

export function createGatewayDmReceiver({ e2e, receipts, persistMessage, handleEvent,
    getScope, getGeneration = () => 0, toMessage, isActive = () => true, isSealedPlain = () => false,
    transformMessage = message => message,
    // Direct-file controls (native contacts): { persist(packet), ready(packet) },
    // or a function returning them (the adapter can start later).
    // They never reach chat, history or notifications.
    handleControl = null,
    sendCommit = () => true, requestReplay = () => {},
    onError = err => console.warn('[gateway-dm] receive pending:', err) }) {
    let generation = 0, timer = null, recovering = null;
    const queues = new Map(), presented = new Set(), waiting = new Map();
    const context = () => {
        const scope = getScope(), epoch = generation, session = getGeneration();
        return { scope, current: () => epoch === generation && scope === getScope() && session === getGeneration() && isActive() };
    };
    function serialized(key, work) {
        const run = (queues.get(key) || Promise.resolve()).catch(() => {}).then(work);
        queues.set(key, run);
        run.finally(() => { if (queues.get(key) === run) queues.delete(key); }).catch(() => {});
        return run;
    }
    async function complete(row, ctx) {
        const key = ctx.scope + row.receiveId;
        if (!ctx.current()) return false;
        if (await receipts.has(ctx.scope, row.receiveId)) {
            if (!ctx.current()) return false;
            if (row.data.commit && await sendCommit(row.data.commit) === false) return false;
            if (!ctx.current()) return false;
            if (!row.data.commit) await receipts.acknowledge(ctx.scope, row.receiveId);
            if (!ctx.current()) return false;
            await e2e.finishDmReceive(row.peerId, row.receiveId, ctx.current);
            presented.delete(key);
            return true;
        }
        if (!ctx.current()) return false;
        if (isDirectFileText(row.content)) {
            const packet = { text: row.content, messageId: row.data.message.message_id, receiveId: row.receiveId,
                authenticatedFrom: row.data.control || null, current: ctx.current };
            // Only a relayed control names its device; a control inside an ordinary
            // DM, or with direct files off, is consumed without effect. A failed
            // write is kept for retry, like the pod path.
            const handlers = typeof handleControl === 'function' ? handleControl() : handleControl;
            const usable = !!handlers?.persist && !!packet.authenticatedFrom;
            if (usable && (await handlers.persist(packet) !== true || !ctx.current())) return false;
            if (!await receipts.remember(ctx.scope, row.receiveId, null, null) || !ctx.current()) return false;
            await receipts.acknowledge(ctx.scope, row.receiveId);
            if (!ctx.current()) return false;
            await e2e.finishDmReceive(row.peerId, row.receiveId, ctx.current);
            presented.delete(key);
            if (usable) { try { await handlers.ready?.(packet); } catch { /* The durable inbox retries. */ } }
            return true;
        }
        const message = await transformMessage({ ...row.data.message, content: row.content, e2e: false,
            _persistDm: true, _dmHistoryManaged: true }, ctx.current);
        if (!message || !ctx.current() || ['message_id', 'thread_id', 'from_webid']
            .some(field => message[field] !== row.data.message[field])) return false;
        if (!isSealedPlain(message.content)) {
            if (!presented.has(key)) {
                presented.add(key);
                try { await handleEvent(message); } catch (err) { onError(err); }
            }
            if (!ctx.current() || await persistMessage(message) === false || !ctx.current()) return false;
        }
        if (!await receipts.remember(ctx.scope, row.receiveId, null, row.data.commit) || !ctx.current()) return false;
        if (row.data.commit && await sendCommit(row.data.commit) === false) return false;
        if (!ctx.current()) return false;
        if (!row.data.commit) await receipts.acknowledge(ctx.scope, row.receiveId);
        if (!ctx.current()) return false;
        await e2e.finishDmReceive(row.peerId, row.receiveId, ctx.current);
        presented.delete(key);
        return true;
    }
    async function receive(event) {
        const ctx = context();
        if (!ctx.current() || event.payload && ('native_ref_v' in event.payload && event.payload.native_ref_v !== 1
            || 'native_action_v' in event.payload && event.payload.native_action_v !== 1)) return false;
        const receiveId = await dmEnvelopeFingerprint(gatewayDmEnvelope(event));
        if (!ctx.current()) return false;
        const key = ctx.scope + receiveId;
        if (!waiting.has(key) && waiting.size >= 1024) return false;
        waiting.set(key, { scope: ctx.scope, event });
        const result = await serialized(key, async () => {
            if (!ctx.current()) return false;
            const p = event.type === 'dm_fanout' ? event.payload : event;
            const peerId = event.type === 'dm_fanout'
                ? event.from_webid + '#' + (p.from_device_id || event.from_webid) : event.from_webid;
            if (await receipts.has(ctx.scope, receiveId)) {
                if (!ctx.current()) return false;
                const rawCommit = gatewayReceiveCommit(event);
                const commit = rawCommit ? { ...rawCommit, receive_id: receiveId } : null;
                if (commit && await sendCommit(commit) === false) return false;
                if (!ctx.current()) return false;
                if (!commit) await receipts.acknowledge(ctx.scope, receiveId);
                if (!ctx.current()) return false;
                await e2e.finishDmReceive(peerId, receiveId, ctx.current);
                return true;
            }
            if (!ctx.current() || await receipts.hasSpace(ctx.scope) === false) return false;
            if (!presented.has(ctx.scope + receiveId) && presented.size >= 1024) return false;
            const control = event.type === 'native_direct_control';
            const message = control ? { type: 'message', message_id: event.message_id, thread_id: event.from_webid, from_webid: event.from_webid } : toMessage(event);
            if (!message?.message_id || !message.thread_id) return false;
            const rawCommit = gatewayReceiveCommit(event);
            const data = { transport: 'gateway', scope: ctx.scope, message, commit: rawCommit ? { ...rawCommit, receive_id: receiveId } : null,
                ...(control ? { control: { webId: event.from_webid, deviceId: event.from_device_id } } : {}) };
            let content;
            try {
                // The gateway authenticated the sender; its relay carries the
                // post-quantum handshake (when kem is present) and ratchet step.
                const pq = Object.fromEntries(Object.entries(pqFields(p)).map(([field, value]) => [PQ_OPTION[field], value]));
                content = await e2e.ratchetDecrypt(peerId, p.content, p.nonce, p.msg_num ?? 0,
                    p.ratchet_pub ?? null, p.pn ?? 0, { receiveId, receiveData: data, current: ctx.current,
                        ...(pq.kem ? { pqTransport: true } : { pqSteps: true }),
                        ...(p.e2e_v === 1 || p.e2e_v === 2 ? { e2eV: p.e2e_v } : {}), ...pq });
            } catch (err) {
                // Invalid/spent ciphertext cannot recover by retrying local
                // storage. Keep transient storage failures, not poison events.
                if (err?.name === 'E2EDecryptError' || err?.name === 'E2ENoSessionError') waiting.delete(key);
                throw err;
            }
            return complete({ peerId, receiveId, content, data }, ctx);
        });
        if (result) waiting.delete(key);
        return result;
    }
    function recover() {
        if (recovering) return recovering;
        const ctx = context();
        const run = (async () => {
            if (!ctx.current()) return;
            for (const row of await e2e.pendingDmReceives()) {
                if (!ctx.current()) return;
                if (row.data.scope !== ctx.scope) continue;
                try {
                    if (await serialized(ctx.scope + row.receiveId, () => complete(row, ctx))) waiting.delete(ctx.scope + row.receiveId);
                }
                catch (err) { onError(err); }
            }
            if (receipts.pendingCommits) for (const commit of await receipts.pendingCommits(ctx.scope)) {
                if (!ctx.current()) return;
                await sendCommit(commit);
            }
            if (ctx.current()) await requestReplay();
            for (const row of [...waiting.values()]) {
                if (!ctx.current()) return;
                if (row.scope !== ctx.scope) continue;
                try { await receive(row.event); } catch (err) { onError(err); }
            }
        })();
        recovering = run;
        run.finally(() => { if (recovering === run) recovering = null; }).catch(() => {});
        return run;
    }
    return {
        receive, recover,
        async confirmCommit(event) {
            const ctx = context();
            if (!ctx.current() || !/^[a-f0-9]{64}$/.test(event?.receive_id || '')) return false;
            const pending = await receipts.pendingCommits(ctx.scope);
            const known = pending.find(command => command.receive_id === event.receive_id);
            if (known?.native_ref_v === 1 && event.native_ref_v !== 1 || known?.native_action_v === 1 && event.native_action_v !== 1) return false;
            return receipts.confirmCommit(ctx.scope, event.receive_id, event);
        },
        start() {
            if (!timer) timer = setInterval(() => recover().catch(onError), 5000);
            return recover().catch(onError);
        },
        stop() { generation++; if (timer) clearInterval(timer); timer = null; presented.clear(); waiting.clear(); recovering = null; },
    };
}
