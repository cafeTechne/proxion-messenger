// Application ownership for browser DM files. The controller owns live I/O;
// journals and local file history own presentation after reload.
import { directFilePrincipal, directFileControl, directFileConversation, directFileScope, directFileManifest, directStreamManifest,
    sameFilePrincipal, encodeDirectFileControl, decodeDirectFileControl, DIRECT_FILE_BYTES } from './direct-file-protocol.js';
import { DIRECT_STREAM_MAX_BYTES, hashFileStream, createDiskStreamSink, checkStoredStreamFile, readStoredStream, openStoredStream } from './direct-file-stream.js';
import { resolveStreamFileName, removeStreamFile } from './opfs-stream-sink.js';
import { createDirectFileOutbox } from './direct-file-outbox.js';
import { createDirectFileSession } from './direct-file-session.js';
import { verifyDirectFile } from './direct-file-frames.js';
import { recoverDirectFileRecord, directFileHistoryMatches } from './direct-file-records.js';
import { sanitizeFilename } from './e2e-secondary.js';
import { directHistorySource, canReleaseDirectSource, canReselectDirectSource } from './direct-file-sources.js';
import { createDirectFileReconnect } from './direct-file-reconnect.js';
import { directJournalKey } from './direct-file-journal.js';
import { createDirectFileAvailability } from './direct-file-availability.js';
import { createDirectFileRepair } from './direct-file-repair.js';
import { pqPeers as defaultPqPeers } from './pq-peers.js';

const complete = new Set(['saved', 'delivered', 'declined', 'cancelled', 'expired', 'interrupted']);
const isStreamSource = value => value instanceof Blob
    || (!!value && typeof value.readSlice === 'function' && Number.isSafeInteger(value.size) && value.size >= 0);
