// connectivity.js — call reachability: build the ICE server list from any credential
// shape a user has, probe what candidates the network can actually gather, and turn that
// into a plain verdict. Pure and dependency-injected so it is trivially testable; the only
// I/O is a throwaway RTCPeerConnection in probeIceCandidates (PC class injectable). See
// PLAN_ROUND_91.

// STUN tells a device which public address its packets come from, so two devices
// behind routers can connect directly. The server learns that address and when the
// device connects. No third-party STUN is used by default: the user's own gateway
// (PROXION_STUN_PORT, advertised as stun_urls) and the user's own relay answer it.
// Google's public servers are used only when the user turns them on.
export const PUBLIC_STUN = [
    'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
];
const PUBLIC_STUN_KEY = 'proxion_public_stun';
let _gatewayStun = [];

/** STUN URLs this gateway answers on (from /turn-credentials `stun_urls`). */
export function setGatewayStun(urls) {
    _gatewayStun = (Array.isArray(urls) ? urls : []).filter(u => _isStun(u) && u.length <= 256).slice(0, 4);
}
export function loadPublicStun(storage = globalThis.localStorage) {
    try { return storage?.getItem(PUBLIC_STUN_KEY) === '1'; } catch { return false; }
}
export function savePublicStun(on, storage = globalThis.localStorage) {
    try { if (on) storage?.setItem(PUBLIC_STUN_KEY, '1'); else storage?.removeItem(PUBLIC_STUN_KEY); } catch { /* In-memory only. */ }
}
/** A stun: URL for each plain turn: relay URL (TURN servers also answer STUN). */
export function relayStunUrls(turn) {
    const raw = turn && Array.isArray(turn.raw) ? turn.raw.flatMap(s => [s?.urls].flat()) : [turn?.url];
    const out = [];
    for (const url of raw) {
        const m = typeof url === 'string' && /^turn:([^?\s]+)/i.exec(url);
        if (m) out.push('stun:' + m[1]);
    }
    return out;
}
/** The STUN list: the user's gateway and relay, plus public STUN if turned on. */
export function currentStun({ turn = null, storage = globalThis.localStorage } = {}) {
    return [...new Set([..._gatewayStun, ...relayStunUrls(turn), ...(loadPublicStun(storage) ? PUBLIC_STUN : [])])];
}

// ─────────────────────────────────────────────────────────────────────────────
// DEFAULT PUBLIC TURN RELAY  ***READ THIS IF CALLS STOP CONNECTING***
// ─────────────────────────────────────────────────────────────────────────────
// A TURN relay is required to connect calls between two peers who are BOTH behind a
// restrictive NAT/firewall (symmetric NAT, mobile/CGNAT). Proxion does NOT run a relay:
// like the public Google STUN servers above, this points at a FREE, BEST-EFFORT,
// THIRD-PARTY public TURN service so the app "just works" for most such users without the
// project operating or paying for anything. The call media stays end-to-end encrypted
// (DTLS-SRTP), so the relay only ever forwards ciphertext, never call content.
//
// THIS IS A THIRD-PARTY DEPENDENCY THAT WILL EVENTUALLY CHANGE OR BREAK. When it does,
// users behind restrictive NAT stop being able to connect calls. Here is the runbook:
//
//   SYMPTOM  A user behind NAT cannot connect a call; Settings > Calls > "Test call
//            connectivity" reports "host only" (or "your network is reachable" but calls
//            still drop) even though this default relay is enabled.
//   DIAGNOSE Run the self-test yourself on a restrictive network. A healthy relay makes it
//            report the "relay" verdict. If it does not, this server is the likely cause
//            (rate-limited, endpoints changed, or shut down).
//   FIX      Replace the entries below with another provider's TURN (free or paid) or your
//            own coturn, then ship a release. That is the ONLY place to change; everything
//            downstream reads DEFAULT_TURN. Users can always override with their own relay
//            in Settings > Calls, or disable this default there (privacy).
//
// Source: metered.ca "Open Relay Project", a free public TURN. VERIFY the current endpoints
// and terms at https://www.metered.ca/tools/openrelay/ before relying on them; free public
// relays come and go. Alternatives if it is gone: Cloudflare TURN, Twilio, Xirsys, or a
// self-hosted coturn (see docs/CALLS.md and docs/SELF_HOSTING.md).
//
// Privacy note: only calls with no direct path actually use a relay (a minority, mostly
// mobile/CGNAT), TURN is the last resort in ICE (direct and STUN are always preferred), and
// the relay sees ciphertext + IP metadata, never content. Users who prefer not to use any
// third-party relay can disable this in Settings > Calls and bring their own.
export const DEFAULT_TURN = [
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turns:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
];

