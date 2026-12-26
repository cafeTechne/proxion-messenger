import { expect, it, vi } from 'vitest';
import { capturePreferredMedia } from './device-capture.js';

const missing = name => new DOMException('Device capture failed', name);
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
function fixture() {
    let alive = true;
    const values = new Map(), storage = { getItem: key => values.get(key), setItem: vi.fn((key, value) => values.set(key, value)) };
    const tracks = [{ stop: vi.fn() }], stream = { getTracks: () => tracks };
    const media = { getUserMedia: vi.fn(async () => stream), enumerateDevices: vi.fn(async () => [
        { kind: 'videoinput', deviceId: 'camera' }, { kind: 'audioinput', deviceId: 'mic' },
    ]) };
    return { values, storage, media, tracks, stream, loseContext() { alive = false; },
        capture: (options = {}) => capturePreferredMedia({ mediaDevices: media, storage: () => storage, current: () => alive, ...options }) };
}
it('uses available preferences directly without enumeration or preference writes', async () => {
    const h = fixture(); h.values.set('proxion_cam_id', 'camera'); h.values.set('proxion_mic_id', 'mic');
    expect(await h.capture({ video: true })).toBe(h.stream);
    expect(h.media.getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: 'mic' } }), video: { deviceId: { exact: 'camera' } } }));
    expect(h.media.enumerateDevices).not.toHaveBeenCalled(); expect(h.storage.setItem).not.toHaveBeenCalled();
});
it.each(['NotFoundError', 'OverconstrainedError'])('recovers absent saved devices after %s with one bounded retry', async name => {
    const h = fixture(); h.values.set('proxion_cam_id', 'old-camera'); h.values.set('proxion_mic_id', 'old-mic');
    h.media.getUserMedia.mockRejectedValueOnce(missing(name));
    expect(await h.capture({ video: true })).toBe(h.stream);
    expect(h.media.getUserMedia).toHaveBeenCalledTimes(2);
    expect(h.media.getUserMedia.mock.calls[1][0]).toMatchObject({ audio: { deviceId: { exact: 'mic' } }, video: { deviceId: { exact: 'camera' } } });
    expect(h.values.get('proxion_cam_id')).toBe('camera'); expect(h.values.get('proxion_mic_id')).toBe('mic');
});
it('recovers an audio-only microphone without requesting camera access', async () => {
    const h = fixture(); h.values.set('proxion_mic_id', 'old'); h.media.getUserMedia.mockRejectedValueOnce(missing('NotFoundError'));
    await h.capture(); expect(h.media.getUserMedia.mock.calls[1][0].video).toBe(false);
    expect(h.values.get('proxion_mic_id')).toBe('mic'); expect(h.values.has('proxion_cam_id')).toBe(false);
});
it('recovers a camera-only capture without requesting microphone access', async () => {
    const h = fixture(); h.values.set('proxion_cam_id', 'old'); h.media.getUserMedia.mockRejectedValueOnce(missing('NotFoundError'));
    await h.capture({ audio: false, video: true }); expect(h.media.getUserMedia.mock.calls[1][0].audio).toBe(false);
    expect(h.values.get('proxion_cam_id')).toBe('camera'); expect(h.values.has('proxion_mic_id')).toBe(false);
});
it.each(['NotAllowedError', 'NotReadableError', 'AbortError', 'SecurityError'])('does not retry %s or change preferences', async name => {
    const h = fixture(), error = missing(name); h.values.set('proxion_mic_id', 'old'); h.media.getUserMedia.mockRejectedValueOnce(error);
    await expect(h.capture()).rejects.toBe(error); expect(h.media.getUserMedia).toHaveBeenCalledOnce();
    expect(h.media.enumerateDevices).not.toHaveBeenCalled(); expect(h.storage.setItem).not.toHaveBeenCalled();
});
it('does not retry missing hardware when no explicit preference was saved', async () => {
    const h = fixture(), error = missing('NotFoundError'); h.media.getUserMedia.mockRejectedValueOnce(error);
    await expect(h.capture()).rejects.toBe(error); expect(h.media.enumerateDevices).not.toHaveBeenCalled();
});
it.each([{ devices: [] }, { devices: [{ kind: 'audioinput', deviceId: '' }] }, { devices: [{ kind: 'audioinput', deviceId: 'old' }] }])('requires evidence of an available replacement: $devices', async ({ devices }) => {
    const h = fixture(), error = missing('OverconstrainedError'); h.values.set('proxion_mic_id', 'old');
    h.media.getUserMedia.mockRejectedValueOnce(error); h.media.enumerateDevices.mockResolvedValueOnce(devices);
    await expect(h.capture()).rejects.toBe(error); expect(h.media.getUserMedia).toHaveBeenCalledOnce();
    expect(h.storage.setItem).not.toHaveBeenCalled();
});
it('preserves the original capture error when device discovery fails', async () => {
    const h = fixture(), error = missing('NotFoundError'); h.values.set('proxion_mic_id', 'old');
    h.media.getUserMedia.mockRejectedValueOnce(error); h.media.enumerateDevices.mockRejectedValueOnce(Error('discovery failed'));
    await expect(h.capture()).rejects.toBe(error); expect(h.media.getUserMedia).toHaveBeenCalledOnce();
});
it('stops after one failed retry without persisting a replacement', async () => {
    const h = fixture(), second = missing('NotFoundError'); h.values.set('proxion_mic_id', 'old');
    h.media.getUserMedia.mockRejectedValueOnce(missing('OverconstrainedError')).mockRejectedValueOnce(second);
    await expect(h.capture()).rejects.toBe(second); expect(h.media.getUserMedia).toHaveBeenCalledTimes(2);
    expect(h.values.get('proxion_mic_id')).toBe('old'); expect(h.storage.setItem).not.toHaveBeenCalled();
});
it('never starts capture after context cancellation', async () => {
    const h = fixture(); h.loseContext(); await expect(h.capture()).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.media.getUserMedia).not.toHaveBeenCalled();
});
it('does not start recovery capture after context changes during discovery', async () => {
    const h = fixture(), pending = deferred(); h.values.set('proxion_mic_id', 'old');
    h.media.getUserMedia.mockRejectedValueOnce(missing('NotFoundError')); h.media.enumerateDevices.mockReturnValueOnce(pending.promise);
    const capturing = h.capture(); await vi.waitFor(() => expect(h.media.enumerateDevices).toHaveBeenCalled());
    h.loseContext(); pending.resolve([{ kind: 'audioinput', deviceId: 'mic' }]);
    await expect(capturing).rejects.toMatchObject({ name: 'AbortError' }); expect(h.media.getUserMedia).toHaveBeenCalledOnce();
    expect(h.storage.setItem).not.toHaveBeenCalled();
});
it.each([false, true])('stops capture completing after cancellation (recovery=%s)', async recovery => {
    const h = fixture(), pending = deferred();
    if (recovery) { h.values.set('proxion_mic_id', 'old'); h.media.getUserMedia.mockRejectedValueOnce(missing('NotFoundError')); }
    h.media.getUserMedia.mockReturnValueOnce(pending.promise);
    const capturing = h.capture(); await vi.waitFor(() => expect(h.media.getUserMedia).toHaveBeenCalledTimes(recovery ? 2 : 1));
    h.loseContext(); pending.resolve(h.stream); await expect(capturing).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.tracks[0].stop).toHaveBeenCalledOnce(); expect(h.storage.setItem).not.toHaveBeenCalled();
});
it('does not overwrite a newer preference while recovery capture is pending', async () => {
    const h = fixture(), pending = deferred(); h.values.set('proxion_mic_id', 'old');
    h.media.getUserMedia.mockRejectedValueOnce(missing('NotFoundError')).mockReturnValueOnce(pending.promise);
    const capturing = h.capture(); await vi.waitFor(() => expect(h.media.getUserMedia).toHaveBeenCalledTimes(2));
    h.values.set('proxion_mic_id', 'user-choice'); pending.resolve(h.stream);
    expect(await capturing).toBe(h.stream); expect(h.values.get('proxion_mic_id')).toBe('user-choice');
    expect(h.storage.setItem).not.toHaveBeenCalled();
});
it('keeps successful fallback capture when repaired preferences cannot be saved', async () => {
    const h = fixture(); h.values.set('proxion_mic_id', 'old'); h.media.getUserMedia.mockRejectedValueOnce(missing('NotFoundError'));
    h.storage.setItem.mockImplementation(() => { throw Error('storage refused'); });
    expect(await h.capture()).toBe(h.stream); expect(h.tracks[0].stop).not.toHaveBeenCalled();
});
it.each([undefined, {}])('reports NotSupportedError when mediaDevices is %j', async mediaDevices => {
    await expect(capturePreferredMedia({ mediaDevices })).rejects.toMatchObject({ name: 'NotSupportedError' });
});
