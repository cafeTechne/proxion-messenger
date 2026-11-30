import { t } from './i18n.js';

// The host supplies account/view ownership and storage; confirmation completion
// has no authority to act after that ownership changes.
export function createHistorySettings({ getScope, clearHistory, showConfirm, showToast }) {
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
    return { requestClear };
}
