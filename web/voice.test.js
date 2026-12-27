import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createVoice, CallState, audioLevel, micFailureMessage } from './voice.js';
import { extractFingerprint, verifyFingerprint, ed25519PubToDid } from './callsec.js';

describe('audioLevel (speaking detection)', () => {
  it('is ~0 for silence (all samples at the 128 midpoint)', () => {
    expect(audioLevel(new Uint8Array(256).fill(128))).toBeCloseTo(0, 5);
  });
  it('rises with amplitude and exceeds the speaking threshold for loud audio', () => {
    const quiet = new Uint8Array(256).map((_, i) => 128 + (i % 2 ? 4 : -4));   // tiny wobble
    const loud  = new Uint8Array(256).map((_, i) => (i % 2 ? 255 : 0));         // full-scale
    expect(audioLevel(loud)).toBeGreaterThan(audioLevel(quiet));
    expect(audioLevel(loud)).toBeGreaterThan(0.045);   // over the detector threshold
    expect(audioLevel(quiet)).toBeLessThan(0.045);
  });
  it('handles empty/missing input', () => {
    expect(audioLevel(new Uint8Array(0))).toBe(0);
    expect(audioLevel(null)).toBe(0);
  });
});

// DOM stub: getElementById returns a fake element so DOM-touching helpers
// (channel panel, leave button) don't throw in the node test env.
beforeEach(() => {
  const els = {};
  const mkEl = () => {
    const attrs = {}, classes = new Set();
    return {
      id: '', style: {}, textContent: '', innerHTML: '',
      dataset: {}, srcObject: null, muted: false, hidden: false,
      classList: {
        toggle(c, on) { if (on === undefined) { classes.has(c) ? classes.delete(c) : classes.add(c); } else if (on) classes.add(c); else classes.delete(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      querySelectorAll: () => [], appendChild() {}, remove() {},
      setAttribute(k, v) { attrs[k] = String(v); },
      removeAttribute(k) { delete attrs[k]; },
      getAttribute(k) { return k in attrs ? attrs[k] : null; },
      play() { return Promise.resolve(); },
      setProperty() {}, addEventListener() {},
    };
  };
  global.document = {
    getElementById: (id) => (els[id] ||= mkEl()),
    createElement: () => mkEl(),
    body: { appendChild() {}, prepend() {} },
  };
});

// A minimal RTCPeerConnection so initWebRTC runs to completion. Every test that
// reaches initWebRTC installs it itself: relying on an earlier test to have set
// the global made results depend on run order.
function installRTC() {
  class FakePC {
    constructor() { this.iceConnectionState = 'new'; }
    addTrack() {}
    addTransceiver() { return { sender: { replaceTrack() { return Promise.resolve(); } } }; }
    getSenders() { return []; }
    async createOffer() { return { type: 'offer', sdp: 'o' }; }
    async createAnswer() { return { type: 'answer', sdp: 'a' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    restartIce() {}
    close() {}
  }
  global.RTCPeerConnection = FakePC;
  global.WebSocket = { OPEN: 1 };
}

function makeVoice(over = {}) {
  const sent = [];
  const socket = { send: (s) => sent.push(JSON.parse(s)), readyState: 1 };
  const voice = createVoice({
    showToast: over.showToast ?? (() => {}), renderMessage: () => {}, showOsNotification: () => {},
    sendCmd: () => {}, playNotificationSound: () => {}, normalizeRelayThreadId: (e) => e,
    stopScreenShare: over.stopScreenShare || (() => {}),
    getSocket: () => over.socket ?? socket, getActiveView: () => over.activeView ?? null, getSessionId: over.getSessionId,
    getSelfWebId: () => 'did:key:zSelf', getTurnUrl: () => null, getTurnSecret: () => null,
    getLocalDmPeers: () => over.localDmPeers ?? {}, getCurrentRoomMembers: () => over.members ?? [],
    getContactName: (did) => (over.contacts || {})[did] || '',
    getRoomName: over.getRoomName,
    getIsSharing: over.getIsSharing || (() => false),
    getScreenStream: over.getScreenStream,
    getExpectedPeerDid: over.getExpectedPeerDid || (() => over.expectedPeerDid ?? ''),
    getDeviceCert: () => over.deviceCert ?? null,
    getPeerBindsCalls: () => over.peerBindsCalls ?? false,
    onPeerVerified: over.onPeerVerified ?? (() => {}),
    getUserRelay: () => over.userRelay ?? null,
    // Default relay is off unless a test opts in.
    getUseDefaultRelay: () => over.useDefaultRelay ?? false,
    joinRoomChannel: over.joinRoomChannel, leaveRoomChannel: over.leaveRoomChannel,
    onRoomChannelReady: over.onRoomChannelReady,
    openCallSettings: over.openCallSettings,
  });
  return { voice, sent };
}

describe('video quality (R81 P2)', () => {
  function mockSender() {
    return {
      _p: { encodings: [{}] },
      replaceTrack: () => Promise.resolve(),
      getParameters() { return this._p; },
      setParameters(p) { this._p = p; return Promise.resolve(); },
    };
  }

  it('setQualityProfile persists and re-caps live senders', async () => {
    const store = {};
    global.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } };
    const { voice } = makeVoice();
    const s = mockSender();
    voice.state._videoSender = s;              // a live 1:1 sender
    voice.setQualityProfile('saver');
    await new Promise((r) => setTimeout(r, 0));
    expect(store['proxion_call_quality']).toBe('saver');
    // 1:1 saver ceiling is 300 kbps.
    expect(s._p.encodings[0].maxBitrate).toBe(300000);
    voice.setQualityProfile('high');
    await new Promise((r) => setTimeout(r, 0));
    expect(s._p.encodings[0].maxBitrate).toBe(2500000);
  });
});

describe('CallState enum', () => {
  it('is a frozen set of states', () => {
    expect(CallState.IDLE).toBe('idle');
    expect(Object.isFrozen(CallState)).toBe(true);
  });
});

describe('joinVoice / leaveVoiceChannel', () => {
  it('releases native channel capture even after its gateway socket has closed', () => {
    const socket = { readyState: 3, send: vi.fn(() => { throw Error('closed'); }) }, stop = vi.fn();
    const { voice } = makeVoice({ socket }); voice.state._inVoiceChannel = 'room';
    voice.state.localStream = { getTracks: () => [{ stop }] };
    expect(() => voice.leaveVoiceChannel()).not.toThrow(); expect(stop).toHaveBeenCalledOnce();
    expect(socket.send).not.toHaveBeenCalled(); expect(voice.state._inVoiceChannel).toBeNull();
  });
  it('plays group audio independently of a dormant video track', async () => {
    installRTC(); const previous = global.MediaStream;
    global.MediaStream = class {
      constructor(tracks = []) { this.tracks = [...tracks]; }
      addTrack(track) { if (!this.tracks.includes(track)) this.tracks.push(track); }
      getTracks() { return this.tracks; }
      getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
      getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
    };
    const { voice } = makeVoice();
    try {
      voice.state._inVoiceChannel = 'room'; voice.state.localStream = { getTracks: () => [{ stop() {} }] };
      await voice.initWebRTCForPeer('bob', 'pair', true);
      const audio = { kind: 'audio' }, video = { kind: 'video', muted: true };
      voice.state.peerConnections.bob.ontrack({ track: audio });
      voice.state.peerConnections.bob.ontrack({ track: video });
      expect(voice.state.peerAudioElements.bob.srcObject.getTracks()).toEqual([audio]);
      expect(voice.state.peerVideoElements.bob.muted).toBe(true);
      voice.leaveVoiceChannel(); expect(voice.state.peerAudioElements).toEqual({});
    } finally { voice.leaveVoiceChannel(); if (previous === undefined) delete global.MediaStream; else global.MediaStream = previous; }
  });
  it('keeps Enable sound available until all blocked playback can resume', async () => {
    const { voice } = makeVoice(); voice.state._inVoiceChannel = 'room';
    voice.state.peerAudioElements.bob = { play: vi.fn().mockRejectedValueOnce(Error('blocked')).mockResolvedValue(undefined) };
    await voice.resumeChannelAudio(); expect(document.getElementById('voice-channel-play-btn').hidden).toBe(false);
    await voice.resumeChannelAudio(); expect(document.getElementById('voice-channel-play-btn').hidden).toBe(true);
    voice.leaveVoiceChannel();
  });
  it('adopts offered group video and audio senders before answering', async () => {
    installRTC();
    const order = [], audioTrack = { kind: 'audio', stop() {} }, camera = { kind: 'video' };
    const audio = { direction: 'recvonly', receiver: { track: { kind: 'audio' } }, sender: { replaceTrack: vi.fn(async () => order.push('audio')) } };
    const video = { direction: 'recvonly', receiver: { track: { kind: 'video' } }, sender: { replaceTrack: vi.fn(async () => order.push('video')) } };
    const Native = global.RTCPeerConnection;
    global.RTCPeerConnection = class extends Native {
      async setRemoteDescription() { order.push('remote'); this.remote = true; }
      getTransceivers() { return this.remote ? [audio, video] : []; }
      addTransceiver() { throw Error('Must adopt the offered video m-line'); }
      async createAnswer() { order.push('answer'); return { type: 'answer', sdp: 'answer' }; }
    };
    const { voice } = makeVoice(); voice.state._inVoiceChannel = 'room';
    voice.state.localStream = { getTracks: () => [audioTrack], getAudioTracks: () => [audioTrack] };
    voice.state.videoEnabled = true; voice.state._cameraTrack = camera;
    await voice.initWebRTCForPeer('bob', 'pair', false, 'offer');
    expect(order).toEqual(['remote', 'audio', 'video', 'answer']);
    expect(voice.state._peerVideoSenders.bob).toBe(video.sender);
    expect(video.direction).toBe('sendrecv'); expect(video.sender.replaceTrack).toHaveBeenCalledWith(camera);
    voice.leaveVoiceChannel();
  });
  it('buffers group ICE until the authenticated answer installs its remote description', async () => {
    const { voice } = makeVoice();
    const pc = { setRemoteDescription: vi.fn(async () => {}), addIceCandidate: vi.fn(async () => {}), _proxionGroupCandidates: [] };
    voice.state.peerConnections.bob = pc;
    await voice.handleGroupIceCandidate({ from_webid: 'bob', candidate: 'first' });
    expect(pc.addIceCandidate).not.toHaveBeenCalled();
    await voice.handleGroupVoiceAnswer({ from_webid: 'bob', sdp_answer: 'answer' });
    expect(pc.setRemoteDescription).toHaveBeenCalledOnce();
    expect(pc.addIceCandidate).toHaveBeenCalledWith(expect.objectContaining({ candidate: 'first' }));
  });
  it('joinVoice sends the join command and records the channel', async () => {
    const { voice, sent } = makeVoice();
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };  // skip getUserMedia
    await voice.joinVoice('room-1');
    expect(sent).toContainEqual({ cmd: 'join_voice_channel', room_id: 'room-1' });
    expect(voice.state._inVoiceChannel).toBe('room-1');
  });
  it('joinVoice does not join without a microphone, and says why', async () => {
    const toasts = [];
    const { voice, sent } = makeVoice({ showToast: (m) => toasts.push(m) });
    const md = global.navigator?.mediaDevices;
    Object.defineProperty(global, 'navigator', { configurable: true, value: {
      ...(global.navigator || {}), mediaDevices: { getUserMedia: () => Promise.reject(new Error('denied')) } } });
    try {
      await voice.joinVoice('room-1');
    } finally {
      Object.defineProperty(global, 'navigator', { configurable: true, value: { ...(global.navigator || {}), mediaDevices: md } });
    }
    expect(sent).toHaveLength(0);
    expect(voice.state._inVoiceChannel).toBeFalsy();
    expect(toasts).toContain('voice.micRequired');
  });
  it.each(['full', 'unavailable'])('a failed browser %s join stops capture and remains retryable', async reason => {
    const stop = vi.fn(), joinRoomChannel = vi.fn(async () => ({ ok: false, reason }));
    const { voice, sent } = makeVoice({ joinRoomChannel });
    voice.state.localStream = { getTracks: () => [{ stop }] };
    await voice.joinVoice('room');
    expect(stop).toHaveBeenCalledOnce(); expect(voice.state.localStream).toBeNull();
    expect(voice.state._inVoiceChannel).toBeNull(); expect(sent).toEqual([]);
    expect(document.getElementById('join-voice-btn').disabled).toBe(false);
  });
  it('leaving during a pending browser join releases capture before the network finishes', async () => {
    let finish;
    const joinRoomChannel = vi.fn(() => new Promise(resolve => { finish = resolve; })), stop = vi.fn();
    const { voice } = makeVoice({ joinRoomChannel, leaveRoomChannel: vi.fn() });
    voice.state.localStream = { getTracks: () => [{ stop }] };
    const pending = voice.joinVoice('room'); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    voice.leaveVoiceChannel(); expect(stop).toHaveBeenCalledOnce(); expect(voice.state.localStream).toBeNull();
    finish({ ok: true }); await pending; expect(voice.state._inVoiceChannel).toBeNull();
  });
  it('a browser join waits for confirmed storage before opening its media panel', async () => {
    let finish;
    const ready = vi.fn(), { voice, sent } = makeVoice({ joinRoomChannel: () => new Promise(resolve => { finish = resolve; }), onRoomChannelReady: ready });
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };
    const joining = voice.joinVoice('room'); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(voice.state._inVoiceChannel).toBeNull(); expect(ready).not.toHaveBeenCalled();
    finish({ ok: true }); await joining;
    expect(voice.state._inVoiceChannel).toBe('room'); expect(ready).toHaveBeenCalledOnce(); expect(sent).toEqual([]);
    voice.leaveVoiceChannel();
  });
  it('leaveVoiceChannel sends leave, clears channel, closes peers, resets camera/screenshare buttons and hides video controls', () => {
    const { voice, sent } = makeVoice({ getRoomName: (id) => (id === 'room-1' ? 'General' : '') });
    const camBtn = document.getElementById('voice-channel-camera-btn');
    const shareBtn = document.getElementById('voice-channel-screenshare-btn');
    const fsBtn = document.getElementById('vc-fullscreen-btn');
    const qualSel = document.getElementById('vc-quality');
    const roomNameEl = document.getElementById('voice-channel-room-name');
    voice.state._inVoiceChannel = 'room-1';
    voice._showChannelPanel();
    expect(roomNameEl.textContent).toBe('General');
    expect(roomNameEl.hidden).toBe(false);
    expect(fsBtn.hidden).toBe(true);
    expect(qualSel.hidden).toBe(true);
    camBtn.setAttribute('aria-pressed', 'true');
    camBtn.classList.add('vw-active');
    shareBtn.setAttribute('aria-pressed', 'true');
    shareBtn.classList.add('vw-sharing');
    const closed = vi.fn();
    voice.state.peerConnections['did:key:zBob'] = { close: closed };
    voice.leaveVoiceChannel();
    expect(sent).toContainEqual({ cmd: 'leave_voice_channel', room_id: 'room-1' });
    expect(voice.state._inVoiceChannel).toBe(null);
    expect(closed).toHaveBeenCalled();
    expect(Object.keys(voice.state.peerConnections)).toHaveLength(0);
    expect(camBtn.getAttribute('aria-pressed')).toBe('false');
    expect(camBtn.classList.contains('vw-active')).toBe(false);
    expect(shareBtn.getAttribute('aria-pressed')).toBe('false');
    expect(shareBtn.classList.contains('vw-sharing')).toBe(false);
    expect(roomNameEl.textContent).toBe('');
    expect(roomNameEl.hidden).toBe(true);
  });
  it('joinVoice attaches a Retry action when room voice is unavailable', async () => {
    const toasts = [];
    const joinRoomChannel = vi.fn(async () => ({ ok: false, reason: 'unavailable' }));
    const { voice } = makeVoice({
      joinRoomChannel,
      showToast: (m, kind, opts) => toasts.push({ m, kind, opts }),
    });
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };
    await voice.joinVoice('room-retry');
    const hit = toasts.find(entry => entry.m === 'voice.roomUnavailable');
    expect(hit).toBeTruthy();
    expect(hit.kind).toBe('error');
    expect(hit.opts?.action?.label).toBe('btn.retry');
  });
  it('leaveVoiceChannel is a no-op when not in a channel', () => {
    const { voice, sent } = makeVoice();
    voice.leaveVoiceChannel();
    expect(sent).toHaveLength(0);
  });
});

