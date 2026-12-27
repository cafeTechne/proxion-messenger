import { it, expect, vi } from 'vitest';
import { createCallPreview } from './call-preview.js';

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const capture = () => {
    const tracks = ['audio', 'video'].map(kind => ({ kind, stop: vi.fn() }));
    return { getTracks: () => tracks };
};
function harness() {
    let scope = 'alice', revision = 0;
    const elements = {};
    const element = id => elements[id] ||= { style: { display: 'none' }, disabled: false, options: [], attrs: {}, focus: vi.fn(), listeners: {},
        setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
        addEventListener(type, handler) { this.listeners[type] = handler; },
        click() { if (!this.disabled) this.listeners.click?.({ currentTarget: this }); },
        emit(type, event = {}) { this.listeners[type]?.({ target: this, ...event }); },
        set innerHTML(value) { this.options = []; }, get innerHTML() { return ''; },
        appendChild(option) { this.options.push(option); }, play: async () => {} };
    const doc = { getElementById: element, createElement: () => ({}), activeElement: { focus: vi.fn() } };
    const media = { getUserMedia: vi.fn(async () => capture()), enumerateDevices: vi.fn(async () => []) };
    const toast = vi.fn(), preferences = new Map(), storage = { getItem: key => preferences.get(key), setItem: vi.fn((key, value) => preferences.set(key, value)) };
    const host = { listeners: {}, addEventListener(type, handler) { this.listeners[type] = handler; },
        requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() };
    const controller = createCallPreview({ document: doc, window: host, mediaDevices: media, storage: () => storage,
        getContext: () => JSON.stringify([scope, revision]), showToast: toast });
    return { ...controller, media, toast, element, host, doc, storage, preferences,
        changeAccount() { scope = 'bob'; }, changeView() { revision++; } };
}
function stopped(stream) { for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledOnce(); }

