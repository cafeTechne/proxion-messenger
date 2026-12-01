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

function transcriptHost(exportTranscript = vi.fn().mockResolvedValue([{ content: 'private' }])) {
    let scope = 'alice';
    const confirmations = [], saveTranscript = vi.fn(), showToast = vi.fn(), onExportPending = vi.fn();
    const app = createHistorySettings({ getScope: () => scope, getAccount: () => scope,
        exportTranscript, saveTranscript, showToast, onExportPending,
        showConfirm: (...args) => confirmations.push(args) });
    return { app, confirmations, exportTranscript, saveTranscript, showToast, onExportPending,
        switchAccount() { scope = 'bob'; } };
}

it('requires an explicit plaintext confirmation before reading history', async () => {
    const h = transcriptHost();
    h.app.requestTranscript();
    expect(h.exportTranscript).not.toHaveBeenCalled();
    expect(h.confirmations[0][3]).toEqual({ title: 'dm.transcriptTitle', confirmLabel: 'dm.transcriptDownload', checkLabel: 'dm.transcriptPrivate' });
    await h.confirmations[0][1]();
    const blob = h.saveTranscript.mock.calls[0][0], archive = JSON.parse(await blob.text());
    expect(blob.type).toBe('application/json');
    expect(archive).toMatchObject({ format: 'proxion-dm-transcript', version: 1, account: 'alice', messages: [{ content: 'private' }],
        excludes: ['attachment_bytes', 'keys', 'protocol_state', 'prepared_sends', 'room_history'] });
    expect(Number.isNaN(Date.parse(archive.exported_at))).toBe(false);
    expect(h.onExportPending.mock.calls).toEqual([[true], [false]]);
    await h.confirmations[0][1]();
    expect(h.saveTranscript).toHaveBeenCalledTimes(1);
});

it('does not export after the account changes while confirmation is open', async () => {
    const h = transcriptHost(); h.app.requestTranscript(); h.switchAccount();
    await h.confirmations[0][1]();
    expect(h.exportTranscript).not.toHaveBeenCalled(); expect(h.saveTranscript).not.toHaveBeenCalled();
});

it('does not download old account contents after a scope change during storage access', async () => {
    let finish;
    const h = transcriptHost(vi.fn(() => new Promise(resolve => { finish = resolve; })));
    h.app.requestTranscript(); const pending = h.confirmations[0][1]();
    const current = h.exportTranscript.mock.calls[0][0].current;
    expect(current()).toBe(true); h.switchAccount(); expect(current()).toBe(false);
    finish([{ content: 'old private text' }]); await pending;
    expect(h.saveTranscript).not.toHaveBeenCalled(); expect(h.showToast).not.toHaveBeenCalled();
    expect(h.onExportPending).toHaveBeenLastCalledWith(false);
});

it('prevents duplicate exports while a read is pending', async () => {
    let finish;
    const h = transcriptHost(vi.fn(() => new Promise(resolve => { finish = resolve; })));
    h.app.requestTranscript(); const pending = h.confirmations[0][1]();
    h.app.requestTranscript();
    expect(h.confirmations).toHaveLength(1);
    finish([]); await pending;
    expect(h.saveTranscript).toHaveBeenCalledTimes(1);
});

it.each(['history-transcript-limit', 'storage denied'])('reports %s and permits a fresh confirmed retry', async message => {
    const h = transcriptHost(vi.fn().mockRejectedValueOnce(Error(message)).mockResolvedValueOnce([]));
    h.app.requestTranscript(); await h.confirmations[0][1]();
    expect(h.saveTranscript).not.toHaveBeenCalled();
    expect(h.showToast).toHaveBeenCalledWith(message === 'history-transcript-limit' ? 'dm.transcriptTooLarge' : 'common.exportFailed', 'error');
    h.app.requestTranscript(); await h.confirmations[1][1]();
    expect(h.saveTranscript).toHaveBeenCalledTimes(1);
});

it('reports a download setup failure and releases the button', async () => {
    const h = transcriptHost(); h.saveTranscript.mockImplementationOnce(() => { throw Error('download denied'); });
    h.app.requestTranscript(); await h.confirmations[0][1]();
    expect(h.showToast).toHaveBeenCalledWith('common.exportFailed', 'error');
    expect(h.onExportPending).toHaveBeenLastCalledWith(false);
});