describe('channel participant tracking', () => {
  it('adds and removes participants in state', () => {
    const { voice } = makeVoice();
    voice._addChannelParticipant('did:key:zBob');
    expect(voice.state._channelParticipants['did:key:zBob']).toBeTruthy();
    voice._removeChannelParticipant('did:key:zBob');
    expect(voice.state._channelParticipants['did:key:zBob']).toBeUndefined();
  });

  it('updates a participant connection-state (regression: param no longer shadows cluster state)', () => {
    const { voice } = makeVoice();
    voice._addChannelParticipant('did:key:zBob');
    voice._updateChannelParticipantUI('did:key:zBob', 'failed');
    expect(voice.state._channelParticipants['did:key:zBob'].state).toBe('failed');
    voice._updateChannelParticipantUI('did:key:zBob', 'connected');
    expect(voice.state._channelParticipants['did:key:zBob'].state).toBe('connected');
  });
});

describe('handleVoicePeerLeft cleanup', () => {
  it('closes and forgets the departed peer', () => {
    const { voice } = makeVoice();
    const closed = vi.fn();
    voice.state.peerConnections['did:key:zBob'] = { close: closed };
    voice.state.peerAudioElements['did:key:zBob'] = { srcObject: {} };
    voice._addChannelParticipant('did:key:zBob');
    voice.handleVoicePeerLeft({ peer_webid: 'did:key:zBob' });
    expect(closed).toHaveBeenCalled();
    expect(voice.state.peerConnections['did:key:zBob']).toBeUndefined();
    expect(voice.state._channelParticipants['did:key:zBob']).toBeUndefined();
  });
});