const _isStun = (u) => typeof u === 'string' && /^stuns?:/i.test(u);
const _isTurn = (u) => typeof u === 'string' && /^turns?:/i.test(u);
const _isTurns = (u) => typeof u === 'string' && /^turns:/i.test(u);
const _directCandidateTypes = new Set(['host', 'srflx', 'prflx']);

/**
 * Build a file-transfer RTCPeerConnection config. Direct-only by default:
 * never inherits DEFAULT_TURN call relays unless explicitly authorized.
 */
export function buildDirectFileIceConfig(config, { allowRelay = false, now = Date.now() } = {}) {
    if (config?.iceTransportPolicy === 'relay' && !allowRelay) throw Error('File relay permission required');
    const source = config?.iceServers ?? buildIceServers({ includeDefaultRelay: false });
    const iceServers = [];
    for (const server of source) {
        if (!server || typeof server !== 'object') continue;
        if (Number.isFinite(server.expiresAt) && server.expiresAt <= now) continue;
        const raw = Array.isArray(server.urls) ? server.urls : [server.urls];
        const urls = raw.filter(url => _isStun(url) || (allowRelay && _isTurn(url)));
        if (!urls.length) continue;
        urls.sort((a, b) => Number(_isTurns(b)) - Number(_isTurns(a)));
        const { expiresAt: _expiresAt, ...clean } = server;
        iceServers.push({ ...clean, urls });
    }
    if (config?.iceTransportPolicy === 'relay' && !iceServers.some(server => server.urls.some(_isTurn))) {
        throw Error('File relay unavailable');
    }
    return { iceServers, iceTransportPolicy: config?.iceTransportPolicy || 'all' };
}

export function isDirectFileCandidateAllowed(candidate, { allowRelay = false } = {}) {
    return allowRelay || candidateType(candidate) !== 'relay';
}

export function isDirectFileSdpAllowed(sdp, { allowRelay = false } = {}) {
    return typeof sdp === 'string' && (allowRelay || !sdp.split(/\r?\n/).some(line => line.startsWith('a=candidate:') && candidateType(line.slice(2)) === 'relay'));
}

/**
 * Inspect bounded WebRTC stats and classify the selected candidate pair into
 * 'direct', 'relayed', or 'unknown'. Never exposes raw IPs or credentials.
 */
export function inspectSelectedRoute(stats) {
    if (!stats || typeof stats[Symbol.iterator] !== 'function') return 'unknown';
    const byId = new Map();
    let selectedPairId = null;
    const pairs = [];
    for (const entry of stats) {
        const stat = Array.isArray(entry) ? entry[1] : entry;
        if (!stat || typeof stat !== 'object') continue;
        if (stat.id) byId.set(stat.id, stat);
        if (stat.type === 'transport' && stat.selectedCandidatePairId) selectedPairId = stat.selectedCandidatePairId;
        else if (stat.type === 'candidate-pair') pairs.push(stat);
    }
    const pair = (selectedPairId && byId.get(selectedPairId))
        || pairs.find(p => p.selected === true)
        || pairs.find(p => p.nominated === true && p.state === 'succeeded');
    if (!pair) return 'unknown';
    const local = byId.get(pair.localCandidateId), remote = byId.get(pair.remoteCandidateId);
    const localType = (typeof local?.candidateType === 'string' && local.candidateType.toLowerCase()) || candidateType(local);
    const remoteType = (typeof remote?.candidateType === 'string' && remote.candidateType.toLowerCase()) || candidateType(remote);
    if (localType === 'relay' || remoteType === 'relay') return 'relayed';
    if (_directCandidateTypes.has(localType) && _directCandidateTypes.has(remoteType)) return 'direct';
    return 'unknown';
}

/**
 * Normalize any credential shape a user actually has into a valid RTCIceServer[]:
 *   - long-term credential: { url: 'turns:host:port', username, password }
 *   - a pasted provider config:  { raw: [ RTCIceServer, ... ] }
 *   - stun[] is a list of stun/stuns URLs (defaults to currentStun())
 * Bad schemes are dropped. coturn shared-secret (HMAC) creds are time-limited and derived
 * at call time, so those stay in the caller (voice.js _getIceServers), not here.
 */
