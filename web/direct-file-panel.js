import { t } from './i18n.js';
import { formatFileSize } from './util.js';
import { canReleaseDirectSource, canReselectDirectSource } from './direct-file-sources.js';
import { streamDownloadViaSW } from './sw-download.js';
import { isIos, isStandalone } from './install-prompt.js';

// Large copies are written through a save picker in chunks, with progress,
// where the browser has one; lazy files without a picker stream through the
// service worker, falling back to a Blob link when unavailable.
const PICKER_MIN_BYTES = 2 * 1024 * 1024 + 1;
export async function saveFileCopy(file, name, { picker = globalThis.showSaveFilePicker, doc = globalThis.document, win = globalThis.window, nav = globalThis.navigator, onProgress = () => {}, key = null } = {}) {
    // An iOS Home Screen app has no browser chrome: a download opens a preview
    // that takes over the window. The share sheet can always be closed.
    if (isIos(nav) && isStandalone(win, nav) && typeof nav.share === 'function') {
        const shared = await shareFileCopy(file, name, { nav, key });
        if (shared) return shared;
    }
    if (typeof picker === 'function' && file.size >= PICKER_MIN_BYTES && typeof file.stream === 'function') {
        let handle = null;
        try { handle = await picker({ suggestedName: name }); } catch (error) {
            if (error?.name === 'AbortError') return { ok: false, cancelled: true };
            handle = null; // No user activation left or picker refused: use a link.
        }
        if (handle) {
            const writable = await handle.createWritable();
            const reader = file.stream().getReader();
            let written = 0, shown = -1;
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    await writable.write(value);
                    written += value.byteLength;
                    const progress = Math.floor((written * 100) / file.size);
                    if (progress !== shown) { shown = progress; onProgress(progress); }
                }
                await writable.close();
            } catch (error) {
                try { await writable.abort(); } catch { /* Already closed. */ }
                try { await reader.cancel(); } catch { /* Already done. */ }
                throw error;
            }
            return { ok: true, picked: true };
        }
    }
    if (file?.lazyStored && typeof file.stream === 'function') {
        const streamed = await streamDownloadViaSW(file, name, { doc, win, nav, onProgress });
        if (!streamed.fallback) return streamed;
    }
    const blob = file instanceof Blob ? file : await file.toBlob(); // Lazy stored copy: whole file in memory when picker and SW streaming are unavailable.
    const url = URL.createObjectURL(blob), link = doc.createElement('a');
    link.href = url; link.download = name;
    doc.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { ok: true, picked: false };
}

// Sharing needs a fresh tap. When preparing the file outlasts the tap, it is
// held for two minutes so the next tap shares it at once.
const SHARE_HOLD_MS = 120000;
let held = null;
function release() { if (held) clearTimeout(held.timer); held = null; }
async function shareFileCopy(file, name, { nav, key }) {
    let ready = key !== null && held?.key === key ? held.file : null;
    if (!ready) {
        const blob = file instanceof Blob ? file : await file.toBlob();
        ready = new File([blob], name, { type: file.type || 'application/octet-stream' });
    }
    if (nav.canShare && !nav.canShare({ files: [ready] })) return null;
    try {
        await nav.share({ files: [ready] });
    } catch (error) {
        if (error?.name === 'AbortError') { release(); return { ok: false, cancelled: true }; }
        if (error?.name !== 'NotAllowedError' || key === null) return null;
        release();
        held = { key, file: ready, timer: setTimeout(release, SHARE_HOLD_MS) };
        return { ok: false, needsTap: true };
    }
    release();
    return { ok: true, picked: false, shared: true };
}

