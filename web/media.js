// media.js — voice-message recording and screen sharing (the two getUserMedia /
// getDisplayMedia capture paths).
//
// A factory. Reassignable host state (socket, activeView) is read live via
// getters; showToast is injected. Screen sharing needs the live WebRTC peer
// connection owned by voice.js, so the voice instance's state is injected
// through getVoiceState() — a deferred getter, which lets main.js create media
// before voice (voice's deps in turn reference media.stopScreenShare and
// media.state.isSharing). All cluster state lives in `state`, so the host can
// read media.state.isSharing for the screenshare toggle.
import { t } from './i18n.js';
import { podUploadVoiceAudio } from './pod.js';

export function captureMediaTarget({ getSocket, getActiveView, getSessionId = () => '', canSend = () => true }) {
    const active = getActiveView(), socket = getSocket(), session = getSessionId();
    if (!active?.id || !socket || socket.readyState !== 1 || !canSend()) return null;
    const view = { ...active };
    return { view, socket, current: () => {
        const now = getActiveView();
        return socket === getSocket() && socket.readyState === 1 && session === getSessionId()
            && now?.id === view.id && now?.type === view.type && (now.peerWebid || '') === (view.peerWebid || '') && canSend();
    } };
}

export function createMedia({ getSocket, getActiveView, showToast, getVoiceState, getVoice = () => null,
    getSessionId = () => '', canRecord = () => true, sendRecording = () => null }) {
    let screenEpoch = 0, recordingEpoch = 0;
    const capture = () => captureMediaTarget({ getSocket, getActiveView, getSessionId, canSend: canRecord });
    const state = {
        mediaRecorder: null,
        recordingChunks: [],
        recordingTimerInterval: null,
        recordingSeconds: 0,
        recordingStartedAt: 0,
        durationMs: 0,
        recordingContext: null,
        pending: null,
        pressAt: 0,
        screenStream: null,
        isSharing: false,
    };

    // The mic button works two ways: hold it (release sends) or tap it (starts
    // recording; tap again to send). pressMic/releaseMic tell them apart by how
    // long the press lasted. getUserMedia is async, so a release can arrive
    // before the recorder exists; `pending` carries that intent across.
    const TAP_MS = 400;
    const MIN_MS = 500;

    function _setRecordingUi(on) {
        document.getElementById('voice-recording-bar')?.classList.toggle('active', on);
        document.getElementById('voice-record-btn')?.classList.toggle('recording', on);
    }

    function startVoiceRecording() {
        if (state.pending || (state.mediaRecorder && state.mediaRecorder.state !== 'inactive')) return;
        const target = capture();
        if (!target) return;
        const stamp = ++recordingEpoch;
        const pending = state.pending = { stop: null };
        _setRecordingUi(true); // Keep Cancel available during the permission prompt.
        let acquiredStream = null;
        let request;
        try { request = navigator.mediaDevices.getUserMedia({ audio: true }); }
        catch (error) { request = Promise.reject(error); }
        request.then(stream => {
            acquiredStream = stream;
            if (stamp !== recordingEpoch || state.pending !== pending) { stream.getTracks().forEach(tr => tr.stop()); return; }
            state.pending = null;
            if (pending.stop === false) { stream.getTracks().forEach(tr => tr.stop()); return; }
            if (!target.current()) { stream.getTracks().forEach(tr => tr.stop()); _setRecordingUi(false); showToast(t('media.conversationChanged'), 'error'); return; }
            state.recordingChunks = []; state.recordingSeconds = 0; state.durationMs = 0;
            const rec = state.mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
            const recording = state.recordingContext = { target, rec, chunks: state.recordingChunks, durationMs: 0 };
            rec.ondataavailable = e => { if (e.data.size > 0) recording.chunks.push(e.data); };
            rec.onstop = () => { stream.getTracks().forEach(tr => tr.stop()); sendVoiceMessage(recording); };
            rec.start();
            state.recordingStartedAt = Date.now();
            _setRecordingUi(true);
            state.recordingTimerInterval = setInterval(() => {
                if (state.mediaRecorder !== rec) return;
                if (!target.current()) {
                    stopVoiceRecording(false); showToast(t('media.conversationChanged'), 'error'); return;
                }
                state.recordingSeconds++;
                const timerEl = document.getElementById('recording-timer');
                if (timerEl) timerEl.textContent = Math.floor(state.recordingSeconds / 60) + ':' + String(state.recordingSeconds % 60).padStart(2, '0');
                if (state.recordingSeconds >= 60) stopVoiceRecording(true);
            }, 1000);
            if (pending.stop === true) stopVoiceRecording(true);
        }).catch(() => {
            acquiredStream?.getTracks().forEach(track => track.stop());
            if (stamp !== recordingEpoch) return;
            state.pending = null; _setRecordingUi(false);
            if (!target.current()) return;
            showToast(t(acquiredStream ? 'voiceMsg.recordFailed' : 'media.micDenied'), 'error');
        });
    }

    function stopVoiceRecording(send = true) {
        if (!send) recordingEpoch++;
        if (state.pending) {
            state.pending.stop = send;
            if (!send) { state.pending = null; state.pressAt = 0; _setRecordingUi(false); }
            return;
        }
        clearInterval(state.recordingTimerInterval);
        _setRecordingUi(false);
        const timerEl = document.getElementById('recording-timer');
        if (timerEl) timerEl.textContent = '0:00';
        if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
            state.durationMs = Math.min(60_000, Date.now() - (state.recordingStartedAt || Date.now()));
            if (state.recordingContext?.rec === state.mediaRecorder) state.recordingContext.durationMs = state.durationMs;
            const tooShort = send && state.durationMs < MIN_MS;
            if (tooShort) showToast(t('voiceMsg.tooShort'));
            state.mediaRecorder._sendOnStop = send && !tooShort;
            state.mediaRecorder.stop();
        }
    }

    function _recording() {
        return !!(state.pending || (state.mediaRecorder && state.mediaRecorder.state !== 'inactive'));
    }

    function pressMic() {
        if (_recording()) { state.pressAt = 0; stopVoiceRecording(true); return; }
        state.pressAt = Date.now();
        startVoiceRecording();
    }

    function releaseMic() {
        if (!state.pressAt) return;
        const held = Date.now() - state.pressAt;
        state.pressAt = 0;
        if (held >= TAP_MS) stopVoiceRecording(true);
    }

    function sendVoiceMessage(recording = state.recordingContext || {
        target: capture(), rec: state.mediaRecorder, chunks: state.recordingChunks, durationMs: state.durationMs,
    }) {
        const { target, rec, chunks, durationMs } = recording;
        if (!rec?._sendOnStop || !target) return;
        if (!target.current()) { showToast(t('media.conversationChanged'), 'error'); return; }
        const blob = new Blob(chunks, { type: 'audio/webm' });
        const routed = sendRecording(blob, durationMs, target);
        if (routed) { Promise.resolve(routed).catch(() => { if (target.current()) showToast(t('roomMedia.failed'), 'error'); }); return; }
        const voiceMsgId = crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36));
        const reader2 = new FileReader();
        reader2.onloadend = () => {
            if (!target.current()) { showToast(t('media.conversationChanged'), 'error'); return; }
            if (reader2.error || typeof reader2.result !== 'string') { showToast(t('voiceMsg.readFailed'), 'error'); return; }
            target.socket.send(JSON.stringify({
                cmd: 'send_voice_message', thread_id: target.view.id,
                audio_b64: reader2.result.split(',')[1], duration_ms: durationMs,
                message_id: voiceMsgId,
            }));
            if (target.view.type === 'local_room') {
                podUploadVoiceAudio(target.view.id, voiceMsgId, blob).catch(() => {});
            }
        };
        reader2.readAsDataURL(blob);
    }

    // Every pre-negotiated video sender in the current call: the 1:1 sender plus each
    // group peer's, so screen share fans out to everyone with no renegotiation.
    function _videoSenders(voiceState) {
        const out = [];
        if (voiceState._videoSender) out.push(voiceState._videoSender);
        for (const s of Object.values(voiceState._peerVideoSenders || {})) if (s) out.push(s);
        // Fallback for a 1:1 call whose sender ref is not exposed: find it on the pc.
        if (!out.length && voiceState.pc) {
            const s = voiceState.pc.getSenders().find(x => x.track?.kind === 'video');
            if (s) out.push(s);
        }
        return out;
    }

    // -- Round 67: Screen sharing --
    async function startScreenShare() {
        const voiceState = getVoiceState();
        const senders = _videoSenders(voiceState);
        if (state.screenStream || state.isSharing || !senders.length) return;
        const stamp = ++screenEpoch, session = getSessionId(), captureSocket = getSocket(), pc = voiceState.pc, channel = voiceState._inVoiceChannel;
        const call = voiceState.currentCallSessionId || voiceState.currentCall?.session_id || '';
        const callCurrent = () => {
            const live = getVoiceState();
            return stamp === screenEpoch && session === getSessionId() && captureSocket === getSocket()
                && pc === live.pc && channel === live._inVoiceChannel
                && call === (live.currentCallSessionId || live.currentCall?.session_id || '');
        };
        const current = () => callCurrent() && senders.every(sender => _videoSenders(getVoiceState()).includes(sender));
        let stream;
        try { stream = await navigator.mediaDevices.getDisplayMedia({ video: { cursor: 'always' }, audio: false }); }
        catch { if (current()) showToast(t('media.screenShareCancelled')); return; }
        if (!current()) { stream.getTracks().forEach(track => track.stop()); return; }
        state.screenStream = stream;
        const screenTrack = stream.getVideoTracks()[0];
        const admitted = [];
        try {
            if (!screenTrack) throw new Error('missing_screen_track');
            for (const sender of senders) {
                if (!current()) break;
                const previous = sender.track || (voiceState.videoEnabled ? voiceState._cameraTrack : null) || null;
                await sender.replaceTrack(screenTrack);
                admitted.push({ sender, previous });
                // A member can join while a sender replacement is pending.
                // Include their newly negotiated sender before committing the
                // sharing flag; later joiners see that flag in voice.js.
                for (const joined of _videoSenders(getVoiceState())) if (!senders.includes(joined)) senders.push(joined);
            }
        } catch {
            // Roll back only while this capture still owns the call's senders.
            if (current()) {
                for (const { sender, previous } of admitted) {
                    try { await sender.replaceTrack(previous); } catch (_) { /* best effort */ }
                    if (!current()) break;
                }
                if (current()) showToast(t('roomMedia.failed'), 'error');
            }
            stream.getTracks().forEach(track => track.stop());
            if (state.screenStream === stream) { state.screenStream = null; state.isSharing = false; }
            return;
        }
        if (!current()) { stream.getTracks().forEach(track => track.stop()); if (state.screenStream === stream) { state.screenStream = null; state.isSharing = false; } return; }
        state.isSharing = true;
        try { getVoice()?.recapSenders?.(); } catch (_) {}   // apply the screen-share profile
        screenTrack.onended = () => { if (callCurrent() && state.screenStream === stream) stopScreenShare(); };
        // Reflect the sharing state on both the 1:1 and the channel screenshare
        // buttons (aria-pressed + class), so "am I sharing?" is visible and exposed
        // to assistive tech in group calls too (was 1:1-class-only).
        for (const _id of ['screenshare-btn', 'voice-channel-screenshare-btn']) {
            const b = document.getElementById(_id);
            if (b) { b.classList.add('vw-sharing'); b.setAttribute('aria-pressed', 'true'); }
        }
        const socket = getSocket();
        if (socket && voiceState.currentCall) socket.send(JSON.stringify({ cmd: 'screenshare_started', session_id: voiceState.currentCall.session_id || '' }));
    }

    function stopScreenShare() {
        screenEpoch++;
        state.isSharing = false;
        state.screenStream?.getTracks().forEach(tr => tr.stop());
        state.screenStream = null;
        const voiceState = getVoiceState();
        // Restore every video sender to the camera track (if the camera is on) or to
        // nothing. No renegotiation, since the m-lines already exist.
        const restore = voiceState.videoEnabled ? (voiceState._cameraTrack || null) : null;
        for (const s of _videoSenders(voiceState)) { try { Promise.resolve(s.replaceTrack(restore)).catch(() => {}); } catch (_) {} }
        try { getVoice()?.recapSenders?.(); } catch (_) {}   // back to the camera profile
        for (const _id of ['screenshare-btn', 'voice-channel-screenshare-btn']) {
            const b = document.getElementById(_id);
            if (b) { b.classList.remove('vw-sharing'); b.setAttribute('aria-pressed', 'false'); }
        }
        const socket = getSocket();
        if (socket && voiceState.currentCall) socket.send(JSON.stringify({ cmd: 'screenshare_stopped', session_id: voiceState.currentCall.session_id || '' }));
    }

    return { startVoiceRecording, stopVoiceRecording, pressMic, releaseMic, sendVoiceMessage, startScreenShare, stopScreenShare, state };
}