it('keeps Join disabled until current capture is ready, and disables it on close', async () => {
    const h = harness(), pending = deferred(); h.media.getUserMedia.mockReturnValueOnce(pending.promise);
    const opening = h.open(vi.fn()); expect(h.element('preview-join').disabled).toBe(true);
    pending.resolve(capture()); await opening;
    expect(h.element('preview-join').disabled).toBe(false); h.close(); expect(h.element('preview-join').disabled).toBe(true);
});
it('does not populate a reopened preview from an earlier enumerateDevices result', async () => {
    const h = harness(), old = deferred(); h.media.enumerateDevices.mockReturnValueOnce(old.promise);
    const first = h.open(vi.fn()); await vi.waitFor(() => expect(h.media.enumerateDevices).toHaveBeenCalledOnce());
    h.close(); h.media.enumerateDevices.mockResolvedValueOnce([{ kind: 'videoinput', deviceId: 'new', label: 'New camera' }]); await h.open(vi.fn());
    old.resolve([{ kind: 'videoinput', deviceId: 'old', label: 'Former camera' }]); await first;
    expect(h.element('preview-camera').options[0].value).toBe('new');
});
it('does not place an unreviewed call when preview capture fails', async () => {
    const h = harness(), join = vi.fn(); h.media.getUserMedia.mockRejectedValueOnce(Error('camera unavailable'));
    await h.open(join); expect(join).not.toHaveBeenCalled(); expect(h.element('call-preview').style.display).toBe('flex');
    expect(h.element('preview-join').disabled).toBe(true); expect(h.toast).toHaveBeenCalled();
});
it.each(['changeAccount', 'changeView'])('does not join from a ready preview after %s', async change => {
    const h = harness(), join = vi.fn(), acquired = capture(); h.media.getUserMedia.mockResolvedValueOnce(acquired);
    await h.open(join); h[change](); h.element('preview-join').click();
    expect(join).not.toHaveBeenCalled(); stopped(acquired);
    expect(h.element('call-preview').style.display).toBe('none');
});
it.each(['changeAccount', 'changeView'])('closes a stale pending preview and stops late capture after %s', async change => {
    const h = harness(), pending = deferred(), acquired = capture(), join = vi.fn();
    h.media.getUserMedia.mockReturnValueOnce(pending.promise);
    const opening = h.open(join); h[change](); pending.resolve(acquired); await opening;
    stopped(acquired); expect(join).not.toHaveBeenCalled();
    expect(h.element('call-preview').style.display).toBe('none');
    expect(h.element('preview-join').disabled).toBe(true);
});
it.each(['changeAccount', 'changeView'])('does not show a late capture error in a new context after %s', async change => {
    const h = harness(), pending = deferred(); h.media.getUserMedia.mockReturnValueOnce(pending.promise);
    const opening = h.open(vi.fn()); h[change](); pending.reject(Error('old camera failure')); await opening;
    expect(h.toast).not.toHaveBeenCalled(); expect(h.element('call-preview').style.display).toBe('none');
});
it('stops late cancelled capture without affecting a reopened preview', async () => {
    const h = harness(), pending = deferred(), old = capture(), replacement = capture();
    h.media.getUserMedia.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(replacement);
    const first = h.open(vi.fn()); h.close(); await h.open(vi.fn());
    pending.resolve(old); await first;
    stopped(old); for (const track of replacement.getTracks()) expect(track.stop).not.toHaveBeenCalled();
    expect(h.element('preview-video').srcObject).toBe(replacement);
    expect(h.element('preview-join').disabled).toBe(false);
});
it('allows only the latest device refresh to attach capture', async () => {
    const h = harness(), pending = deferred(), original = capture(), old = capture(), replacement = capture();
    h.media.getUserMedia.mockResolvedValueOnce(original).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(replacement);
    await h.open(vi.fn()); const refreshing = h.refresh(); await h.refresh(); pending.resolve(old); await refreshing;
    stopped(original); stopped(old); expect(h.element('preview-video').srcObject).toBe(replacement);
    for (const track of replacement.getTracks()) expect(track.stop).not.toHaveBeenCalled();
});
it('admits a ready Join exactly once and releases preview media before calling', async () => {
    const h = harness(), acquired = capture(); h.media.getUserMedia.mockResolvedValueOnce(acquired);
    const join = vi.fn(() => { stopped(acquired); expect(h.element('preview-video').srcObject).toBe(null); });
    await h.open(join); h.element('preview-join').click(); h.element('preview-join').click(); h.join();
    expect(join).toHaveBeenCalledOnce(); expect(h.element('call-preview').style.display).toBe('none');
});
it('does not admit Join during a device refresh', async () => {
    const h = harness(), pending = deferred(), join = vi.fn(); await h.open(join);
    h.media.getUserMedia.mockReturnValueOnce(pending.promise); const refreshing = h.refresh();
    expect(h.join()).toBe(false); h.element('preview-join').click(); expect(join).not.toHaveBeenCalled();
    pending.resolve(capture()); await refreshing; expect(h.join()).toBe(true); expect(join).toHaveBeenCalledOnce();
});
it.each(['cancel', 'Escape', 'pagehide'])('%s closes preview and releases its attached capture', async action => {
    const h = harness(), acquired = capture(), join = vi.fn(); h.media.getUserMedia.mockResolvedValueOnce(acquired);
    await h.open(join);
    if (action === 'cancel') h.element('preview-cancel').click();
    else if (action === 'Escape') h.element('call-preview').emit('keydown', { key: 'Escape' });
    else h.host.listeners.pagehide();
    stopped(acquired); expect(join).not.toHaveBeenCalled(); expect(h.element('preview-video').srcObject).toBe(null);
    expect(h.element('preview-mic-level').style.width).toBe('0%'); expect(h.element('preview-join').disabled).toBe(true);
});
it('saves a current device selection and recaptures with that preference', async () => {
    const h = harness(), original = capture(); h.media.getUserMedia.mockResolvedValueOnce(original);
    await h.open(vi.fn()); h.element('preview-camera').value = 'camera-b'; h.element('preview-camera').emit('change');
    await vi.waitFor(() => expect(h.media.getUserMedia).toHaveBeenCalledTimes(2));
    stopped(original); expect(h.storage.setItem).toHaveBeenCalledWith('proxion_cam_id', 'camera-b');
    expect(h.media.getUserMedia.mock.calls[1][0].video).toEqual({ deviceId: { exact: 'camera-b' } });
});
it('does not write device preferences after the preview context changes', async () => {
    const h = harness(); await h.open(vi.fn()); h.changeAccount();
    h.element('preview-mic').value = 'old-mic'; h.element('preview-mic').emit('change');
    expect(h.storage.setItem).not.toHaveBeenCalled(); expect(h.media.getUserMedia).toHaveBeenCalledOnce();
});
it('keeps capture usable if preference storage or enumeration is unavailable', async () => {
    const h = harness(), join = vi.fn(); h.storage.getItem = () => { throw Error('storage refused'); };
    h.media.enumerateDevices.mockRejectedValueOnce(Error('enumeration refused'));
    await h.open(join); expect(h.element('preview-join').disabled).toBe(false); expect(h.join()).toBe(true);
    expect(join).toHaveBeenCalledOnce();
});
it('cancels the meter frame and handles an already-closing AudioContext', async () => {
    const h = harness(), close = vi.fn(() => Promise.reject(Error('already closed')));
    h.host.AudioContext = class {
        close = close;
        createMediaStreamSource() { return { connect() {} }; }
        createAnalyser() { return { fftSize: 256, getByteTimeDomainData(data) { data.fill(128); } }; }
    };
    await h.open(vi.fn()); expect(h.host.requestAnimationFrame).toHaveBeenCalledOnce(); h.close(); await Promise.resolve();
    expect(h.host.cancelAnimationFrame).toHaveBeenCalledWith(1); expect(close).toHaveBeenCalledOnce();
});
it.each([['proxion_cam_id', 'video', 'videoinput'], ['proxion_mic_id', 'audio', 'audioinput']])('recovers the missing saved %s before enabling Join', async (key, kind, deviceKind) => {
    const h = harness(), acquired = capture(); h.preferences.set(key, 'unplugged');
    h.media.getUserMedia.mockImplementation(async constraints => {
        if (constraints[kind]?.deviceId?.exact === 'unplugged') throw new DOMException('Device no longer exists', 'OverconstrainedError');
        return acquired;
    });
    h.media.enumerateDevices.mockResolvedValue([{ kind: deviceKind, deviceId: 'replacement', label: 'Available replacement' }]);
    await h.open(vi.fn());
    expect(h.element('preview-join').disabled).toBe(false);
    expect(h.element('preview-video').srcObject).toBe(acquired);
    expect(h.preferences.get(key)).toBe('replacement');
    expect(h.media.getUserMedia).toHaveBeenCalledTimes(2);
});
it('explains a blocked or unsupported microphone in the preview instead of the generic error', async () => {
    const h = harness(); h.media.getUserMedia.mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
    await h.open(vi.fn()); expect(h.toast).toHaveBeenLastCalledWith(expect.stringContaining('voice.micBlocked'), 'error');
    h.close();
    const bare = createCallPreview({ document: h.doc, window: h.host, mediaDevices: undefined, storage: () => h.storage,
        getContext: () => 'x', showToast: h.toast });
    await bare.open(vi.fn()); expect(h.toast).toHaveBeenLastCalledWith(expect.stringContaining('voice.mediaUnsupported'), 'error');
});