export function buildIceServers({ stun, turn = null, includeDefaultRelay = true } = {}) {
    const servers = [];
    for (const u of stun ?? currentStun({ turn })) {
        if (_isStun(u)) servers.push({ urls: u });
    }
    // The free public default relay (unless the user disabled it). ICE always prefers a
    // direct/STUN path, so this only carries calls that have no other route.
    if (includeDefaultRelay) {
        for (const s of DEFAULT_TURN) servers.push({ ...s });
    }
    if (turn && Array.isArray(turn.raw)) {
        for (const s of turn.raw) {
            if (!s || (typeof s !== 'object')) continue;
            const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
            const valid = urls.filter(u => _isTurn(u) || _isStun(u));
            if (valid.length) servers.push({ ...s, urls: Array.isArray(s.urls) ? valid : valid[0] });
        }
    } else if (turn && _isTurn(turn.url)) {
        const s = { urls: turn.url };
        if (turn.username) s.username = turn.username;
        const cred = turn.password || turn.credential;
        if (cred) s.credential = cred;
        servers.push(s);
    }
    return servers;
}

/** The ICE candidate type ('host' | 'srflx' | 'relay' | 'prflx'), from the field or SDP. */
export function candidateType(cand) {
    if (!cand) return null;
    if (cand.type) return cand.type;
    const s = typeof cand === 'string' ? cand : (cand.candidate || '');
    const m = /\btyp\s+(host|srflx|relay|prflx)\b/i.exec(s);
    return m ? m[1].toLowerCase() : null;
}

/**
 * Turn gathered candidate-type counts into a plain reachability verdict.
 *   relay > 0 -> 'relay'  : a relay path exists, calls connect even on restrictive networks
 *   srflx > 0 -> 'stun'   : reachable via STUN; most calls connect, symmetric NAT may not
 *   host only -> 'host'   : no path off this machine; calls will likely fail, add a relay
 *   nothing   -> 'none'   : could not gather anything (probe failed / offline)
 * `i18nKey` names the user-facing explanation string.
 */
export function classifyConnectivity(counts = {}) {
    const relay = counts.relay || 0;
    const srflx = counts.srflx || 0;
    const host = counts.host || 0;
    if (relay > 0) return { level: 'relay', i18nKey: 'conn.test.relay' };
    if (srflx > 0) return { level: 'stun', i18nKey: 'conn.test.stun' };
    if (host > 0) return { level: 'host', i18nKey: 'conn.test.host' };
    return { level: 'none', i18nKey: 'conn.test.none' };
}

/**
 * Gather ICE candidates against `iceServers` with a throwaway peer connection (no
 * signaling, no peer) and count them by type. `deps.PC` injects the RTCPeerConnection
 * class for tests; `deps.timeoutMs` bounds the gather. Never throws; resolves to
 * { host, srflx, relay, prflx }.
 */
export async function probeIceCandidates(iceServers, deps = {}) {
    const PC = deps.PC || (typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null);
    const timeoutMs = deps.timeoutMs || 5000;
    const counts = { host: 0, srflx: 0, relay: 0, prflx: 0 };
    if (!PC) return counts;
    let pc;
    try {
        pc = new PC({ iceServers });
        if (pc.createDataChannel) pc.createDataChannel('probe');
        await new Promise((resolve) => {
            let done = false;
            let timer = null;
            const finish = () => {
                if (done) return;
                done = true; clearTimeout(timer); pc.onicecandidate = null;
                resolve();
            };
            timer = setTimeout(finish, timeoutMs);
            pc.onicecandidate = (e) => {
                if (done) return;
                if (!e || !e.candidate || !e.candidate.candidate) { finish(); return; }
                const t = candidateType(e.candidate);
                if (t && counts[t] != null) counts[t] += 1;
            };
            Promise.resolve()
                .then(() => pc.createOffer())
                .then((offer) => { if (!done) return pc.setLocalDescription(offer); })
                .catch(finish);
        });
    } catch (_) {
        /* return whatever we gathered */
    } finally {
        try { if (pc && pc.close) pc.close(); } catch (_) { /* ignore */ }
    }
    return counts;
}
