// Voice + WebRTC subsystem (1:1 calls + group voice channels), extracted from
// main.js (R40). createVoice(deps) owns voice state in `state` and returns the
// handlers main.js wires into the WS dispatch and call/mute/leave buttons.
import { t } from './i18n.js';
import { icon } from './icons.js';
import { escHtml, gatewayUrl, didIdTag, dmFallbackName, nameWithIdTag, webidColor, avatarInitial } from './util.js';
import { extractFingerprint, signFingerprint, classifyPeerSdp } from './callsec.js';
import { senderCap, canEnableVideo } from './callquality.js';
import { capturePreferredMedia } from './device-capture.js';
import { classifyConnection, deriveStats } from './callstats.js';
import { buildIceServers, currentStun, relayStunUrls, setGatewayStun, probeIceCandidates, classifyConnectivity } from './connectivity.js';
import { appStorage } from './sealed-local.js';

export const CALL_TIMEOUT_MS = 30000;

// 128 random bits as hex: unguessable, since a same-gateway peer proves itself
// by quoting it.
export function newCallSessionId() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}
export const CallState = Object.freeze({
    IDLE: 'idle',
    CALLING: 'calling',
    RINGING: 'ringing',
    CONNECTED: 'connected',
    ENDING: 'ending',
});

// RMS of AnalyserNode time-domain samples (bytes 0-255 centered at 128), normalized
// to ~0-1. Used by the speaking detector to decide who's talking. Pure + testable.
export function audioLevel(data) {
    if (!data || !data.length) return 0;
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
    }
    return Math.sqrt(sum / data.length);
}

// Capture failures that need a plain explanation instead of a raw DOMException name.
export function micFailureMessage(err) {
    if (err?.name === 'NotSupportedError') return t('voice.mediaUnsupported');
    if (err?.name === 'NotAllowedError') return t('voice.micBlocked');
    return t('voice.micError', { error: (err && err.name ? err.name : err) });
}