describe('ICE-failure handling (silent-drop regressions)', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('the caller names the session it invites with', async () => {
    installRTC();
    const { voice, sent } = makeVoice();
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };
    await voice.initWebRTC('cert1', null, true);
    const invite = sent.find((m) => m.cmd === 'voice_invite');
    expect(invite.session_id).toMatch(/^[0-9a-f]{32}$/);
    expect(voice.state.currentCallSessionId).toBe(invite.session_id);
  });

  it('1:1 call: ICE "failed" surfaces a toast and hangs up (was fully silent)', async () => {
    installRTC();
    const toasts = [];
    const { voice, sent } = makeVoice({ showToast: (m) => toasts.push(m) });
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };  // skip getUserMedia

    await voice.initWebRTC('cert1', 'sess1', true);
    expect(sent.some((m) => m.cmd === 'voice_invite')).toBe(true);

    const pc = voice.state.pc;
    pc.iceConnectionState = 'failed';
    pc.oniceconnectionstatechange();

    expect(toasts.length).toBeGreaterThan(0);
    expect(sent.some((m) => m.cmd === 'voice_hangup')).toBe(true);
  });

  it('1:1 call: with no relay, the failure toast points at the real fix with a sticky Settings action', async () => {
    installRTC();
    const toasts = [];
    const openCallSettings = vi.fn();
    // Disable the default public relay to exercise the genuinely-no-relay path.
    const { voice } = makeVoice({ showToast: (m, kind, opts) => toasts.push({ m, kind, opts }), useDefaultRelay: false, openCallSettings });
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };

    await voice.initWebRTC('cert1', 'sess1', true);   // no fetch, no client TURN → STUN only
    expect(voice.state._turnConfigured).toBe(false);

    const pc = voice.state.pc;
    pc.iceConnectionState = 'failed';
    pc.oniceconnectionstatechange();

    // The no-relay variant (key returned verbatim since no locale is loaded in tests).
    const hit = toasts.find((entry) => entry.m === 'voice.noRelay');
    expect(hit).toBeTruthy();
    expect(hit.kind).toBe('error');
    expect(hit.opts?.action?.label).toBe('control.settings');
    hit.opts.action.onClick();
    expect(openCallSettings).toHaveBeenCalledOnce();
    expect(toasts.some((entry) => entry.m === 'voice.connectionLost')).toBe(false);
  });

  it('group voice channel: with no relay, ICE failure attaches a sticky Settings action', async () => {
    installRTC();
    const toasts = [];
    const openCallSettings = vi.fn();
    const { voice } = makeVoice({ showToast: (m, kind, opts) => toasts.push({ m, kind, opts }), useDefaultRelay: false, openCallSettings });
    voice.state._inVoiceChannel = 'room1';
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };

    const peerPc = await voice.initWebRTCForPeer('did:key:zPeer', 'sess-g', true);
    expect(voice.state._turnConfigured).toBe(false);
    peerPc.iceConnectionState = 'failed';
    peerPc.oniceconnectionstatechange();

    const hit = toasts.find((entry) => entry.m === 'voice.noRelay');
    expect(hit).toBeTruthy();
    expect(hit.kind).toBe('error');
    expect(hit.opts?.action?.label).toBe('control.settings');
    hit.opts.action.onClick();
    expect(openCallSettings).toHaveBeenCalledOnce();
  });

  it('1:1 call: REFUSES a tampered media channel (bound signer, bad fingerprint sig)', async () => {
    installRTC();
    const toasts = [];
    // The contact IS the signer (signerDid === the identity we expect), but the
    // fingerprint signature does not check out: a relay swapped the DTLS fingerprint.
    // That is the one case we refuse.
    const peer = 'did:key:zPeer';
    const { voice, sent } = makeVoice({ showToast: (m) => toasts.push(m), expectedPeerDid: peer });
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };
    await voice.initWebRTC('cert1', 'sess1', true);

    const answerSdp = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';
    await voice.handleVoiceAnswer({ sdp_answer: answerSdp, fp_sig: 'not-a-valid-signature', fp_signer: peer });

    // The call is refused: the user is told, and the session is torn down (cleanup
    // resets _verifyState, so the observable signals are the toast and the hangup).
    expect(toasts).toContain('voice.identityUnverified');
    expect(sent.some((m) => m.cmd === 'voice_hangup')).toBe(true);
    expect(voice.state._callState).not.toBe(CallState.CONNECTED);
  });

  it('1:1 call: a call-CAPABLE peer whose answer has no binding proof is refused (downgrade)', async () => {
    installRTC();
    const toasts = [];
    // We know this contact binds calls (a pin or cert marker), so an answer stripped of
    // its binding proof is a downgrade, not a legacy client: refuse it.
    const { voice, sent } = makeVoice({
      showToast: (m) => toasts.push(m), expectedPeerDid: 'did:key:zPeer', peerBindsCalls: true,
    });
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };
    await voice.initWebRTC('cert1', 'sess1', true);

    const answerSdp = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';
    await voice.handleVoiceAnswer({ sdp_answer: answerSdp, fp_sig: '', fp_signer: '' });

    expect(toasts).toContain('voice.identityUnverified');
    expect(sent.some((m) => m.cmd === 'voice_hangup')).toBe(true);
    expect(voice.state._callState).not.toBe(CallState.CONNECTED);
  });

  it('1:1 call: the SAME stripped answer connects (Unverified) for a non-capable peer', async () => {
    installRTC();
    const { voice } = makeVoice({ expectedPeerDid: 'did:key:zPeer', peerBindsCalls: false });
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };
    await voice.initWebRTC('cert1', 'sess1', true);

    const answerSdp = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';
    await voice.handleVoiceAnswer({ sdp_answer: answerSdp, fp_sig: '', fp_signer: '' });

    expect(voice.state._verifyState).toBe('unverified');
    expect(voice.state._callState).toBe(CallState.CONNECTED);   // allowed, not refused
  });

  it('1:1 call: an UNKNOWN peer (no expected identity) still connects, marked unverified', async () => {
    installRTC();
    const { voice } = makeVoice({ expectedPeerDid: '' });   // we do not know this peer
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };
    await voice.initWebRTC('cert1', 'sess1', true);

    const answerSdp = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';
    await voice.handleVoiceAnswer({ sdp_answer: answerSdp, fp_sig: '', fp_signer: '' });

    expect(voice.state._verifyState).toBe('unverified');   // allowed, not refused
    expect(voice.state._callState).toBe(CallState.CONNECTED);
  });

  it('group call: the CALLER side rebuilds the peer on ICE "failed" (was a no-op restartIce)', async () => {
    installRTC();
    const { voice, sent } = makeVoice();
    voice.state._inVoiceChannel = 'room1';
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };

    await voice.initWebRTCForPeer('did:key:zBob', 'sess1', /* isCaller */ true);
    const inviteCount = () => sent.filter((m) => m.cmd === 'voice_invite').length;
    expect(inviteCount()).toBe(1);

    const pc = voice.state.peerConnections['did:key:zBob'];
    pc.iceConnectionState = 'failed';
    pc.oniceconnectionstatechange();
    await flush();

    expect(inviteCount()).toBe(2);                       // re-invited → real ICE restart
    expect(voice.state.peerConnections['did:key:zBob']._proxionReconnects).toBe(1);
  });

  it('group call: the CALLEE side does NOT re-invite on failure (avoids glare)', async () => {
    installRTC();
    const { voice, sent } = makeVoice();
    voice.state._inVoiceChannel = 'room1';
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };

    await voice.initWebRTCForPeer('did:key:zBob', 'sess1', /* isCaller */ false, 'remote-offer');
    expect(sent.some((m) => m.cmd === 'voice_answer')).toBe(true);
    expect(sent.some((m) => m.cmd === 'voice_invite')).toBe(false);

    const pc = voice.state.peerConnections['did:key:zBob'];
    pc.iceConnectionState = 'failed';
    pc.oniceconnectionstatechange();
    await flush();

    expect(sent.some((m) => m.cmd === 'voice_invite')).toBe(false);   // still no invite
  });
});

