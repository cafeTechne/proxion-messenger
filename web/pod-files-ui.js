// Sending and saving files that travel through a pod (pod-files.js).
import { uploadPodFile, downloadPodFile, removePodFile, podFileContainer, POD_FILE_MAX } from './pod-files.js';
import { createDiskStreamSink, openStoredStream } from './direct-file-stream.js';
import { saveFileCopy } from './direct-file-panel.js';
import { DM_ASSET_PREFIX } from './dm-attachments.js';
import { appStorage } from './sealed-local.js';
import { t } from './i18n.js';

export const POD_FILE_KEEP_MS = 7 * 86400000;
const SENT_KEY = webId => 'proxion_pod_files:' + webId;
const REASONS = { pod_full: 'podFile.full', limit: 'podFile.tooLarge', gone: 'podFile.gone', invalid: 'error.file_type_not_allowed' };
const failKey = reason => REASONS[reason] || 'file.sendFailed';

export function createPodFiles({ showToast, storage = appStorage, doc = document, now = Date.now }) {
    const line = text => {
        const el = doc.getElementById('pod-file-status');
        if (el) { el.textContent = text; el.hidden = !text; }
    };
    const sentBy = webId => { try { return JSON.parse(storage.getItem(SENT_KEY(webId))) || []; } catch { return []; } };
    const remember = (webId, rows) => { try { storage.setItem(SENT_KEY(webId), JSON.stringify(rows)); } catch { /* Private mode. */ } };

    // `queue(content)` sends the manifest as an encrypted DM.
    async function send({ fetch, owner, reader, file, name, mime, spoiler, current, queue }) {
        if (file.size > POD_FILE_MAX) { showToast(t('podFile.tooLarge'), 'error'); return false; }
        line(t('podFile.uploading', { progress: 0 }));
        sweep({ fetch, owner }).catch(() => {});
        try {
            const result = await uploadPodFile({ fetch, owner, reader, blob: file, name, mime, spoiler, current,
                onProgress: progress => line(t('podFile.uploading', { progress })) });
            if (!result.ok) { if (result.reason !== 'context_changed') showToast(t(failKey(result.reason)), 'error'); return false; }
            const { id, chunks } = result.manifest;
            remember(owner, [...sentBy(owner), { id, chunks, at: now() }]);
            await queue(DM_ASSET_PREFIX + JSON.stringify(result.manifest));
            return true;
        } catch { showToast(t('file.sendFailed'), 'error'); return false; }
        finally { line(''); }
    }

    // Saves a received file, then deletes it from the sender's pod. The copy on
    // this device is encrypted and removed once it has been saved.
    const saving = new Map(), prepared = new Set();
    function save({ fetch, sender, manifest, current, save: saveCopy = saveFileCopy, onProgress = () => {} }) {
        if (saving.has(manifest.id)) return saving.get(manifest.id);
        const job = (async () => {
            const discardSent = () => removePodFile({ fetch, webId: sender, id: manifest.id, chunks: manifest.chunks });
            // A second tap for the share sheet: the file is already prepared.
            if (prepared.delete(manifest.id)) {
                try {
                    const saved = await saveCopy(null, manifest.name, { key: manifest.id });
                    if (saved?.ok) { await discardSent(); line(''); }
                    else if (saved?.needsTap) prepared.add(manifest.id);
                    saving.delete(manifest.id);
                    return saved;
                } catch { /* The prepared copy expired: fetch it again. */ }
            }
            const name = 'pod-' + manifest.id, fileKey = crypto.getRandomValues(new Uint8Array(32));
            let sink = null;
            try {
                sink = await createDiskStreamSink({ fileName: name, expectedSize: manifest.size, fileKey, fileId: manifest.id });
                const result = await downloadPodFile({ fetch, sender, manifest, current, write: (offset, bytes) => sink.write(offset, bytes),
                    onProgress: progress => { onProgress(progress); line(t('podFile.downloading', { progress })); } });
                if (!result.ok) { showToast(t(result.reason === 'gone' ? 'podFile.gone' : 'roomMedia.downloadFailed'), 'error'); return result; }
                await sink.close(); sink = null;
                const root = await navigator.storage.getDirectory();
                const stored = await openStoredStream(await (await root.getFileHandle(name)).getFile(),
                    { fileKey, fileId: manifest.id, size: manifest.size, type: manifest.mime });
                if (!stored || !current()) return { ok: false, reason: 'context_changed' };
                // No save-location picker: it needs a tap, and the download has outlasted it.
                const saved = await saveCopy(stored, manifest.name, { key: manifest.id, picker: null });
                if (saved?.needsTap) { prepared.add(manifest.id); line(t('directFiles.tapAgainToSave')); return saved; }
                if (saved?.ok === false) { line(''); return saved; }
                await discardSent();
                line('');
                return { ok: true };
            } catch (error) {
                showToast(t(error?.code === 'storage_quota_exceeded' ? 'podFile.noSpace' : 'roomMedia.downloadFailed'), 'error');
                return { ok: false, reason: 'storage_failed' };
            } finally {
                try { await sink?.abort(); } catch { /* Already gone. */ }
                try { await (await navigator.storage.getDirectory()).removeEntry(name); } catch { /* Never written, or still open. */ }
                saving.delete(manifest.id);
            }
        })();
        saving.set(manifest.id, job);
        return job;
    }

    // Deletes uploads nobody collected, and the empty folder a recipient leaves
    // behind after saving (only the owner may remove it).
    async function collected(fetch, owner, id) {
        try {
            const first = await fetch(podFileContainer(owner, id) + 'b-0', { method: 'HEAD', redirect: 'error', cache: 'no-store' });
            return first.status === 404;
        } catch { return false; }
    }
    async function sweep({ fetch, owner }) {
        for (const row of sentBy(owner)) {
            if (now() - row.at <= POD_FILE_KEEP_MS && !await collected(fetch, owner, row.id)) continue;
            if (await removePodFile({ fetch, webId: owner, id: row.id, chunks: row.chunks })) remember(owner, sentBy(owner).filter(kept => kept.id !== row.id));
        }
    }
    return { send, save, sweep };
}