const DIRECT_FILE_REASON_KEYS = {
    unsupported_peer: 'directFiles.unsupportedPeer',
    stream_unsupported_peer: 'directFiles.streamUnsupportedPeer',
    peer_blocked: 'directFiles.peerBlocked',
    peer_unavailable: 'directFiles.peerUnavailable',
    unsupported: 'directFiles.unsupported',
    file_sends_paused: 'directFiles.sendsPaused',
    history_disabled: 'directFiles.historyDisabled',
    desktop_not_ready: 'directFiles.desktopNotReady',
    native_unkeyed: 'directFiles.nativeUnkeyed',
    source_missing: 'directFiles.sourceMissing',
    source_unavailable: 'directFiles.sourceMissing',
    file_invalid: 'directFiles.fileInvalid',
    file_too_large: 'directFiles.fileInvalid',
    storage_quota_exceeded: 'directFiles.storageQuotaExceeded',
    stream_sink_unavailable: 'directFiles.storageFailed',
    stream_in_use: 'directFiles.streamInUse',
    relay_required: 'directFiles.relayRequired',
    find_source_wait: 'directFiles.findSourceWait',
    room_closed: 'directFiles.roomClosed',
    storage_failed: 'directFiles.storageFailed',
    context_changed: 'media.conversationChanged',
    interrupted: 'directFiles.interrupted',
    connection_failed: 'directFiles.connectionFailed',
    invalid_frame: 'directFiles.integrityFailed',
    metadata_unconfirmed: 'directFiles.metadataPending',
    source_changed: 'directFiles.sourceChanged',
    source_full: 'directFiles.sourceFull',
    control_full: 'directFiles.journalFull',
    unavailable: 'directFiles.actionUnavailable',
    journal_busy: 'directFiles.journalBusy',
    archive_full: 'directFiles.archiveFull',
    availability_expired: 'directFiles.availabilityExpired',
    availability_limit: 'directFiles.availabilityLimit',
    availability_unsupported: 'directFiles.availabilityUnsupported',
    checkpoint_full: 'directFiles.checkpointFull',
    checkpoint_failed: 'directFiles.checkpointFailed',
    checkpoint_unconfirmed: 'directFiles.checkpointFailed',
    repair_unsupported: 'directFiles.recoveryUnsupported',
    repair_full: 'directFiles.recoveryFull',
    repair_limit: 'directFiles.recoveryLimit',
    repair_failed: 'directFiles.recoveryFailed',
    repair_checkpoint_failed: 'directFiles.checkpointFailed',
    resume_unsupported: 'directFiles.resumeUnsupported',
    resume_limit: 'directFiles.resumeLimit',
    resume_failed: 'directFiles.resumeFailed',
    prefix_changed: 'directFiles.resumeChanged',
};
export function directFileReasonKey(reason, fallback = 'directFiles.metadataPending') {
    return DIRECT_FILE_REASON_KEYS[reason] || fallback;
}

