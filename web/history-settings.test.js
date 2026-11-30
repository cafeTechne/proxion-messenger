import { it, expect, vi } from 'vitest';
import { createHistorySettings } from './history-settings.js';
function host(clearHistory) {
    let scope = 'alice'; const callbacks = [], showToast = vi.fn();
    const app = createHistorySettings({ getScope: () => scope, clearHistory, showToast,
        showConfirm: (_message, confirm) => callbacks.push(confirm) });
    return { app, callbacks, showToast, switchAccount() { scope = 'bob'; } };
}
it('reports storage failure, then permits a new confirmed retry', async () => {
    const clear = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true), h = host(clear);
    h.app.requestClear(); await h.callbacks[0]();
    expect(h.showToast).toHaveBeenLastCalledWith('common.updateFailed', 'error');
    h.app.requestClear(); await h.callbacks[1]();
    expect(h.showToast).toHaveBeenLastCalledWith('dm.historyCleared', 'success');
    await h.callbacks[1](); expect(clear).toHaveBeenCalledTimes(2);
});
it('does not clear another account through a stale confirmation', async () => {
    const clear = vi.fn(), h = host(clear);
    h.app.requestClear(); h.switchAccount(); await h.callbacks[0]();
    expect(clear).not.toHaveBeenCalled(); expect(h.showToast).not.toHaveBeenCalled();
});
it('does not announce old completion in a new account', async () => {
    let complete; const h = host(() => new Promise(resolve => { complete = resolve; }));
    h.app.requestClear(); const pending = h.callbacks[0](); h.switchAccount(); complete(true); await pending;
    expect(h.showToast).not.toHaveBeenCalled();
});
it('turns a rejected clear into a visible retryable failure', async () => {
    const h = host(async () => { throw Error('storage denied'); });
    h.app.requestClear(); await h.callbacks[0]();
    expect(h.showToast).toHaveBeenCalledWith('common.updateFailed', 'error');
});
