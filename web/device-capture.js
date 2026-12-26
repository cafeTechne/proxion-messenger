import { mapDevices, mediaConstraints, preferredDeviceId } from './devices.js';
import { appStorage } from './sealed-local.js';

// A saved ID may outlive its hardware or browser permission. Retry only when
// discovery proves that ID disappeared and an available replacement exists.
export async function capturePreferredMedia({ audio = true, video = false, current = () => true,
    mediaDevices = globalThis.navigator?.mediaDevices, storage = () => appStorage } = {}) {
    // Insecure contexts and old WKWebViews expose no mediaDevices at all.
    if (typeof mediaDevices?.getUserMedia !== 'function') throw new DOMException('Media capture is unavailable', 'NotSupportedError');
    const read = key => { try { return storage().getItem(key) || ''; } catch { return ''; } };
    const saved = { cameraId: video ? read('proxion_cam_id') : '', micId: audio ? read('proxion_mic_id') : '' };
    const constraints = ids => ({ ...mediaConstraints({ ...ids, video }), ...(!audio ? { audio: false } : {}) });
    const requireCurrent = () => { if (!current()) throw new DOMException('Capture context changed', 'AbortError'); };
    async function acquire(ids) {
        requireCurrent();
        const stream = await mediaDevices.getUserMedia(constraints(ids));
        if (!current()) { stream.getTracks().forEach(track => track.stop()); requireCurrent(); }
        return stream;
    }
    try { return await acquire(saved); }
    catch (error) {
        if (!current() || !['NotFoundError', 'OverconstrainedError'].includes(error?.name)
            || !saved.cameraId && !saved.micId) throw error;
        let infos;
        try { infos = await mediaDevices.enumerateDevices(); } catch { throw error; }
        requireCurrent();
        const { cameras, mics } = mapDevices(infos);
        // Empty IDs before permission are not evidence of a missing device.
        const replacement = (list, savedId) => savedId && list.some(device => device.id)
            ? preferredDeviceId(list.filter(device => device.id), savedId) : savedId;
        const resolved = { cameraId: video ? replacement(cameras, saved.cameraId) : '',
            micId: audio ? replacement(mics, saved.micId) : '' };
        if (resolved.cameraId === saved.cameraId && resolved.micId === saved.micId) throw error;
        const stream = await acquire(resolved);
        for (const [id, key] of [['cameraId', 'proxion_cam_id'], ['micId', 'proxion_mic_id']]) {
            if (resolved[id] === saved[id] || read(key) !== saved[id]) continue;
            try { storage().setItem(key, resolved[id]); } catch { /* Capture remains usable without storage. */ }
        }
        return stream;
    }
}