it('throttles aria-valuenow updates on the mic meter and resets it to 0 on close', async () => {
    const h = harness();
    let nowMs = 1000, sample = 160, nextTick = null;
    h.host.performance = { now: () => nowMs };
    h.host.requestAnimationFrame = vi.fn(cb => { nextTick = cb; return 1; });
    h.host.AudioContext = class {
        close() {}
        createMediaStreamSource() { return { connect() {} }; }
        createAnalyser() { return { fftSize: 256, getByteTimeDomainData(data) { data.fill(sample); } }; }
    };
    const bar = h.element('preview-mic-level');
    const setAttr = vi.spyOn(bar, 'setAttribute');
    await h.open(vi.fn());
    // First frame writes aria-valuenow immediately (80% for sample 160: rms 0.25 * 320 = 80).
    expect(bar.style.width).toBe('80%');
    expect(bar.getAttribute('aria-valuenow')).toBe('80');
    const callsAfterFirst = setAttr.mock.calls.length;

    // Within 250ms: visual width updates, aria-valuenow stays throttled.
    nowMs = 1100; sample = 144; nextTick();
    expect(bar.style.width).toBe('40%');
    expect(bar.getAttribute('aria-valuenow')).toBe('80');
    expect(setAttr.mock.calls.length).toBe(callsAfterFirst);

    // At 250ms: aria-valuenow catches up to the new level.
    nowMs = 1250; sample = 144; nextTick();
    expect(bar.getAttribute('aria-valuenow')).toBe('40');
    expect(setAttr.mock.calls.length).toBe(callsAfterFirst + 1);

    // Closing resets both visual width and aria-valuenow.
    h.close();
    expect(bar.style.width).toBe('0%');
    expect(bar.getAttribute('aria-valuenow')).toBe('0');
});

