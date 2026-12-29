// Accessible UI panel for Solid room direct file transfers (R557-01).
// Reuses existing semantic `.direct-file-row` classes, `formatFileSize`, and
// `directFileReasonKey`. Never presents one member's receipt as whole-room delivery.
import { t } from './i18n.js';
import { formatFileSize } from './util.js';
import { directFileReasonKey, saveFileCopy } from './direct-file-panel.js';
import { streamStoragePersisted } from './direct-file-stream.js';

const ACTIONS = ['download', 'retry', 'find-source', 'save', 'share', 'stop-sharing', 'forward', 'remove', 'reselect', 'cancel', 'stop-serving'];
const ACTION_LABELS = {
    remove: 'directFiles.release',
    reselect: 'directFiles.reselect',
    download: 'directFiles.download',
    save: 'file.download',
    retry: 'btn.retry',
    cancel: 'btn.cancel',
    'stop-serving': 'directFiles.roomStopServing',
    'find-source': 'directFiles.roomFindSource',
    share: 'directFiles.roomShareCopy',
    forward: 'msg.forward',
    'stop-sharing': 'directFiles.roomStopSharing',
};

export function roomDirectStatusText(item) {
    const size = item.offer.file.size;
    const progress = size > 0 ? Math.floor((item.bytes * 10) / size) * 10 : 0;
    let base;
    if (item.role === 'sender') {
        if (item.phase === 'cancelled') {
            base = t('directFiles.roomStoppedServing');
        } else if (item.phase === 'source-missing') {
            base = t('directFiles.sourceMissing');
        } else if (item.phase === 'expired' && item.deliveredCount === 0) {
            base = t('directFiles.expired');
        } else if (item.deliveredCount > 0) {
            base = t('directFiles.roomDeliveredCount', { count: item.deliveredCount });
        } else {
            base = t('directFiles.roomServing');
        }
    } else {
        const map = {
            offered: 'directFiles.offered',
            requesting: 'directFiles.connecting',
            connecting: 'directFiles.connecting',
            transferring: 'directFiles.transferring',
            saved: 'directFiles.saved',
            declined: 'directFiles.declined',
            cancelled: 'directFiles.cancelled',
            expired: 'directFiles.expired',
            interrupted: 'directFiles.interrupted',
            failed: 'directFiles.failed',
        };
        base = item.phase === 'failed' && item.reason
            ? t(directFileReasonKey(item.reason, 'directFiles.failed'))
            : t(map[item.phase] || 'directFiles.interrupted', { progress });
    }
    const route = item.liveSession && (item.route === 'direct' || item.route === 'relayed')
        ? ' ' + t(item.route === 'direct' ? 'directFiles.routeDirect' : 'directFiles.routeRelayed')
        : '';
    const extra = item.role === 'sender' ? ''
        : item.sharing ? ' ' + t('directFiles.roomSharingCopy')
            : item.findingSource ? ' ' + t('directFiles.roomFindingSource')
                : item.viaMember && item.liveSession ? ' ' + t('directFiles.roomFromMember') : '';
    const atRisk = item.role !== 'sender' && item.offer.mode === 'stream' && item.phase === 'saved' && streamStoragePersisted() === false
        ? ' ' + t('directFiles.storageMayBeCleared')
        : '';
    return base + route + extra + atRisk;
}

