import { t } from './i18n.js';

// The host supplies account/view ownership and storage; confirmation completion
// has no authority to act after that ownership changes.
export function createHistorySettings({ getScope, clearHistory, exportTranscript, getAccount,
    saveTranscript, onExportPending = () => {}, showConfirm, showToast }) {
    let exporting = false;
    function requestClear() {
        const scope = getScope();
        let used = false;
        showConfirm(t('confirm.clearDmHistory'), async () => {
            if (used || scope !== getScope()) return;
            used = true;
            let cleared = false;
            try { cleared = await clearHistory(); } catch { /* Storage refusal remains retryable. */ }
            if (scope !== getScope()) return;
            showToast(t(cleared ? 'dm.historyCleared' : 'common.updateFailed'), cleared ? 'success' : 'error');
        }, null, { title: t('confirm.clearDmHistory.title'), confirmLabel: t('confirm.clearDmHistory.verb'), danger: true });
    }
    function requestTranscript() {
        if (exporting) return;
        const scope = getScope(), account = getAccount();
        let used = false;
        showConfirm(t('dm.transcriptConfirm'), async () => {
            if (used || exporting || scope !== getScope()) return;
            used = true;
            exporting = true;
            onExportPending(true);
            const current = () => scope === getScope();
            try {
                const messages = await exportTranscript({ current });
                if (!current()) return;
                const transcript = { format: 'proxion-dm-transcript', version: 1,
                    exported_at: new Date().toISOString(), account,
                    includes: ['retained_dm_text', 'file_descriptions'],
                    excludes: ['attachment_bytes', 'keys', 'protocol_state', 'prepared_sends', 'room_history'],
                    messages };
                await saveTranscript(new Blob([JSON.stringify(transcript)], { type: 'application/json' }));
            } catch (error) {
                if (current()) showToast(t(error?.message === 'history-transcript-limit'
                    ? 'dm.transcriptTooLarge' : 'common.exportFailed'), 'error');
            } finally { exporting = false; onExportPending(false); }
        }, null, { title: t('dm.transcriptTitle'), confirmLabel: t('dm.transcriptDownload'), checkLabel: t('dm.transcriptPrivate') });
    }
    return { requestClear, requestTranscript };
}