describe('inbound signal binding (pod call-inbox is untrusted)', () => {
  function inActiveCall(voice, { session = 'sess1', peer = 'did:key:zPeer' } = {}) {
    voice.state.currentCallSessionId = session;
    voice.state._callPeerWebid = peer;
    voice.setCallState(CallState.CALLING);      // IDLE → CALLING → CONNECTED (valid path)
    voice.setCallState(CallState.CONNECTED);
  }
  const stillUp = (voice, session = 'sess1') =>
    voice.state.currentCallSessionId === session && voice.state._callState === CallState.CONNECTED;

  it('hangup: a matching session_id + peer tears the call down', () => {
    const { voice } = makeVoice();
    inActiveCall(voice);
    voice.handleVoiceHangup({ session_id: 'sess1', from_webid: 'did:key:zPeer' });
    expect(voice.state.currentCallSessionId).toBe(null);
    expect(voice.state._callState).toBe(CallState.IDLE);
  });

  it('hangup: a stale/other session_id does NOT tear down the active call', () => {
    const { voice } = makeVoice();
    inActiveCall(voice);
    voice.handleVoiceHangup({ session_id: 'old-session', from_webid: 'did:key:zPeer' });
    expect(stillUp(voice)).toBe(true);
  });

  it('hangup: a pod signal from the WRONG WebID does NOT tear down the call', () => {
    const { voice } = makeVoice();
    inActiveCall(voice);
    voice.handleVoiceHangup({ session_id: 'sess1', from_webid: 'did:key:zAttacker' });
    expect(stillUp(voice)).toBe(true);
  });

  it('hangup: an authenticated gateway relay (gateway did, _fromGateway) still tears down', () => {
    const { voice } = makeVoice();
    inActiveCall(voice);
    // Cross-gateway relay stamps the relaying gateway did, not the peer account webid.
    voice.handleVoiceHangup({ session_id: 'sess1', from_webid: 'did:key:zGateway', _fromGateway: true });
    expect(voice.state.currentCallSessionId).toBe(null);
    expect(voice.state._callState).toBe(CallState.IDLE);
  });

  it('hangup: a same-gateway hangup (no from_webid) still tears down', () => {
    const { voice } = makeVoice();
    inActiveCall(voice);
    voice.handleVoiceHangup({ session_id: 'sess1' });
    expect(voice.state.currentCallSessionId).toBe(null);
    expect(voice.state._callState).toBe(CallState.IDLE);
  });

  it('hangup: NEITHER session_id NOR from_webid is REJECTED (the drop-box exploit)', () => {
    const { voice } = makeVoice();
    inActiveCall(voice);
    // A bare {"type":"voice_hangup"} POSTed to the public-Append call-inbox proves
    // nothing about the call and must not tear it down (fail closed).
    voice.handleVoiceHangup({});
    expect(stillUp(voice)).toBe(true);
  });

  it('hangup: naming the peer but WITHOUT the session_id secret is REJECTED', () => {
    const { voice } = makeVoice();
    inActiveCall(voice);
    // The peer WebID is public and self-attested over the pod; the session_id is the
    // secret gate, so a hangup that omits it is rejected even if it names the peer.
    voice.handleVoiceHangup({ from_webid: 'did:key:zPeer' });
    expect(stillUp(voice)).toBe(true);
  });

  it('ice: a candidate from a non-peer WebID is ignored', async () => {
    const { voice } = makeVoice();
    const added = [];
    voice.state.pc = { addIceCandidate: (c) => { added.push(c); return Promise.resolve(); } };
    voice.state._remoteDescSet = true;
    voice.state._callPeerWebid = 'did:key:zPeer';

    await voice.handleIceCandidate({ from_webid: 'did:key:zAttacker', candidate: 'evil' });
    expect(added).toHaveLength(0);

    await voice.handleIceCandidate({ from_webid: 'did:key:zPeer', candidate: 'legit' });
    expect(added).toHaveLength(1);
  });

  it('ice: an omitted from_webid on the pod path is REJECTED (binding not bypassed)', async () => {
    const { voice } = makeVoice();
    const added = [];
    voice.state.pc = { addIceCandidate: (c) => { added.push(c); return Promise.resolve(); } };
    voice.state._remoteDescSet = true;
    voice.state._callPeerWebid = 'did:key:zPeer';
    voice.state.currentCallSessionId = 'sess1';

    // No from_webid and no matching session_id: an injected pod candidate. Rejected.
    await voice.handleIceCandidate({ candidate: 'evil' });
    expect(added).toHaveLength(0);

    // A gateway-relayed candidate (gateway did, _fromGateway) still applies.
    await voice.handleIceCandidate({ _fromGateway: true, from_webid: 'did:key:zGateway', candidate: 'relayed' });
    expect(added).toHaveLength(1);

    // A same-gateway candidate (no from_webid, matching session_id) still applies.
    await voice.handleIceCandidate({ session_id: 'sess1', candidate: 'samegw' });
    expect(added).toHaveLength(2);
  });

  it('answer: an omitted from_webid on the pod path is REJECTED; legit paths still apply', async () => {
    const { voice } = makeVoice();
    const setRemote = [];
    voice.state.pc = {
      setRemoteDescription: (d) => { setRemote.push(d); return Promise.resolve(); },
      getTransceivers: () => [],
    };
    voice.state._callPeerWebid = 'did:key:zPeer';
    voice.state.currentCallSessionId = 'sess1';
    const answerSdp = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';

    // No from_webid and no matching session_id: an injected pod answer. Rejected before
    // setRemoteDescription.
    await voice.handleVoiceAnswer({ sdp_answer: answerSdp });
    expect(setRemote).toHaveLength(0);

    // A legit same-peer pod answer proceeds.
    await voice.handleVoiceAnswer({ from_webid: 'did:key:zPeer', sdp_answer: answerSdp });
    expect(setRemote).toHaveLength(1);

    // A gateway-relayed answer (gateway did, _fromGateway) proceeds too.
    await voice.handleVoiceAnswer({ _fromGateway: true, from_webid: 'did:key:zGateway', sdp_answer: answerSdp });
    expect(setRemote).toHaveLength(2);
  });
});