// Reconcile keyed rows so progress updates do not replace focused controls.
export function createDirectFilePanel({ service, getPeer, onError = () => {}, onCompacted = () => {}, openHistory = () => {}, confirmRelease = async () => false, confirmCheckpointDiscard = async () => false, confirmRecovery = async () => false, confirmRecoveryDiscard = async () => false, confirmCompact = async () => false, onForward = null, doc = document }) {
    const root = doc.getElementById('direct-file-transfers'), rows = new Map();
    const hint = doc.getElementById('direct-file-hint');
    const storage = doc.getElementById('direct-file-storage'), confirming = new Set();
    const compact = doc.getElementById('direct-file-compact'); let compacting = false;
    let peer = null, version = 0, scheduled = false, destroyed = false, pendingRestorePeer = null;
    let usageKey = null;
    const buttons = ['accept', 'decline', 'cancel', 'retry', 'history', 'resend', 'download', 'release', 'reselect', 'checkpoint', 'discard-checkpoint', 'resume', 'availability', 'retry-availability', 'recover', 'repair-allow', 'repair-decline', 'repair-stop', 'repair-retry', 'repair-save', 'repair-discard', 'forward'];
    const labels = { accept: 'directFiles.accept', decline: 'btn.decline', cancel: 'btn.cancel', retry: 'btn.retry',
        history: 'directFiles.finishHistory', resend: 'directFiles.sendAgain', download: 'directFiles.download', forward: 'msg.forward',
        release: 'directFiles.release', reselect: 'directFiles.reselect', checkpoint: 'directFiles.checkpointFinish', 'discard-checkpoint': 'directFiles.checkpointDiscard', resume: 'directFiles.resume',
        availability: 'directFiles.updateAvailability', 'retry-availability': 'directFiles.retryAvailability',
        recover: 'directFiles.recover', 'repair-allow': 'directFiles.recoveryAllow', 'repair-decline': 'btn.decline', 'repair-stop': 'directFiles.recoveryStop',
        'repair-retry': 'directFiles.recoveryRetry', 'repair-save': 'directFiles.recoverySave', 'repair-discard': 'directFiles.recoveryDiscard' };
    function updateUsage(items) {
        if (!storage) return;
        if (!peer) { storage.hidden = true; usageKey = null; return; }
        const key = JSON.stringify([peer, service.journalRevision?.(), items.map(item => [item.offer.transferId, item.retainedSource, item.checkpointPresent, item.sourceAvailable])]);
        if (key === usageKey) return;
        usageKey = key; const stamp = version, selected = peer;
        service.usage(selected).then(usage => {
            if (destroyed || stamp !== version || getPeer() !== selected || usageKey !== key) return;
            const unfinished = usage.checkpoints?.count || 0, large = usage.largeFiles?.count || 0;
            const past = usage.journal?.transfers || 0;
            const lines = [t('directFiles.preview'), t('directFiles.cacheUsage', { count: usage.count, size: formatFileSize(usage.bytes) })];
            if (unfinished) lines.push(t('directFiles.checkpointUsage', { count: unfinished }));
            if (past) lines.push(t('directFiles.journalUsage', { count: past }));
            if (large) lines.push(t('directFiles.largeFilesUsage', { count: large, size: formatFileSize(usage.largeFiles.bytes) }));
            if (large && usage.largeFiles.persisted === false) lines.push(t('directFiles.storageMayBeCleared'));
            storage.textContent = lines.join('\n');
            // Nothing stored or recorded: nothing to manage, so no section at all.
            storage.hidden = !(usage.count || unfinished || past || large);
        }).catch(() => {
            if (!destroyed && stamp === version && usageKey === key) { storage.textContent = t('directFiles.cacheUnavailable'); storage.hidden = false; }
        });
    }
    const statuses = { waitingPeer: 'directFiles.waitingPeer', offered: 'directFiles.offered', connecting: 'directFiles.connecting',
        transferring: 'directFiles.transferring', verifying: 'directFiles.verifying', saved: 'directFiles.saved', delivered: 'directFiles.delivered',
        declined: 'directFiles.declined', cancelled: 'directFiles.cancelled', expired: 'directFiles.expired', interrupted: 'directFiles.interrupted',
        failed: 'directFiles.failed', waitingStorage: 'directFiles.waitingStorage', waitingReceipt: 'directFiles.waitingReceipt', sourceMissing: 'directFiles.sourceMissing' };
    const recoveryStatuses = {'preparing': 'directFiles.recoveryState.preparing', 'requested': 'directFiles.recoveryState.requested', 'consent': 'directFiles.recoveryState.consent', 'permission': 'directFiles.recoveryState.permission', 'connecting': 'directFiles.recoveryState.connecting', 'transferring': 'directFiles.recoveryState.transferring', 'verifying': 'directFiles.recoveryState.verifying', 'waiting-storage': 'directFiles.recoveryState.waiting-storage', 'awaiting-receipt': 'directFiles.recoveryState.awaiting-receipt', 'restored': 'directFiles.recoveryState.restored', 'served': 'directFiles.recoveryState.served', 'interrupted': 'directFiles.recoveryState.interrupted', 'cancelled': 'directFiles.recoveryState.cancelled', 'declined': 'directFiles.recoveryState.declined', 'waiting-peer': 'directFiles.recoveryState.waiting-peer', 'waiting-source': 'directFiles.recoveryState.waiting-source', 'failed': 'directFiles.recoveryState.failed', 'expired': 'directFiles.recoveryState.expired'};
    function status(item) {
        const phase = item.role === 'recipient' && item.received && item.sourceAvailable === false ? 'waiting-source'
            : item.disposed && !['saved', 'delivered', 'declined', 'cancelled'].includes(item.phase) ? 'interrupted' : item.phase;
        const key = phase === 'waiting-peer' ? (item.role === 'sender' ? 'waitingPeer' : 'offered')
            : phase === 'waiting-source' ? 'sourceMissing' : phase === 'waiting-storage' ? 'waitingStorage'
                : phase === 'awaiting-receipt' ? 'waitingReceipt' : phase;
        const progress = item.offer.file.size ? Math.floor(item.bytes * 10 / item.offer.file.size) * 10 : 0;
        const text = key === 'failed' && item.reason
            ? t(directFileReasonKey(item.reason, 'directFiles.failed'))
            : t(key === 'waiting-reconnect' ? 'directFiles.waitingReconnect' : statuses[key] || 'directFiles.interrupted', { progress });
        const route = item.liveSession && ['connecting', 'transferring', 'verifying', 'awaiting-receipt'].includes(phase)
            && (item.route === 'direct' || item.route === 'relayed')
            ? ' ' + t(item.route === 'direct' ? 'directFiles.routeDirect' : 'directFiles.routeRelayed') : '';
        const retained = item.checkpointPresent && !['connecting', 'transferring', 'verifying'].includes(item.phase)
            ? ' ' + (item.checkpointDamaged ? t('directFiles.checkpointDamaged') : item.checkpointComplete ? t('directFiles.checkpointComplete')
                : t('directFiles.checkpointProgress', { size: formatFileSize(item.checkpointBytes) })) : '';
        const report = item.sourceReportKnown && !item.archived && ['waiting-peer', 'waiting-source', 'interrupted', 'failed'].includes(item.phase)
            ? ' ' + t(item.availabilityPending ? 'directFiles.availabilityPending'
                : item.sourceStatus === 'available' ? 'directFiles.sourceReportedAvailable' : item.sourceStatus === 'unavailable' ? 'directFiles.sourceReportedUnavailable' : 'directFiles.sourceReportExpired') : '';
        const recovery = item.recoveryPhase && item.recoveryPhase !== 'idle' ? ' ' + t(recoveryStatuses[item.recoveryPhase] || 'directFiles.recoveryFailed', { size: formatFileSize(item.recoveryCheckpointBytes || item.recoveryBytes || 0) }) : '';
        return text + route + retained + report + recovery + (item.recoveryPending ? ' ' + t('directFiles.confirmationPending') : '')
            + (item.recoveryCheckpointPresent && !item.recoveryBusy ? ' ' + t(item.recoveryCheckpointDamaged ? 'directFiles.checkpointDamaged' : item.recoveryCheckpointComplete ? 'directFiles.checkpointComplete' : 'directFiles.checkpointProgress', { size: formatFileSize(item.recoveryCheckpointBytes) }) : '')
            + (item.canReportAvailability && item.availabilityLimited && !item.availabilityPending ? ' ' + t('directFiles.availabilityLimit') : '')
            + (item.role === 'sender' && item.sourceAvailable === false ? ' ' + t('directFiles.sourceMissing') : '')
            + (item.stream && item.role === 'recipient' && item.phase === 'saved' && item.sourceAvailable === false ? ' ' + t('file.unavailable') : '')
            + (item.reconnectIssue === 'source_missing' ? ' ' + t('directFiles.resumeSourceMissing') : '')
            + (item.reconnectIssue === 'prefix_changed' ? ' ' + t('directFiles.resumeChanged') : '')
            + (item.receiptPending || item.endPending ? ' ' + t('directFiles.confirmationPending') : '');
    }
    function update() {
        scheduled = false; if (!root || destroyed) return;
        const livePeer = getPeer();
        if (livePeer !== peer) { peer = livePeer; pendingRestorePeer = null; rows.clear(); root.replaceChildren(); }
        if (pendingRestorePeer && pendingRestorePeer === peer && (!service.ready || service.ready())) {
            pendingRestorePeer = null;
            changed().catch(() => {});
            return;
        }
        const items = peer ? service.list(peer) : [], ids = new Set(items.map(item => item.offer.transferId));
        if (compact) { compact.hidden = !peer; compact.disabled = compacting; }
        updateUsage(items);
        root.hidden = !items.length;
        for (const [id, row] of rows) if (!ids.has(id)) { row.element.remove(); rows.delete(id); }
        for (const item of items) {
            const id = item.offer.transferId; let row = rows.get(id);
            if (!row) {
                const element = doc.createElement('div'); element.className = 'direct-file-row'; element.dataset.directTransfer = id;
                const name = doc.createElement('strong'), detail = doc.createElement('span'), message = doc.createElement('span'), actions = doc.createElement('div');
                name.className = 'direct-file-name'; detail.className = 'text-secondary'; message.className = 'direct-file-status';
                name.id = 'direct-name-' + id; element.setAttribute('role', 'group'); element.setAttribute('aria-labelledby', name.id);
                message.setAttribute('role', 'status'); message.tabIndex = -1; actions.className = 'btn-row';
                element.append(name, detail, message, actions); row = { element, name, detail, message, actions, buttons: {} };
                for (const action of buttons) {
                    const button = doc.createElement('button'); button.type = 'button'; button.className = 'btn btn--sm';
                    button.dataset.directAction = action; button.textContent = t(labels[action]); row.buttons[action] = button; actions.append(button);
                }
                const input = doc.createElement('input'); input.type = 'file'; input.hidden = true; input.dataset.directReselect = id;
                input.setAttribute('aria-label', t('directFiles.reselect')); row.input = input; element.append(input);
                input.onchange = async () => {
                    const selection = row.selection, file = input.files?.[0]; row.selection = null; input.value = '';
                    if (!file || !selection?.current()) return;
                    try {
                        const result = await service.reselect(id, file, { current: selection.current });
                        if (!result.ok && selection.current()) { if (result.reason === 'history_disabled') openHistory(); onError(result.reason); }
                    } catch { if (selection.current()) onError('storage_failed'); }
                    finally { refresh(); }
                };
                rows.set(id, row); root.append(element);
            }
            row.name.textContent = item.offer.file.name;
            row.detail.textContent = formatFileSize(item.offer.file.size);
            const nextStatus = status(item); if (row.message.textContent !== nextStatus) row.message.textContent = nextStatus;
            const terminal = item.archived || ['saved', 'delivered', 'declined', 'cancelled', 'expired'].includes(item.phase);
            const visible = {
                accept: !item.archived && item.role === 'recipient' && item.phase === 'waiting-peer' && !item.sessionId,
                decline: !item.archived && item.role === 'recipient' && item.phase === 'waiting-peer' && !item.sessionId,
                cancel: !terminal,
                retry: item.receiptPending || item.endPending || item.reconnectPending || item.phase === 'waiting-storage'
                    || item.role === 'sender' && item.phase === 'waiting-peer' && !item.metadataSubmitted,
                history: item.role === 'sender' && item.delivered && !item.historySaved && item.sourceAvailable !== false,
                resend: !item.newOffersPaused && item.role === 'sender' && item.sourceAvailable && ['failed', 'interrupted', 'expired', 'cancelled', 'declined'].includes(item.phase),
                download: item.sourceAvailable,
                // Large files never become chat messages, so they are forwarded from here.
                forward: Boolean(onForward) && item.stream === true && item.sourceAvailable === true && !item.archived,
                release: canReleaseDirectSource(item),
                reselect: canReselectDirectSource(item),
                checkpoint: item.checkpointComplete && !item.checkpointDamaged && !item.historySaved
                    && ['interrupted', 'failed', 'expired', 'waiting-storage'].includes(item.phase) && (!item.liveSession || item.disposed || item.phase === 'failed'),
                'discard-checkpoint': item.checkpointPresent && !item.endPending && !item.receiptPending && (!item.liveSession || item.disposed || !['connecting', 'transferring', 'verifying', 'waiting-storage'].includes(item.phase)),
                resume: !item.archived && item.role === 'recipient' && !!item.sessionId && !item.historySaved && !item.checkpointComplete && !item.checkpointDamaged
                    && !item.endPending && !item.receiptPending && ['interrupted', 'failed'].includes(item.phase),
                availability: item.canReportAvailability && !item.availabilityPending && !item.availabilityLimited,
                'retry-availability': item.canReportAvailability && item.availabilityPending,
                recover: item.recoveryEligible && item.recoveryRequester && item.delivered && !item.sourceAvailable && !item.recoveryBusy && !item.recoveryPending && !item.recoveryRequestLive
                    && !item.recoveryCheckpointComplete && !item.recoveryCheckpointDamaged && item.recoveryAttempts < 4,
                'repair-allow': item.recoveryCanApprove,
                'repair-decline': item.recoveryCanApprove,
                'repair-stop': item.recoveryRequestLive,
                'repair-retry': item.recoveryPending && !item.recoveryBusy,
                'repair-save': item.recoveryCheckpointComplete && !item.recoveryCheckpointDamaged && !item.recoveryBusy,
                'repair-discard': item.recoveryCheckpointPresent && !item.recoveryBusy && !item.recoveryPending,
            };
            for (const action of buttons) {
                const button = row.buttons[action], focused = doc.activeElement === button;
                button.hidden = !visible[action];
                const busy = item.journalBusy || (item.busy || confirming.has(id)) && (action !== 'cancel' && action !== 'repair-stop' || item.removingSource === true);
                button.disabled = busy && !focused;
                if (busy) button.setAttribute('aria-disabled', 'true'); else button.removeAttribute('aria-disabled');
                if (focused && button.hidden) row.message.focus();
            }
        }
    }
    async function compactClick() {
        if (compacting || !peer || getPeer() !== peer) return;
        const selected = peer, stamp = version, current = () => !destroyed && stamp === version && getPeer() === selected;
        compacting = true; refresh();
        try {
            if (!await confirmCompact() || !current()) return;
            const result = await service.clearPast(selected, { current });
            if (!current()) return;
            if (result.ok) { usageKey = null; onCompacted(result); }
            else onError(result.reason);
        } catch { if (current()) onError('storage_failed'); }
        finally { compacting = false; refresh(); }
    }
    function refresh() {
        if (!root || scheduled || destroyed) return; scheduled = true;
        (globalThis.requestAnimationFrame || (fn => setTimeout(fn, 0)))(update);
    }
    async function changed() {
        const stamp = ++version, selected = getPeer();
        usageKey = null;
        if (storage) { storage.hidden = true; storage.textContent = ''; }
        if (hint) { const paused = !!service.newOffersPaused?.(); hint.hidden = !selected || !paused; hint.textContent = paused ? t('directFiles.sendsPaused') : ''; }
        if (selected !== peer) { peer = selected; rows.clear(); root?.replaceChildren(); if (root) root.hidden = true; }
        if (selected) {
            if (typeof service.ready === 'function' && !service.ready()) {
                pendingRestorePeer = selected;
                return;
            }
            pendingRestorePeer = null;
            const ok = await service.restorePeer(selected);
            if (stamp !== version || selected !== getPeer()) return;
            if (!ok) {
                if (typeof service.ready === 'function' && !service.ready()) { pendingRestorePeer = selected; return; }
                onError('storage_failed');
            }
        }
        refresh();
    }
    async function click(event) {
        const button = event.target.closest?.('[data-direct-action]'), element = button?.closest?.('[data-direct-transfer]');
        if (!button || !element || button.disabled || button.getAttribute('aria-disabled') === 'true' || getPeer() !== peer) return;
        const id = element.dataset.directTransfer, action = button.dataset.directAction, selected = peer, stamp = version;
        const current = () => !destroyed && stamp === version && getPeer() === selected;
        if (confirming.has(id)) return;
        try {
            if (['repair-allow', 'repair-decline', 'repair-discard'].includes(action)) {
                const item = service.list(selected).find(value => value.offer.transferId === id);
                if (!item || (action === 'repair-discard' ? !item.recoveryCheckpointPresent : !item.recoveryCanApprove)) return;
                confirming.add(id); refresh();
                if (action === 'repair-allow' && !await confirmRecovery(item) || action === 'repair-discard' && !await confirmRecoveryDiscard(item) || !current()) return;
                const result = await service.action(id, action, { current, requestId: item.recoveryRequestId });
                if (!result.ok && current()) onError(result.reason); return;
            }
            if (action === 'forward') { onForward(id); return; }
            if (action === 'reselect') {
                const card = rows.get(id); if (!card) return;
                card.selection = { current }; card.input.value = ''; card.input.click(); return;
            }
            if (action === 'release') {
                const item = service.list(selected).find(value => value.offer.transferId === id);
                if (!canReleaseDirectSource(item)) return;
                confirming.add(id); refresh();
                if (!await confirmRelease(item) || !current()) return;
                const result = await service.releaseSource(id, { current });
                if (!result.ok && current()) onError(result.reason); return;
            }
            if (action === 'discard-checkpoint') {
                const item = service.list(selected).find(value => value.offer.transferId === id);
                if (!item?.checkpointPresent) return;
                confirming.add(id); refresh();
                if (!await confirmCheckpointDiscard(item) || !current()) return;
                const result = await service.discardCheckpoint(id, { current });
                if (!result.ok && current()) onError(result.reason); return;
            }
            if (action === 'download') {
                const source = await service.readSource(id, { lazy: true });
                if (!source || !current() || !source.current()) { if (current()) onError('source_missing'); return; }
                const row = rows.get(id);
                const saved = await saveFileCopy(source.blob, source.file.name, { doc, key: id, onProgress: progress => { if (row && current()) row.message.textContent = t('directFiles.savingCopy', { progress }); } });
                if (row && saved?.needsTap && current()) row.message.textContent = t('directFiles.tapAgainToSave');
                return;
            }
            const result = action === 'resend' ? await service.resend(id, { current })
                : ['availability', 'retry-availability', 'recover', 'repair-stop', 'repair-retry', 'repair-save'].includes(action) ? await service.action(id, action, { current }) : await service.action(id, action);
            if (!result?.ok && current()) {
                if (result?.reason === 'history_disabled') openHistory();
                onError(result?.reason || 'metadata_unconfirmed');
            }
        } catch { if (current()) onError('storage_failed'); }
        finally { confirming.delete(id); refresh(); }
    }
    root?.addEventListener('click', click);
    compact?.addEventListener('click', compactClick);
    return { refresh, changed, reset() { version++; peer = null; pendingRestorePeer = null; usageKey = null; confirming.clear(); rows.clear(); root?.replaceChildren(); if (root) root.hidden = true; if (hint) hint.hidden = true; if (storage) storage.hidden = true; if (compact) compact.hidden = true; },
        destroy() { destroyed = true; root?.removeEventListener('click', click); compact?.removeEventListener('click', compactClick); this.reset(); } };
}
