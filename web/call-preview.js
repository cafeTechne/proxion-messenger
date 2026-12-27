import { t } from './i18n.js';
import { audioLevel, micFailureMessage } from './voice.js';
import { mapDevices, preferredDeviceId } from './devices.js';
import { capturePreferredMedia } from './device-capture.js';
import { appStorage } from './sealed-local.js';

// Capture belongs to one preview and the account/view that opened it. The host
// closes on navigation; admission also checks ownership before invoking Join.
export function createCallPreview({ getContext, showToast, document: doc = globalThis.document,
    window: host = globalThis.window, mediaDevices = globalThis.navigator?.mediaDevices,
    storage = () => appStorage }) {
    let preview = null, epoch = 0, stream = null, meter = null, frame = null;
    const element = id => doc.getElementById(id);
    const current = ticket => !!ticket && preview === ticket && ticket.context === getContext()
        && element('call-preview')?.style.display === 'flex';
    function preference(key) { try { return storage().getItem(key) || ''; } catch { return ''; } }
    function ready(value) {
        if (preview) preview.ready = value;
        const button = element('preview-join'); if (button) button.disabled = !value;
    }
    function setError(message) {
        const el = element('preview-error'); if (el) el.textContent = message || '';
    }
    function setVoiceFallback(visible) {
        const button = element('preview-voice-only'); if (button) button.hidden = !visible;
    }
    function stopStream() {
        if (frame !== null) { host.cancelAnimationFrame(frame); frame = null; }
        if (meter) { try { meter.close()?.catch(() => {}); } catch { /* Already closed. */ } meter = null; }
        if (stream) { stream.getTracks().forEach(track => track.stop()); stream = null; }
        const video = element('preview-video'); if (video) video.srcObject = null;
        const bar = element('preview-mic-level');
        if (bar) { bar.style.width = '0%'; bar.setAttribute?.('aria-valuenow', '0'); }
    }
    function startMeter(value) {
        try {
            const Context = host.AudioContext || host.webkitAudioContext;
            if (!Context) return;
            meter = new Context();
            const source = meter.createMediaStreamSource(value), analyser = meter.createAnalyser();
            analyser.fftSize = 256; source.connect(analyser);
            const data = new Uint8Array(analyser.fftSize), bar = element('preview-mic-level');
            let lastAriaAt = -Infinity, lastAriaPct = null;
            const now = () => (typeof host.performance?.now === 'function' ? host.performance.now() : Date.now());
            const tick = () => {
                analyser.getByteTimeDomainData(data);
                if (bar) {
                    const pct = Math.min(100, Math.round(audioLevel(data) * 320));
                    bar.style.width = pct + '%';
                    const tNow = now();
                    if (tNow - lastAriaAt >= 250 && pct !== lastAriaPct) {
                        bar.setAttribute?.('aria-valuenow', String(pct));
                        lastAriaAt = tNow;
                        lastAriaPct = pct;
                    }
                }
                frame = host.requestAnimationFrame(tick);
            };
            tick();
        } catch { /* Metering is optional; capture and Join remain available. */ }
    }
    async function populateDevices(isCurrent) {
        let infos;
        try { infos = await mediaDevices.enumerateDevices(); } catch { return; }
        if (!isCurrent()) return;
        const { cameras, mics } = mapDevices(infos);
        for (const [id, list, key] of [['preview-camera', cameras, 'proxion_cam_id'], ['preview-mic', mics, 'proxion_mic_id']]) {
            const select = element(id); if (!select) continue;
            select.innerHTML = '';
            for (const device of list) {
                const option = doc.createElement('option');
                option.value = device.id; option.textContent = device.label || device.id.slice(0, 8) || 'Device';
                select.appendChild(option);
            }
            select.value = preferredDeviceId(list, preference(key));
        }
    }
    function close() {
        const former = preview;
        ++epoch; ready(false); setError(''); setVoiceFallback(false); preview = null;
        stopStream();
        const dialog = element('call-preview'); if (dialog) dialog.style.display = 'none';
        try { former?.opener?.focus?.(); } catch { /* Opener may have been removed. */ }
    }
    async function refresh() {
        const ticket = preview, stamp = ++epoch;
        if (!current(ticket)) { close(); return false; }
        const isCurrent = () => stamp === epoch && current(ticket);
        const closeStale = () => { if (preview === ticket && stamp === epoch) close(); };
        ready(false); setError(''); setVoiceFallback(false); stopStream();
        try {
            const acquired = await capturePreferredMedia({ video: true, current: isCurrent, mediaDevices, storage });
            if (!isCurrent()) { acquired.getTracks().forEach(track => track.stop()); closeStale(); return false; }
            stream = acquired;
            const video = element('preview-video');
            if (video) { video.srcObject = stream; video.play?.()?.catch(() => {}); }
            startMeter(stream); ready(true);
            await populateDevices(isCurrent);
            if (!isCurrent()) { closeStale(); return false; }
            element('preview-join')?.focus();
            return true;
        } catch (error) {
            if (!isCurrent()) { closeStale(); return false; }
            ready(false);
            const message = ['NotAllowedError', 'NotSupportedError'].includes(error?.name)
                ? micFailureMessage(error) : t('voice.previewError');
            setError(message);
            showToast(message, 'error');
            const showFallback = !!ticket.onVoiceFallback && error?.name !== 'NotSupportedError';
            setVoiceFallback(showFallback);
            await populateDevices(isCurrent);
            if (!isCurrent()) { closeStale(); return false; }
            const cameraSelect = element('preview-camera');
            const focusTarget = (cameraSelect?.options?.length > 1 ? cameraSelect : null)
                || (showFallback ? element('preview-voice-only') : null)
                || element('preview-cancel');
            focusTarget?.focus?.();
            return false;
        }
    }
    async function open(onJoin, { onVoiceFallback } = {}) {
        close();
        const dialog = element('call-preview');
        if (!dialog) return false;
        preview = {
            context: getContext(), onJoin,
            onVoiceFallback: typeof onVoiceFallback === 'function' ? onVoiceFallback : null,
            opener: doc.activeElement, ready: false,
        };
        dialog.style.display = 'flex';
        return refresh();
    }
    function join() {
        const ticket = preview;
        if (!current(ticket)) { close(); return false; }
        if (!ticket.ready || element('preview-join')?.disabled) return false;
        close(); ticket.onJoin?.(); return true;
    }
    function joinVoiceOnly() {
        const ticket = preview;
        if (!current(ticket)) { close(); return false; }
        if (!ticket.onVoiceFallback || element('preview-voice-only')?.hidden) return false;
        close(); ticket.onVoiceFallback(); return true;
    }
    for (const [id, key] of [['preview-camera', 'proxion_cam_id'], ['preview-mic', 'proxion_mic_id']]) {
        element(id)?.addEventListener('change', event => {
            if (!current(preview)) { close(); return; }
            try { storage().setItem(key, event.target.value); } catch { /* Storage may be disabled. */ }
            void refresh();
        });
    }
    element('preview-cancel')?.addEventListener('click', close);
    element('preview-voice-only')?.addEventListener('click', joinVoiceOnly);
    element('preview-join')?.addEventListener('click', join);
    element('call-preview')?.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
    host.addEventListener('pagehide', close);
    return { open, close, refresh, join, joinVoiceOnly };
}