describe('_getIceServers records whether a relay is available', () => {
  it('no relay configured (no /turn-credentials, no client TURN) → _turnConfigured false', async () => {
    const savedFetch = global.fetch;
    global.fetch = undefined;                       // no relay endpoint reachable
    try {
      const { voice } = makeVoice({ useDefaultRelay: false });   // and no default public relay
      const servers = await voice._getIceServers();
      // No third-party STUN unless the user turned it on.
      expect(servers.some((s) => String(s.urls).includes('google'))).toBe(false);
      expect(voice.state._turnConfigured).toBe(false);
    } finally { global.fetch = savedFetch; }
  });

  it('uses the gateway STUN responder and the relay host for STUN', async () => {
    const savedFetch = global.fetch;
    global.fetch = () => Promise.resolve({
      json: () => Promise.resolve({ urls: ['turn:relay.example:3478'], username: 'u', credential: 'c', stun_urls: ['stun:gw.example:3478'] }),
    });
    try {
      const { voice } = makeVoice({ useDefaultRelay: false });
      const urls = (await voice._getIceServers()).flatMap((s) => [s.urls].flat());
      expect(urls).toEqual(expect.arrayContaining(['stun:gw.example:3478', 'stun:relay.example:3478', 'turn:relay.example:3478']));
      expect(urls.some((u) => u.includes('google'))).toBe(false);
    } finally { global.fetch = savedFetch; }
  });

  it('a turn: server from /turn-credentials → _turnConfigured true', async () => {
    const savedFetch = global.fetch;
    global.fetch = () => Promise.resolve({
      json: () => Promise.resolve({ urls: ['turn:relay.example:3478'], username: 'u', credential: 'c' }),
    });
    const { voice } = makeVoice();
    await voice._getIceServers();
    expect(voice.state._turnConfigured).toBe(true);
    global.fetch = savedFetch;
  });

  it('the free default relay is off by default and makes _turnConfigured true only when opted in', async () => {
    const savedFetch = global.fetch;
    global.fetch = undefined;                        // no gateway/client TURN
    const { voice: offVoice } = makeVoice();
    await offVoice._getIceServers();
    expect(offVoice.state._turnConfigured).toBe(false);
    const { voice: onVoice } = makeVoice({ useDefaultRelay: true });
    await onVoice._getIceServers();
    expect(onVoice.state._turnConfigured).toBe(true);
    global.fetch = savedFetch;
  });
});

describe('_callerDisplayName resolves via injected lookups', () => {
  it('prefers a known DM peer display name', () => {
    const { voice } = makeVoice({ localDmPeers: { t1: { peer_webid: 'did:key:zBob', display_name: 'Bob' } } });
    expect(voice._callerDisplayName('did:key:zBob')).toBe('Bob');
  });
  it('falls back to a room member name', () => {
    const { voice } = makeVoice({ members: [{ webid: 'did:key:zCarol', display_name: 'Carol' }] });
    expect(voice._callerDisplayName('did:key:zCarol')).toBe('Carol');
  });
});

// CF1: the DTLS-fingerprint signature binds to the peer's ACCOUNT identity, not the
// routable _callPeerWebid. Cross-gateway the latter is the caller's GATEWAY did (which
// the far side never verifies against), so the recipient binding must use the account
// WebID the far side knows itself by, or it would fall back to the unbound legacy form.
describe('cross-gateway fingerprint binding uses the account identity (CF1)', () => {
  it('callee binds to the caller ACCOUNT WebID while routing uses the gateway did', async () => {
    const { voice } = makeVoice({ activeView: { peerWebid: 'did:key:zAlice' } });
    installRTC();
    voice.state.currentCall = { caller_gateway: 'did:key:zGATEWAY', caller_webid: 'did:key:zAlice' };
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };   // skip getUserMedia
    await voice.initWebRTC('cert1', 'sess1', false);
    expect(voice.state._callPeerWebid).toBe('did:key:zGATEWAY');   // routing
    expect(voice.state._callPeerIdentity).toBe('did:key:zAlice');  // identity the fp binds to
  });

  it('same-gateway callee collapses routing and identity to the account did', async () => {
    const { voice } = makeVoice({ activeView: { peerWebid: 'did:key:zAlice' } });
    installRTC();
    voice.state.currentCall = { caller_webid: 'did:key:zAlice' };   // no separate gateway hop
    voice.state.localStream = { getTracks: () => [{ stop() {} }] };
    await voice.initWebRTC('cert1', 'sess1', false);
    expect(voice.state._callPeerWebid).toBe('did:key:zAlice');
    expect(voice.state._callPeerIdentity).toBe('did:key:zAlice');
  });
});

// Ringing / decline / busy / glare: every way a call ends reaches the other side,
// and nothing leaves a stuck "Calling..." or a banner that rings on.
describe('call lifecycle signaling', () => {
  beforeEach(() => { global.WebSocket = { OPEN: 1 }; });
  const banner = () => document.getElementById('voice-banner');
  const invite = (over = {}) => ({ session_id: 'inv1', caller_webid: 'did:key:zAlice', ...over });

  it('caller cancelling while it rings stops the callee banner and notes a missed call', () => {
    const toasts = [];
    const { voice } = makeVoice({ showToast: (m) => toasts.push(m) });
    voice.showVoiceBanner(invite({ caller_gateway: 'did:key:zGW' }));
    expect(banner().style.display).toBe('flex');
    voice.handleVoiceHangup({ session_id: 'inv1', from_webid: 'did:key:zGW', _fromGateway: true });
    expect(voice.state._callState).toBe(CallState.IDLE);
    expect(voice.state.currentCall).toBe(null);
    expect(banner().style.display).toBe('none');
    expect(toasts.some((m) => /missed/i.test(m))).toBe(true);
  });

  it('a hangup for some other session does not stop the ring', () => {
    const { voice } = makeVoice();
    voice.showVoiceBanner(invite());
    voice.handleVoiceHangup({ session_id: 'other', _fromGateway: true });
    expect(voice.state._callState).toBe(CallState.RINGING);
  });

  it('declining tells the caller (routed to the caller gateway) and clears the banner', () => {
    const { voice, sent } = makeVoice();
    voice.showVoiceBanner(invite({ caller_gateway: 'did:key:zGW' }));
    voice.declineCall();
    expect(sent).toContainEqual(expect.objectContaining({
      cmd: 'voice_hangup', session_id: 'inv1', target_webid: 'did:key:zGW', reason: 'declined' }));
    expect(voice.state._callState).toBe(CallState.IDLE);
    expect(banner().style.display).toBe('none');
  });

  it('end-call while ringing is a decline too', () => {
    const { voice, sent } = makeVoice();
    voice.showVoiceBanner(invite());
    voice._doHangup();
    expect(sent).toContainEqual(expect.objectContaining({ cmd: 'voice_hangup', session_id: 'inv1', reason: 'declined' }));
  });

  it('the caller is told why: declined, busy, or ended', () => {
    for (const [reason, re] of [['declined', /declined/i], ['busy', /busy|another call/i], [undefined, /declined/i]]) {
      const toasts = [];
      const { voice } = makeVoice({ showToast: (m) => toasts.push(m) });
      voice.state.currentCallSessionId = 's1';
      voice.setCallState(CallState.CALLING);
      voice.handleVoiceHangup({ session_id: 's1', reason });
      expect(voice.state._callState).toBe(CallState.IDLE);
      expect(toasts.some((m) => re.test(m))).toBe(true);
    }
    const toasts = [];
    const { voice } = makeVoice({ showToast: (m) => toasts.push(m) });
    voice.state.currentCallSessionId = 's1';
    voice.setCallState(CallState.CALLING);
    voice.setCallState(CallState.CONNECTED);
    voice.handleVoiceHangup({ session_id: 's1' });
    expect(toasts.some((m) => /ended/i.test(m))).toBe(true);
  });

  it('a second invite during a live call is turned away as busy, the call untouched', () => {
    const { voice, sent } = makeVoice();
    voice.state.currentCallSessionId = 'live';
    voice.state._callPeerWebid = 'did:key:zBob';
    voice.setCallState(CallState.CALLING);
    voice.setCallState(CallState.CONNECTED);
    voice.showVoiceBanner(invite({ session_id: 'inv2', caller_webid: 'did:key:zCarol' }));
    expect(sent).toContainEqual(expect.objectContaining({ cmd: 'voice_hangup', session_id: 'inv2', reason: 'busy' }));
    expect(voice.state._callState).toBe(CallState.CONNECTED);
    expect(voice.state.currentCallSessionId).toBe('live');
    expect(voice.state._callPeerWebid).toBe('did:key:zBob');
    expect(voice.state.currentCall).toBe(null);
  });

  it('glare: both call each other, the lower session id survives on both sides', () => {
    // This side's call has the LOWER id: keep calling, ignore the crossing invite.
    const a = makeVoice();
    a.voice.state.currentCallSessionId = 'aaa';
    a.voice.state._callPeerWebid = 'did:key:zBob';
    a.voice.setCallState(CallState.CALLING);
    a.voice.showVoiceBanner(invite({ session_id: 'bbb', caller_webid: 'did:key:zBob' }));
    expect(a.voice.state._callState).toBe(CallState.CALLING);
    expect(a.voice.state.currentCallSessionId).toBe('aaa');
    expect(a.sent.some((m) => m.cmd === 'voice_hangup')).toBe(false);
    // This side's call has the HIGHER id: drop it and ring for the other one.
    const b = makeVoice();
    b.voice.state.currentCallSessionId = 'bbb';
    b.voice.state._callPeerWebid = 'did:key:zAlice';
    b.voice.setCallState(CallState.CALLING);
    b.voice.showVoiceBanner(invite({ session_id: 'aaa', caller_webid: 'did:key:zAlice' }));
    expect(b.sent).toContainEqual(expect.objectContaining({ cmd: 'voice_hangup', session_id: 'bbb' }));
    expect(b.voice.state._callState).toBe(CallState.RINGING);
    expect(b.voice.state.currentCall.session_id).toBe('aaa');
  });

  it('an old ring timeout does not cut off a newer call', () => {
    vi.useFakeTimers();
    try {
      const { voice } = makeVoice();
      voice.showVoiceBanner(invite({ session_id: 'one' }));
      vi.advanceTimersByTime(20000);
      voice.declineCall();
      voice.showVoiceBanner(invite({ session_id: 'two' }));
      vi.advanceTimersByTime(15000);   // past the first ring's 30s mark
      expect(voice.state._callState).toBe(CallState.RINGING);
      expect(voice.state.currentCall.session_id).toBe('two');
      vi.advanceTimersByTime(16000);   // the second ring's own timeout
      expect(voice.state._callState).toBe(CallState.IDLE);
    } finally { vi.useRealTimers(); }
  });

  it('a refused invite (throttle, not a contact) ends "Calling..." at once', () => {
    const { voice } = makeVoice();
    voice.state.currentCallSessionId = 's1';
    voice.setCallState(CallState.CALLING);
    expect(voice.handleCallError('room_full')).toBe(false);
    expect(voice.state._callState).toBe(CallState.CALLING);
    expect(voice.handleCallError('call_too_frequent')).toBe(true);
    expect(voice.state._callState).toBe(CallState.IDLE);
    expect(voice.handleCallError('call_too_frequent')).toBe(false);   // idle: nothing to end
  });
});