const noopSubcontroller = { snapshot: () => ({}), tick() {}, dispose() {}, restore() {}, authorizes: () => false, verifySource: async () => false, refresh: async () => true, action: async () => ({ ok: false, reason: 'unavailable' }), receive: async () => false };
// Automatic resumes per transfer in one run of the app, and the pause between them.
const AUTO_RESUMES = 8, AUTO_RESUME_GAP_MS = 150000;
export function createDirectFiles({ getContext, store, transport, resolvePeer: resolvePeerRaw, history, isPeerAllowed = () => true,
    onChange = () => {}, onOffer = () => {}, onMessage = () => {}, now = Date.now, PC = globalThis.RTCPeerConnection, rtcConfiguration, allowRelay = false,
    openStreamSink = null, streamStorage = null, createStreamSink = createDiskStreamSink, sessionFactory = createDirectFileSession,
    checkStoredStream = async (offer, options) => checkStoredStreamFile(await resolveStreamFileName(offer), offer.file.size, options),
    removeStoredStream = offer => removeStreamFile(offer),
    pqPeers = defaultPqPeers }) {
    // Every signer lookup records whether that device seals file channels.
    const resolvePeer = async peerWebId => {
        const destination = await resolvePeerRaw(peerWebId);
        if (destination?.principal) pqPeers.observe(destination.principal, destination.pqVersion);
        return destination;
    };
    const learnedPeers = new Set();
    const learnPeer = peerWebId => { if (!learnedPeers.has(peerWebId)) { learnedPeers.add(peerWebId); resolvePeer(peerWebId).catch(() => { learnedPeers.delete(peerWebId); }); } };
    const entries = new Map(), restores = new Map(), maintenance = new Map(), sendingPeers = new Map(), receivingPeers = new Map(), streamSources = new Map();
    let generation = 0, unsubscribe = null, timer = null, readyTimer = null, wasReady = false, starting = null, journalRevision = 0;
    const notify = () => { try { onChange(); } catch { /* Presentation is independent of custody. */ } };
    const localSelfPrincipal = (value, self) => self && value?.localWebId && value.localWebId !== self.webId
        ? directFilePrincipal({ webId: value.localWebId, deviceId: self.deviceId }) : null;
    const selfPrincipals = ctx => ctx.localSelf ? [ctx.self, ctx.localSelf] : [ctx.self];
    const matchesSelf = (principal, ctx) => sameFilePrincipal(principal, ctx.self)
        || (!!ctx.localSelf && sameFilePrincipal(principal, ctx.localSelf));
    const ctxForOffer = (ctx, offer) => ctx.localSelf
        && (sameFilePrincipal(ctx.localSelf, offer.from) || sameFilePrincipal(ctx.localSelf, offer.to))
        ? { ...ctx, self: ctx.localSelf } : ctx;
    function context() {
        const value = getContext(), self = directFilePrincipal(value?.self), localSelf = localSelfPrincipal(value, self), epoch = value?.epoch, pub = value?.pub, version = generation;
        if (!value?.ready || !self || !['string', 'number'].includes(typeof epoch)) return null;
        return { self, localSelf, epoch, pub, current: () => {
            const live = getContext(), liveLocal = localSelfPrincipal(live, self);
            return version === generation && !!live?.ready && live.epoch === epoch && live.pub === pub && sameFilePrincipal(live.self, self)
                && (localSelf ? sameFilePrincipal(localSelf, liveLocal) : !liveLocal);
        } };
    }
    const validEntry = entry => entry?.ctx.current() && isPeerAllowed(entry.peer.webId);
    const capable = () => !!context() && getContext()?.historyEnabled === true && typeof PC === 'function';
    async function localCopies(offer, self, scope, current) {
        const [saved, source] = await Promise.all([history.get(offer.transferId).catch(() => null), store.source(scope, offer.transferId, current).catch(() => null)]);
        const cached = !!source && await verifyDirectFile(source.blob, offer.file, current);
        const historyBlob = await directHistorySource(saved, offer, self, current);
        return { blob: cached ? source.blob : historyBlob, retained: !!source, history: historyBlob ? saved : null };
    }
    async function retainedCheckpoint(offer, ctx) {
        if (!sameFilePrincipal(ctx.self, offer.to)) return null;
        const options = { offer, self: ctx.self, current: ctx.current }; let info;
        try { info = await store.checkpoints.info(options); }
        catch (error) {
            if (!ctx.current()) return null;
            if (error.code !== 'checkpoint_corrupt') throw error;
            return { sessionId: null, bytes: 0, complete: false, damaged: true };
        }
        if (!info) return null;
        try { const saved = await store.checkpoints.load(options); return { sessionId: saved.sessionId, bytes: saved.bytes, complete: saved.complete, damaged: false }; }
        catch { if (!ctx.current()) return null; return { sessionId: info.sessionId, bytes: info.bytes, complete: false, damaged: true }; }
    }
    function detachSession(entry) {
        if (entry.state.checkpointPresent) entry.checkpoint = { sessionId: entry.state.sessionId, bytes: entry.state.checkpointBytes || 0,
            complete: entry.state.checkpointComplete === true, damaged: false };
        entry.session?.dispose(); entry.session = null;
    }
    function messageFor(entry) {
        const { offer, peer, ctx } = entry, file = offer.file;
        return { type: 'message', message_id: offer.transferId, thread_id: peer.webId, from_webid: offer.from.webId,
            content: file.name, timestamp: new Date(offer.createdAt).toISOString(), sender_verified: true,
            own: sameFilePrincipal(ctx.self, offer.from), local: true, source: 'local_dm', e2e: false,
            file: { filename: file.name, mime_type: file.mime, size: file.size, spoiler: file.spoiler,
                _directHash: file.digest, _directKind: file.kind, ...(file.kind === 'voice' ? { _directDurationMs: file.durationMs } : {}) } };
    }
    async function present(entry, { refresh = false } = {}) {
        if (!validEntry(entry)) return;
        try {
            const message = await history.get(entry.offer.transferId);
            if (validEntry(entry) && directFileHistoryMatches(message, entry.offer, entry.ctx.self)) {
                await onMessage({ ...messageForPresentation(message, entry), ...(refresh ? { _refreshAttachment: true } : {}) });
            }
        } catch { /* The durable message remains available on the next open. */ }
    }
    function messageForPresentation(message, entry) {
        return { ...message, type: 'message', source: 'local_dm', local: true, own: sameFilePrincipal(entry.ctx.self, entry.offer.from), sender_verified: true, e2e: false };
    }
    async function writeHistory(entry, blob, current) {
        if (!current() || !getContext()?.historyEnabled) return false;
        const message = messageFor(entry);
        const saved = blob.size === 0 ? await history.save({ ...message, file: { ...message.file, data_b64: '' } }, { current })
            : await history.saveFile(message, blob, { current });
        if (!current() || saved !== true) return false;
        entry.historySaved = true; await present(entry); return current();
    }
    function finishHistory(entry) {
        if (entry.savingHistory) return entry.savingHistory;
        const current = () => validEntry(entry) && getContext()?.historyEnabled === true;
        const job = (async () => {
            try {
                const source = await readSource(entry.offer.transferId, { current });
                if (!source) return false;
                return await writeHistory(entry, source.blob, current);
            } catch { return false; }
        })().finally(() => { if (entry.savingHistory === job) entry.savingHistory = null; notify(); });
        entry.savingHistory = job; return job;
    }
    async function commitReceive(entry, { blob, sessionId, current }) {
        const offer = entry.offer;
        await store.retainSource(entry.scope, offer.transferId, offer.file, blob, current);
        entry.sourceAvailable = true; entry.retainedSource = true;
        if (!await writeHistory(entry, blob, current)) throw Error('Direct file history not committed');
        return { committed: true, transferId: offer.transferId, offerEventId: offer.eventId, sessionId, digest: offer.file.digest, size: offer.file.size };
    }
    // Every DM stream lands in OPFS under one name, written in place where
    // possible, so resume, Download, removal and the orphan sweep all find it.
    // A save-location picker would split the file across two places.
    function defaultOpenStreamSink({ offer, startOffset, cursor }) {
        const fileKey = cursor?.fileKey || (store.streams?.isSealed?.() ? crypto.getRandomValues(new Uint8Array(32)) : null);
        return resolveStreamFileName(offer).then(fileName => createStreamSink({
            fileName, startOffset, expectedSize: offer.file.size,
            ...(fileKey ? { fileKey, fileId: offer.transferId } : {}),
        }));
    }
    function installSession(entry, resume = null, active = () => true) {
        const current = () => validEntry(entry) && getContext()?.historyEnabled === true && active();
        const isStream = entry.offer.kind === 'stream-offer';
        entry.session = sessionFactory({ offer: entry.offer, self: entry.ctx.self, authenticatedFrom: entry.offer.from, current, now, PC, rtcConfiguration, allowRelay, resume,
            pqPeer: () => pqPeers.supports(entry.peer),
            publish: entry.publisher.publish, journal: isStream ? null : store.checkpoints, streamCursors: isStream ? store.streams : null,
            loadSource: isStream ? undefined : async ({ current: live }) => (await readSource(entry.offer.transferId, { current: live }))?.blob,
            loadStreamSource: isStream ? async () => streamSources.get(entry.offer.transferId) || null : undefined,
            openStreamSink: isStream ? opts => (openStreamSink || defaultOpenStreamSink)(opts) : undefined,
            commitReceived: isStream ? undefined : data => commitReceive(entry, data),
            onState: state => {
                entry.state = state;
                if (!isStream && (state.delivered || state.received)) entry.repair?.refresh();
                if (!isStream && state.delivered && !entry.historySaved) finishHistory(entry);
                if (isStream && state.received) { entry.historySaved = true; entry.sourceAvailable = true; }
                notify();
            },
        });
        entry.state = entry.session.snapshot(); return entry.session;
    }
    function reconnect(entry) {
        if (!entry.reconnect) entry.reconnect = createDirectFileReconnect({ offer: entry.offer, self: entry.ctx.self, store,
            publish: entry.publisher.publish, resolvePeer, now,
            current: () => validEntry(entry) && getContext()?.historyEnabled === true,
            canNegotiate: () => !['saved', 'delivered', 'cancelled', 'declined', 'expired'].includes(entry.state.phase),
            loadSource: async ({ current }) => (await readSource(entry.offer.transferId, { current }))?.blob,
            stopSession: () => detachSession(entry), installSession: (resume, current) => installSession(entry, resume, current),
            onStatus: phase => { if (phase) entry.state = { ...entry.state, phase, disposed: false }; notify(); },
        });
        return entry.reconnect;
    }
    function createEntry(offer, ctx, recovered = null) {
        const peer = sameFilePrincipal(ctx.self, offer.from) ? offer.to : offer.from, isStream = offer.kind === 'stream-offer';
        learnPeer(peer.webId);
        const entry = { offer, ctx, peer, scope: directFileScope(ctx.self, peer), state: recovered, stream: isStream,
            historySaved: recovered?.historySaved === true, issued: new Set(), ownControls: [], sourceAvailable: false, retainedSource: false, busy: false, checkpoint: null };
        entry.publisher = createDirectFileOutbox({ store, now,
            getContext: () => ({ ready: validEntry(entry), self: ctx.self, peer, epoch: ctx.epoch, peerVersion: 1 }),
            sendProtected: transport.sendProtected,
            verifyLeaseSource: (control, publisherContext) => entry.availability.verifySource(control, publisherContext.current),
            authorize: control => {
                if (control.kind === 'stream-offer' && control.eventId === offer.eventId && sameFilePrincipal(control.from, ctx.self) && sameFilePrincipal(control.to, peer)) {
                    return streamSources.has(offer.transferId) || entry.ownControls.some(row => row.id === offer.eventId);
                }
                if (entry.availability?.authorizes(control)) return true;
                if (entry.session?.authorizes(control) || entry.reconnect?.authorizes(control)) return true;
                if (!validEntry(entry) || control.offerEventId !== offer.eventId || control.transferId !== offer.transferId
                    || !sameFilePrincipal(control.from, ctx.self) || !sameFilePrincipal(control.to, peer)) return false;
                const known = entry.issued.has(control.eventId) || entry.ownControls.some(row => row.id === control.eventId && row.text === encodeDirectFileControl(control, { now: now() }));
                return known && (['cancel', 'decline', 'stream-cancel'].includes(control.kind) || control.kind === 'receipt' && entry.historySaved
                    && control.sessionId === entry.state.sessionId && control.digest === offer.file.digest && control.size === offer.file.size
                    || control.kind === 'stream-complete' && entry.historySaved && control.sessionId === entry.state.sessionId
                        && control.rootDigest === offer.file.rootDigest && control.size === offer.file.size);
            },
        });
        if (!recovered || !complete.has(recovered.phase)) {
            installSession(entry);
        }
        entry.availability = isStream ? noopSubcontroller : createDirectFileAvailability({ offer, self: ctx.self, now, resolvePeer,
            current: () => validEntry(entry), canPublish: () => canReportAvailability(entry),
            publish: (control, options) => entry.publisher.publish(control, options),
            loadSource: async ({ current }) => (await readSource(offer.transferId, { current }))?.blob, onChange: notify });
        entry.repair = isStream ? noopSubcontroller : createDirectFileRepair({ offer, self: ctx.self, epoch: ctx.epoch, store, now, PC, rtcConfiguration, allowRelay, sessionFactory,
            route: () => ({ rtcConfiguration, allowRelay }),
            pqPeer: () => pqPeers.supports(peer),
            sendProtected: transport.sendProtected, resolvePeer, onChange: notify,
            current: () => validEntry(entry) && getContext()?.historyEnabled === true && !maintenance.has(peer.webId),
            loadSource: async ({ current }) => (await readSource(offer.transferId, { current }))?.blob,
            captureHistory: history.snapshot ? options => history.snapshot(offer.transferId, options) : undefined,
            historyCurrent: history.current,
            commitFile: history.restoreFile ? async (blob, expected, current) => {
                if (!await history.restoreFile(messageFor(entry), blob, { expected, current }) || !current()) return false;
                entry.historySaved = true; await readSource(offer.transferId, { current }); await present(entry, { refresh: true }); return current();
            } : undefined,
        });
        entries.set(offer.transferId, entry); return entry;
    }
    function canReportAvailability(entry) {
        return validEntry(entry) && getContext()?.historyEnabled === true && !entry.archived && !maintenance.has(entry.peer.webId)
            && entry.state?.role === 'sender' && submittedOffer(entry) && entry.offer.expiresAt > now()
            && !entry.state.endPending && !entry.state.receiptPending && !entry.savingHistory && !entry.removingSource
            && !entry.reconnect?.snapshot().reconnectPending && !entry.reconnect?.snapshot().reconnectWaiting
            && ['waiting-peer', 'waiting-source', 'interrupted', 'failed'].includes(entry.state.phase);
    }
    function submittedOffer(entry) {
        return entry.state?.metadataSubmitted === true || entry.ownControls.some(row => row.scope === entry.scope && ['offer', 'stream-offer'].includes(row.kind)
            && row.id === entry.offer.eventId && row.state === 'submitted' && row.text === encodeDirectFileControl(entry.offer, { allowExpired: true }));
    }
    async function restoreOffer(offer, rawCtx, outgoing, incoming, archived = false) {
        const ctx = ctxForOffer(rawCtx, offer);
        if (!ctx.current() || entries.has(offer.transferId)) return;
        const isStream = offer.kind === 'stream-offer';
        const peer = sameFilePrincipal(ctx.self, offer.from) ? offer.to : offer.from, scope = directFileScope(ctx.self, peer);
        const copies = isStream ? { blob: streamSources.get(offer.transferId)?.source || null, retained: false, history: null } : await localCopies(offer, ctx.self, scope, ctx.current);
        let streamCursor = null;
        if (isStream && sameFilePrincipal(ctx.self, offer.to) && store.streams) {
            try { streamCursor = await store.streams.load({ offer, self: ctx.self, current: ctx.current }); } catch { streamCursor = { damaged: true, bytes: 0, completed: false }; }
            // A saved marker whose file was cleared or cut short is dropped, so
            // the card says the file is not on this device instead of offering
            // a Download that cannot work.
            if (streamCursor?.completed) {
                let state = 'present';
                try { state = await checkStoredStream(offer, { encrypted: !!streamCursor.fileKey }); } catch { /* OPFS unusable now: keep the marker. */ }
                if (state !== 'present' && ctx.current()) {
                    try {
                        if (state === 'damaged') await removeStoredStream(offer);
                        await store.streams.drop({ offer, self: ctx.self, current: ctx.current });
                    } catch { /* Retried on the next restore. */ }
                    streamCursor = null;
                }
            }
        }
        const available = !!copies.blob || streamCursor?.completed === true;
        let checkpoint = archived ? null : isStream
            ? (streamCursor && !streamCursor.completed ? { sessionId: streamCursor.sessionId || null, bytes: streamCursor.bytes || 0, complete: false, damaged: !!streamCursor.damaged } : null)
            : await retainedCheckpoint(offer, ctx);
        if (!ctx.current()) return;
        const recovered = recoverDirectFileRecord(offer, ctx.self, { outgoing, incoming, history: copies.history, source: available, streamCompleted: streamCursor?.completed === true, now: now() });
        if (!recovered) return;
        if (checkpoint && !checkpoint.sessionId) checkpoint.sessionId = recovered.sessionId;
        if (!isStream && recovered.received && checkpoint) {
            try { await store.checkpoints.drop({ offer, self: ctx.self, sessionId: checkpoint.sessionId, current: ctx.current }); checkpoint = null; } catch { /* Keep cleanup reviewable. */ }
        }
        if (!ctx.current() || entries.has(offer.transferId)) return;
        const entry = createEntry(offer, ctx, recovered); entry.archived = archived; entry.sourceAvailable = available; entry.retainedSource = copies.retained;
        entry.ownControls = outgoing; entry.checkpoint = checkpoint;
        entry.availability.restore({ outgoing, incoming });
        await entry.repair.refresh();
        // An expired saved copy needs no new receipt. Archived transfers cannot
        // publish new controls under an old identity.
        if (archived) { detachSession(entry); entry.state = { ...recovered, receiptPending: false, endPending: false }; }
        if (recovered.metadataSubmitted && entry.session && recovered.role === 'sender') await entry.session.announce();
        if (!isStream && recovered.delivered && !entry.historySaved && available) finishHistory(entry);
    }
    async function restoreArchive(archive, ctx, peerWebId) {
        const offer = decodeDirectFileControl(archive?.offerText, { now: now(), allowExpired: true });
        if (!['offer', 'stream-offer'].includes(offer?.kind) || !(matchesSelf(offer.from, ctx) && offer.to.webId === peerWebId
            || matchesSelf(offer.to, ctx) && offer.from.webId === peerWebId) || !Array.isArray(archive.records) || archive.records.length > 16) return false;
        await restoreOffer(offer, ctx, archive.records.filter(row => row.direction === 'out'), archive.records.filter(row => row.direction === 'in'), true);
        return ctx.current() && entries.has(offer.transferId);
    }
    async function restorePeer(peerWebId) {
        const ctx = context(); if (!ctx) return false;
        const jobKey = JSON.stringify([ctx.self, ctx.localSelf, ctx.epoch, peerWebId]);
        if (restores.has(jobKey)) return restores.get(jobKey);
        const run = (async () => {
            const selves = selfPrincipals(ctx);
            const [outgoingLists, incomingLists, archiveLists, retainedLists] = await Promise.all([
                Promise.all(selves.map(s => store.outgoingTo(s, peerWebId, ctx.current))),
                Promise.all(selves.map(s => store.incoming(s, ctx.current))),
                Promise.all(selves.map(s => store.journal.recent(s, peerWebId, ctx.current))),
                Promise.all(selves.map(s => store.retainedTo(s, peerWebId, ctx.current))),
            ]);
            const outgoing = outgoingLists.flat(), incoming = incomingLists.flat(), archives = archiveLists.flat(), retained = retainedLists.flat();
            if (!ctx.current()) return false;
            const offers = [...outgoing, ...incoming].flatMap(row => {
                const offer = decodeDirectFileControl(row.text, { now: now(), allowExpired: true });
                return ['offer', 'stream-offer'].includes(offer?.kind) && (matchesSelf(offer.from, ctx) ? offer.to.webId === peerWebId : matchesSelf(offer.to, ctx) && offer.from.webId === peerWebId) ? [offer] : [];
            });
            for (const offer of offers) {
                if (!ctx.current()) return false;
                await restoreOffer(offer, ctx, outgoing, incoming);
            }
            for (const archive of archives) { if (!ctx.current()) return false; await restoreArchive(archive, ctx, peerWebId); }
            // Older cache owners must remain reviewable even after leaving the
            // recent-card window. Otherwise their occupied slots cannot be freed.
            for (const source of retained) {
                if (!ctx.current()) return false;
                if (entries.has(source.id)) continue;
                for (const s of selves) {
                    const archive = await store.journal.lookup(s, peerWebId, source.id, ctx.current);
                    if (archive?.scope === source.scope) { await restoreArchive(archive, ctx, peerWebId); break; }
                }
            }
            // Recovery controls have a fresh transfer ID. Their original card
            // must stay reachable even after it leaves the recent archive window.
            const recoveryOwners = new Set([...outgoing, ...incoming].flatMap(row => {
                const value = decodeDirectFileControl(row.text, { now: now(), allowExpired: true });
                return value?.v === 3 && (matchesSelf(value.from, ctx) && value.to.webId === peerWebId
                    || matchesSelf(value.to, ctx) && value.from.webId === peerWebId) ? [value.originalTransferId] : [];
            }));
            for (const id of recoveryOwners) {
                if (!ctx.current()) return false;
                if (!entries.has(id)) {
                    for (const s of selves) {
                        const archive = await store.journal.lookup(s, peerWebId, id, ctx.current);
                        if (archive) { await restoreArchive(archive, ctx, peerWebId); break; }
                    }
                }
            }
            notify(); return ctx.current();
        })().catch(() => false).finally(() => { if (restores.get(jobKey) === run) restores.delete(jobKey); });
        restores.set(jobKey, run); return run;
    }
    async function restoreTransfer(peerWebId, transferId) {
        if (!await restorePeer(peerWebId)) return false;
        const entry = entries.get(transferId);
        if (validEntry(entry)) return entry.peer.webId === peerWebId;
        const ctx = context(); if (!ctx) return false;
        try { return await restoreArchive(await store.journal.lookup(ctx.self, peerWebId, transferId, ctx.current), ctx, peerWebId); }
        catch { return false; }
    }
    async function receive(control, from) {
        const ctx = context(); if (!ctx || !isPeerAllowed(from.webId)) return false;
        if (maintenance.has(from.webId)) return false;
        // Journal maintenance voids in-flight work for this peer. It must not begin
        // while a control is applied: a consumed recovery grant cannot be used
        // again, and a refused resume answer leaves both sides waiting.
        const work = receivingPeers.get(from.webId) || new Set(), token = {}; work.add(token); receivingPeers.set(from.webId, work);
        try { return await apply(control, from, ctx); }
        finally { work.delete(token); if (!work.size && receivingPeers.get(from.webId) === work) receivingPeers.delete(from.webId); }
    }
    async function apply(control, from, ctx) {
        if (control.v === 3) {
            if (!await restoreTransfer(from.webId, control.originalTransferId)) return false;
            const original = entries.get(control.originalTransferId);
            if (!validEntry(original) || !sameFilePrincipal(original.peer, from)) return false;
            const applied = await original.repair.receive(control, from); journalRevision++; return applied;
        }
        let entry = entries.get(control.transferId);
        if (!entry) {
            await restorePeer(from.webId); entry = entries.get(control.transferId);
            if (!entry && ['offer', 'stream-offer'].includes(control.kind) && ctx.current()) entry = createEntry(control, ctxForOffer(ctx, control));
            if (entry && ['offer', 'stream-offer'].includes(control.kind)) { try { onOffer(control); } catch { /* The offer is already durable. */ } }
        }
        if (!entry || !validEntry(entry) || !sameFilePrincipal(entry.peer, from)) return false;
        if (['offer', 'stream-offer'].includes(control.kind)) return control.eventId === entry.offer.eventId;
        if (control.kind === 'lease') {
            if (!entry.archived && !['saved', 'delivered', 'cancelled', 'declined', 'expired'].includes(entry.state.phase)) entry.availability.receive(control, from);
            journalRevision++; return validEntry(entry);
        }
        if (control.v === 2) {
            if (['saved', 'delivered', 'cancelled', 'declined', 'expired'].includes(entry.state.phase)) return true;
            return reconnect(entry).receive(control, from);
        }
        if (entry.session) await entry.session.receive(control, from);
        else {
            const prior = entry.state, current = () => validEntry(entry) && entry.state === prior;
            const [outgoing, incoming, copies] = await Promise.all([store.outgoingTo(entry.ctx.self, entry.peer.webId, current),
                store.incoming(entry.ctx.self, current), localCopies(entry.offer, entry.ctx.self, entry.scope, current)]);
            const available = !!copies.blob;
            if (!current()) return false;
            const recovered = recoverDirectFileRecord(entry.offer, entry.ctx.self, { outgoing, incoming, history: copies.history, source: available, now: now() });
            if (!recovered) return false;
            entry.state = recovered; entry.historySaved = recovered.historySaved; entry.sourceAvailable = available; entry.retainedSource = copies.retained; entry.ownControls = outgoing;
            if (recovered.delivered && !entry.historySaved && available) finishHistory(entry);
            notify();
        }
        journalRevision++; return validEntry(entry);
    }
    const drain = () => transport.drain(receive);
    async function recoveredReceipt(entry) {
        const id = entry.offer.transferId;
        if (entry.state.receiptEventId) {
            const result = await entry.publisher.retry(entry.state.receiptEventId);
            if (validEntry(entry) && result.ok) entry.state = { ...entry.state, receiptPending: false };
            return { ok: result.ok };
        }
        const source = await readSource(id), saved = await history.get(id);
        if (!source || !validEntry(entry) || !directFileHistoryMatches(saved, entry.offer, entry.ctx.self)) return { ok: false, reason: 'source_missing' };
        const stamp = now(), receipt = directFileControl({ v: 1, kind: 'receipt', eventId: crypto.randomUUID(), transferId: id,
            conversationId: entry.offer.conversationId, from: entry.ctx.self, to: entry.peer, createdAt: stamp,
            expiresAt: Math.min(entry.offer.expiresAt, stamp + 7 * 86400000), offerEventId: entry.offer.eventId,
            sessionId: entry.state.sessionId, status: 'committed', digest: entry.offer.file.digest, size: entry.offer.file.size }, { now: stamp });
        if (!receipt) return { ok: false, reason: 'expired' };
        entry.issued.add(receipt.eventId); entry.state = { ...entry.state, receiptEventId: receipt.eventId };
        const result = await entry.publisher.publish(receipt);
        if (validEntry(entry) && result.ok) entry.state = { ...entry.state, receiptPending: false };
        return { ok: result.ok };
    }
    async function send(peerWebId, blob, metadata = {}, { current: callerCurrent = () => true, onAdmitted = () => {}, transferId = crypto.randomUUID() } = {}) {
        const ctx = context(), fail = reason => ({ ok: false, reason });
        if (!ctx || !callerCurrent()) return fail('context_changed');
        if (getContext()?.sendEnabled === false) return fail('file_sends_paused');
        if (!isPeerAllowed(peerWebId)) return fail('peer_blocked');
        if (!getContext()?.historyEnabled) return fail('history_disabled');
        if (typeof PC !== 'function') return fail('unsupported');
        if (!isStreamSource(blob)) return fail('file_invalid');
        if (blob.size <= DIRECT_FILE_BYTES && !(blob instanceof Blob)) return fail('file_invalid');
        if (blob.size > DIRECT_STREAM_MAX_BYTES) return fail('file_too_large');
        if (maintenance.has(peerWebId)) return fail('journal_busy');
        const work = sendingPeers.get(peerWebId) || new Set(), token = {}; work.add(token); sendingPeers.set(peerWebId, work);
        try {
            const destination = await resolvePeer(peerWebId);
            const peer = directFilePrincipal(destination?.principal), current = () => ctx.current() && isPeerAllowed(peerWebId) && getContext()?.sendEnabled !== false;
            if (!ctx.current() || !callerCurrent() || getContext()?.sendEnabled === false) return fail('context_changed');
            if (!isPeerAllowed(peerWebId)) return fail('peer_blocked');
            if (destination?.reason === 'peer_unavailable') return fail('peer_unavailable');
            if (destination?.version !== 1 || !peer || peer.webId !== peerWebId || matchesSelf(peer, ctx)) return fail('unsupported_peer');
            const entryCtx = destination.sameGateway && ctx.localSelf ? { ...ctx, self: ctx.localSelf } : ctx;
            if (blob.size > DIRECT_FILE_BYTES) {
                if (destination.streamVersion !== 1) return fail('stream_unsupported_peer');
                const hashed = await hashFileStream(blob, { current: () => current() && callerCurrent() });
                if (!current() || !callerCurrent()) return fail('context_changed');
                const file = directStreamManifest({
                    name: sanitizeFilename(metadata.name || 'file'), mime: metadata.mime || blob.type,
                    size: blob.size, blockSize: hashed.blockSize, blockCount: hashed.blockCount,
                    rootDigest: hashed.rootDigest, kind: 'file', spoiler: metadata.spoiler === true,
                });
                if (!file) return fail('file_invalid');
                const stamp = now(), offer = directFileControl({
                    v: 4, kind: 'stream-offer', eventId: crypto.randomUUID(), transferId,
                    from: entryCtx.self, to: peer, conversationId: await directFileConversation(entryCtx.self, peer),
                    createdAt: stamp, expiresAt: stamp + 7 * 86400000, file,
                }, { now: stamp });
                if (!offer || !current()) return fail('context_changed');
                const scope = directFileScope(entryCtx.self, peer);
                await store.putControl(scope, encodeDirectFileControl(offer, { now: now() }), current);
                streamSources.set(offer.transferId, { source: blob, manifest: hashed });
                const entry = createEntry(offer, entryCtx); entry.sourceAvailable = true; journalRevision++; notify();
                try { onAdmitted(offer.transferId); } catch { /* The durable offer already owns this intent. */ }
                if (!current() || !callerCurrent()) return { ...fail('context_changed'), transferId: offer.transferId };
                const sent = await entry.session.announce();
                return { ok: sent, transferId: offer.transferId, reason: sent ? null : 'metadata_unconfirmed' };
            }
            const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('');
            if (!current() || !callerCurrent()) return fail('context_changed');
            const file = directFileManifest({ name: sanitizeFilename(metadata.name || 'file'), mime: metadata.mime || blob.type,
                size: blob.size, digest, kind: metadata.kind || 'file', spoiler: metadata.spoiler === true,
                ...(metadata.kind === 'voice' ? { durationMs: metadata.durationMs } : {}) });
            if (!file) return fail('file_invalid');
            const stamp = now(), offer = directFileControl({ v: 1, kind: 'offer', eventId: crypto.randomUUID(), transferId,
                from: entryCtx.self, to: peer, conversationId: await directFileConversation(entryCtx.self, peer), createdAt: stamp, expiresAt: stamp + 7 * 86400000, file }, { now: stamp });
            if (!offer || !current()) return fail('context_changed');
            const scope = directFileScope(entryCtx.self, peer);
            // Atomically retain both. A refused control journal must not leak a
            // source slot, and a colliding ID must not delete an earlier source.
            await store.admitOffer(scope, encodeDirectFileControl(offer, { now: now() }), blob, current);
            const entry = createEntry(offer, entryCtx); entry.sourceAvailable = true; entry.retainedSource = true; journalRevision++; notify();
            try { onAdmitted(offer.transferId); } catch { /* The durable offer already owns this intent. */ }
            if (!current() || !callerCurrent()) return { ...fail('context_changed'), transferId: offer.transferId };
            const sent = await entry.session.announce();
            return { ok: sent, transferId: offer.transferId, reason: sent ? null : 'metadata_unconfirmed' };
        } catch (error) { return fail(ctx.current() ? ['source_full', 'control_full'].includes(error.code) ? error.code : 'storage_failed' : 'context_changed'); }
        finally { work.delete(token); if (!work.size && sendingPeers.get(peerWebId) === work) sendingPeers.delete(peerWebId); }
    }
    async function action(id, name, { current: callerCurrent = () => true, requestId } = {}) {
        const entry = entries.get(id); if (!validEntry(entry) || entry.busy && name !== 'cancel') return { ok: false, reason: 'context_changed' };
        if (!callerCurrent()) return { ok: false, reason: 'context_changed' };
        if (name === 'recover' || name.startsWith('repair-')) {
            if (maintenance.has(entry.peer.webId) || entry.removingSource || typeof PC !== 'function') return { ok: false, reason: 'unavailable' };
            const result = await entry.repair.action(name, { current: callerCurrent, requestId }); journalRevision++; return result;
        }
        if (entry.repair.snapshot().recoveryBusy) return { ok: false, reason: 'unavailable' };
        if (maintenance.has(entry.peer.webId) || entry.archived && name !== 'history') return { ok: false, reason: 'unavailable' };
        if (entry.removingSource) return { ok: false, reason: 'unavailable' };
        if (name === 'accept' && !getContext()?.historyEnabled) return { ok: false, reason: 'history_disabled' };
        if (name === 'accept' && typeof PC !== 'function') return { ok: false, reason: 'unsupported' };
        entry.jobs = (entry.jobs || 0) + 1; entry.busy = true; notify();
        try {
            if (name === 'availability' || name === 'retry-availability') return await entry.availability.update({ current: callerCurrent, retry: name === 'retry-availability' });
            if (name === 'resume') {
                if (!getContext()?.historyEnabled) return { ok: false, reason: 'history_disabled' };
                if (typeof PC !== 'function') return { ok: false, reason: 'unsupported' };
                if (entry.state.role !== 'recipient' || !entry.state.sessionId || !['interrupted', 'failed'].includes(entry.state.phase)) return { ok: false, reason: 'unavailable' };
                if (entry.offer.kind === 'stream-offer') {
                    if (!entry.session || entry.state.disposed || entry.state.phase === 'failed') installSession(entry);
                    const ok = await entry.session.accept({ attempt: 1 });
                    return { ok, reason: ok ? null : entry.session.snapshot().checkpointIssue || 'metadata_unconfirmed' };
                }
                return await reconnect(entry).request();
            }
            if (name === 'cancel' && !entry.session) { entry.reconnect?.dispose(); entry.reconnect = null; }
            if (name === 'history') return { ok: await finishHistory(entry) };
            if (name === 'checkpoint') {
                if (!getContext()?.historyEnabled) return { ok: false, reason: 'history_disabled' };
                if (entry.state.role !== 'recipient' || !['interrupted', 'failed', 'expired', 'waiting-storage'].includes(entry.state.phase)) return { ok: false, reason: 'unavailable' };
                entry.reconnect?.dispose(); entry.reconnect = null;
                detachSession(entry);
                const prior = entry.state, current = () => validEntry(entry) && entry.state === prior && getContext()?.historyEnabled === true;
                const saved = await store.checkpoints.load({ offer: entry.offer, self: entry.ctx.self, current });
                if (!saved?.complete || saved.sessionId !== prior.sessionId) return { ok: false, reason: 'checkpoint_failed' };
                await commitReceive(entry, { blob: saved.blob, sessionId: saved.sessionId, current });
                if (!current()) return { ok: false, reason: 'context_changed' };
                try { await store.checkpoints.drop({ offer: entry.offer, self: entry.ctx.self, sessionId: saved.sessionId, current }); entry.checkpoint = null; } catch { /* Preserve full-file custody and retry cleanup later. */ }
                if (!current()) return { ok: false, reason: 'context_changed' };
                const submitted = entry.ownControls.some(row => row.id === prior.receiptEventId && row.state === 'submitted');
                const pending = !submitted && entry.offer.expiresAt > now();
                entry.state = { ...prior, phase: 'saved', received: true, bytes: entry.offer.file.size, receiptPending: pending };
                return pending ? recoveredReceipt(entry) : { ok: true };
            }
            if (name === 'retry') {
                if (entry.reconnect?.snapshot().reconnectPending) return await entry.reconnect.retry();
                if (entry.state.receiptPending && entry.session) return { ok: await entry.session.retryReceipt() };
                if (entry.state.phase === 'waiting-storage' && entry.session) return { ok: await entry.session.retryCommit() };
                if (entry.state.endPending && entry.session) return { ok: await entry.session[entry.state.phase === 'declined' ? 'decline' : 'cancel']() };
                if (entry.state.endEventId || entry.state.receiptEventId) {
                    const idToRetry = entry.state.endPending ? entry.state.endEventId : entry.state.receiptEventId;
                    const result = await entry.publisher.retry(idToRetry);
                    if (validEntry(entry) && result.ok) entry.state = { ...entry.state, ...(entry.state.endPending ? { endPending: false } : { receiptPending: false }) };
                    return { ok: result.ok };
                }
                if (entry.state.receiptPending && entry.historySaved && entry.state.sessionId) return recoveredReceipt(entry);
                if (entry.session && entry.state.role === 'sender' && entry.state.phase === 'waiting-peer') return { ok: await entry.session.announce() };
                return { ok: false, reason: 'interrupted' };
            }
            if (entry.session && ['accept', 'decline', 'cancel'].includes(name)) {
                const session = entry.session, ok = await session[name]();
                if (name === 'cancel' && ok) { entry.reconnect?.dispose(); entry.reconnect = null; }
                return { ok, reason: ok ? null : session.snapshot().checkpointIssue || 'metadata_unconfirmed' };
            }
            if (['cancel', 'decline'].includes(name) && !['saved', 'delivered'].includes(entry.state.phase)) {
                const stamp = now(), control = directFileControl({ v: 1, kind: name, eventId: crypto.randomUUID(), transferId: id,
                    conversationId: entry.offer.conversationId, from: entry.ctx.self, to: entry.peer, createdAt: stamp,
                    expiresAt: Math.min(entry.offer.expiresAt, stamp + 7 * 86400000), offerEventId: entry.offer.eventId,
                    reason: name === 'cancel' ? 'cancelled' : 'declined' }, { now: stamp });
                if (!control) return { ok: false, reason: 'expired' };
                entry.issued.add(control.eventId);
                entry.state = { ...entry.state, phase: name === 'cancel' ? 'cancelled' : 'declined', endPending: true, endEventId: control.eventId };
                notify(); const result = await entry.publisher.publish(control);
                if (validEntry(entry) && result.ok) entry.state = { ...entry.state, endPending: false };
                return { ok: result.ok };
            }
            return { ok: false, reason: 'unavailable' };
        } catch { return { ok: false, reason: 'storage_failed' }; }
        finally { entry.jobs--; entry.busy = entry.jobs > 0; journalRevision++; notify(); }
    }
    async function readSource(id, { current: callerCurrent = () => true, lazy = false } = {}) {
        const entry = entries.get(id); if (!validEntry(entry)) return null;
        const current = () => validEntry(entry) && callerCurrent();
        if (entry.offer.kind === 'stream-offer') {
            const mem = streamSources.get(id);
            if (mem?.source) return { blob: mem.source, file: entry.offer.file, current };
            try {
                const dir = await globalThis.navigator?.storage?.getDirectory?.();
                const handle = dir && await dir.getFileHandle(await resolveStreamFileName(entry.offer));
                const diskFile = handle && await handle.getFile();
                const cursor = diskFile && await store.streams?.load({ offer: entry.offer, self: entry.ctx.self, current });
                const blob = await (lazy ? openStoredStream : readStoredStream)(diskFile, { fileKey: cursor?.fileKey, fileId: id,
                    size: entry.offer.file.size, type: entry.offer.file.mime });
                if (blob && current()) {
                    entry.sourceAvailable = true;
                    return { blob, file: entry.offer.file, current };
                }
            } catch { /* File was written to user-selected handle or OPFS unavailable. */ }
            if (current() && sameFilePrincipal(entry.ctx.self, entry.offer.to) && entry.sourceAvailable) { entry.sourceAvailable = false; notify(); }
            return null;
        }
        try {
            const copies = await localCopies(entry.offer, entry.ctx.self, entry.scope, current);
            if (!current()) return null;
            const changed = entry.retainedSource !== copies.retained || entry.sourceAvailable !== !!copies.blob;
            entry.retainedSource = copies.retained; entry.sourceAvailable = !!copies.blob; if (changed) notify();
            return copies.blob ? { blob: copies.blob, file: entry.offer.file, current } : null;
        } catch { return null; }
    }
    // Carry on downloads that stopped when the connection did, while the sender
    // is online. Attempts are spaced out, and a transfer that failed for a
    // reason a retry cannot fix (file gone or changed, no space) is left alone.
    const retried = new Map(), restoredForRetry = new Set();
    async function resumeWaiting(peerWebId) {
        const ctx = context(); if (!ctx || !isPeerAllowed(peerWebId)) return 0;
        if (!restoredForRetry.has(peerWebId) && await restorePeer(peerWebId)) restoredForRetry.add(peerWebId);
        let started = 0;
        for (const [id, entry] of entries) {
            if (!validEntry(entry) || entry.peer.webId !== peerWebId || entry.busy || entry.archived) continue;
            const item = model(entry);
            const stopped = item.phase === 'interrupted' || item.phase === 'failed' && ['connection_failed', 'metadata_unconfirmed'].includes(item.reason);
            if (item.role !== 'recipient' || !item.sessionId || !stopped || item.historySaved || item.received
                || item.checkpointDamaged || item.reconnectPending || ['resume_limit', 'source_missing', 'prefix_changed'].includes(item.reconnectIssue)) continue;
            const last = retried.get(id) || { at: -Infinity, count: 0 };
            if (last.count >= AUTO_RESUMES || now() - last.at < AUTO_RESUME_GAP_MS) continue;
            retried.set(id, { at: now(), count: last.count + 1 });
            const result = await action(id, 'resume').catch(() => null);
            if (result?.ok) started++;
        }
        return started;
    }
    function model(entry) { return { ...entry.state, stream: entry.stream === true, metadataSubmitted: submittedOffer(entry), historySaved: entry.historySaved, sourceAvailable: entry.sourceAvailable,
        newOffersPaused: getContext()?.sendEnabled === false,
        retainedSource: entry.retainedSource, archived: !!entry.archived, journalBusy: maintenance.has(entry.peer.webId), busy: entry.busy || maintenance.has(entry.peer.webId) || entry.repair.snapshot().recoveryBusy, savingHistory: !!entry.savingHistory, removingSource: !!entry.removingSource,
        checkpointPresent: entry.session ? entry.state.checkpointPresent === true : !!entry.checkpoint,
        checkpointBytes: entry.session ? entry.state.checkpointBytes || 0 : entry.checkpoint?.bytes || 0,
        checkpointComplete: entry.session ? entry.state.checkpointComplete === true : entry.checkpoint?.complete === true,
        checkpointDamaged: !!entry.checkpoint?.damaged, liveSession: !!entry.session && !entry.state.disposed,
        route: entry.session && !entry.state.disposed ? (entry.state.route || 'unknown') : 'unknown',
        canReportAvailability: canReportAvailability(entry), ...entry.availability.snapshot(),
        ...entry.repair.snapshot(),
        ...(entry.reconnect?.snapshot() || {}) }; }
    async function discardCheckpoint(id, { current: callerCurrent = () => true } = {}) {
        const entry = entries.get(id), current = () => validEntry(entry) && callerCurrent();
        if (!current() || maintenance.has(entry.peer.webId) || entry.busy || entry.repair.snapshot().recoveryBusy || entry.state.endPending || entry.state.receiptPending || entry.state.role !== 'recipient'
            || ['connecting', 'transferring', 'verifying', 'waiting-storage'].includes(entry.state.phase) && entry.session && !entry.state.disposed) return { ok: false, reason: 'unavailable' };
        entry.busy = true; entry.removingSource = true; notify();
        try {
            entry.reconnect?.dispose(); entry.reconnect = null;
            detachSession(entry);
            if (entry.offer.kind === 'stream-offer') {
                await store.streams?.drop({ offer: entry.offer, self: entry.ctx.self, current });
                try {
                    const dir = await globalThis.navigator?.storage?.getDirectory?.();
                    if (dir) await removeStoredStream(entry.offer);
                } catch { /* Best-effort OPFS partial file cleanup. */ }
            } else {
                await store.checkpoints.drop({ offer: entry.offer, self: entry.ctx.self, sessionId: entry.state.sessionId, current });
            }
            entry.checkpoint = null;
            if (entry.state.phase === 'waiting-reconnect') entry.state = { ...entry.state, phase: 'interrupted' };
            return { ok: current() };
        } catch { return { ok: false, reason: 'checkpoint_failed' }; }
        finally { entry.busy = false; entry.removingSource = false; notify(); }
    }
    async function releaseSource(id, { current: callerCurrent = () => true } = {}) {
        const entry = entries.get(id), current = () => validEntry(entry) && callerCurrent();
        if (!current() || maintenance.has(entry.peer.webId) || !canReleaseDirectSource(model(entry))) return { ok: false, reason: 'unavailable' };
        entry.busy = true; entry.removingSource = true; entry.jobs = (entry.jobs || 0) + 1; notify();
        try {
            if (entry.offer.kind === 'stream-offer') {
                detachSession(entry);
                // The OPFS file is the only copy; remove it and its saved marker.
                try {
                    const dir = await globalThis.navigator?.storage?.getDirectory?.();
                    if (dir) await removeStoredStream(entry.offer);
                } catch (error) { if (error?.name !== 'NotFoundError') throw error; }
                await store.streams?.drop({ offer: entry.offer, self: entry.ctx.self, current });
                if (!current()) return { ok: false, reason: 'context_changed' };
                entry.sourceAvailable = false;
                return { ok: true };
            }
            if (entry.historySaved) {
                const copies = await localCopies(entry.offer, entry.ctx.self, entry.scope, current);
                if (!current()) return { ok: false, reason: 'context_changed' };
                if (!copies.history) { entry.historySaved = false; return { ok: false, reason: 'source_missing' }; }
            }
            detachSession(entry);
            await store.removeSource(entry.scope, id, current);
            if (!current()) return { ok: false, reason: 'context_changed' };
            entry.retainedSource = false; await readSource(id, { current });
            return { ok: current() };
        } catch { return { ok: false, reason: current() ? 'storage_failed' : 'context_changed' }; }
        finally { entry.jobs--; entry.busy = entry.jobs > 0; entry.removingSource = false; notify(); }
    }
    async function reselect(id, blob, { current: callerCurrent = () => true } = {}) {
        const entry = entries.get(id), current = () => validEntry(entry) && callerCurrent();
        if (!current() || maintenance.has(entry.peer.webId) || !canReselectDirectSource(model(entry))) return { ok: false, reason: 'unavailable' };
        if (!getContext()?.historyEnabled) return { ok: false, reason: 'history_disabled' };
        entry.busy = true; entry.jobs = (entry.jobs || 0) + 1; notify();
        try {
            if (entry.offer.kind === 'stream-offer') {
                if (!isStreamSource(blob) || blob.size !== entry.offer.file.size) return { ok: false, reason: 'source_changed' };
                const hashed = await hashFileStream(blob, { blockSize: entry.offer.file.blockSize, current });
                if (!current()) return { ok: false, reason: 'context_changed' };
                if (hashed.rootDigest !== entry.offer.file.rootDigest) return { ok: false, reason: 'source_changed' };
                streamSources.set(id, { source: blob, manifest: hashed });
                entry.sourceAvailable = true;
                return { ok: true };
            }
            if (!await verifyDirectFile(blob, entry.offer.file, current)) return { ok: false, reason: current() ? 'source_changed' : 'context_changed' };
            await store.retainSource(entry.scope, id, entry.offer.file, blob, current);
            if (!current()) return { ok: false, reason: 'context_changed' };
            entry.retainedSource = true; entry.sourceAvailable = true;
            if (entry.state.delivered || entry.state.received) {
                if (history.restoreFile && history.snapshot) {
                    const expected = await history.snapshot(id, { current });
                    if (expected && current() && await history.restoreFile(messageFor(entry), blob, { expected, current }) && current()) {
                        entry.historySaved = true;
                        await present(entry, { refresh: true });
                    }
                } else if (entry.state.delivered && !entry.historySaved) {
                    await finishHistory(entry);
                }
            }
            return { ok: current() };
        } catch (error) { return { ok: false, reason: current() ? error.code === 'source_full' ? 'source_full' : 'storage_failed' : 'context_changed' }; }
        finally { entry.jobs--; entry.busy = entry.jobs > 0; notify(); }
    }
    async function usage(peerWebId) {
        const ctx = context(); if (!ctx) throw Error('Direct file context changed');
        const [sources, checkpoints, journal, largeFiles] = await Promise.all([store.sourceUsage(ctx.self, peerWebId, ctx.current), store.checkpoints.usage(ctx.self, ctx.current), store.journal.usage(ctx.self, peerWebId, ctx.current),
            streamStorage ? streamStorage().catch(() => null) : null]);
        return { ...sources, checkpoints, journal, largeFiles };
    }
    async function compact(peerWebId, { current: callerCurrent = () => true } = {}) {
        const ctx = context();
        if (!ctx || !callerCurrent()) return { ok: false, reason: 'context_changed' };
        if (maintenance.has(peerWebId) || sendingPeers.has(peerWebId) || receivingPeers.has(peerWebId) || [...entries.values()].some(entry => validEntry(entry) && entry.peer.webId === peerWebId
            && (entry.busy || entry.repair.snapshot().recoveryBusy || entry.savingHistory || entry.state.receiptPending || entry.state.endPending || entry.reconnect?.snapshot().reconnectPending
                || ['connecting', 'transferring', 'verifying', 'waiting-storage', 'awaiting-receipt', 'waiting-reconnect'].includes(entry.state.phase)))) return { ok: false, reason: 'journal_busy' };
        const lease = {}; maintenance.set(peerWebId, lease); notify();
        const current = () => ctx.current() && callerCurrent() && maintenance.get(peerWebId) === lease;
        try {
            const result = await transport.compact(peerWebId, { current });
            if (!current()) return { ok: false, reason: 'context_changed' };
            if (result.ok) for (const entry of entries.values()) if (result.transfers.includes(directJournalKey(entry.scope, entry.offer.transferId))) {
                entry.availability.dispose(); entry.reconnect?.dispose(); entry.reconnect = null; detachSession(entry); entry.archived = true;
                entry.state = { ...entry.state, disposed: false };
            }
            journalRevision++; return result;
        } catch { return { ok: false, reason: current() ? 'storage_failed' : 'context_changed' }; }
        finally { if (maintenance.get(peerWebId) === lease) maintenance.delete(peerWebId); notify(); drain().catch(() => {}); }
    }
    // Self-deleting metadata: compact every settled transfer, then forget archived
    // ones whose offer is older than `maxAgeMs`. Busy contacts are skipped and
    // retried on the next run. The sender's cached copy for Send again goes too;
    // received files saved to chat history are not touched.
    async function forgetFinished({ maxAgeMs, peerWebId = null, keep, current: callerCurrent = () => true } = {}) {
        const ctx = context();
        if (!ctx || !callerCurrent() || !store.journal?.peers || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) return { ok: false, reason: 'context_changed' };
        const current = () => ctx.current() && callerCurrent();
        try {
            await store.journal.purgeSignals(now(), current);
            const selves = selfPrincipals(ctx), peers = new Set();
            for (const self of selves) for (const peer of await store.journal.peers(self, current)) peers.add(peer);
            for (const peer of peerWebId ? [peerWebId] : peers) {
                if (!current()) return { ok: false, reason: 'context_changed' };
                await compact(peer, { current });
            }
            const cutoff = now() - maxAgeMs, removed = new Set();
            for (const self of selves) {
                const saved = new Set(await store.streams?.transferIds({ current }) || []);
                const result = await store.journal.purge(self, { cutoff, peer: peerWebId, keep, saved, now: now(), current });
                if (!current()) return { ok: false, reason: 'context_changed' };
                for (const key of result.removed) removed.add(key);
                // A large download that was called off leaves a partial file.
                for (const { offer, self: owner } of result.dropped || []) {
                    await store.streams?.drop({ offer, self: owner, current }).catch(() => {});
                    await removeStoredStream(offer).catch(() => {});
                }
            }
            for (const key of removed) {
                const [scope, transferId] = JSON.parse(key);
                await store.removeSource(scope, transferId, current).catch(() => {});
            }
            for (const [id, entry] of entries) if (entry.archived && removed.has(directJournalKey(entry.scope, entry.offer.transferId))) entries.delete(id);
            if (removed.size) { journalRevision++; notify(); }
            return { ok: true, forgotten: removed.size };
        } catch { return { ok: false, reason: current() ? 'storage_failed' : 'context_changed' }; }
    }
    // The user's own "clear": what is finished with this contact leaves the list
    // now, unless this device still holds the file.
    async function clearPast(peerWebId, options) {
        const trimmed = await compact(peerWebId, options);
        if (!trimmed.ok) return trimmed;
        const keep = new Set([...entries].filter(([, entry]) => validEntry(entry) && entry.peer.webId === peerWebId).map(([id, entry]) => [id, model(entry)])
            .filter(([, item]) => item.retainedSource && ['saved', 'delivered'].includes(item.phase)).map(([id]) => id));
        const forgotten = await forgetFinished({ maxAgeMs: 0, peerWebId, keep, ...options });
        return forgotten.ok ? { ok: true, archived: forgotten.forgotten } : forgotten;
    }
    async function resend(id, options) {
        if (getContext()?.sendEnabled === false) return { ok: false, reason: 'file_sends_paused' };
        const entry = entries.get(id);
        if (!validEntry(entry) || entry.state.role !== 'sender' || !['failed', 'interrupted', 'expired', 'cancelled', 'declined'].includes(entry.state.phase)) return { ok: false, reason: 'unavailable' };
        const source = await readSource(id); if (!source) return { ok: false, reason: 'source_missing' };
        if (entry.session && !complete.has(entry.state.phase)) await entry.session.cancel();
        return send(entry.peer.webId, source.blob, source.file, options);
    }
    // Views opened before the authenticated context is ready defer their
    // restoration; tell them once it becomes ready so they retry unprompted.
    function watchReady() {
        const ready = !!context();
        if (ready && !wasReady) notify();
        wasReady = ready;
    }
    function start() {
        if (starting) return starting;
        if (!unsubscribe) unsubscribe = transport.subscribe(() => drain());
        if (!readyTimer) { wasReady = !!context(); readyTimer = setInterval(watchReady, 1000); }
        if (!timer) timer = setInterval(() => {
            for (const entry of entries.values()) {
                entry.availability.tick();
                entry.repair.tick();
                entry.reconnect?.tick();
                if (!validEntry(entry)) entry.session?.dispose();
                else if (entry.offer.expiresAt <= now() && !['saved', 'delivered', 'declined', 'cancelled', 'expired'].includes(entry.state.phase)) {
                    entry.reconnect?.dispose(); entry.reconnect = null;
                    detachSession(entry); entry.state = { ...entry.state, phase: 'expired' }; notify();
                }
                else if (!getContext()?.historyEnabled && ['connecting', 'transferring', 'verifying', 'waiting-storage', 'awaiting-receipt', 'waiting-reconnect'].includes(entry.state.phase)) {
                    entry.reconnect?.dispose(); entry.reconnect = null;
                    detachSession(entry); entry.state = { ...entry.state, phase: 'interrupted' }; notify();
                }
            }
            drain().catch(() => {});
        }, 5000);
        const run = drain(); starting = run; run.finally(() => { if (starting === run) starting = null; }).catch(() => {}); return run;
    }
    function stop() {
        generation++; unsubscribe?.(); unsubscribe = null; if (timer) clearInterval(timer); timer = null; if (readyTimer) clearInterval(readyTimer); readyTimer = null; wasReady = false;
        for (const entry of entries.values()) { entry.repair?.dispose(); entry.availability?.dispose(); entry.reconnect?.dispose(); entry.session?.dispose(); } entries.clear(); restores.clear(); retried.clear(); restoredForRetry.clear(); maintenance.clear(); sendingPeers.clear(); receivingPeers.clear(); streamSources.clear(); starting = null; journalRevision++; notify();
    }
    // The user's file-transfer route (Settings > Calls) applies to every new connection.
    function setRoute(next = {}) { rtcConfiguration = next.rtcConfiguration; allowRelay = next.allowRelay === true; }
    return { setRoute, start, stop, send, action, resend, resumeWaiting, clearPast, restorePeer, restoreTransfer, readSource, releaseSource, reselect, discardCheckpoint, usage, compact, forgetFinished, journalRevision: () => journalRevision, drain, ready: () => !!context(), available: capable, newOffersPaused: () => getContext()?.sendEnabled === false, has: id => entries.has(id),
        list: peer => [...entries.values()].filter(entry => validEntry(entry) && entry.peer.webId === peer)
            .map(model)
            .sort((a, b) => a.offer.createdAt - b.offer.createdAt || a.offer.eventId.localeCompare(b.offer.eventId)),
    };
}