export function createVoice(deps) {
    const { showToast, renderMessage, showOsNotification, sendCmd, playNotificationSound, normalizeRelayThreadId, stopScreenShare, getSocket, getActiveView, getSelfWebId, getTurnUrl, getTurnSecret, getLocalDmPeers, getCurrentRoomMembers, getIsSharing, getIdentityPrivKey, getClientDid, getExpectedPeerDid, getDeviceCert,
        getPeerBindsCalls, onPeerVerified, getUserRelay, getUseDefaultRelay, getContactName, getRoomName, getOwnWebIds, onCallStateChange, getSessionId = () => '',
        canJoinRoomChannel = () => true, joinRoomChannel, onRoomChannelReady, leaveRoomChannel, getScreenStream, useRoomChannel = () => !!joinRoomChannel, openCallSettings } = deps;
    let _cameraEpoch = 0, _lifecycleEpoch = 0, _startupEpoch = 0, _pendingMedia = null, _mediaOwner = null;
    const _peerStarts = new Map();
    let _joiningChannel = null;
    let _roomRoundSerial = 0;
    const state = {
            currentCall: null,
            localStream: null,
            pc: null,
            peerConnections: {},
            peerAudioElements: {},
            _channelSessionIds: {},
            _channelParticipants: {},
            _turnIceServer: null,
            currentCallSessionId: null,
            isMuted: false,
            _pendingCandidates: [],
            _pendingRemoteCandidates: [],
            _remoteDescSet: false,
            _callTimeoutId: null,
            _callState: CallState.IDLE,
            callStartTime: null,
            callTimerInterval: null,
            _inVoiceChannel: null,
            ringOscillator: null,
            videoEnabled: false,     // is our camera track live in this call
            _videoSender: null,      // the pre-negotiated video sender (camera/screen go here)
            _cameraTrack: null,      // our camera track when video is on
            _verifyState: 'unverified',  // 'verified' | 'unverified' | (mismatch → call refused)
            _peerVerifyState: {},    // group: per-peer 'verified' | 'unverified' | 'mismatch'
            _peerVideoSenders: {},   // group: per-peer video sender for camera/screen fan-out
            peerVideoElements: {},   // group: per-peer <video> tile
            _peerRemoteStreams: {},  // group: per-peer accumulated remote MediaStream
    };

    // Peers currently sending us live video (R83): bounds how many share at once.
    function _activeRemoteVideoCount() {
        let n = 0;
        // Every peer has a live video receiver track from the up-front transceiver;
        // it is muted until they actually send, so count only unmuted ones.
        for (const s of Object.values(state._peerRemoteStreams || {})) {
            if (s && s.getVideoTracks && s.getVideoTracks().some(tr => tr.readyState === 'live' && !tr.muted)) n++;
        }
        return n;
    }

    // The user's quality preference: 'auto' | 'high' | 'standard' | 'saver'.
    function getQualityProfile() {
        try { return appStorage.getItem('proxion_call_quality') || 'auto'; } catch { return 'auto'; }
    }
    function _participantCount() {
        return Object.keys(state._channelParticipants || {}).length + 1;
    }
    // Apply the adaptive cap to one sender for the current call context (R81 P2).
    async function _capSender(sender) {
        try {
            const cap = senderCap({
                profile: getQualityProfile(),
                isGroup: !!state._inVoiceChannel,
                participantCount: _participantCount(),
                kind: (getIsSharing && getIsSharing()) ? 'screen' : 'camera',
            });
            const p = sender.getParameters();
            p.encodings = p.encodings && p.encodings.length ? p.encodings : [{}];
            p.encodings[0].maxBitrate = cap.maxBitrate;
            p.encodings[0].maxFramerate = cap.maxFramerate;
            await sender.setParameters(p);
        } catch (_) { /* best-effort; some browsers reject mid-call */ }
    }
    // Re-apply the cap to every active video sender (on count change, camera/screen
    // toggle, or a quality-setting change). No renegotiation.
    async function recapSenders() {
        _syncChannelControls();
        for (const s of _allVideoSenders()) await _capSender(s);
    }
    // R81 S: poll getStats and surface a call-health level (good/fair/poor). One timer
    // covers the 1:1 pc and every group peer connection.
    function _startStatsMonitor() {
        if (state._statsTimer) return;
        state._statsPrev = {};
        state._statsTimer = setInterval(() => { _pollStats().catch(() => {}); }, 2500);
    }
    function _stopStatsMonitor() {
        if (state._statsTimer) { clearInterval(state._statsTimer); state._statsTimer = null; }
        state._statsPrev = {};
        const el = document.getElementById('vw-conn'); if (el) el.style.display = 'none';
    }
    async function _pollStats() {
        const collect = async (pc) => { const out = []; (await pc.getStats()).forEach(s => out.push(s)); return out; };
        if (state.pc && state.pc.getStats) {
            const d = deriveStats(await collect(state.pc), state._statsPrev['_1to1']);
            state._statsPrev['_1to1'] = d;
            _setConnIndicator(classifyConnection(d));
        }
        for (const [webid, pc] of Object.entries(state.peerConnections)) {
            if (!pc || !pc.getStats) continue;
            const d = deriveStats(await collect(pc), state._statsPrev[webid]);
            state._statsPrev[webid] = d;
            const pill = document.querySelector?.('#voice-channel-participants [data-vc-webid="' + webid + '"]');
            if (pill) pill.dataset.quality = classifyConnection(d);
        }
    }
    function _setConnIndicator(level) {
        const el = document.getElementById('vw-conn');
        if (!el) return;
        const color = { good: 'var(--color-success-soft)', fair: 'var(--color-warning-soft)', poor: 'var(--color-danger-soft)' }[level] || 'var(--text-secondary)';
        // Literal t() calls so the i18n checker sees these keys referenced.
        const label = level === 'good' ? t('voice.conn.good')
            : level === 'fair' ? t('voice.conn.fair') : t('voice.conn.poor');
        el.style.display = state._callState === CallState.CONNECTED ? '' : 'none';
        el.style.color = color;
        el.textContent = label;  // the dot is drawn by .status-dot
        el.title = label;
    }

    // Persist a new quality preference and apply it to the live call immediately.
    function setQualityProfile(name) {
        try { appStorage.setItem('proxion_call_quality', name); } catch { /* quota */ }
        recapSenders();
    }

        // Who is in each room's voice channel (voice_channel_state), for the
        // header's Join voice button and the room rows in the sidebar.
        const _channelState = new Map();
        function setVoiceChannelState(roomId, participants) {
            if (!roomId) return;
            const list = Array.isArray(participants) ? participants : [];
            if (list.length) _channelState.set(roomId, list); else _channelState.delete(roomId);
            const row = document.getElementById(`nav-${roomId}`);
            if (row) {
                let badge = row.querySelector('.room-item-voice');
                if (list.length) {
                    if (!badge) {
                        badge = document.createElement('span');
                        badge.className = 'room-item-voice';
                        const body = row.querySelector('.room-item-body');
                        if (body) body.after(badge); else row.appendChild(badge);
                    }
                    badge.innerHTML = icon('speaker-wave', { size: 12 }) + ' ' + list.length;
                    badge.title = t('voice.inChannel', { count: list.length });
                } else if (badge) {
                    badge.remove();
                }
            }
            const view = getActiveView();
            if (view && view.id === roomId) updateVoiceChannels(roomId);
        }

        // Show Join voice in a room's header (hidden while we are in a channel,
        // where Leave channel takes its place), with how many are already in it.
        function updateVoiceChannels(roomId) {
            const btn = document.getElementById("join-voice-btn");
            if (!btn) return;
            const view = getActiveView();
            const isRoom = view && view.id === roomId && (view.type === "local_room" || view.type === "room");
            btn.style.display = isRoom && canJoinRoomChannel() && !state._inVoiceChannel ? "inline-flex" : "none";
            const n = (_channelState.get(roomId) || []).length;
            const count = document.getElementById("join-voice-count");
            if (count) { count.textContent = n ? String(n) : ''; count.hidden = !n; }
            btn.title = n ? t('voice.inChannel', { count: n }) : t('ui.joinVoiceTitle');
        }

        async function joinVoice(roomId) {
            if (state._inVoiceChannel || _joiningChannel || !canJoinRoomChannel()) return;
            if (state._callState !== CallState.IDLE || state.pc) { showToast(t('voice.channelBusy')); return; }
            const sock = getSocket();
            if (!sock || sock.readyState !== 1) return;
            const stamp = {}, epoch = _lifecycleEpoch, actor = getSelfWebId?.(), scope = getSessionId();
            _joiningChannel = stamp;
            const current = () => _joiningChannel === stamp && epoch === _lifecycleEpoch && sock === getSocket()
                && actor === getSelfWebId?.() && scope === getSessionId();
            const button = document.getElementById('join-voice-btn');
            if (button) button.disabled = true;
            let stream = null, joined = false;
            const retryJoin = { action: { label: t('btn.retry'), onClick: () => joinVoice(roomId) } };
            try {
                state._mediaDenied = false;
                stream = await getMedia();
                if (!current()) return;
                if (!stream) { showToast(t('voice.micRequired'), 'error', retryJoin); return; }
                if (useRoomChannel()) {
                    const result = await joinRoomChannel(roomId);
                    if (!current()) return;
                    if (!result?.ok) {
                        if (result?.reason === 'full') showToast(t('voice.roomFull'), 'error');
                        else if (result?.reason === 'owner_setup') showToast(t('voice.roomOwnerSetup'), 'error');
                        else showToast(t('voice.roomUnavailable'), 'error', retryJoin);
                        return;
                    }
                } else sock.send(JSON.stringify({ cmd: 'join_voice_channel', room_id: roomId }));
                state._inVoiceChannel = roomId;
                joined = true;
                _startStatsMonitor();
                const leaveBtn = document.getElementById('leave-voice-channel-btn');
                if (leaveBtn) leaveBtn.style.display = '';
                updateVoiceChannels(roomId);
                _showChannelPanel();
                _renderChannelPanel();
                if (state.localStream?.getAudioTracks?.().length) _speaking.attach(SELF, state.localStream);
                onRoomChannelReady?.();
            } catch { if (current()) showToast(t('voice.roomUnavailable'), 'error', retryJoin); }
            finally {
                if (!joined && stream && state.localStream === stream) {
                    stream.getTracks().forEach(track => track.stop()); state.localStream = null;
                    state._mediaDenied = false; _mediaOwner = null;
                }
                if (_joiningChannel === stamp) { _joiningChannel = null; if (button) button.disabled = false; }
            }
        }

        function leaveVoiceChannel() {
            _cameraEpoch++; _lifecycleEpoch++; _pendingMedia = null; _mediaOwner = null; _peerStarts.clear();
            const wasJoining = !!_joiningChannel;
            _joiningChannel = null;
            const joinButton = document.getElementById('join-voice-btn');
            if (joinButton) joinButton.disabled = false;
            if (useRoomChannel()) leaveRoomChannel?.();
            if (!state._inVoiceChannel) {
                if (wasJoining && state.localStream) { state.localStream.getTracks().forEach(track => track.stop()); state.localStream = null; }
                return;
            }
            if (!useRoomChannel()) {
                try {
                    const socket = getSocket();
                    if (socket?.readyState === 1) socket.send(JSON.stringify({cmd: 'leave_voice_channel', room_id: state._inVoiceChannel}));
                } catch (_) { /* a closed socket must not delay media cleanup */ }
            }
            state._inVoiceChannel = null;
            const leaveBtn = document.getElementById("leave-voice-channel-btn");
            if (leaveBtn) leaveBtn.style.display = "none";
            // Close all peer connections in the channel
            for (const peerId of Object.keys(state.peerConnections)) {
                try { state.peerConnections[peerId].close(); } catch (_) {}
                delete state.peerConnections[peerId];
            }
            for (const peerId of Object.keys(state.peerAudioElements)) {
                try { state.peerAudioElements[peerId].pause?.(); state.peerAudioElements[peerId].remove?.(); } catch (_) {}
                state.peerAudioElements[peerId].srcObject = null;
                delete state.peerAudioElements[peerId];
            }
            // Tear down group video: tiles, senders, our own camera + self-view.
            for (const peerId of Object.keys(state.peerVideoElements)) {
                try { state.peerVideoElements[peerId].srcObject = null; state.peerVideoElements[peerId].remove(); } catch (_) {}
                delete state.peerVideoElements[peerId];
            }
            state._peerVideoSenders = {};
            if (state._cameraTrack) { try { state._cameraTrack.stop(); } catch (_) {} state._cameraTrack = null; }
            if (getIsSharing && getIsSharing()) { try { stopScreenShare(); } catch (_) {} }
            state.videoEnabled = false;
            _renderVideo('vc-local-video', null);
            _renderVideo('vw-local-video', null);
            const vgrid = document.getElementById('voice-channel-videos');
            if (vgrid) vgrid.style.display = 'none';
            state._channelSessionIds = {};
            state._peerRemoteStreams = {};
            state._peerVerifyState = {};
            state.isMuted = false;
            const playButton = document.getElementById('voice-channel-play-btn');
            if (playButton) playButton.hidden = true;
            const muteButton = document.getElementById('voice-channel-mute-btn');
            if (muteButton) {
                muteButton.setAttribute('aria-pressed', 'false');
                muteButton.textContent = t('btn.mute2');
                muteButton.classList?.remove('btn-danger');
                muteButton.classList?.add('btn--slate');
            }
            const camButton = document.getElementById('voice-channel-camera-btn');
            if (camButton) {
                camButton.setAttribute('aria-pressed', 'false');
                camButton.classList?.remove('vw-active');
            }
            const shareButton = document.getElementById('voice-channel-screenshare-btn');
            if (shareButton) {
                shareButton.setAttribute('aria-pressed', 'false');
                shareButton.classList?.remove('vw-sharing');
            }
            _syncChannelControls();
            // Release the microphone — otherwise the OS/browser recording
            // indicator stays lit after leaving the channel.
            if (state.localStream) { state.localStream.getTracks().forEach(tr => tr.stop()); state.localStream = null; }
            state._mediaDenied = false;
            _stopStatsMonitor();
            _speaking.stopAll();
            _hideChannelPanel();
            const view = getActiveView();
            if (view) updateVoiceChannels(view.id);
            showToast(t('voice.left'));
        }

        // The name we know `webid` by: a DM peer, a contact, or a member of the
        // open room. '' when it is nobody we know.
        function _knownName(webid) {
            if (!webid) return '';
            const dmPeer = Object.values(getLocalDmPeers()).find(p => p.peer_webid === webid);
            if (dmPeer && dmPeer.display_name) return dmPeer.display_name;
            const contact = getContactName ? getContactName(webid) : '';
            if (contact) return contact;
            const member = getCurrentRoomMembers().find(m => m.webid === webid);
            if (member && member.display_name) return member.display_name;
            return '';
        }

        // Which of the identities on a call we know, preferring the first. Across
        // gateways an invite carries the caller's own key (caller_webid) and the
        // relaying gateway did (caller_gateway, authenticated by the relay); a
        // contact on another gateway is known by the latter.
        function _knownIdentity(...ids) {
            for (const id of ids) if (id && _knownName(id)) return id;
            return '';
        }

        // Name only (toasts, tiles). Unknown: the did's distinguishing tail.
        function _callerDisplayName(webid, alt) {
            const known = _knownIdentity(webid, alt);
            return known ? _knownName(known) : dmFallbackName(webid || alt || '');
        }

        // "Name ·idtag" (call banner, call widget): the tag of the identity we
        // matched, the same tag that contact's row shows.
        function _callerLabel(webid, alt) {
            const known = _knownIdentity(webid, alt);
            return known ? nameWithIdTag(_knownName(known), known) : dmFallbackName(webid || alt || '');
        }

        // In gateway-free web mode the call inbox is public-Append, so caller_webid
        // and display_name in a voice_invite are attacker-settable. Treat a caller as
        // known only when they are an existing DM peer or a member of the current
        // room; anything else rings as unverified so a spoofed name is not trusted.
        function _isKnownCaller(webid, gatewayDid) {
            for (const id of [webid, gatewayDid]) {
                if (!id) continue;
                if (Object.values(getLocalDmPeers()).some(p => p.peer_webid === id)) return true;
                if (getContactName && getContactName(id)) return true;
                if (getCurrentRoomMembers().some(m => m.webid === id)) return true;
            }
            return false;
        }

        // Where a hangup for this invite has to go: the caller's gateway did across
        // gateways, else the caller's (locally routable) account did.
        function _inviteRoute(invite) {
            return (invite && (invite.caller_gateway || invite.caller_webid || invite.from_webid)) || '';
        }

        // Tell the caller we won't take this call, so they stop ringing at once
        // instead of timing out. `reason` is 'declined' or 'busy'.
        function _rejectInvite(invite, reason) {
            const sock = getSocket();
            if (!invite || !invite.session_id || !sock || sock.readyState !== WebSocket.OPEN) return;
            sock.send(JSON.stringify({
                cmd: "voice_hangup", session_id: invite.session_id,
                target_webid: _inviteRoute(invite) || undefined, reason,
            }));
        }

        // Decline the ringing call and let the caller know.
        function declineCall() {
            const invite = state.currentCall;
            stopRingTone();
            if (state._ringTimer) { clearTimeout(state._ringTimer); state._ringTimer = null; }
            const banner = document.getElementById("voice-banner");
            if (banner) banner.style.display = "none";
            if (state._callState === CallState.RINGING) _rejectInvite(invite, 'declined');
            state.currentCall = null;
            setCallState(CallState.IDLE);
        }

        function showVoiceBanner(invite) {
            // Already in a call (or ringing, or calling someone): don't let a second
            // invite overwrite the live call's state. Turn it away as busy, unless
            // it is the person we are calling right now calling us back (glare).
            if (state._inVoiceChannel || _joiningChannel) { _rejectInvite(invite, 'busy'); return; }
            if (state._callState !== CallState.IDLE || state.pc) {
                const sameSid = invite.session_id && invite.session_id === (state.currentCall && state.currentCall.session_id);
                if (sameSid) return;   // duplicate delivery of the call already ringing
                const glare = state._callState === CallState.CALLING
                    && state._callPeerWebid && _inviteRoute(invite) === state._callPeerWebid;
                if (!glare) {
                    _rejectInvite(invite, 'busy');
                    showToast(t('voice.missedFrom', { peer: _callerDisplayName(invite.caller_webid || '', invite._fromGateway ? invite.caller_gateway : undefined) }));
                    return;
                }
                // Both sides called at once and both see this. The call with the lower
                // session id survives; its caller ignores the crossing invite and keeps
                // ringing out, the other side drops its own call and rings for it.
                if ((state.currentCallSessionId || '') < (invite.session_id || '')) return;
                _doHangup();
            }
            state.currentCall = invite;
            // Set the call peer now (refined in initWebRTC on answer) so a decline or
            // tab-close BEFORE answering can still route voice_hangup in web mode.
            state._callPeerWebid = invite.caller_webid || invite.from_webid || state._callPeerWebid;
            setCallState(CallState.RINGING);
            const banner = document.getElementById("voice-banner");
            const _cw = invite.caller_webid;
            // caller_gateway is set only by the authenticated relay path.
            const _gw = invite._fromGateway ? invite.caller_gateway : undefined;
            const _known = _isKnownCaller(_cw, _gw);
            const _label = _callerLabel(_cw, _gw);
            document.getElementById("voice-msg").innerText = _known
                ? t('voice.incomingFrom', { name: _label })
                : t('voice.incomingFromUnverified', { name: _label });
            banner.style.display = "flex";
            // Move focus to Answer so a keyboard / screen-reader user lands on the
            // primary action; the banner's role="alert" announces the caller.
            try { document.getElementById("voice-answer")?.focus(); } catch (_) { /* ignore */ }
            playRingTone();
            const _ringCaller = invite.caller_webid;
            // Bound to THIS invite: a leftover timer from an earlier ring must not
            // cut off a newer call a few seconds in.
            if (state._ringTimer) clearTimeout(state._ringTimer);
            state._ringTimer = setTimeout(() => {
                state._ringTimer = null;
                if (state._callState === CallState.RINGING && state.currentCall === invite) {
                    banner.style.display = "none";
                    state.currentCall = null;
                    setCallState(CallState.IDLE);
                    stopRingTone();
                    // R82 W3: an unanswered ring leaves a missed-call trace in-app.
                    showToast(t('voice.missedFrom', { peer: _callerDisplayName(_ringCaller, _gw) }));
                }
            }, 30000);
        }

        // R82 W1: the gateway could not reach the callee (offline / unreachable).
        function handleVoiceUnavailable(event) {
            if (state._callState === CallState.IDLE) return;
            stopRingTone();
            showToast(t('voice.unavailable'));
            _doHangup();
        }

        async function getMedia() {
            const epoch = _lifecycleEpoch, actor = getSelfWebId?.(), socket = getSocket(), scope = getSessionId();
            const current = () => epoch === _lifecycleEpoch && actor === getSelfWebId?.() && socket === getSocket() && scope === getSessionId();
            if (state.localStream && _mediaOwner && (_mediaOwner.actor !== actor || _mediaOwner.socket !== socket || _mediaOwner.scope !== scope)) {
                state.localStream.getTracks().forEach(track => track.stop()); state.localStream = null;
            }
            if (state.localStream) return state.localStream;
            if (state._mediaDenied) return null;
            if (_pendingMedia?.epoch === epoch && _pendingMedia.actor === actor && _pendingMedia.socket === socket && _pendingMedia.scope === scope) return _pendingMedia.promise;
            const request = { epoch, actor, socket, scope };
            request.promise = Promise.resolve().then(async () => {
                try {
                    const stream = await capturePreferredMedia({ current });
                    if (!current()) { stream.getTracks().forEach(track => track.stop()); return null; }
                    state.localStream = stream; _mediaOwner = { actor, socket, scope };
                    return stream;
                } catch (err) {
                    if (current()) {
                        state._mediaDenied = true;
                        showToast(micFailureMessage(err), "error");
                    }
                    return null;
                } finally { if (_pendingMedia === request) _pendingMedia = null; }
            });
            _pendingMedia = request;
            return request.promise;
        }

        // Attach a media stream to a <video> element in the call widget. `mirror`
        // flips the local self-view so it reads like a mirror.
        function _renderVideo(elId, stream, { mirror = false, muted = false } = {}) {
            const el = document.getElementById(elId);
            if (!el) return;
            el.srcObject = stream || null;
            el.muted = muted;
            el.style.transform = mirror ? 'scaleX(-1)' : '';
            el.style.display = stream ? '' : 'none';
            if (stream) el.play?.().catch(() => {});
            if (elId.startsWith('vw-')) _syncCallStage();
        }

        // Sign the DTLS fingerprint from our own local SDP so the peer can prove the
        // media channel is really ours (defeats a gateway SDP swap). Returns
        // { fp_sig, fp_signer } or {} if we cannot sign (no identity key).
        async function _signLocalFingerprint(role) {
            try {
                const priv = getIdentityPrivKey?.();
                const did = getClientDid?.();
                if (!priv || !did || !state.pc?.localDescription?.sdp) return {};
                const fingerprint = extractFingerprint(state.pc.localDescription.sdp);
                if (!fingerprint) return {};
                const fp_sig = await signFingerprint({
                    fingerprint, sessionId: state.currentCallSessionId || '', role, privKey: priv,
                    // Bind the offer/answer to the peer it is meant for so it cannot be
                    // transplanted into a call to someone else (R110 FIND-10). Bind to the
                    // peer's ACCOUNT WebID, not the routable _callPeerWebid: cross-gateway
                    // the latter is the caller's GATEWAY did, which the far side never
                    // verifies against, so the recipient-bound form has to use the identity
                    // the far side knows itself by, i.e. its own WebID (CF1).
                    recipientDid: state._callPeerIdentity || state._callPeerWebid || '',
                });
                // On a linked device the signer is this device's key, not the account
                // the peer knows us by; ship the device->account cert so they can bind it.
                const fp_cert = getDeviceCert?.() || null;
                return fp_cert ? { fp_sig, fp_signer: did, fp_cert } : { fp_sig, fp_signer: did };
            } catch { return {}; }
        }

        // Every identity a peer may have bound its signature to: our WebID, plus,
        // cross-gateway, our gateway's did. A federated caller only knows us by the
        // gateway did (its DM peer), so its offer is bound to that, not our WebID.
        function _ownRecipientDids() {
            // On desktop, a browser-build contact knows us by our pod's WebID.
            const out = [getSelfWebId?.() || '', ...(getOwnWebIds?.() || [])];
            const cert = getDeviceCert?.();
            if (cert && cert.device_did && cert.device_did === getClientDid?.()) out.push(cert.account_did || '');
            return out.filter(Boolean);
        }

        // Verify a received offer/answer SDP against the expected contact identity.
        // Returns true to proceed, false if the call must be refused (MitM).
        async function _verifyPeerSdp(sdp, role, event, current = () => true, view = getActiveView()) {
            // May be async: a WebID contact's signer is read from their pod.
            const _exp = (await getExpectedPeerDid?.(view, event)) || '';
            if (!current()) return false;
            const verdict = await classifyPeerSdp({
                sdp,
                role,
                signatureB64: event?.fp_sig || '',
                signerDid: event?.fp_signer || '',
                expectedDid: _exp,
                // Chains a linked device's signing key to the account (R85 Track 1).
                deviceCert: event?.fp_cert || null,
                // Whether this contact is known to bind calls (R86): if so, a call with
                // no binding proof is a downgrade, not a legacy client.
                peerBindsCalls: getPeerBindsCalls?.(_exp) || false,
                // We are the intended recipient; accept a signature bound to any identity
                // we are known by (verifyFingerprint falls back to the legacy unbound
                // form) (R110 FIND-10).
                recipientDid: _ownRecipientDids(),
            });
            if (!current()) return false;
            if (verdict === 'mismatch' || verdict === 'downgrade') {
                // Both refuse. 'mismatch' is a tampered media channel (a swapped DTLS
                // fingerprint); 'downgrade' is a capable peer whose binding proof was
                // stripped/absent. 'unverifiable' still connects: a peer we cannot
                // confirm is capable is not proof of an attack. Caller aborts on false.
                state._verifyState = 'mismatch';
                _updateVerifyBadge();
                showToast(t('voice.identityUnverified'), 'error');
                if (verdict === 'downgrade') {
                    console.warn('proxion: call refused — binding proof missing from a call-capable peer (possible downgrade)', _exp);
                }
                return false;
            }
            if (verdict === 'verified') onPeerVerified?.(_exp);   // pin capability (R86 first-use)
            state._verifyState = verdict === 'verified' ? 'verified' : 'unverified';
            _updateVerifyBadge();
            return true;
        }

        function _updateVerifyBadge() {
            const el = document.getElementById('vw-verified');
            if (!el) return;
            const v = state._verifyState === 'verified';
            el.textContent = v ? t('voice.verified') : t('voice.unverified');
            el.title = v ? t('voice.verifiedHint') : t('voice.unverifiedHint');
            el.dataset.state = state._verifyState;
            el.style.display = state._callState === CallState.CONNECTED ? '' : 'none';
        }

        // Turn our camera on/off mid-call by swapping the track in the pre-negotiated
        // video sender — no renegotiation needed. Returns the new enabled state.
        // Every video sender in the current call: the 1:1 sender plus each group peer's.
        function _allVideoSenders() {
            const out = [];
            if (state._videoSender) out.push(state._videoSender);
            for (const s of Object.values(state._peerVideoSenders)) if (s) out.push(s);
            return out;
        }

        async function toggleCamera() {
            const stamp = ++_cameraEpoch, actor = getSelfWebId?.(), pc = state.pc, channel = state._inVoiceChannel, scope = getSessionId();
            const current = () => stamp === _cameraEpoch && actor === getSelfWebId?.() && pc === state.pc && channel === state._inVoiceChannel && scope === getSessionId();
            const senders = _allVideoSenders();
            if (!senders.length) return state.videoEnabled;
            // Group calls show the self-view in the channel grid; 1:1 in the call widget.
            const selfView = state._inVoiceChannel ? 'vc-local-video' : 'vw-local-video';
            if (state.videoEnabled) {
                try { state._cameraTrack?.stop(); } catch (_) {}
                state._cameraTrack = null;
                state.videoEnabled = false;
                _renderVideo(selfView, null);
                _updateCallUI();
                if (!getIsSharing?.()) for (const s of senders) { try { await s.replaceTrack(null); } catch (_) {} }
                if (!current()) return false;
            } else {
                // R83: in a group call, cap how many people share video at once so a
                // large mesh call stays within bandwidth. Audio is unaffected.
                if (state._inVoiceChannel && !canEnableVideo(_activeRemoteVideoCount())) {
                    showToast(t('voice.videoFull'));
                    return false;
                }
                let cam;
                try {
                    cam = await capturePreferredMedia({ audio: false, video: true, current });
                } catch (err) { if (current()) showToast(t('voice.cameraError', { error: (err && err.name) || err }), 'error'); return false; }
                if (!current()) { cam.getTracks().forEach(track => track.stop()); return false; }
                const track = cam.getVideoTracks()[0];
                if (!track) { cam.getTracks().forEach(candidate => candidate.stop()); return false; }
                state._cameraTrack = track;
                // Camera state controls what is restored after sharing. While
                // sharing, its screen track retains ownership of video senders.
                if (!getIsSharing?.()) for (const s of senders) { try { await s.replaceTrack(track); } catch (_) {} }
                if (!current()) { track.stop(); if (state._cameraTrack === track) state._cameraTrack = null; return false; }
                state.videoEnabled = true;
                _renderVideo(selfView, cam, { mirror: true, muted: true });
                const grid = document.getElementById('voice-channel-videos');
                if (state._inVoiceChannel && grid) grid.style.display = 'flex';
                track.onended = () => { if (state._cameraTrack === track && state.videoEnabled) toggleCamera(); };
            }
            _syncPeerTiles();
            _updateCallUI();
            return state.videoEnabled;
        }

        // iOS ends the microphone track when the page is backgrounded. On return to
        // the foreground, swap a fresh track into every audio sender if the call is
        // still up; otherwise tell the user the microphone stopped.
        async function recoverLocalAudio() {
            const stream = state.localStream;
            const old = stream?.getAudioTracks?.().find(track => track.readyState === 'ended');
            if (!old) return false;
            const pcs = [state.pc, ...Object.values(state.peerConnections || {})].filter(Boolean);
            if (!pcs.length) return false;
            const epoch = _lifecycleEpoch, actor = getSelfWebId?.(), scope = getSessionId();
            const current = () => epoch === _lifecycleEpoch && actor === getSelfWebId?.() && scope === getSessionId()
                && state.localStream === stream && pcs.some(pc => pc === state.pc || Object.values(state.peerConnections || {}).includes(pc));
            let fresh;
            try { fresh = await capturePreferredMedia({ current }); }
            catch { if (current()) showToast(t('voice.micLost'), 'error'); return false; }
            const track = fresh.getAudioTracks()[0];
            if (!current() || !track) { fresh.getTracks().forEach(candidate => candidate.stop()); return false; }
            track.enabled = !state.isMuted;
            for (const pc of pcs) for (const sender of pc.getSenders?.() || []) {
                if (sender.track === old) { try { await sender.replaceTrack(track); } catch (_) { /* Peer closed. */ } }
            }
            try { stream.removeTrack(old); stream.addTrack(track); } catch (_) { /* Stream shape is best effort. */ }
            return true;
        }
        const _onVisible = () => { if (globalThis.document?.visibilityState === 'visible') void recoverLocalAudio(); };
        globalThis.document?.addEventListener?.('visibilitychange', _onVisible);

        async function getTurnCredentials(username, secret) {
            const enc = new TextEncoder();
            const key = await crypto.subtle.importKey(
                "raw", enc.encode(secret),
                { name: "HMAC", hash: "SHA-1" },
                false, ["sign"]
            );
            const signature = await crypto.subtle.sign("HMAC", key, enc.encode(username));
            const b64 = btoa(String.fromCharCode(...new Uint8Array(signature)));
            return b64;
        }

        function setCallState(newState) {
            const valid = {
                [CallState.IDLE]: [CallState.CALLING, CallState.RINGING],
                [CallState.CALLING]: [CallState.CONNECTED, CallState.ENDING, CallState.IDLE],
                [CallState.RINGING]: [CallState.CONNECTED, CallState.ENDING, CallState.IDLE],
                [CallState.CONNECTED]: [CallState.ENDING],
                [CallState.ENDING]: [CallState.IDLE],
            };
            if (!valid[state._callState]?.includes(newState)) return;
            state._callState = newState;
            _updateCallUI();
            try { onCallStateChange?.(newState); } catch (_) { /* listener errors stay local */ }
        }

        // Whether a picture is on screen: on a phone the call then takes the screen,
        // until it is put away with the button that brings the chat back.
        function _syncCallStage() {
            const widget = document.getElementById("voice-widget");
            if (!widget?.classList) return;
            const shown = id => { const v = document.getElementById(id); return !!v && !!v.srcObject && v.style.display !== 'none'; };
            const video = state._callState !== CallState.IDLE && (shown('vw-local-video') || shown('vw-remote-video'));
            widget.classList.toggle('vw--video', video);
            if (!video) widget.classList.remove('vw--minimized');
            _labelMinimize(widget);
        }

        function _labelMinimize(widget = document.getElementById("voice-widget")) {
            const btn = document.getElementById("vw-minimize-btn");
            if (!btn?.setAttribute || !widget?.classList) return;
            const minimized = widget.classList.contains('vw--minimized');
            const label = t(minimized ? 'voice.showVideo' : 'voice.backToChat');
            btn.setAttribute('aria-pressed', minimized ? 'true' : 'false');
            btn.setAttribute('aria-label', label);
            btn.title = label;
        }

        function toggleCallStage() {
            const widget = document.getElementById("voice-widget");
            widget?.classList.toggle('vw--minimized');
            _labelMinimize(widget);
        }

        function _updateCallUI() {
            const widget = document.getElementById("voice-widget");
            if (!widget) return;
            const connected = state._callState === CallState.CONNECTED;
            const active = connected
                || state._callState === CallState.CALLING
                || state._callState === CallState.RINGING;
            widget.style.display = active ? "flex" : "none";
            widget.classList?.toggle('vw--on', active);
            const ssBtn = document.getElementById("screenshare-btn");
            if (ssBtn) ssBtn.style.display = connected ? "flex" : "none";
            const camBtn = document.getElementById("camera-btn");
            if (camBtn) {
                camBtn.style.display = connected ? "flex" : "none";
                camBtn.classList.toggle("vw-active", state.videoEnabled);
                camBtn.setAttribute("aria-pressed", state.videoEnabled ? "true" : "false");
            }
            const fsBtn = document.getElementById("vw-fullscreen-btn");
            if (fsBtn) {
                const hasVideo = state.videoEnabled || !!(state.remoteStream &&
                    state.remoteStream.getVideoTracks && state.remoteStream.getVideoTracks().length);
                fsBtn.style.display = connected && hasVideo ? "flex" : "none";
            }
            if (!connected && !state._inVoiceChannel && getIsSharing()) stopScreenShare();
            // Privacy: an always-visible indicator whenever our camera or screen is live.
            const capEl = document.getElementById("vw-capture-indicator");
            if (capEl) {
                const sharing = getIsSharing();
                const on = connected && (state.videoEnabled || sharing);
                capEl.style.display = on ? "" : "none";
                capEl.textContent = state.videoEnabled && sharing ? t('voice.capturingBoth')
                    : sharing ? t('voice.capturingScreen')
                        : state.videoEnabled ? t('voice.capturingCamera') : "";
            }
            _syncRemoteVideoVisibility();
            _syncCallStage();
            _updateVerifyBadge();
            const statusEl = document.getElementById("vw-status");
            if (statusEl && !connected) {
                statusEl.textContent = state._callState === CallState.CALLING ? t('voice.calling') : t('voice.incoming');
            }
            // Say who is being called before they answer.
            const nameEl = document.getElementById("vw-peer-name");
            if (nameEl && state._callState === CallState.CALLING && !nameEl.textContent) nameEl.textContent = getActiveView()?.name || "";
        }

        // Show the remote video surface only when a live remote video track is present,
        // so a voice-only call does not show a black rectangle.
        function _syncRemoteVideoVisibility() {
            const el = document.getElementById('vw-remote-video');
            if (!el) return;
            const hasVideo = !!(state.remoteStream &&
                state.remoteStream.getVideoTracks().some(tr => tr.readyState === 'live' && !tr.muted));
            el.style.display = hasVideo ? '' : 'none';
            _syncCallStage();
        }

        function _startCallTimeout() {
            if (state._callTimeoutId) clearTimeout(state._callTimeoutId);
            const actor = getSelfWebId?.(), socket = getSocket(), scope = getSessionId(), lifecycle = _lifecycleEpoch;
            const handle = setTimeout(() => {
                if (state._callTimeoutId !== handle) return;
                if (state._callState === CallState.CALLING) {
                    if (actor !== getSelfWebId?.() || socket !== getSocket() || scope !== getSessionId() || lifecycle !== _lifecycleEpoch) {
                        hangupCleanup(); return;
                    }
                    showToast(t('voice.callNotAnswered'));
                    _doHangup();
                }
            }, CALL_TIMEOUT_MS);
            state._callTimeoutId = handle;
        }

        function _clearCallTimeout() {
            if (state._callTimeoutId) clearTimeout(state._callTimeoutId);
            state._callTimeoutId = null;
        }

        async function _setRemoteAndDrainCandidates(sdp, type, current = () => true) {
            const pc = state.pc;
            await pc.setRemoteDescription({ type, sdp });
            if (!current() || state.pc !== pc) return;
            state._remoteDescSet = true;
            for (const c of state._pendingCandidates) {
                getSocket().send(JSON.stringify({
                    cmd: "ice_candidate",
                    cert_id: pc._proxionCertId || getActiveView()?.id,
                    session_id: state.currentCallSessionId,
                    target_webid: state._callPeerWebid || undefined,
                    candidate: c.candidate,
                    sdp_mid: c.sdpMid,
                    sdp_mline_index: c.sdpMLineIndex
                }));
            }
            state._pendingCandidates = [];
            // Apply any inbound candidates that arrived before the remote description
            // was set. In gateway mode signaling is ordered, but over the pod (R105)
            // signals are unordered/batched, so a candidate can land before the
            // answer/offer; without this buffer it would throw and be lost.
            const buffered = state._pendingRemoteCandidates;
            state._pendingRemoteCandidates = [];
            for (const c of buffered) {
                if (!current() || state.pc !== pc) return;
                try { await pc.addIceCandidate(c); }
                catch (e) { console.warn("buffered ICE error", e); }
            }
        }

        async function _getIceServers(current = () => true) {
            // Multiple STUN (so STUN is not a single point of failure), the free default
            // public relay unless the user disabled it, plus any relay the user configured
            // in-app (R91). Gateway-pushed coturn creds are added below.
            // STUN comes from the user's gateway and relays (and Google only when the
            // user turned public STUN on), so the gateway's answer is read first.
            if (!state._turnIceServer) {
                try {
                    const _tc = await fetch(gatewayUrl('/turn-credentials')).then(r => r.json());
                    if (!current()) return [];
                    setGatewayStun(_tc?.stun_urls);
                    if (_tc && _tc.urls && _tc.urls.length > 0) {
                        state._turnIceServer = { urls: _tc.urls, username: _tc.username, credential: _tc.credential };
                    }
                } catch (_) {}
            }
            const userRelay = getUserRelay?.() || null;
            const iceServers = buildIceServers({
                stun: [...new Set([...currentStun({ turn: userRelay }),
                    ...(state._turnIceServer ? relayStunUrls({ raw: [state._turnIceServer] }) : [])])],
                turn: userRelay,
                includeDefaultRelay: getUseDefaultRelay ? getUseDefaultRelay() : false,
            });
            if (state._turnIceServer) {
                iceServers.push(state._turnIceServer);
            } else if (getTurnUrl() && getTurnSecret()) {
                const timestamp = Math.floor(Date.now() / 1000) + 86400;
                const username = `${timestamp}:${getSelfWebId()}`;
                const credential = await getTurnCredentials(username, getTurnSecret());
                iceServers.push({ urls: getTurnUrl(), username, credential });
            }
            // Record whether any relay (turn:/turns:) made it into the list. A call
            // that fails with only STUN was blocked by a restrictive NAT/firewall and
            // would need a TURN relay, so the failure toast can say so instead of a
            // bare "connection lost" the user can do nothing about.
            state._turnConfigured = iceServers.some((s) => {
                const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
                return urls.some((u) => typeof u === 'string' && /^turns?:/.test(u));
            });
            return iceServers;
        }

        // R91: probe what candidates this network can gather against the current ICE
        // config and return a plain verdict, so a user can know BEFORE a call whether it
        // will connect (and whether they need to add a relay). No signaling, no peer.
        async function testConnectivity() {
            const iceServers = await _getIceServers();
            const counts = await probeIceCandidates(iceServers, { timeoutMs: 5000 });
            return { counts, verdict: classifyConnectivity(counts), turnConfigured: state._turnConfigured };
        }

        async function initWebRTCForPeer(targetWebid, sessionId, isCaller = false, sdpOffer = null, offerMeta = null) {
            const roomRound = useRoomChannel() ? (isCaller ? ++_roomRoundSerial : offerMeta?.room_round || 0) : 0;
            const stamp = {}, lifecycle = _lifecycleEpoch, actor = getSelfWebId?.(), socket = getSocket(), channel = state._inVoiceChannel, scope = getSessionId();
            _peerStarts.set(targetWebid, stamp);
            let peerPc = null;
            const current = () => _peerStarts.get(targetWebid) === stamp && lifecycle === _lifecycleEpoch
                && actor === getSelfWebId?.() && socket === getSocket() && scope === getSessionId() && channel === state._inVoiceChannel
                && (!peerPc || state.peerConnections[targetWebid] === peerPc);
            if (state.peerConnections[targetWebid]) {
                try { state.peerConnections[targetWebid].close(); } catch (_) {}
                delete state.peerConnections[targetWebid];
            }
            const iceServers = await _getIceServers(current);
            if (!current()) return null;
            peerPc = new RTCPeerConnection({ iceServers });
            state.peerConnections[targetWebid] = peerPc;
            if (sessionId) state._channelSessionIds[targetWebid] = sessionId;

            const stream = await getMedia();
            if (!current()) return null;
            peerPc._proxionGroupCandidates = [];
            peerPc._proxionRemoteReady = false;
            async function attachVideo(sender) {
                state._peerVideoSenders[targetWebid] = sender;
                _capSender(sender);
                const liveVideo = getIsSharing?.() ? getScreenStream?.()?.getVideoTracks?.()[0]
                    : state.videoEnabled ? state._cameraTrack : null;
                if (liveVideo) { try { await sender.replaceTrack(liveVideo); } catch (_) {} }
            }
            if (isCaller) {
                if (stream) stream.getTracks().forEach(tr => peerPc.addTrack(tr, stream));
                await attachVideo(peerPc.addTransceiver('video', { direction: 'sendrecv' }).sender);
                if (!current()) return null;
            }

            peerPc.ontrack = (event) => {
                if (!current()) return;
                // Accumulate tracks per peer: replaceTrack-added video/screen tracks
                // carry no MediaStream, so event.streams is empty for them.
                let s = state._peerRemoteStreams[targetWebid];
                if (!s) { s = new MediaStream(); state._peerRemoteStreams[targetWebid] = s; }
                try { s.addTrack(event.track); } catch (_) { /* dup */ }
                if (event.track.kind === 'audio') {
                    let audio = state.peerAudioElements[targetWebid];
                    if (!audio) {
                        audio = document.createElement('audio'); audio.autoplay = true; audio.hidden = true;
                        audio.dataset.vcWebid = targetWebid;
                        state.peerAudioElements[targetWebid] = audio; document.body.appendChild(audio);
                    }
                    // A dormant negotiated video track can stall a video's
                    // playback clock. Audio must have its own audio-only stream.
                    audio.srcObject = new MediaStream([event.track]);
                    audio.play?.().catch(() => {
                        const button = document.getElementById('voice-channel-play-btn');
                        if (current() && button) button.hidden = false;
                    });
                }
                _renderPeerVideo(targetWebid, s);
                _updateChannelParticipantUI(targetWebid, "connected");
                _speaking.attach(targetWebid, s);
            };

            peerPc.onicecandidate = (e) => {
                if (!current()) return;
                if (!e.candidate) return;
                getSocket()?.send(JSON.stringify({
                    cmd: "ice_candidate",
                    target_webid: targetWebid,
                    channel_id: channel || '',
                    room_round: roomRound || undefined,
                    session_id: state._channelSessionIds[targetWebid] || sessionId || "",
                    candidate: e.candidate.candidate,
                    sdp_mid: e.candidate.sdpMid,
                    sdp_mline_index: e.candidate.sdpMLineIndex,
                }));
            };

            peerPc.oniceconnectionstatechange = () => {
                if (!current()) return;
                const _st = peerPc.iceConnectionState;
                _updateChannelParticipantUI(targetWebid, _st);  // updates the status dot
                if (_st === "failed") {
                    // Surface it (H4): a silently-failing call is the worst case. Toast
                    // once per failure episode (reset on recovery) so ICE flapping
                    // doesn't spam.
                    if (!peerPc._proxionFailToasted) {
                        peerPc._proxionFailToasted = true;
                        const needsRelay = !state._turnConfigured;
                        showToast(
                            needsRelay
                                ? t('voice.noRelay')
                                : t('voice.connectionTrouble', { peer: targetWebid.slice(0, 20) }),
                            "error",
                            needsRelay && openCallSettings ? { action: { label: t('control.settings'), onClick: openCallSettings } } : undefined);
                    }
                    // Recovery: restartIce() alone is a no-op here — it only flags the
                    // next offer, and this codebase renegotiates by tearing down and
                    // rebuilding the peer on a fresh voice_invite (initWebRTCForPeer),
                    // not via an onnegotiationneeded re-offer. So the CALLER side —
                    // stable per pair by the "one offer per pair" join rule — rebuilds,
                    // which re-sends voice_invite and restarts ICE end to end. The
                    // callee waits for that offer to avoid glare. Cap attempts so a
                    // dead network doesn't loop forever; the counter rides across
                    // rebuilds and resets once the pair connects.
                    const _tries = peerPc._proxionReconnects || 0;
                    if (isCaller && _tries < 3) {
                        initWebRTCForPeer(targetWebid, state._channelSessionIds[targetWebid] || sessionId, true)
                            .then(newPc => { if (newPc) newPc._proxionReconnects = _tries + 1; })
                            .catch(() => {});
                    }
                } else if (_st === "connected" || _st === "completed") {
                    peerPc._proxionFailToasted = false;
                    peerPc._proxionReconnects = 0;
                }
            };

            if (isCaller) {
                const offer = await peerPc.createOffer();
                if (!current()) return null;
                await peerPc.setLocalDescription(offer);
                if (!current()) return null;
                const fp = await _signPeerFingerprint(peerPc, sessionId || state._channelSessionIds[targetWebid] || '', 'offer', targetWebid);
                if (!current()) return null;
                getSocket()?.send(JSON.stringify({
                    cmd: "voice_invite",
                    target_webid: targetWebid,
                    sdp_offer: offer.sdp,
                    channel_id: state._inVoiceChannel || "",
                    room_round: roomRound || undefined,
                    ...fp,
                }));
            } else if (sdpOffer) {
                // Authenticate the co-member's media channel where we know their identity.
                const verified = await _verifyGroupSdp(targetWebid, sdpOffer, 'offer', offerMeta || {}, current);
                if (!current()) return null;
                if (!verified) {
                    try { peerPc.close(); } catch (_) {}
                    delete state.peerConnections[targetWebid];
                    return null;
                }
                // Adopt the offer's transceivers. A new video transceiver
                // created before its offer has no negotiated sending m-line.
                await peerPc.setRemoteDescription({ type: "offer", sdp: sdpOffer });
                if (!current()) return null;
                const transceivers = peerPc.getTransceivers?.() || [];
                const audio = transceivers.find(tx => tx.receiver?.track?.kind === 'audio');
                const video = transceivers.find(tx => tx.receiver?.track?.kind === 'video');
                if (audio) {
                    audio.direction = 'sendrecv';
                    const track = stream?.getAudioTracks?.()[0];
                    if (track) await audio.sender.replaceTrack(track);
                } else if (stream) stream.getTracks().forEach(track => peerPc.addTrack(track, stream));
                if (!current()) return null;
                if (video) video.direction = 'sendrecv';
                await attachVideo((video || peerPc.addTransceiver('video', { direction: 'sendrecv' })).sender);
                if (!current()) return null;
                peerPc._proxionRemoteReady = true;
                for (const candidate of peerPc._proxionGroupCandidates.splice(0)) {
                    if (!current()) return null;
                    try { await peerPc.addIceCandidate(candidate); } catch (_) { /* stale candidate */ }
                }
                const answer = await peerPc.createAnswer();
                if (!current()) return null;
                await peerPc.setLocalDescription(answer);
                if (!current()) return null;
                // Bind the answer to the offerer's ACCOUNT WebID, not the routable
                // targetWebid: cross-gateway a channel offer arrives keyed by the relaying
                // gateway did, but the offerer verifies our answer against its own WebID, so
                // the recipient binding must be its account identity (offerMeta.caller_webid)
                // to match on the far side (CF1).
                const fp = await _signPeerFingerprint(peerPc, sessionId || '', 'answer', (offerMeta && offerMeta.caller_webid) || targetWebid);
                if (!current()) return null;
                getSocket()?.send(JSON.stringify({
                    cmd: "voice_answer",
                    target_webid: targetWebid,
                    channel_id: channel || '',
                    room_round: roomRound || undefined,
                    session_id: sessionId,
                    sdp_answer: answer.sdp,
                    ...fp,
                }));
            }
            return peerPc;
        }

        // Sign a specific peer connection's local DTLS fingerprint (group path).
        async function _signPeerFingerprint(peerPc, sessionId, role, recipientDid) {
            try {
                const priv = getIdentityPrivKey?.();
                const did = getClientDid?.();
                if (!priv || !did || !peerPc?.localDescription?.sdp) return {};
                const fingerprint = extractFingerprint(peerPc.localDescription.sdp);
                if (!fingerprint) return {};
                // Bind to the co-member this SDP is meant for (R110 FIND-10).
                const fp_sig = await signFingerprint({ fingerprint, sessionId: sessionId || '', role, privKey: priv, recipientDid: recipientDid || '' });
                const fp_cert = getDeviceCert?.() || null;
                return fp_cert ? { fp_sig, fp_signer: did, fp_cert } : { fp_sig, fp_signer: did };
            } catch { return {}; }
        }

        // Verify a group co-member's SDP against their known identity, if we have one.
        // Refuse on a proven mismatch; allow (unverified) when the identity is unknown.
        async function _verifyGroupSdp(peerWebid, sdp, role, event, current = () => true) {
            // A group co-member is identified on the wire by their account did (their
            // caller_webid), which is what getExpectedPeerDid resolves to a contact.
            const acctWebid = event?.caller_webid || peerWebid;
            const expectedDid = (await getExpectedPeerDid?.(null, { caller_webid: acctWebid, from_webid: acctWebid })) || '';
            if (!current()) return false;
            const verdict = await classifyPeerSdp({
                sdp,
                role,
                signatureB64: event?.fp_sig || '',
                signerDid: event?.fp_signer || '',
                expectedDid,
                deviceCert: event?.fp_cert || null,
                peerBindsCalls: getPeerBindsCalls?.(expectedDid) || false,
                // We are the intended recipient; a signature bound to any identity we
                // are known by verifies, with a legacy unbound fallback (R110 FIND-10).
                recipientDid: _ownRecipientDids(),
            });
            if (!current()) return false;
            const refuse = verdict === 'mismatch' || verdict === 'downgrade';
            // Per-peer, so one tile can read Verified while another reads Unverified.
            const st = verdict === 'verified' ? 'verified' : (refuse ? 'mismatch' : 'unverified');
            state._peerVerifyState[peerWebid] = st;
            _updatePeerVerifyBadge(peerWebid);
            if (verdict === 'verified') onPeerVerified?.(expectedDid);   // pin capability (R86)
            else if (verdict === 'downgrade') console.warn('proxion: group peer call refused — binding proof missing from a call-capable peer', expectedDid);
            // Refuse a proven mismatch/downgrade for THIS peer only (drop the one
            // connection); the rest of the mesh is unaffected. Unverifiable still connects.
            return !refuse;
        }

        // Reflect a group peer's verify state onto its video tile, if the tile exists.
        function _updatePeerVerifyBadge(peerWebid) {
            const tile = state.peerVideoElements[peerWebid];
            const badge = tile && tile.parentElement
                ? tile.parentElement.querySelector('.vw-peer-verified') : null;
            if (!badge) return;
            const st = state._peerVerifyState[peerWebid] || 'unverified';
            badge.textContent = st === 'verified' ? t('voice.verified') : t('voice.unverified');
            badge.dataset.state = st;
        }

        // Persistent per-peer video tile (created on first track, removed on leave).
        function _renderPeerVideo(webid, stream) {
            const grid = document.getElementById('voice-channel-videos');
            if (!grid) return;
            let el = state.peerVideoElements[webid];
            if (!el) {
                el = document.createElement('video');
                el.autoplay = true; el.playsInline = true; el.muted = true;
                el.className = 'vc-video-tile';
                el.dataset.vcWebid = webid;
                state.peerVideoElements[webid] = el;
                grid.appendChild(el);
            }
            el.srcObject = stream || null;
            el.play?.().catch(() => {});
            // Audio plays independently; show a video tile only while that
            // peer's camera or screen is actually sending.
            for (const tr of (stream ? stream.getVideoTracks() : [])) {
                tr.onmute = tr.onunmute = tr.onended = () => _syncPeerTiles();
            }
            _syncPeerTiles();
        }

        function _syncChannelControls() {
            const anyRemoteVideo = Object.values(state.peerVideoElements).some(el => {
                const s = el.srcObject;
                return !!s && s.getVideoTracks?.().some(tr => tr.readyState === 'live' && !tr.muted);
            });
            const hasLocalVideo = !!state._inVoiceChannel && !!state.videoEnabled;
            const isSharing = !!state._inVoiceChannel && !!(getIsSharing && getIsSharing());
            const fsBtn = document.getElementById('vc-fullscreen-btn');
            if (fsBtn) fsBtn.hidden = !(anyRemoteVideo || hasLocalVideo);
            const qualitySel = document.getElementById('vc-quality');
            if (qualitySel) qualitySel.hidden = !(anyRemoteVideo || hasLocalVideo || isSharing);
            const shareBtn = document.getElementById('voice-channel-screenshare-btn');
            if (shareBtn) {
                const canShare = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
                shareBtn.hidden = !canShare;
            }
        }

        function _updateChannelTitle() {
            const roomEl = document.getElementById('voice-channel-room-name');
            if (!roomEl) return;
            const roomId = state._inVoiceChannel;
            const view = getActiveView?.();
            const name = roomId ? (getRoomName?.(roomId) || (view?.id === roomId ? view?.name : '') || '') : '';
            roomEl.textContent = name;
            roomEl.hidden = !name;
        }

        function _syncPeerTiles() {
            const grid = document.getElementById('voice-channel-videos');
            let anyShown = false;
            for (const el of Object.values(state.peerVideoElements)) {
                const s = el.srcObject;
                const sending = !!s && s.getVideoTracks?.().some(tr => tr.readyState === 'live' && !tr.muted);
                el.style.display = sending ? '' : 'none';
                if (sending) anyShown = true;
            }
            if (grid) grid.style.display = (anyShown || (state._inVoiceChannel && state.videoEnabled)) ? 'flex' : 'none';
            _syncChannelControls();
        }

        async function resumeChannelAudio() {
            const epoch = _lifecycleEpoch, channel = state._inVoiceChannel;
            const results = await Promise.allSettled(Object.values(state.peerAudioElements).map(audio => audio.play?.()));
            if (epoch !== _lifecycleEpoch || channel !== state._inVoiceChannel) return;
            const button = document.getElementById('voice-channel-play-btn');
            if (button) {
                button.hidden = results.every(result => result.status === 'fulfilled');
                if (button.hidden && document.activeElement === button) document.getElementById('voice-channel-mute-btn')?.focus?.();
            }
        }

        function _addChannelParticipant(webid) {
            state._channelParticipants[webid] = { name: _callerDisplayName(webid), state: "connecting" };
            _showChannelPanel();
            _renderChannelPanel();
        }

        // Speaking detection (Phase J): one shared AudioContext + an AnalyserNode per
        // remote stream; a single throttled rAF loop samples levels and toggles the
        // .vc-speaking ring on each participant pill directly (no full re-render).
        const SELF = '__self__';   // _speaking key for our own microphone
        const _speaking = (() => {
            let ctx = null, raf = null, lastTick = 0;
            const nodes = {};  // webid -> { source, analyser, data }
            const THRESHOLD = 0.045;
            function setSpeaking(webid, on) {
                const pill = document.querySelector?.(webid === SELF
                    ? '#voice-channel-participants [data-vc-self]'
                    : '#voice-channel-participants [data-vc-webid="' + webid + '"]');
                if (pill) pill.classList.toggle('vc-speaking', on);
                // R81 Q3: also ring the participant's video tile (group) so the active
                // speaker is visible, not just their pill.
                const tile = document.querySelector?.(
                    '#voice-channel-videos [data-vc-webid="' + webid + '"]');
                if (tile) tile.classList.toggle('vc-speaking', on);
            }
            function loop() {
                if (raf) return;
                const tick = (ts) => {
                    if (Object.keys(nodes).length === 0) { raf = null; return; }
                    raf = requestAnimationFrame(tick);
                    if (ts - lastTick < 80) return;  // ~12 Hz
                    lastTick = ts;
                    for (const webid of Object.keys(nodes)) {
                        const n = nodes[webid];
                        n.analyser.getByteTimeDomainData(n.data);
                        setSpeaking(webid, audioLevel(n.data) > THRESHOLD);
                    }
                };
                raf = requestAnimationFrame(tick);
            }
            return {
                attach(webid, stream) {
                    try {
                        const AC = window.AudioContext || window.webkitAudioContext;
                        if (!AC || !stream) return;
                        if (!ctx) ctx = new AC();
                        this.detach(webid);
                        const source = ctx.createMediaStreamSource(stream);
                        const analyser = ctx.createAnalyser();
                        analyser.fftSize = 256;
                        source.connect(analyser);
                        nodes[webid] = { source, analyser, data: new Uint8Array(analyser.fftSize) };
                        loop();
                    } catch (_) {}
                },
                detach(webid) {
                    const n = nodes[webid];
                    if (n) { try { n.source.disconnect(); } catch (_) {} delete nodes[webid]; }
                    setSpeaking(webid, false);
                    if (Object.keys(nodes).length === 0) this.stopAll();
                },
                stopAll() {
                    for (const w of Object.keys(nodes)) {
                        try { nodes[w].source.disconnect(); } catch (_) {}
                        delete nodes[w];
                    }
                    if (raf) { cancelAnimationFrame(raf); raf = null; }
                    if (ctx) { try { ctx.close(); } catch (_) {} ctx = null; }
                },
            };
        })();

        function _removeChannelParticipant(webid) {
            delete state._channelParticipants[webid];
            if (Object.keys(state._channelParticipants).length === 0 && !state._inVoiceChannel) {
                _hideChannelPanel();
            } else {
                _renderChannelPanel();
            }
        }

        function _updateChannelParticipantUI(webid, connState) {
            // NB: param was named `state`, shadowing the voice-state cluster — so
            // `state._channelParticipants` read off the connState STRING and the
            // participant connection-status dot (green/amber/red) never updated,
            // making a failed/dropped peer connection invisible. Use connState.
            if (state._channelParticipants[webid]) {
                state._channelParticipants[webid].state = connState;
                _renderChannelPanel();
            }
        }

        // One tile per person in the channel: avatar, name, and state. Your own
        // tile comes first and shows your mute state; it has no data-vc-webid
        // (that attribute marks remote peers, which callers count). The avatar
        // rings while someone speaks (.vc-speaking, set by _speaking).
        function _renderChannelPanel() {
            const container = document.getElementById("voice-channel-participants");
            if (!container) return;
            const ok = "var(--color-success-soft)", warn = "var(--color-warning-soft)", bad = "var(--color-danger-soft)";
            const stateColor = { connected: ok, connecting: warn, checking: warn, completed: ok,
                                  disconnected: bad, failed: bad, closed: "var(--slate-600)" };
            // The status dot is colour-only; pair it with a word so the connection
            // state is not lost to colour-blind or screen-reader users.
            const stateWordKey = { connected: 'voice.peerState.connected', completed: 'voice.peerState.connected',
                                   connecting: 'voice.peerState.connecting', checking: 'voice.peerState.connecting',
                                   disconnected: 'voice.peerState.disconnected', failed: 'voice.peerState.failed',
                                   closed: 'voice.peerState.left' };
            const tile = (attrs, name, colorSeed, title, stateHtml, cls = "") =>
                `<div class="vc-tile${cls}" role="listitem" ${attrs} title="${escHtml(title)}">
                    <span class="vc-tile__avatar" style="background:${webidColor(colorSeed)}" aria-hidden="true">${escHtml(avatarInitial(name))}</span>
                    <span class="vc-tile__body"><span class="vc-tile__name" dir="auto">${escHtml(name)}</span>${stateHtml}</span>
                </div>`;
            let html = "";
            if (state._inVoiceChannel) {
                const me = getSelfWebId ? (getSelfWebId() || "") : "";
                const you = t('voice.you');
                const muted = !!state.isMuted;
                html += tile('data-vc-self="1"', you, me, muted ? `${you}: ${t('ui.muted')}` : you,
                    muted ? `<span class="vc-tile__state vc-tile__state--muted">${escHtml(t('ui.muted'))}</span>` : "",
                    muted ? " vc-tile--muted" : "");
            }
            html += Object.entries(state._channelParticipants).map(([webid, info]) => {
                const color = stateColor[info.state] || "var(--text-secondary)";
                const word = t(stateWordKey[info.state] || 'voice.peerState.unknown');
                return tile(`data-vc-webid="${escHtml(webid)}"`, info.name, webid,
                    `${nameWithIdTag(info.name, webid)}: ${word}`,
                    `<span class="vc-tile__state"><span class="vc-pill__dot" style="background:${color}" aria-hidden="true"></span>${escHtml(word)}</span>`);
            }).join("");
            container.innerHTML = html;
        }

        function _showChannelPanel() {
            const p = document.getElementById("voice-channel-panel");
            if (p) p.style.display = "flex";
            _updateChannelTitle();
            _syncChannelControls();
        }

        function _hideChannelPanel() {
            const p = document.getElementById("voice-channel-panel");
            if (p) p.style.display = "none";
            Object.keys(state._channelParticipants).forEach(k => delete state._channelParticipants[k]);
            _updateChannelTitle();
        }

        async function initWebRTC(certId, sessionId, isCaller = false, sdpOffer = null, withVideo = false) {
            if (useRoomChannel() && (state._inVoiceChannel || _joiningChannel)) { showToast(t('voice.channelBusy')); return; }
            if (isCaller && state._callState !== CallState.IDLE) return;
            state._mediaDenied = false;
            if (isCaller) { setCallState(CallState.CALLING); _startCallTimeout(); }
            const stamp = ++_startupEpoch, lifecycle = _lifecycleEpoch, actor = getSelfWebId?.(), callSocket = getSocket(), scope = getSessionId();
            const view = getActiveView() && { ...getActiveView() }, invite = state.currentCall;
            let pc = null;
            const current = () => stamp === _startupEpoch && lifecycle === _lifecycleEpoch
                && actor === getSelfWebId?.() && callSocket === getSocket() && scope === getSessionId() && (!pc || state.pc === pc);
            const retire = () => {
                if (stamp === _startupEpoch && (!pc || state.pc === pc)) hangupCleanup();
            };
            // The caller names the session, so its own hangup and the peer's
            // answer can be matched to it (the gateway used to mint one the
            // caller never learned).
            if (isCaller && !sessionId) sessionId = newCallSessionId();
            const iceServers = await _getIceServers(current);
            if (!current()) { retire(); return; }
            if (state.pc) {
                state.pc.close(); _cameraEpoch++;
                state._cameraTrack?.stop(); state._cameraTrack = null; state.videoEnabled = false;
            }
            pc = new RTCPeerConnection({ iceServers: iceServers });
            pc._proxionCertId = certId;
            state.pc = pc;
            state._pendingCandidates = [];
            state._pendingRemoteCandidates = [];
            state._remoteDescSet = false;
            state.currentCallSessionId = sessionId;
            state._verifyState = 'unverified';
            // The peer's ROUTABLE webid, so answer + ICE reach them across gateways
            // (the 1:1 session model only routes within one gateway). Caller: the DM
            // peer (a gateway-routable did). Callee: the caller's GATEWAY did, which is
            // what routes back; the caller's account did (caller_webid) is for identity
            // verification only and is NOT routable on this gateway. Same-gateway calls
            // have no caller_gateway and fall back to the (locally routable) account did.
            state._callPeerWebid = isCaller
                ? (view?.peerWebid || null)
                : ((invite && (invite.caller_gateway || invite.caller_webid))
                    || (view?.peerWebid || null));
            // The peer's ACCOUNT WebID, used ONLY to bind the DTLS-fingerprint signature
            // to its recipient (identity, not routing). Unlike _callPeerWebid above, this
            // never carries the caller_gateway did: cross-gateway the callee must bind its
            // answer to the caller's ACCOUNT WebID (caller_webid), because the caller
            // verifies the answer against its OWN WebID. Caller side: the DM peer's WebID,
            // which is what the callee verifies against as its self WebID. Same-gateway
            // both collapse to the account did, so 1:1 and pod paths are unchanged (CF1).
            state._callPeerIdentity = isCaller
                ? (view?.peerWebid || null)
                : ((invite && invite.caller_webid)
                    || (view?.peerWebid || null));

            const stream = await getMedia();
            if (!current()) { retire(); return; }
            // A caller with no microphone would start a call the other side can't
            // hear — abort cleanly instead of silently establishing a dead call.
            if (isCaller && !stream) {
                showToast(t('voice.micRequired'), "error");
                hangupCleanup();
                return;
            }
            // Media is attached PER ROLE below: the caller adds its audio track and a
            // video transceiver before the offer; the callee sets the remote offer
            // FIRST, then attaches to the offer's own transceivers. Attaching before
            // setRemoteDescription mis-associates m-lines and produces a recvonly
            // answer (the callee's media never reaches the caller).
            state.videoEnabled = false;
            state._cameraTrack = null;
            state.remoteStream = null;

            pc.ontrack = (event) => {
                if (!current()) return;
                // Build the remote stream from individual tracks: a track put in via
                // replaceTrack (camera, screen) carries NO MediaStream, so event.streams
                // is empty for it. Accumulating event.track ourselves is the robust path.
                if (!state.remoteStream) state.remoteStream = new MediaStream();
                try { state.remoteStream.addTrack(event.track); } catch (_) { /* dup */ }
                _renderVideo('vw-remote-video', state.remoteStream);
                _syncRemoteVideoVisibility();
                if (event.track) event.track.onmute = event.track.onunmute = event.track.onended = _syncRemoteVideoVisibility;
                setCallState(CallState.CONNECTED);
                _updateVerifyBadge();
                // Answered call: name the caller (the open view may be a room).
                const _inv = state.currentCall;
                const peerName = _inv && (_inv.caller_webid || _inv.caller_gateway)
                    ? _callerLabel(_inv.caller_webid, _inv._fromGateway ? _inv.caller_gateway : undefined)
                    : (getActiveView() ? (getActiveView().name || getActiveView().id || "") : "");
                const pn = document.getElementById("vw-peer-name");
                if (pn) pn.textContent = peerName || "";
            };

            pc.onicecandidate = (e) => {
                if (!current()) return;
                if (e.candidate) {
                    if (state._remoteDescSet) {
                        getSocket().send(JSON.stringify({
                            cmd: "ice_candidate",
                            cert_id: certId,
                            session_id: sessionId,
                            // Route by webid so ICE reaches a peer on another gateway.
                            target_webid: state._callPeerWebid || undefined,
                            candidate: e.candidate.candidate,
                            sdp_mid: e.candidate.sdpMid,
                            sdp_mline_index: e.candidate.sdpMLineIndex
                        }));
                    } else {
                        state._pendingCandidates.push(e.candidate);
                    }
                }
            };

            // A 1:1 call previously had no connection monitor: if ICE failed after
            // the call connected (network change, NAT rebind, peer crash), the timer
            // kept ticking over dead audio and the user was never told. "failed" is
            // the reliable signal — unlike the often-transient "disconnected" — that
            // it will not self-recover, so surface it and end the call cleanly.
            // _doHangup also signals the peer, so both sides tear down.
            pc.oniceconnectionstatechange = () => {
                if (!current()) return;
                if (state.pc && state.pc.iceConnectionState === "failed") {
                    // No relay + a failed call almost always means a restrictive network
                    // (symmetric NAT / firewall) with no direct path. Tell the user the
                    // actual fix rather than a dead-end "connection lost".
                    const needsRelay = !state._turnConfigured;
                    showToast(
                        needsRelay ? t('voice.noRelay') : t('voice.connectionLost'),
                        "error",
                        needsRelay && openCallSettings ? { action: { label: t('control.settings'), onClick: openCallSettings } } : undefined);
                    _doHangup();
                }
            };

            if (isCaller) {
                // Add our audio and a sendrecv video m-line, then (optionally) the
                // camera, then offer.
                if (stream) stream.getTracks().forEach(track => state.pc.addTrack(track, stream));
                const vt = state.pc.addTransceiver('video', { direction: 'sendrecv' });
                state._videoSender = vt.sender;
                _capSender(vt.sender);
                if (withVideo) { try { await toggleCamera(); } catch (_) {} }
                if (!current()) { retire(); return; }
                const offer = await pc.createOffer();
                if (!current()) { retire(); return; }
                await pc.setLocalDescription(offer);
                if (!current()) { retire(); return; }
                state.currentCallSessionId = sessionId;
                setCallState(CallState.CALLING);
                _startCallTimeout();
                const fp = await _signLocalFingerprint('offer');
                if (!current()) { retire(); return; }
                getSocket().send(JSON.stringify({
                    cmd: "voice_invite",
                    cert_id: certId,
                    session_id: sessionId,
                    target_webid: view?.peerWebid || null,
                    sdp_offer: offer.sdp,
                    ...fp,
                }));
            } else if (sdpOffer) {
                // Authenticate the media channel; refuse a proven identity mismatch (MitM).
                const verified = await _verifyPeerSdp(sdpOffer, 'offer', invite || {}, current, view);
                if (!current()) { retire(); return; }
                if (!verified) {
                    _doHangup();
                    return;
                }
                // Set the remote offer FIRST, then attach our media to the offer's OWN
                // transceivers via replaceTrack (addTrack can spawn a new m-line the
                // caller never offered, leaving that transceiver recvonly so our media
                // never reaches the caller). Force each to sendrecv.
                await _setRemoteAndDrainCandidates(sdpOffer, 'offer', current);
                if (!current()) { retire(); return; }
                const txs = state.pc.getTransceivers();
                const audioTx = txs.find(tt => tt.receiver && tt.receiver.track && tt.receiver.track.kind === 'audio');
                const videoTx = txs.find(tt => tt.receiver && tt.receiver.track && tt.receiver.track.kind === 'video');
                const audioTrack = stream ? stream.getAudioTracks()[0] : null;
                if (audioTx) {
                    try { audioTx.direction = 'sendrecv'; } catch (_) { /* older browsers */ }
                    if (audioTrack) { try { await audioTx.sender.replaceTrack(audioTrack); } catch (_) {} }
                    if (!current()) { retire(); return; }
                } else if (stream) {
                    stream.getTracks().forEach(track => state.pc.addTrack(track, stream));
                }
                // Adopt the offer's video transceiver as our sender, sendrecv, so the
                // camera can be turned on later without renegotiation.
                if (videoTx) {
                    try { videoTx.direction = 'sendrecv'; } catch (_) { /* older browsers */ }
                    state._videoSender = videoTx.sender;
                    _capSender(videoTx.sender);
                }
                const answer = await pc.createAnswer();
                if (!current()) { retire(); return; }
                await pc.setLocalDescription(answer);
                if (!current()) { retire(); return; }
                state.currentCallSessionId = sessionId;
                const fp = await _signLocalFingerprint('answer');
                if (!current()) { retire(); return; }
                getSocket().send(JSON.stringify({
                    cmd: "voice_answer",
                    cert_id: certId,
                    session_id: sessionId,
                    // Route by webid so the answer reaches a caller on another gateway.
                    target_webid: state._callPeerWebid || undefined,
                    sdp_answer: answer.sdp,
                    ...fp,
                }));
                setCallState(CallState.CONNECTED);
                startCallTimer();
            }
        }

        function startCallTimer() {
            _startStatsMonitor();
            state.callStartTime = Date.now();
            if (state.callTimerInterval) clearInterval(state.callTimerInterval);
            state.callTimerInterval = setInterval(() => {
                const s = Math.floor((Date.now() - state.callStartTime) / 1000);
                const mm = String(Math.floor(s / 60)).padStart(2, "0");
                const ss = String(s % 60).padStart(2, "0");
                const statusEl = document.getElementById("vw-status");
                if (statusEl) statusEl.textContent = t('voice.inCallTimer', { time: `${mm}:${ss}` });
            }, 1000);
        }

        function stopCallTimer() {
            if (state.callTimerInterval) { clearInterval(state.callTimerInterval); state.callTimerInterval = null; }
            state.callStartTime = null;
        }

        function stopRingTone() {
            if (state.ringOscillator) {
                try { state.ringOscillator.stop(); } catch(e) {}
                try { state.ringOscillator._ctx?.close(); } catch(e) {}   // one AudioContext per ring otherwise piles up
                state.ringOscillator = null;
            }
        }

        function playRingTone() {
            stopRingTone();
            try {
                const ctx = new AudioContext();
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.connect(gain); gain.connect(ctx.destination);
                osc.frequency.value = 440; gain.gain.value = 0.08;
                osc.start();
                state.ringOscillator = osc;
                osc._ctx = ctx;
                // Auto-stop after 30s, but only this tone, not a newer ring.
                setTimeout(() => { if (state.ringOscillator === osc) stopRingTone(); }, 30000);
            } catch(e) { console.warn("Ring tone failed", e); }
        }

        function hangupCleanup() {
            _cameraEpoch++; _lifecycleEpoch++; _startupEpoch++; _pendingMedia = null; _mediaOwner = null; _peerStarts.clear();
            if (state.pc) { state.pc.close(); state.pc = null; }
            if (state._remoteAudio) { try { state._remoteAudio.pause(); state._remoteAudio.srcObject = null; } catch (_) {} state._remoteAudio = null; }
            if (state.localStream) { state.localStream.getTracks().forEach(tr => tr.stop()); state.localStream = null; }
            // Release the camera and clear the video surfaces so the OS capture
            // indicator goes out and no self-view lingers after the call.
            if (state._cameraTrack) { try { state._cameraTrack.stop(); } catch (_) {} state._cameraTrack = null; }
            if (getIsSharing && getIsSharing()) { try { stopScreenShare(); } catch (_) {} }
            state.videoEnabled = false;
            state._videoSender = null;
            state.remoteStream = null;
            state._verifyState = 'unverified';
            _renderVideo('vw-local-video', null);
            _renderVideo('vw-remote-video', null);
            state._mediaDenied = false;
            _stopStatsMonitor();
            stopCallTimer();
            stopRingTone();
            _clearCallTimeout();
            state._pendingCandidates = [];
            state._pendingRemoteCandidates = [];
            state._remoteDescSet = false;
            state.isMuted = false;
            state.currentCallSessionId = null;
            if (state._ringTimer) { clearTimeout(state._ringTimer); state._ringTimer = null; }
            state.currentCall = null;
            const _banner = document.getElementById("voice-banner");
            if (_banner) _banner.style.display = "none";
            setCallState(CallState.IDLE);
            const muteBtn = document.getElementById("mute-btn");
            if (muteBtn) muteBtn.classList.remove("vw-muted");
            const vwPeer = document.getElementById("vw-peer-name");
            if (vwPeer) vwPeer.textContent = "";
            const vwStatus = document.getElementById("vw-status");
            if (vwStatus) vwStatus.textContent = t('voice.inCall');
        }

        function handleVoiceHangup(event) {
            // Only the active call may be torn down, and only by a hangup we can attribute
            // to it. The pod call-inbox is public-Append, so anyone who knows our WebID can
            // POST a forged hangup; the guards below MUST fail closed on a missing field so
            // a bare {"type":"voice_hangup"} cannot drop a live call.
            //
            //  - Gateway-relayed (_fromGateway): authenticated server-side and carrying the
            //    relaying gateway did (not the peer account webid), so it legitimately omits
            //    from_webid. Still bind it to the active session so a stale relay cannot end
            //    a newer call.
            //  - Pod-delivered with from_webid: a legit pod hangup stamps BOTH the sender's
            //    account webid (our peer) AND the session_id — require both.
            //  - Otherwise (no from_webid, not gateway): the only legitimate shape is the
            //    same-gateway hangup, which the authenticated gateway delivers carrying the
            //    session_id (a secret an outsider cannot read from a write-only inbox) and no
            //    webid. Require a matching session_id, so a hangup that proves nothing is
            //    rejected.
            // While ringing (not yet answered) the call's session is the invite's: the
            // caller cancelled, so stop ringing now rather than after the 30s timeout.
            const ringingSid = state._callState === CallState.RINGING && state.currentCall
                ? (state.currentCall.session_id || null) : null;
            const activeSid = state.currentCallSessionId || ringingSid;
            if (!activeSid) return;
            if (event._fromGateway) {
                if (event.session_id && event.session_id !== activeSid) return;
            } else if (event.from_webid) {
                if (event.session_id !== activeSid) return;
                if (state._callPeerWebid && event.from_webid !== state._callPeerWebid) return;
            } else {
                if (event.session_id !== activeSid) return;
            }
            const was = state._callState;
            const peer = ringingSid && state.currentCall ? state.currentCall.caller_webid : '';
            const peerGw = ringingSid && state.currentCall && state.currentCall._fromGateway
                ? state.currentCall.caller_gateway : undefined;
            if (state._callState !== CallState.IDLE) setCallState(CallState.ENDING);
            hangupCleanup();
            // Say why the call ended, so a caller is not left guessing.
            if (was === CallState.CALLING) {
                showToast(event.reason === 'busy' ? t('voice.busy')
                    : event.reason === 'peer_disconnected' ? t('voice.unavailable')
                        : t('voice.declined'));
            } else if (was === CallState.CONNECTED) {
                showToast(t('voice.ended'));
            } else if (was === CallState.RINGING) {
                showToast(t('voice.missedFrom', { peer: _callerDisplayName(peer || '', peerGw) }));
            }
        }

        // The gateway refused our call invite (throttled, not a contact, full).
        // The toast says why; this ends the "Calling..." state the invite left
        // behind, which otherwise sat there for 30 seconds with the mic open.
        const _INVITE_ERRORS = new Set(["call_too_frequent", "voice_invite_not_allowed",
            "voice_sessions_full", "too_many_active_invites", "voice_session_exists"]);
        function handleCallError(raw) {
            if (!_INVITE_ERRORS.has(raw) || state._callState !== CallState.CALLING) return false;
            setCallState(CallState.ENDING);
            hangupCleanup();
            return true;
        }

        function handleVoiceSignalRelay(event) {
            const st = event.signal_type;
            const sd = event.signal_data || {};
            // Signals arriving here come via the gateway's authenticated relay
            // (envelope-signed, sender-enforced), and from_webid is the relaying
            // GATEWAY did, not the peer's account webid. Mark them so the account-webid
            // binding below (which guards the untrusted pod call-inbox path) exempts them.
            const merged = { session_id: event.session_id, from_webid: event.from_webid, ...sd, _fromGateway: true };
            const isGroupPeer = event.from_webid && state.peerConnections[event.from_webid];
            if (st === "answer") {
                isGroupPeer ? handleGroupVoiceAnswer(merged) : handleVoiceAnswer(merged);
            } else if (st === "ice_candidate") {
                isGroupPeer ? handleGroupIceCandidate(merged) : handleIceCandidate(merged);
            } else if (st === "hangup") {
                handleVoiceHangup(merged);
            } else if (st === "offer") {
                // Cross-gateway group channel offer: auto-answer if we're in a channel
                if (state._inVoiceChannel && event.from_webid) {
                    _addChannelParticipant(event.from_webid);
                    initWebRTCForPeer(event.from_webid, event.session_id, false, sd.sdp_offer,
                        { session_id: event.session_id, caller_webid: sd.caller_webid,
                          fp_sig: sd.fp_sig, fp_signer: sd.fp_signer, fp_cert: sd.fp_cert })
                        .catch(console.warn);
                } else {
                    // Two DIFFERENT identities are needed here and must not be conflated:
                    //  - caller_webid: the caller's ACCOUNT did (sd.caller_webid), used to
                    //    VERIFY their identity against our contact roster.
                    //  - caller_gateway: the relaying GATEWAY did (event.from_webid), the
                    //    only identity that ROUTES the answer/ICE back across gateways
                    //    (peer-gateway mappings are keyed by gateway did, not account did).
                    showVoiceBanner({
                        ...merged,
                        caller_webid: sd.caller_webid || event.from_webid,
                        caller_gateway: event.from_webid,
                        sdp_offer: sd.sdp_offer,
                    });
                }
            }
        }

        function handleVoicePeerPresent(event) {
            _addChannelParticipant(event.peer_webid);
        }

        function handleVoicePeerJoined(event) {
            showToast(t('voice.peerJoined', { peer: _callerDisplayName(event.peer_webid) }), "info");
            _addChannelParticipant(event.peer_webid);
            // We are an existing member; call the new joiner (one offer per pair).
            initWebRTCForPeer(event.peer_webid, null, true).catch(console.warn);
            recapSenders();   // the mesh grew: re-divide each sender's bitrate budget
        }

        function handleVoicePeerLeft(event) {
            _peerStarts.delete(event.peer_webid);
            showToast(t('voice.peerLeft', { peer: _callerDisplayName(event.peer_webid) }), "info");
            const peerPc = state.peerConnections[event.peer_webid];
            if (peerPc) { try { peerPc.close(); } catch (_) {} delete state.peerConnections[event.peer_webid]; }
            const audio = state.peerAudioElements[event.peer_webid];
            if (audio) { try { audio.pause?.(); audio.remove?.(); } catch (_) {} audio.srcObject = null; delete state.peerAudioElements[event.peer_webid]; }
            const vtile = state.peerVideoElements[event.peer_webid];
            if (vtile) { try { vtile.srcObject = null; vtile.remove(); } catch (_) {} delete state.peerVideoElements[event.peer_webid]; }
            delete state._peerVideoSenders[event.peer_webid];
            delete state._channelSessionIds[event.peer_webid];
            delete state._peerRemoteStreams[event.peer_webid];
            delete state._peerVerifyState[event.peer_webid];
            _speaking.detach(event.peer_webid);
            _removeChannelParticipant(event.peer_webid);
            recapSenders();   // the mesh shrank: senders can reclaim bitrate
        }

        async function handleVoiceAnswer(event) {
            // Bind an untrusted (non-gateway) answer to the peer set at invite/offer time.
            // Once we know our peer, an answer over the public-Append pod call-inbox must
            // identify itself: a legit pod answer stamps the sender's account WebID (our
            // peer), while a same-gateway answer instead carries the session_id (a secret
            // an outsider cannot read from a write-only inbox). Reject one that names the
            // WRONG peer, or an unattributed one that proves neither — closing the fail-open
            // where an omitted from_webid bypassed the binding. Gateway-relayed answers
            // (_fromGateway) are authenticated server-side and exempt. This is an ADDITIONAL
            // gate on top of the fingerprint verification below, not a replacement.
            if (!event._fromGateway && state._callPeerWebid) {
                if (event.from_webid) {
                    if (event.from_webid !== state._callPeerWebid) return;
                } else if (event.session_id !== state.currentCallSessionId) {
                    return;
                }
            }
            if (state.pc) {
                const pc = state.pc, lifecycle = _lifecycleEpoch, session = state.currentCallSessionId;
                const actor = getSelfWebId?.(), socket = getSocket(), scope = getSessionId();
                const current = () => pc === state.pc && lifecycle === _lifecycleEpoch && session === state.currentCallSessionId
                    && actor === getSelfWebId?.() && socket === getSocket() && scope === getSessionId();
                // Authenticate the answerer's media channel before accepting it.
                const verified = await _verifyPeerSdp(event.sdp_answer, 'answer', event, current);
                if (!current()) return;
                if (!verified) { _doHangup(); return; }
                await _setRemoteAndDrainCandidates(event.sdp_answer, 'answer', current);
                if (!current()) return;
                _clearCallTimeout();
                setCallState(CallState.CONNECTED);
                startCallTimer();
            }
        }

        async function handleIceCandidate(event) {
            if (!state.pc) return;
            // Bind an untrusted (non-gateway) candidate to the peer set at invite/offer
            // time so an injected candidate cannot steer our connection. Once we know our
            // peer, a legit pod candidate stamps the sender's account WebID (our peer),
            // while a same-gateway candidate carries the session_id (a secret). Reject one
            // that names the WRONG peer, or an unattributed one that proves neither —
            // closing the fail-open where an omitted from_webid bypassed the binding.
            // Gateway-relayed candidates (_fromGateway) are authenticated server-side and
            // exempt.
            if (!event._fromGateway && state._callPeerWebid) {
                if (event.from_webid) {
                    if (event.from_webid !== state._callPeerWebid) return;
                } else if (event.session_id !== state.currentCallSessionId) {
                    return;
                }
            }
            const cand = {
                candidate: event.candidate,
                sdpMid: event.sdp_mid,
                sdpMLineIndex: event.sdp_mline_index
            };
            // Buffer until the remote description is set, else addIceCandidate throws
            // and the candidate (possibly the only srflx/relay one) is lost. Flushed
            // by _setRemoteAndDrainCandidates. Matters over the pod, where signals can
            // arrive out of order.
            if (!state._remoteDescSet) {
                state._pendingRemoteCandidates.push(cand);
                return;
            }
            try { await state.pc.addIceCandidate(cand); }
            catch (e) { console.warn("ICE error", e); }
        }

        async function handleGroupVoiceAnswer(event) {
            const peerPc = state.peerConnections[event.from_webid];
            if (!peerPc) return;
            const lifecycle = _lifecycleEpoch, actor = getSelfWebId?.(), socket = getSocket(), scope = getSessionId();
            const current = () => peerPc === state.peerConnections[event.from_webid] && lifecycle === _lifecycleEpoch
                && actor === getSelfWebId?.() && socket === getSocket() && scope === getSessionId();
            // Authenticate the answerer's media channel where identity is known.
            const verified = await _verifyGroupSdp(event.from_webid, event.sdp_answer, 'answer', event, current);
            if (!current()) return;
            if (!verified) {
                try { peerPc.close(); } catch (_) {}
                delete state.peerConnections[event.from_webid];
                _removeChannelParticipant(event.from_webid);
                return;
            }
            try {
                await peerPc.setRemoteDescription({ type: "answer", sdp: event.sdp_answer });
                if (!current()) return;
                peerPc._proxionRemoteReady = true;
                for (const candidate of (peerPc._proxionGroupCandidates || []).splice(0)) {
                    if (!current()) return;
                    try { await peerPc.addIceCandidate(candidate); } catch (_) { /* stale candidate */ }
                }
                _updateChannelParticipantUI(event.from_webid, "connected");
            } catch (e) { console.warn("group answer error", e); }
        }

        async function handleGroupIceCandidate(event) {
            const peerPc = state.peerConnections[event.from_webid];
            if (!peerPc) return;
            const candidate = { candidate: event.candidate, sdpMid: event.sdp_mid, sdpMLineIndex: event.sdp_mline_index };
            if (!peerPc._proxionRemoteReady) {
                const pending = peerPc._proxionGroupCandidates ||= [];
                if (pending.length < 100) pending.push(candidate);
                return;
            }
            try { await peerPc.addIceCandidate(candidate); }
            catch (e) { console.warn('group ICE error', e); }
        }

        function _doHangup() {
            // End-call while still ringing is a decline: tell the caller.
            if (state._callState === CallState.RINGING && !state.currentCallSessionId) _rejectInvite(state.currentCall, 'declined');
            setCallState(CallState.ENDING);
            if (state.currentCallSessionId && getSocket() && getSocket().readyState === WebSocket.OPEN) {
                getSocket().send(JSON.stringify({cmd: "voice_hangup", session_id: state.currentCallSessionId, target_webid: state._callPeerWebid || undefined}));
            }
            hangupCleanup();
        }

    return {
        toggleCallStage,
        state,
        resumeChannelAudio,
        initWebRTC,
        initWebRTCForPeer,
        _getIceServers,
        testConnectivity,
        getMedia,
        recoverLocalAudio,
        toggleCamera,
        recapSenders,
        getQualityProfile,
        setQualityProfile,
        getTurnCredentials,
        handleVoiceAnswer,
        handleIceCandidate,
        handleGroupVoiceAnswer,
        handleGroupIceCandidate,
        handleVoicePeerJoined,
        handleVoicePeerPresent,
        handleVoicePeerLeft,
        handleVoiceSignalRelay,
        showVoiceBanner,
        handleVoiceUnavailable,
        handleVoiceHangup,
        handleCallError,
        declineCall,
        hangupCleanup,
        joinVoice,
        leaveVoiceChannel,
        _addChannelParticipant,
        _removeChannelParticipant,
        _updateChannelParticipantUI,
        _renderChannelPanel,
        _showChannelPanel,
        _hideChannelPanel,
        setCallState,
        startCallTimer,
        stopCallTimer,
        _startCallTimeout,
        _clearCallTimeout,
        playRingTone,
        stopRingTone,
        _callerDisplayName,
        _callerLabel,
        _setRemoteAndDrainCandidates,
        updateVoiceChannels,
        setVoiceChannelState,
        _doHangup,
        _updateCallUI,
    };
}