// F4: the incoming-call banner named the caller by a raw did:key prefix even
// when the caller was a contact: across gateways the invite's caller_webid is
// the caller's browser key, while the contact is known by the (authenticated)
// relaying gateway did. Both are looked up, contacts included, and the label
// carries the same id tag the contact row shows.
describe('caller naming (F4)', () => {
  const GW = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
  const BROWSER = 'did:key:z6MkmdPx39wGDaTCfUunQwErTyUiOpAsDfGhJkLzXcVbNm';
  it('rings a cross-gateway contact as known, labelled by the contact name and tag', () => {
    const { voice } = makeVoice({ contacts: { [GW]: 'Alice' } });
    voice.handleVoiceSignalRelay({ signal_type: 'offer', session_id: 's1', from_webid: GW,
      signal_data: { caller_webid: BROWSER, sdp_offer: 'v=0' } });
    expect(document.getElementById('voice-msg').innerText).toBe('voice.incomingFrom');
    expect(voice._callerLabel(BROWSER, GW)).toBe('Alice ·nnEGta2doK');
  });
  it('never shows a raw did:key prefix for an unknown caller', () => {
    const { voice } = makeVoice();
    expect(voice._callerLabel(BROWSER)).toBe('did:key:…' + BROWSER.slice(-10));
    expect(voice._callerDisplayName(BROWSER)).not.toMatch(/^did:key:z6Mk/);
  });
  it('the call widget shows the contact name, not the key', () => {
    const { voice } = makeVoice({ contacts: { [GW]: 'Alice' } });
    expect(voice._callerDisplayName(GW)).toBe('Alice');
  });
});

// F3: the voice channel panel lists everyone as a tile, yourself included, with
// your mute state, so a lone participant still sees who is in the channel.
describe('voice channel tiles (F3)', () => {
  it('renders a self tile with the muted state, and one tile per remote peer', async () => {
    const { voice } = makeVoice({ members: [{ webid: 'did:key:z6MkBobBobBobBobBob', display_name: 'Bob' }] });
    voice.state.localStream = { getTracks: () => [{ stop() {} }], getAudioTracks: () => [] };
    await voice.joinVoice('room-1');
    voice.state.isMuted = true;
    voice._addChannelParticipant('did:key:z6MkBobBobBobBobBob');
    const html = document.getElementById('voice-channel-participants').innerHTML;
    expect(html).toContain('data-vc-self');
    expect(html).toContain('ui.muted');
    expect(html).toMatch(/class="vc-tile[^"]*"[^>]*data-vc-webid="did:key:z6MkBobBobBobBobBob"/);
    expect(html).toContain('Bob');
    // The self tile carries no data-vc-webid, so remote-peer counts stay exact.
    expect((html.match(/data-vc-webid=/g) || []).length).toBe(1);
  });
});

// F3 layout: the voice channel panel used to be position:fixed across the
// bottom of the window, over the composer; the 1:1 call widget's controls row
// did not wrap, so in the 260px sidebar the hang-up button was clipped.
describe('call layout (F3)', () => {
  const css = readFileSync(new URL('./style.css', import.meta.url), 'utf8');
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  it('the voice channel panel sits in the chat column, not fixed over the composer', () => {
    const tag = html.match(/<div id="voice-channel-panel"[^>]*>/)?.[0] || '';
    expect(tag).not.toMatch(/position\s*:\s*fixed/);
    const rule = css.match(/#voice-channel-panel\s*\{[^}]*\}/)?.[0] || '';
    expect(rule).not.toMatch(/position\s*:\s*fixed/);
    // In the DOM it follows the chat header and precedes the feed.
    expect(html.indexOf('id="voice-channel-panel"')).toBeLessThan(html.indexOf('id="message-feed"'));
  });
  it('the call widget controls wrap so the hang-up button stays in view', () => {
    const rule = css.match(/\.vw-controls\s*\{[^}]*\}/)?.[0] || '';
    expect(rule).toMatch(/flex-wrap\s*:\s*wrap/);
    expect(css).toMatch(/\.vw-controls\s*>\s*#vw-quality\s*\{[^}]*flex:\s*1 0 100%/);
  });
  it('uses outlined danger style and hangup SVG on leave button and speaker-wave SVG on voice channel title without aria-label mismatch', () => {
    const leaveBtn = html.match(/<button[^>]*id="leave-voice-channel-btn"[^>]*>[\s\S]*?<\/button>/)?.[0] || '';
    expect(leaveBtn).toContain('class="btn btn-danger btn--sm"');
    expect(leaveBtn).not.toContain('btn--danger');
    expect(leaveBtn).not.toContain('aria-label=');
    expect(leaveBtn).not.toMatch(/&#x1F50A;|🔊/);
    expect(leaveBtn).toMatch(/<svg[^>]*aria-hidden="true"[^>]*>.*M15\.75 3\.75 18 6/);
    expect(leaveBtn).toMatch(/<span class="btn-label" data-i18n="ui\.leaveChannel">Leave channel<\/span>/);

    const title = html.match(/<span class="vc-panel__title">[\s\S]*?<\/span><\/span>/)?.[0] || '';
    expect(title).not.toMatch(/&#x1F50A;|🔊/);
    expect(title).toMatch(/<svg[^>]*aria-hidden="true"[^>]*>.*M19\.114 5\.636/);
  });
});

it('stops a camera acquired after its peer connection has been torn down', async () => {
  let release;
  const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise(resolve => { release = resolve; }) } } });
  const track = { stop: vi.fn() }, stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const { voice } = makeVoice(), sender = { replaceTrack: vi.fn() };
  voice.state.pc = {}; voice.state._videoSender = sender;
  const pending = voice.toggleCamera();
  voice.state.pc = null; voice.state._videoSender = null;
  release(stream); expect(await pending).toBe(false);
  expect(track.stop).toHaveBeenCalledOnce(); expect(sender.replaceTrack).not.toHaveBeenCalled();
  expect(voice.state.videoEnabled).toBe(false);
  if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator;
});