it('shows inline error, focuses a usable control, and offers audio-only fallback on camera failure', async () => {
    const h = harness(), join = vi.fn(), fallback = vi.fn();
    h.media.getUserMedia.mockRejectedValueOnce(new DOMException('busy', 'NotReadableError'));
    h.media.enumerateDevices.mockResolvedValueOnce([{ kind: 'videoinput', deviceId: 'c1', label: 'Cam 1' }]);

    await h.open(join, { onVoiceFallback: fallback });
    expect(h.element('preview-error').textContent).toBe('voice.previewError');
    expect(h.element('preview-join').disabled).toBe(true);
    expect(h.element('preview-voice-only').hidden).toBe(false);
    expect(h.element('preview-voice-only').focus).toHaveBeenCalledOnce();

    // Clicking the audio-only fallback closes the preview, clears the error, and calls fallback once.
    h.element('preview-voice-only').click();
    h.element('preview-voice-only').click();
    expect(fallback).toHaveBeenCalledOnce();
    expect(join).not.toHaveBeenCalled();
    expect(h.element('call-preview').style.display).toBe('none');
    expect(h.element('preview-error').textContent).toBe('');
    expect(h.element('preview-voice-only').hidden).toBe(true);
});

it('focuses #preview-camera when multiple cameras exist on failure, or #preview-cancel when no fallback is provided', async () => {
    const h = harness();
    h.media.getUserMedia.mockRejectedValueOnce(new DOMException('busy', 'NotReadableError'));
    h.media.enumerateDevices.mockResolvedValueOnce([
        { kind: 'videoinput', deviceId: 'c1', label: 'Cam 1' },
        { kind: 'videoinput', deviceId: 'c2', label: 'Cam 2' },
    ]);
    await h.open(vi.fn(), { onVoiceFallback: vi.fn() });
    expect(h.element('preview-camera').focus).toHaveBeenCalledOnce();
    h.close();

    // Without a fallback callback (or on NotSupportedError), fallback stays hidden and Cancel gets focus.
    const h2 = harness();
    h2.media.getUserMedia.mockRejectedValueOnce(new DOMException('no', 'NotSupportedError'));
    await h2.open(vi.fn(), { onVoiceFallback: vi.fn() });
    expect(h2.element('preview-error').textContent).toContain('voice.mediaUnsupported');
    expect(h2.element('preview-voice-only').hidden).toBe(true);
    expect(h2.element('preview-cancel').focus).toHaveBeenCalledOnce();
});