export function createRoomDirectFilePanel({
    service,
    getRoomId,
    onDownload,
    onStopServing,
    confirmRemove = async () => false,
    onShare = null,
    onForward = null,
    onError = () => {},
    doc = document,
    elementId = 'room-direct-file-transfers',
}) {
    const root = doc.getElementById(elementId);
    const rows = new Map();
    const busyIds = new Set();
    let activeRoomId = null;
    let scheduled = false;
    let destroyed = false;

    function update() {
        scheduled = false;
        if (!root || destroyed) return;
        const roomId = getRoomId?.() || null;
        if (roomId !== activeRoomId) {
            activeRoomId = roomId;
            rows.clear();
            root.replaceChildren();
        }
        const items = roomId ? service.list(roomId) : [];
        const liveIds = new Set(items.map(item => item.offer.transferId));
        root.hidden = items.length === 0;

        for (const [id, row] of rows) {
            if (!liveIds.has(id)) {
                row.element.remove();
                rows.delete(id);
            }
        }

        for (const item of items) {
            const id = item.offer.transferId;
            let row = rows.get(id);
            if (!row) {
                const element = doc.createElement('div');
                element.className = 'direct-file-row';
                element.dataset.roomDirectTransfer = id;
                const name = doc.createElement('strong');
                const detail = doc.createElement('span');
                const message = doc.createElement('span');
                const actions = doc.createElement('div');
                name.className = 'direct-file-name';
                name.id = 'room-direct-name-' + id;
                detail.className = 'text-secondary';
                message.className = 'direct-file-status';
                message.setAttribute('role', 'status');
                message.tabIndex = -1;
                element.setAttribute('role', 'group');
                element.setAttribute('aria-labelledby', name.id);
                actions.className = 'btn-row';
                const buttons = {};
                for (const action of ACTIONS) {
                    const btn = doc.createElement('button');
                    btn.type = 'button';
                    btn.className = 'btn btn--sm';
                    btn.dataset.roomDirectAction = action;
                    btn.textContent = t(ACTION_LABELS[action]);
                    buttons[action] = btn;
                    actions.append(btn);
                }
                // Hidden picker for "Locate original file" on a sender row.
                const input = doc.createElement('input');
                input.type = 'file'; input.hidden = true;
                input.setAttribute('aria-label', t('directFiles.reselect'));
                element.append(name, detail, message, actions, input);
                row = { element, name, detail, message, buttons, item, input };
                input.onchange = async () => {
                    const file = input.files?.[0]; input.value = '';
                    if (!file || busyIds.has(id)) return;
                    busyIds.add(id); update();
                    try {
                        const res = await service.reattachSource(id, file);
                        if (!res?.ok) onError(res?.reason || 'source_changed');
                    } catch { onError('storage_failed'); }
                    finally { busyIds.delete(id); refresh(); }
                };
                rows.set(id, row);
                root.append(element);
            }
            row.item = item;
            row.name.textContent = item.offer.file.name;
            row.detail.textContent = formatFileSize(item.offer.file.size);
            const nextStatus = roomDirectStatusText(item);
            if (row.message.textContent !== nextStatus) row.message.textContent = nextStatus;

            const stored = item.role === 'recipient' && item.phase === 'interrupted' && item.bytes > 0;
            const visible = {
                download: item.role === 'recipient' && item.phase === 'offered',
                retry: item.role === 'recipient' && ['failed', 'interrupted'].includes(item.phase) && !item.revoked,
                save: item.role === 'recipient' && item.savedOnDevice === true && item.offer.mode === 'stream',
                remove: item.role === 'recipient' && item.savedOnDevice === true && item.offer.mode === 'stream',
                cancel: item.role === 'recipient' && (['requesting', 'connecting', 'transferring'].includes(item.phase) || stored),
                reselect: item.role === 'sender' && item.phase === 'source-missing' && !item.revoked,
                'stop-serving': item.role === 'sender' && !item.revoked && item.sourceAvailable && item.phase !== 'expired',
                'find-source': item.role === 'recipient' && !item.revoked && !item.findingSource && !item.viaMember
                    && ['requesting', 'failed', 'interrupted', 'declined'].includes(item.phase),
                share: Boolean(onShare) && item.role === 'recipient' && item.phase === 'saved' && !item.sharing && !item.revoked,
                'stop-sharing': item.role === 'recipient' && item.sharing === true,
                forward: Boolean(onForward) && item.offer.mode === 'stream' && (item.role === 'recipient' ? item.savedOnDevice === true : item.sourceAvailable === true),
            };
            const retryLabel = t(stored ? 'directFiles.resume' : ACTION_LABELS.retry);
            if (row.buttons.retry.textContent !== retryLabel) row.buttons.retry.textContent = retryLabel;
            const busy = busyIds.has(id);
            for (const action of ACTIONS) {
                const btn = row.buttons[action];
                const focused = doc.activeElement === btn;
                btn.hidden = !visible[action];
                btn.disabled = busy && !focused;
                if (busy) btn.setAttribute('aria-disabled', 'true');
                else btn.removeAttribute('aria-disabled');
                if (focused && btn.hidden) row.message.focus();
            }
        }
    }

    function refresh() {
        if (!root || scheduled || destroyed) return;
        scheduled = true;
        queueMicrotask(update);
    }

    async function onClick(event) {
        const btn = event.target?.closest?.('[data-room-direct-action]');
        const rowEl = btn?.closest?.('[data-room-direct-transfer]');
        const id = rowEl?.dataset.roomDirectTransfer;
        const row = id ? rows.get(id) : null;
        if (!btn || !row || busyIds.has(id)) return;
        const action = btn.dataset.roomDirectAction;
        if (action === 'reselect') { row.input?.click?.(); return; }
        if (action === 'remove' && !await confirmRemove(row.item)) return;
        busyIds.add(id);
        update();
        try {
            if (action === 'download' || action === 'retry') {
                const res = onDownload
                    ? await onDownload(row.item.offer)
                    : await service.requestDownload(row.item.offer);
                if (res && res.ok === false) onError(res.reason || 'unavailable');
            } else if (action === 'stop-serving') {
                if (onStopServing) await onStopServing(row.item.offer);
                else service.cancelOffer(id);
            } else if (action === 'save') {
                const file = await service.readReceived(id, { lazy: true });
                if (!file) { onError('source_missing'); return; }
                const saved = await saveFileCopy(file, row.item.offer.file.name, { doc, key: id, onProgress: progress => { row.message.textContent = t('directFiles.savingCopy', { progress }); } });
                if (saved?.needsTap) row.message.textContent = t('directFiles.tapAgainToSave');
            } else if (action === 'find-source') {
                const res = await service.findSources(id);
                if (res && res.ok === false) onError(res.reason || 'unavailable');
            } else if (action === 'share') {
                const res = await onShare(row.item);
                if (res && res.ok === false) onError(res.reason || 'unavailable');
            } else if (action === 'forward') {
                onForward(id);
            } else if (action === 'stop-sharing') {
                await service.stopSharing(id);
            } else if (action === 'remove') {
                const res = await service.removeReceived(id);
                if (res && res.ok === false) onError(res.reason || 'storage_failed');
            } else if (action === 'cancel') {
                const res = await service.cancelDownload(id);
                if (res && res.ok === false) onError(res.reason || 'unavailable');
            }
        } catch {
            onError('storage_failed');
        } finally {
            busyIds.delete(id);
            refresh();
        }
    }

    root?.addEventListener('click', onClick);

    return {
        refresh,
        changed() { activeRoomId = null; update(); },
        reset() { activeRoomId = null; rows.clear(); if (root) { root.hidden = true; root.replaceChildren(); } },
        destroy() { destroyed = true; root?.removeEventListener('click', onClick); rows.clear(); root?.replaceChildren(); },
    };
}