describe('microphone startup cancellation', () => {
  it('stops microphone capture that resolves after hangup without sending an offer', async () => {
    installRTC(); let release;
    const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
    Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
      getUserMedia: () => new Promise(resolve => { release = resolve; }),
    } } });
    const track = { stop: vi.fn() }, stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    const { voice, sent } = makeVoice({ activeView: { id: 'first', peerWebid: 'bob' } });
    try {
      const pending = voice.initWebRTC('first', 'old', true);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      voice.hangupCleanup(); release(stream); await pending;
      expect(track.stop).toHaveBeenCalledOnce(); expect(voice.state.localStream).toBeNull();
      expect(voice.state.pc).toBeNull(); expect(sent.some(event => event.cmd === 'voice_invite')).toBe(false);
    } finally { if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator; }
  });
  it('does not recreate a peer connection after hangup during ICE discovery', async () => {
    installRTC(); let release;
    const fetcher = vi.spyOn(global, 'fetch').mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const { voice, sent } = makeVoice();
    try {
      voice.state.localStream = { getTracks: () => [{ stop() {} }] };
      const pending = voice.initWebRTC('first', 'old', true);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      voice.hangupCleanup(); release({ json: async () => ({}) }); await pending;
      expect(voice.state.pc).toBeNull(); expect(sent).toEqual([]);
    } finally { fetcher.mockRestore(); }
  });
});

describe('camera transition replacement', () => {
  it('updating one-to-one controls does not stop a group screen share', () => {
    const stopScreenShare = vi.fn(), { voice } = makeVoice({ getIsSharing: () => true, stopScreenShare });
    voice.state._inVoiceChannel = 'room'; voice._updateCallUI();
    expect(stopScreenShare).not.toHaveBeenCalled();
    voice.state._inVoiceChannel = null; voice._updateCallUI();
    expect(stopScreenShare).toHaveBeenCalledOnce();
  });
  it('turning the camera off preserves an active screen sender', async () => {
    const screen = { kind: 'video' }, camera = { kind: 'video', stop: vi.fn() };
    const sender = { track: screen, replaceTrack: vi.fn(async value => { sender.track = value; }) };
    const { voice } = makeVoice({ getIsSharing: () => true });
    voice.state._inVoiceChannel = 'room'; voice.state._peerVideoSenders.bob = sender;
    voice.state.videoEnabled = true; voice.state._cameraTrack = camera;
    expect(await voice.toggleCamera()).toBe(false);
    expect(sender.track).toBe(screen); expect(sender.replaceTrack).not.toHaveBeenCalled();
    expect(camera.stop).toHaveBeenCalledOnce(); voice.leaveVoiceChannel();
  });
  it.each([true, false])('camera capture preserves a screen share that is active=%s on completion', async sharingAtStart => {
    let sharing = sharingAtStart, finish;
    const screen = { kind: 'video' }, camera = { kind: 'video', stop: vi.fn() };
    const sender = { track: screen, replaceTrack: vi.fn(async value => { sender.track = value; }) };
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise(resolve => { finish = resolve; }) } });
    const { voice } = makeVoice({ getIsSharing: () => sharing });
    voice.state._inVoiceChannel = 'room'; voice.state._peerVideoSenders.bob = sender;
    try {
      const pending = voice.toggleCamera(); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      sharing = true; finish({ getTracks: () => [camera], getVideoTracks: () => [camera] });
      expect(await pending).toBe(true); expect(sender.track).toBe(screen);
      expect(sender.replaceTrack).not.toHaveBeenCalled(); expect(voice.state._cameraTrack).toBe(camera);
    } finally { voice.leaveVoiceChannel(); vi.unstubAllGlobals(); }
  });
  it('does not let an old disable overwrite a replacement call camera', async () => {
    let release;
    const { voice } = makeVoice();
    voice.state.pc = { close() {} }; voice.state.videoEnabled = true;
    voice.state._cameraTrack = { stop: vi.fn() };
    voice.state._videoSender = { replaceTrack: () => new Promise(resolve => { release = resolve; }) };
    const disabling = voice.toggleCamera();
    voice.hangupCleanup();
    const fresh = { stop: vi.fn() };
    voice.state.pc = { close() {} }; voice.state.videoEnabled = true; voice.state._cameraTrack = fresh;
    release(); await disabling;
    expect(voice.state.videoEnabled).toBe(true); expect(voice.state._cameraTrack).toBe(fresh);
    expect(fresh.stop).not.toHaveBeenCalled();
  });
  it('does not report an old capture error after its call ends', async () => {
    let reject;
    const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
    Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
      getUserMedia: () => new Promise((resolve, fail) => { reject = fail; }),
    } } });
    const showToast = vi.fn(), { voice } = makeVoice({ showToast });
    voice.state.pc = { close() {} }; voice.state._videoSender = { replaceTrack: vi.fn() };
    try {
      const enabling = voice.toggleCamera(); voice.hangupCleanup(); reject(new Error('former call camera'));
      expect(await enabling).toBe(false); expect(showToast).not.toHaveBeenCalled();
    } finally { if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator; }
  });
});

it('ignores a former answer whose identity lookup finishes during a replacement call', async () => {
  let release;
  const { voice } = makeVoice({ getExpectedPeerDid: () => new Promise(resolve => { release = resolve; }) });
  voice.state.pc = { close() {} }; voice.state.currentCallSessionId = 'old';
  const pending = voice.handleVoiceAnswer({ _fromGateway: true, sdp_answer: 'old answer', session_id: 'old' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function')); voice.hangupCleanup();
  const fresh = { setRemoteDescription: vi.fn(), close: vi.fn() }; voice.state.pc = fresh; voice.state.currentCallSessionId = 'new';
  release(''); await pending;
  expect(fresh.setRemoteDescription).not.toHaveBeenCalled(); expect(fresh.close).not.toHaveBeenCalled();
  expect(voice.state.currentCallSessionId).toBe('new'); voice.hangupCleanup();
});

describe('microphone ownership and routing', () => {
  async function withMedia(run) {
    const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator'), pending = [];
    const acquire = vi.fn(() => new Promise(resolve => { pending.push(resolve); }));
    Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: acquire } } });
    try { await run(pending, acquire); }
    finally { if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator; }
  }
  const stream = () => { const track = { stop: vi.fn() }; return { track, getTracks: () => [track], getAudioTracks: () => [track] }; };
  it('coalesces capture and keeps an old completion from clearing a newer request', async () => {
    await withMedia(async (pending, acquire) => {
      const { voice } = makeVoice(), first = voice.getMedia(), same = voice.getMedia();
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce()); voice.hangupCleanup();
      const next = voice.getMedia(); await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
      const old = stream(); pending[0](old); expect(await first).toBeNull(); expect(await same).toBeNull();
      const shared = voice.getMedia(); expect(acquire).toHaveBeenCalledTimes(2);
      const fresh = stream(); pending[1](fresh); expect(await next).toBe(fresh); expect(await shared).toBe(fresh);
      expect(old.track.stop).toHaveBeenCalledOnce(); expect(voice.state.localStream).toBe(fresh); voice.hangupCleanup();
    });
  });
  it('does not send a group offer after leaving during microphone capture', async () => {
    installRTC(); await withMedia(async (pending, acquire) => {
      const { voice, sent } = makeVoice(); voice.state._inVoiceChannel = 'room';
      const starting = voice.initWebRTCForPeer('bob', 'group', true);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce()); voice.leaveVoiceChannel();
      const late = stream(); pending[0](late); expect(await starting).toBeNull();
      expect(late.track.stop).toHaveBeenCalledOnce(); expect(sent.some(event => event.cmd === 'voice_invite')).toBe(false);
      expect(voice.state.peerConnections).toEqual({});
    });
  });
  it('keeps the originally selected destination through microphone discovery', async () => {
    installRTC(); await withMedia(async (pending, acquire) => {
      const options = { activeView: { id: 'first', peerWebid: 'bob' } }, { voice, sent } = makeVoice(options);
      const starting = voice.initWebRTC('first', 'session', true);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce()); options.activeView = { id: 'other', peerWebid: 'mallory' };
      pending[0](stream()); await starting;
      expect(sent.find(event => event.cmd === 'voice_invite')).toMatchObject({ cert_id: 'first', target_webid: 'bob' });
      voice.state._pendingCandidates = [{ candidate: 'buffered' }];
      await voice._setRemoteAndDrainCandidates('answer', 'answer');
      expect(sent.find(event => event.cmd === 'ice_candidate')).toMatchObject({ cert_id: 'first', target_webid: 'bob' });
      voice.hangupCleanup();
    });
  });
});

