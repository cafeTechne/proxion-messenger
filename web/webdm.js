import { dmEnvelopeFingerprint } from './dm-receipts.js';

// webdm.js — gateway-free direct messages (R103).
//
// Delivery and receipt for DMs when there is no gateway. Sending: main.js has
// already ratchet-encrypted the payload (e2e.js), so this just wraps it in an
// envelope and drops it into the recipient's pod (pod.js podDropDm). Receiving:
// watch our own DM drop box (notify.js), and for each envelope decrypt it with
// the ratchet and hand main.js a normal "message" event, then delete the drop.
//
// The pod only ever stores ciphertext. Dependencies are injected so this is
// unit-testable without a browser or a live pod.

// The recipient's pod storage root, derived from their WebID. CSS-style WebIDs
// live at {root}profile/card#me; fall back to the origin.
export function peerPodRootFromWebId(webId) {
    if (!webId) return null;
    const noFrag = webId.split('#')[0];
    const i = noFrag.indexOf('/profile/');
    if (i > 0) return noFrag.slice(0, i + 1);
    try { return new URL(webId).origin + '/'; } catch { return null; }
}

// A WebID a web DM can be addressed to: https, or http only on a loopback host
// (a local test pod). Also the shape DM thread ids take in the web build.
// It must look like a profile: a #fragment or a profile/card path, and no
// query. A gateway link (/i/<token>, ?from=, ?join=, a bare site) is not one.
const _LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
export function isDmPeerWebId(id) {
    if (typeof id !== 'string' || id.length > 2048) return false;
    if (/[<>"{}|\\^`\s]/.test(id)) return false;
    let u;
    try { u = new URL(id); } catch { return false; }
    if (u.search || /^\/i\/[^/]*\/?$/.test(u.pathname)) return false;
    if (!(u.hash.length > 1 || /\/(profile|card)(\/|$)/i.test(u.pathname))) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && _LOOPBACK.has(u.hostname);
}

// Reserved control text is never ordinary chat, including unknown versions.
export const isDirectFileText = text => typeof text === 'string' && text.startsWith('[proxion-direct-file:');

// Post-quantum header fields (handshake and ratchet step) as decrypt options.
const pqHeader = env => Object.fromEntries([['kem', 'kem'], ['pq_pub', 'pqPub'], ['pq_ct', 'pqCt'], ['pq_ref', 'pqRef']]
    .filter(([wire]) => typeof env?.[wire] === 'string').map(([wire, name]) => [name, env[wire]]));

// Build the wire envelope from an (already-encrypted) DM command payload.
export function envelopeFromDmPayload(payload, selfWebId, displayName = '') {
    return {
        v: 1,
        from_webid: selfWebId,
        from_display_name: payload.from_display_name ?? displayName ?? '',
        message_id: payload.message_id,
        content: payload.content,                 // ciphertext when e2e
        e2e: !!payload.e2e,
        nonce: payload.nonce || null,
        msg_num: payload.msg_num ?? null,
        pn: payload.pn ?? null,
        ratchet_pub: payload.ratchet_pub || null,
        x25519_pub: payload.x25519_pub || null,
        reply_to_id: payload.reply_to_id || null,
        timestamp: payload.timestamp || new Date().toISOString(),
        ...Object.fromEntries(['kem', 'pq_pub', 'pq_ct', 'pq_ref'].filter(key => typeof payload[key] === 'string').map(key => [key, payload[key]])),
    };
}

// Sender verification result for a received envelope:
//   'verified'    the signature verifies and the sender's own pod names its signer
//   'unavailable' the signature verifies but the sender's signer identity could
//                 not be fetched this time (retry later)
//   'rejected'    unsigned, bad signature, or a signer the sender did not publish
// A boolean from an injected verifier maps true -> verified, false -> rejected.
function _verifyStatus(v) {
    if (v === true || v === 'verified') return 'verified';
    if (v === 'unavailable') return 'unavailable';
    return 'rejected';
}

// Build the verifySender used by createWebDm. Dependencies are injected so it is
// testable without a pod: verifyDmSig/verifyFanoutSig (dmsig.js), fetchSigner
// (pod.js podFetchPeerSigner(root, { fresh }), null when unreachable), verifyDeviceCert
// (device-cert.js).
// `verifyPqSig(env, pqSignerB64u)` checks the ML-DSA-65 `pq_sig`. Once a signer's
// identity document has published a post-quantum key (`pq_signer`), every later
// envelope from that signer must carry a valid `pq_sig`; the record is sticky
// (`pqSigners`), so a suppressed or stale identity fetch cannot downgrade it.
export function createSenderVerifier({ verifyDmSig, verifyFanoutSig, fetchSigner, verifyDeviceCert, verifyPqSig = null, pqSigners = null }) {
    return async function verifySender(env) {
        if (!env || !env.from_webid || !env.signer || !env.sig) return 'rejected';
        const sigOk = env.kind === 'fanout' ? await verifyFanoutSig(env) : await verifyDmSig(env);
        if (!sigOk) return 'rejected';
        const root = peerPodRootFromWebId(env.from_webid);
        let iddoc = await fetchSigner(root);
        if (!iddoc) return 'unavailable';
        // A signer other than the one read may be new (the sender replaced its
        // keys): read the sender's document once more, bypassing any cache.
        if (env.signer !== iddoc.signer && !env.cert) iddoc = (await fetchSigner(root, { fresh: true })) || iddoc;
        if (verifyPqSig && env.signer === iddoc.signer) {
            const pqKey = typeof iddoc.pq_signer === 'string' ? iddoc.pq_signer : pqSigners?.get(env.signer) || null;
            if (typeof iddoc.pq_signer === 'string') pqSigners?.set(env.signer, iddoc.pq_signer);
            if (pqKey && !await verifyPqSig(env, pqKey)) return 'rejected';
        }
        if (env.signer === iddoc.signer) return 'verified';
        if (iddoc.account_did && env.cert && verifyDeviceCert) {
            const acct = await verifyDeviceCert(env.cert, { expectedAccountDid: iddoc.account_did, expectedDeviceDid: env.signer });
            if (acct && acct === iddoc.account_did) return 'verified';
        }
        return 'rejected';
    };
}

// Optional, for the desktop client (gwpod.js): isKnownSender(webid) and
// onMessageRequest(info) hold a verified drop from someone who is not a contact
// as a message request (left in the inbox, not decrypted) until the user
// accepts; strictSender also refuses an unverified unencrypted drop instead of
// showing it. The browser build passes none of these and behaves as before.
export function createWebDm({ pod, e2e, notify, handleEvent, getSelfWebId, getDisplayName, getMyDeviceId, persistMessage, signEnvelope, verifySender, onUnverifiedDrop, onUndecryptableDrop, isBlocked, isKnownSender, onMessageRequest, strictSender = false, receipts = null, getGeneration = () => 0, reconcileMs = 15000,
    setTimer = (fn, ms) => setInterval(fn, ms), clearTimer = handle => clearInterval(handle) }) {
    let _unsub = null;
    let _draining = null;
    let _drainingGeneration = 0;
    let _drainAgain = false;
    let _starting = null;
    let _generation = 0, _reconciliation = null;
    // A decrypt spends its ratchet key even if deleting the drop fails. Remember
    // exact envelopes in memory and, when available, in device-scoped receipts.
    // Retain failed acknowledgements; evict successful ones first at the cap.
    const _consumed = new Map();
    const MAX_CONSUMED = 1024;
    // Drops from a verified sender that were written on a session this device
    // does not hold (e2e.js E2EStaleSessionError): shown once as unreadable and
    // not tried again here. They stay in the inbox, because another device with
    // the same keys may still hold that session (a restore elsewhere).
    const _stale = new Set();
    const MAX_STALE = 512;
    let reconciliationScope = '', durableCursor = '', memoryCursor = '';
    let durableFirst = false;
    let controlHandlers = null;

    const scope = () => JSON.stringify([getSelfWebId() || '', getMyDeviceId ? getMyDeviceId() || '' : '']);
    async function _remember(context) {
        if (!receipts || !context.current()) return;
        try { context.durable = await receipts.remember(context.scope, context.fingerprint, context.url); context.pending = context.durable; }
        catch { /* preserve live delivery if local storage is unavailable */ }
    }
    const receivePeer = env => env.kind === 'fanout'
        ? env.from_webid + '#' + (env.payload?.from_device_id || env.from_webid) : env.from_webid;
    async function _finishRecovery(context, peer) {
        if (!context.recoverable) return true;
        if (!context.durable || !context.current()) return false;
        return await e2e.finishDmReceive(peer, context.fingerprint, context.current);
    }
    async function _acknowledge(url, context) {
        if (!context.current()) return;
        _consumed.set(context.key, { acknowledged: false, url });
        if (receipts && context.durable && !context.pending) {
            try { await receipts.remember(context.scope, context.fingerprint, url); } catch { /* memory fallback */ }
        }
        if (!context.current()) return;
        const ok = await pod.podDeleteDmDrop(url);
        if (ok) {
            _consumed.set(context.key, { acknowledged: true, url });
            if (receipts && context.durable) {
                try { await receipts.acknowledge(context.scope, context.fingerprint); } catch { /* retry remains safe */ }
            }
        }
    }

    async function _reconcile(accountScope, current) {
        if (typeof pod.podDmDropExists !== 'function' || !current()) return;
        if (reconciliationScope !== accountScope) {
            reconciliationScope = accountScope; durableCursor = ''; memoryCursor = '';
            durableFirst = false;
        }
        // Alternate bounded pages so an unavailable resource in live memory
        // cannot starve receipts restored from storage (or the reverse).
        const prefix = accountScope + '\n';
        const memory = [..._consumed].filter(([key, row]) => key.startsWith(prefix) && !row.acknowledged && !row.recovering)
            .map(([key, row]) => ({ fingerprint: key.slice(prefix.length), url: row.url })).sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
        let memoryStart = memory.findIndex(row => row.fingerprint > memoryCursor); if (memoryStart < 0) memoryStart = 0;
        const page = memory.slice(memoryStart, memoryStart + 8);
        let durable = [];
        if (receipts?.pending && receipts?.acknowledgeMissing) {
            try {
                durable = await receipts.pending(accountScope, { after: durableCursor, limit: 8 });
                if (!current()) return;
            } catch { /* live memory still reconciles during storage failures */ }
        }
        const useDurable = durable.length && (durableFirst || !page.length);
        durableFirst = !durableFirst;
        for (const row of useDurable ? durable : page) {
            if (!current()) return;
            if (useDurable) durableCursor = row.fingerprint;
            else memoryCursor = row.fingerprint;
            let exists;
            try { exists = await pod.podDmDropExists(row.url); } catch { return; }
            if (!current() || exists === null || exists === undefined) return;
            if (exists !== false) continue;
            if (receipts?.acknowledgeMissing) {
                try { await receipts.acknowledgeMissing(accountScope, row.fingerprint, row.url); } catch { /* retain pending storage */ }
            }
            if (!current()) return;
            const key = prefix + row.fingerprint, remembered = _consumed.get(key);
            if (remembered?.url === row.url) _consumed.set(key, { ...remembered, acknowledged: true });
        }
    }

    function _hasReceiptSpace() {
        if (_consumed.size < MAX_CONSUMED) return true;
        for (const [url, { acknowledged }] of _consumed) {
            if (acknowledged) { _consumed.delete(url); return true; }
        }
        // Apply backpressure rather than forgetting a spent key during a long
        // deletion outage. The untouched inbox entries remain available later.
        return false;
    }

    // Drop an (already-encrypted) DM to the recipient's pod inbox.
    async function dropDm(payload, { requireSigned = false, current: callerCurrent = () => true } = {}) {
        const generation = _generation, accountScope = scope(), session = getGeneration();
        const current = () => generation === _generation && accountScope === scope() && session === getGeneration() && callerCurrent();
        const to = payload.target_webid || payload.to_webid;
        if (!to) return false;
        const root = peerPodRootFromWebId(to);
        if (!root) return false;
        const env = envelopeFromDmPayload(payload, getSelfWebId(), getDisplayName ? getDisplayName() : '');
        // R107: sign the envelope so the recipient can confirm it really came from
        // this WebID's owner (best effort — an unsigned drop still delivers).
        if (signEnvelope) { try { const _s = await signEnvelope(env); if (_s) Object.assign(env, _s); } catch { /* deliver unsigned */ } }
        if (requireSigned && (!env.e2e || !env.sig || !env.signer || env.signer !== getMyDeviceId?.())) return false;
        if (!current()) return false;
        const ok = await pod.podDropDm(root, env);
        // The contact may have new keys (and a new inbox): read them before the next send.
        if (!ok) e2e.markPeerKeyStale?.(to);
        return ok;
    }

    // Multi-device send: one per-device encrypted entry per recipient device (and
    // our own other devices). Each entry goes to that WebID's pod inbox, tagged
    // with to_device_id so the right device claims it (devices share a pod inbox).
    async function dropFanout(cmd, { onAccepted = () => {} } = {}) {
        const generation = _generation, accountScope = scope(), session = getGeneration();
        const current = () => generation === _generation && accountScope === scope() && session === getGeneration();
        const entries = cmd && cmd.fanout;
        if (!Array.isArray(entries)) return false;
        // Every intended recipient device must accept its copy. The fanout also
        // carries self-sync copies to our own other devices; those
        // land in our own inbox and must not be counted as delivery, or a DM that
        // reached none of the peer's devices would falsely clear its pending state.
        const self = getSelfWebId();
        let recipients = 0, accepted = 0;
        for (const e of entries) {
            if (!current()) return false;
            if (!e || !e.to_webid) continue;
            if (e.to_webid !== self) recipients++;
            const root = peerPodRootFromWebId(e.to_webid);
            if (!root) continue;
            const envelope = {
                v: 1, kind: 'fanout', from_webid: self,
                message_id: cmd.message_id, to_device_id: e.to_device_id, payload: e.payload,
            };
            // R107: sign each fanout copy (bound to its to_device_id) so the peer's
            // device can verify it, same as a single-send DM.
            if (signEnvelope) { try { const _s = await signEnvelope(envelope); if (_s) Object.assign(envelope, _s); } catch { /* deliver unsigned */ } }
            if (!current()) return false;
            const ok = await pod.podDropDm(root, envelope);
            if (!current()) return false;
            if (ok) {
                onAccepted([{ to_webid: e.to_webid, to_device_id: e.to_device_id }]);
                if (e.to_webid !== self) accepted++;
            }
        }
        return recipients > 0 && accepted === recipients;
    }

    async function _senderStatus(env) {
        if (!verifySender) return 'rejected';
        try { return _verifyStatus(await verifySender(env)); } catch { return 'unavailable'; }
    }

    // A drop that claims a sender we could not verify and that has no session to
    // decrypt under: it must not start one (the inbox is public-Append, so anyone
    // can drop an envelope naming any WebID). Tell the user it arrived without
    // opening it, and remove it.
    async function _rejectUnverified(url, env, context) {
        console.warn('[webdm] unverified first-contact drop from', env.from_webid, '- not opened');
        if (onUnverifiedDrop) { try { onUnverifiedDrop({ from_webid: env.from_webid, message_id: env.message_id }); } catch { /* notice is best effort */ } }
        await _acknowledge(url, context);
    }

    function _messageRequest(env) {
        try {
            onMessageRequest({
                from_webid: env.from_webid,
                from_display_name: typeof env.from_display_name === 'string' ? env.from_display_name.slice(0, 100) : '',
                message_id: env.message_id,
            });
        } catch { /* the request UI is best effort; the drop stays */ }
    }

    function _markStale(key, from) {
        if (_stale.size >= MAX_STALE) _stale.delete(_stale.values().next().value);
        _stale.add(key);
        console.warn('[webdm] drop from', from, 'was written to a session this device does not hold');
    }

    async function _handleEnvelope(url, env, context) {
        const from = env && env.from_webid;
        if (!from) return;
        // A blocked sender's drop is removed unread, before any verify or decrypt.
        if (isBlocked && isBlocked(from)) {
            if (env.kind !== 'fanout' || !getMyDeviceId || !env.to_device_id || env.to_device_id === getMyDeviceId()) {
                await _acknowledge(url, context);
            }
            return;
        }
        // Not a contact yet: a verified drop waits in the inbox as a message
        // request; anything unverified falls through to the first-contact rules.
        const _unknown = !!(isKnownSender && onMessageRequest && !isKnownSender(from));
        // Multi-device fanout copy: only the one addressed to THIS device is ours
        // (devices share a pod inbox). Leave a sibling's copy for that device to
        // claim. Reuse the app's dm_fanout handler for the per-device decrypt.
        if (env.kind === 'fanout') {
            if (getMyDeviceId && env.to_device_id && env.to_device_id !== getMyDeviceId()) return;
            if (_stale.has(context.key)) return;
            const status = await _senderStatus(env);
            if (!context.current()) return;
            if (_unknown && status === 'verified') { _messageRequest(env); return; }
            const verified = status === 'verified';
            const p = env.payload || {};
            if (strictSender && !verified && !p.e2e) {
                if (status === 'unavailable') return;
                await _rejectUnverified(url, env, context);
                return;
            }
            if (!verified && p.e2e) {
                // Same session id main.js uses for a fanout copy.
                const pid = from + '#' + (p.from_device_id || from);
                const known = e2e.hasSession ? await e2e.hasSession(pid) : false;
                if (!known) {
                    if (status === 'unavailable') return;   // retry once the signer is reachable
                    await _rejectUnverified(url, env, context);
                    return;
                }
            }
            const handled = await handleEvent({
                type: 'dm_fanout', to_device_id: env.to_device_id,
                from_webid: env.from_webid, message_id: env.message_id, payload: env.payload,
                sender_verified: verified,
                // Only a verified envelope may start a new ratchet session.
                allow_session_init: verified,
                _dmCurrent: context.current,
                _dmReceiveId: context.recoverable ? context.fingerprint : undefined,
                _dmReplay: !!_consumed.get(context.key)?.recovering,
            });
            if (handled === false) return;
            // A copy written on a session this device does not hold: as for an
            // inbox drop, shown once when the sender is verified, never retried here.
            if (handled?.stale) {
                if (!verified) return;
                _markStale(context.key, from);
                if (onUndecryptableDrop && context.current()) {
                    try {
                        onUndecryptableDrop({ from_webid: from, message_id: env.message_id, timestamp: env.timestamp,
                            ...(typeof handled.thread_id === 'string' && handled.thread_id ? { thread_id: handled.thread_id } : {}) });
                    } catch { /* notice is best effort */ }
                }
                return;
            }
            if (context.recoverable) _consumed.set(context.key, { acknowledged: false, recovering: true, url });
            if (handled?.persisted !== false) await _remember(context);
            if (context.recoverable && handled?.persisted === false) return;
            if (!await _finishRecovery(context, receivePeer(env))) return;
            await _acknowledge(url, context);
            return;
        }
        // R107: is this envelope really signed by from_webid's owner? Checked
        // BEFORE decrypting, because decrypting with no session would create one
        // from the envelope's ratchet_pub.
        if (_stale.has(context.key)) return;
        const status = await _senderStatus(env);
        if (!context.current()) return;
        const sender_verified = status === 'verified';
        if (_unknown && sender_verified) { _messageRequest(env); return; }
        if (strictSender && !sender_verified && !env.e2e) {
            if (status === 'unavailable') return;   // retry once the signer is reachable
            await _rejectUnverified(url, env, context);
            return;
        }
        let content = env.content;
        try {
            if (env.e2e) {
                // Do NOT cache the peer's long-term x25519_pub yet: an attacker can
                // drop an e2e envelope into our public-Append inbox, and caching an
                // unverified key here would pre-seed the trusted send-side key cache
                // (isE2EEnabled) so our first reply encrypts under the attacker's key.
                // Only a verified envelope may create the session. An unverified one
                // decrypts only under an existing session, whose keys only the peer
                // it was set up with can produce (the AEAD tag must verify, and a
                // failed decrypt leaves the stored state unchanged).
                // A signed first message on an established session is adopted only
                // when the sender's pod shows a key restore (a higher key epoch).
                const peerKeyEpoch = sender_verified && e2e.peerKeyEpoch ? { peerKeyEpoch: () => e2e.peerKeyEpoch(from, peerPodRootFromWebId(from)) } : {};
                content = await e2e.ratchetDecrypt(from, env.content, env.nonce, env.msg_num, env.ratchet_pub, env.pn || 0,
                    { allowInit: sender_verified, pqTransport: true, ...pqHeader(env), ...peerKeyEpoch,
                        // The sender's key its signed envelope names: a session it starts records it.
                        ...(sender_verified && typeof env.x25519_pub === 'string' ? { peerPub: env.x25519_pub } : {}),
                        ...(context.recoverable ? { receiveId: context.fingerprint, current: context.current } : {}) });
            }
        } catch (err) {
            if (err && err.name === 'E2ENoSessionError') {
                if (status === 'unavailable') {
                    console.warn('[webdm] sender identity unreachable, leaving first-contact drop for retry');
                    return;
                }
                await _rejectUnverified(url, env, context);
                return;
            }
            // Written on a session this device does not hold, by a sender who has
            // not yet seen this browser's new keys: say so in the thread once.
            if (err && err.name === 'E2EStaleSessionError' && sender_verified) {
                _markStale(context.key, from);
                if (onUndecryptableDrop && context.current()) {
                    try { onUndecryptableDrop({ from_webid: from, message_id: env.message_id, timestamp: env.timestamp }); } catch { /* notice is best effort */ }
                }
                return;
            }
            // Leave an undecryptable drop in place for a later retry (bounded by
            // the inbox cap); never delete a drop we could not read.
            console.warn('[webdm] decrypt failed, leaving drop for retry:', err);
            return;
        }
        if (!context.current()) return;
        // Only now cache the sender's long-term x25519_pub (a signed field), and only
        // for a verified envelope: the send path (isE2EEnabled) trusts this cache to
        // skip the authenticated pod-key fetch, so an unverified key must never land.
        if (env.e2e && env.x25519_pub && sender_verified) e2e.cachePeerPub(from, env.x25519_pub);
        if (isDirectFileText(content)) {
            // Controls require both encryption and independently verified device
            // authorship. Do not fall through to chat/history/notifications.
            if (!env.e2e || !sender_verified || !controlHandlers?.persist) return;
            const handlers = controlHandlers;
            const packet = { text: content, messageId: env.message_id, receiveId: context.fingerprint,
                authenticatedFrom: { webId: from, deviceId: env.signer }, current: context.current };
            if (await handlers.persist(packet) !== true || !context.current()) return;
            await _remember(context);
            if (context.recoverable && !context.durable) return;
            if (!await _finishRecovery(context, from) || !context.current()) return;
            try { if (await handlers.ready?.(packet) === false) return; } catch { return; }
            if (context.current()) await _acknowledge(url, context);
            return;
        }
        const message = {
            type: 'message',
            message_id: env.message_id,
            thread_id: from,
            from_webid: from,
            from_display_name: env.from_display_name || '',
            content,
            timestamp: env.timestamp || new Date().toISOString(),
            reply_to_id: env.reply_to_id || null,
            source: 'local_dm',
            local: true,
            _persistDm: true,
            sender_verified,
        };
        // A recoverable decrypt saved plaintext with its ratchet advance. Keep
        // the drop until history and receipt writes succeed, and show it once
        // per live reader while those writes retry.
        if (!_consumed.get(context.key)?.recovering) {
            if (context.recoverable) _consumed.set(context.key, { acknowledged: false, recovering: true, url });
            try { await handleEvent(message); }
            catch (err) { console.warn('[webdm] message handling failed:', err); }
        }
        if (!context.current()) return;
        let persisted = true;
        if (persistMessage) { try { persisted = await persistMessage(message) !== false; } catch { persisted = false; } }
        if (persisted) await _remember(context);
        if (context.recoverable && !persisted) return;
        if (!await _finishRecovery(context, from)) return;
        await _acknowledge(url, context);
    }

    async function _drain(generation) {
        const accountScope = scope(), session = getGeneration();
        const current = () => generation === _generation && accountScope === scope() && session === getGeneration();
        await _reconcile(accountScope, current);
        if (!current()) return;
        const drops = await pod.podReadDmDrops();
        for (const d of drops) {
            if (!current()) return;
            if (!d || !d.url || !d.envelope) continue;
            try {
                const fingerprint = await dmEnvelopeFingerprint(d.envelope);
                if (!current()) return;
                const context = { scope: accountScope, fingerprint, url: d.url, key: accountScope + '\n' + fingerprint, current, durable: false };
                context.recoverable = typeof e2e.finishDmReceive === 'function'
                    && !!(d.envelope.kind === 'fanout' ? d.envelope.payload?.e2e : d.envelope.e2e);
                const consumed = _consumed.get(context.key);
                if (consumed && !consumed.recovering) {
                    if (!consumed.acknowledged || consumed.url !== d.url) {
                        if (receipts) { try { context.durable = await receipts.has(accountScope, fingerprint); } catch { /* memory fallback */ } }
                        await _acknowledge(d.url, context);
                    }
                    continue;
                }
                if (!consumed && !_hasReceiptSpace()) continue;
                if (receipts) {
                    try { context.durable = await receipts.has(accountScope, fingerprint); }
                    catch { /* encrypted recovery still prevents losing a spent key */ }
                    if (!current()) return;
                    if (context.durable) {
                        if (await _finishRecovery(context, receivePeer(d.envelope))) {
                            if (!current()) return;
                            if (controlHandlers?.recovered && d.envelope.kind !== 'fanout') {
                                try {
                                    if (await controlHandlers.recovered({ messageId: d.envelope.message_id, receiveId: fingerprint,
                                        authenticatedFrom: { webId: d.envelope.from_webid, deviceId: d.envelope.signer }, current }) === false) continue;
                                } catch { continue; }
                            }
                            await _acknowledge(d.url, context);
                        }
                        continue;
                    }
                    try { if (await receipts.hasSpace(accountScope) === false) continue; }
                    catch { /* recovery remains until receipt storage recovers */ }
                }
                if (current() && (consumed || _hasReceiptSpace())) await _handleEnvelope(d.url, d.envelope, context);
            } catch (err) { console.warn('[webdm] drop handling failed:', err); }
        }
    }

    // Coalesce notifications/reconnect/manual refresh into a single reader.
    // Requests during a read trigger a fresh scan, so a newly arrived drop isn't
    // lost simply because the current listing was captured before it arrived.
    function drainOnce() {
        if (_draining && _drainingGeneration !== _generation) {
            const generation = _generation;
            return _draining.catch(() => {}).then(() => {
                if (generation === _generation) return drainOnce();
            });
        }
        if (_draining) { _drainAgain = true; return _draining; }
        const generation = _generation;
        _drainingGeneration = generation;
        _draining = Promise.resolve().then(async () => {
            do {
                _drainAgain = false;
                await _drain(generation);
            } while (_drainAgain && generation === _generation);
        }).finally(() => { _draining = null; });
        return _draining;
    }

    // A live watcher can miss an event, and a failed DELETE need not change the
    // inbox ETag. Independently reconcile through the same serialized reader.
    function stopReconciliation() {
        if (_reconciliation) clearTimer(_reconciliation.handle);
        _reconciliation = null;
    }
    function startReconciliation(generation) {
        if (_reconciliation) return;
        const accountScope = scope(), session = getGeneration();
        const timer = { handle: null };
        _reconciliation = timer;
        timer.handle = setTimer(() => {
            if (_reconciliation !== timer) return;
            if (generation !== _generation || accountScope !== scope() || session !== getGeneration()) {
                stopReconciliation(); return;
            }
            return drainOnce().catch(() => {});
        }, reconcileMs);
        timer.handle?.unref?.();
    }

    // Subscribe before the initial listing so arrivals during startup trigger
    // another scan. Concurrent starts share initialization and one subscription.
    function start() {
        if (_starting) return _starting;
        const generation = _generation;
        const starting = Promise.resolve().then(async () => {
            const inbox = await pod.podEnsureDmInbox();
            if (generation !== _generation) return null;
            if (!_unsub && inbox && notify && notify.watchResource) {
                _unsub = notify.watchResource(inbox, () => {
                    if (generation === _generation) drainOnce().catch(() => {});
                });
            }
            if (inbox) startReconciliation(generation);
            await drainOnce();
            return generation === _generation ? inbox : null;
        }).finally(() => { if (_starting === starting) _starting = null; });
        _starting = starting;
        return starting;
    }

    function stop() {
        _generation++;
        stopReconciliation();
        _drainAgain = false;
        _starting = null;
        if (_unsub) { try { _unsub(); } catch { /* ignore */ } _unsub = null; }
        controlHandlers = null;
    }

    return { dropDm, dropFanout, drainOnce, start, stop,
        setControlHandlers: handlers => { controlHandlers = handlers; } };
}