it.each(['microphone', 'camera'])('recovers the saved missing %s through the shared capture policy', async kind => {
  const descriptors = Object.fromEntries(['navigator', 'localStorage'].map(key => [key, Object.getOwnPropertyDescriptor(global, key)]));
  const key = kind === 'camera' ? 'proxion_cam_id' : 'proxion_mic_id', values = new Map([[key, 'unplugged']]);
  const track = { kind: kind === 'camera' ? 'video' : 'audio', stop: vi.fn() };
  const stream = { getTracks: () => [track], getVideoTracks: () => kind === 'camera' ? [track] : [], getAudioTracks: () => kind === 'microphone' ? [track] : [] };
  const acquire = vi.fn().mockRejectedValueOnce(new DOMException('Unplugged', 'OverconstrainedError')).mockResolvedValueOnce(stream);
  Object.defineProperty(global, 'localStorage', { configurable: true, value: { getItem: name => values.get(name), setItem: (name, value) => values.set(name, value) } });
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: acquire,
    enumerateDevices: async () => [{ kind: kind === 'camera' ? 'videoinput' : 'audioinput', deviceId: 'available' }] } } });
  const { voice } = makeVoice(), sender = { replaceTrack: vi.fn(async () => {}) };
  try {
    if (kind === 'camera') {
      voice.state.pc = { close() {} }; voice.state._videoSender = sender;
      expect(await voice.toggleCamera()).toBe(true); expect(sender.replaceTrack).toHaveBeenCalledWith(track);
    } else {
      expect(await voice.getMedia()).toBe(stream); expect(voice.state.localStream).toBe(stream);
    }
    expect(acquire).toHaveBeenCalledTimes(2); expect(values.get(key)).toBe('available');
  } finally {
    voice.hangupCleanup();
    for (const [name, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(global, name, descriptor); else delete global[name];
    }
  }
});

it('stops a microphone completing under replaced credentials even with the same device identity', async () => {
  let scope = 'first', release;
  const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise(resolve => { release = resolve; }) } } });
  try {
    const { voice } = makeVoice({ getSessionId: () => scope }), track = { stop: vi.fn() };
    const pending = voice.getMedia(); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    scope = 'replacement'; release({ getTracks: () => [track] });
    expect(await pending).toBeNull(); expect(track.stop).toHaveBeenCalledOnce(); expect(voice.state.localStream).toBeNull();
  } finally { if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator; }
});

it('retries microphone permission on a new direct call after a failed room join', async () => {
  installRTC(); const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
  const acquire = vi.fn().mockRejectedValueOnce(new Error('mic unavailable'))
    .mockResolvedValueOnce({ getTracks: () => [{ stop() {} }] });
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: acquire } } });
  const { voice, sent } = makeVoice({ activeView: { id: 'cert', peerWebid: 'bob' } });
  try {
    await voice.joinVoice('room'); await voice.initWebRTC('cert', 'retry', true);
    expect(acquire).toHaveBeenCalledTimes(2); expect(sent.some(event => event.cmd === 'voice_invite')).toBe(true);
  } finally { voice.hangupCleanup(); if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator; }
});

it('retires a pending startup when credentials change without signalling the former peer', async () => {
  installRTC(); let scope = 'first', release;
  const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise(resolve => { release = resolve; }) } } });
  const { voice, sent } = makeVoice({ getSessionId: () => scope, activeView: { id: 'cert', peerWebid: 'bob' } });
  try {
    const pending = voice.initWebRTC('cert', 'old', true); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    scope = 'replacement'; release({ getTracks: () => [{ stop() {} }] }); await pending;
    expect(voice.state.pc).toBeNull(); expect(voice.state._callState).toBe(CallState.IDLE); expect(sent).toEqual([]);
  } finally { voice.hangupCleanup(); if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator; }
});
it('does not signal an old call when its timeout fires under replaced credentials', async () => {
  vi.useFakeTimers(); let scope = 'first'; const { voice, sent } = makeVoice({ getSessionId: () => scope });
  try {
    voice.setCallState(CallState.CALLING); voice.state.currentCallSessionId = 'old'; voice.state._callPeerWebid = 'bob';
    voice._startCallTimeout(); scope = 'replacement'; await vi.advanceTimersByTimeAsync(30000);
    expect(sent).toEqual([]); expect(voice.state._callState).toBe(CallState.IDLE);
  } finally { voice.hangupCleanup(); vi.useRealTimers(); }
});

describe('iOS and WKWebView capture handling', () => {
  it('explains unsupported and blocked capture in plain words', () => {
    expect(micFailureMessage({ name: 'NotSupportedError' })).toBe('voice.mediaUnsupported');
    expect(micFailureMessage({ name: 'NotAllowedError' })).toBe('voice.micBlocked');
    expect(micFailureMessage({ name: 'AbortError' })).toBe('voice.micError');
  });
  it('shows the unsupported state when navigator.mediaDevices is missing', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
    Object.defineProperty(global, 'navigator', { configurable: true, value: {} });
    const showToast = vi.fn(), { voice } = makeVoice({ showToast });
    expect(await voice.getMedia()).toBeNull();
    expect(showToast).toHaveBeenCalledWith('voice.mediaUnsupported', 'error');
    if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator;
  });
  it('replaces an ended microphone track on return to the foreground', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
    const fresh = { kind: 'audio', readyState: 'live', enabled: true, stop: vi.fn() };
    const freshStream = { getTracks: () => [fresh], getAudioTracks: () => [fresh], getVideoTracks: () => [] };
    Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: vi.fn(async () => freshStream) } } });
    const old = { kind: 'audio', readyState: 'ended' };
    const tracks = [old], stream = { getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
      removeTrack: t => tracks.splice(tracks.indexOf(t), 1), addTrack: t => tracks.push(t) };
    const sender = { track: old, replaceTrack: vi.fn(async () => {}) };
    const shareAudio = { track: { kind: 'audio', readyState: 'live' }, replaceTrack: vi.fn(async () => {}) };
    const { voice } = makeVoice();
    voice.state.localStream = stream; voice.state.pc = { getSenders: () => [sender, shareAudio] }; voice.state.isMuted = true;
    expect(await voice.recoverLocalAudio()).toBe(true);
    expect(sender.replaceTrack).toHaveBeenCalledWith(fresh);
    expect(shareAudio.replaceTrack).not.toHaveBeenCalled();
    expect(tracks).toEqual([fresh]); expect(fresh.enabled).toBe(false);
    if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator;
  });
  it('tells the user when the ended microphone cannot be re-acquired, and ignores live tracks', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
    Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
      getUserMedia: vi.fn(async () => { throw new DOMException('blocked', 'NotAllowedError'); }) } } });
    const showToast = vi.fn(), { voice } = makeVoice({ showToast });
    voice.state.pc = { getSenders: () => [] };
    voice.state.localStream = { getAudioTracks: () => [{ kind: 'audio', readyState: 'live' }] };
    expect(await voice.recoverLocalAudio()).toBe(false); expect(showToast).not.toHaveBeenCalled();
    voice.state.localStream = { getAudioTracks: () => [{ kind: 'audio', readyState: 'ended' }] };
    expect(await voice.recoverLocalAudio()).toBe(false);
    expect(showToast).toHaveBeenCalledWith('voice.micLost', 'error');
    if (descriptor) Object.defineProperty(global, 'navigator', descriptor); else delete global.navigator;
  });
});
