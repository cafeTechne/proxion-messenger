// Three isolated browser accounts, actual Solid storage/signaling and WebRTC
// RTP counters. Synthetic capture does not certify physical devices or NAT.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = fileURLToPath(new URL('.', import.meta.url));
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { roomVoiceUiJourney } from './scripts/room-voice-ui-journey.mjs';

const chrome = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && existsSync(p));
if (!chrome) skipSmoke('Set PROXION_CHROME to a browser executable.');
const wait = (page, fn, arg, timeout = 40000) => page.waitForFunction(fn, { polling: 250, timeout }, arg);
const click = (page, id) => page.evaluate(id => document.getElementById(id).click(), id);
let css, served, browser, step = 'setup';
const pages = [], errors = [], traces = [];
// Bounded per-page console and request history, printed only on failure, so a
// timeout says which pod request or app warning the waiting step was stuck on.
function trace(page, name) {
    const started = Date.now(), log = [], failed = [], pending = new Map(), at = () => ((Date.now() - started) / 1000).toFixed(1);
    const keep = (line, bad = false) => { for (const list of bad ? [log, failed] : [log]) { list.push(line); if (list.length > 80) list.shift(); } };
    const short = url => url.replace(/^https?:\/\/[^/]+/, '');
    page.on('console', msg => { if (['warn', 'error'].includes(msg.type())) keep(`${at()} [${step}] console.${msg.type()} ${msg.text()}`); });
    page.on('request', req => { if (!req.url().startsWith('data:') && req.method() !== 'OPTIONS') pending.set(req, `${at()} [${step}] ${req.method()} ${short(req.url())}`); });
    page.on('requestfinished', req => { const line = pending.get(req); pending.delete(req); if (line) keep(`${line} -> ${req.response()?.status()} @${at()}`, !(req.response()?.status() < 400)); });
    page.on('requestfailed', req => { const line = pending.get(req); pending.delete(req); if (line) keep(`${line} -> ${req.failure()?.errorText} @${at()}`, true); });
    traces.push({ name, dump: () => ({ log, failed, pending: [...pending.values()] }) });
}
try {
    served = await buildAndServeHttps(HERE, resolve(HERE, 'scripts/build-web.mjs')).catch(() => null);
    if (!served) throw Error('HTTPS fixture unavailable');
    css = await startCss({ allowSelfSignedClientId: true });
    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', defaultViewport: { width: 1280, height: 900 },
        args: ['--no-sandbox', '--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
            '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
    const accounts = [];
    for (const name of ['owner', 'member', 'third']) {
        const account = await provisionAccount(css.url, { email: `room-voice-${name}-${Date.now()}@test.example`, password: 'fixture-password-123', label: name });
        accounts.push(account);
        const page = await (await browser.createBrowserContext()).newPage(); pages.push(page);
        page.on('pageerror', error => errors.push(name + ': ' + error.message)); trace(page, name);
        if (process.env.PROXION_SMOKE_DEBUG) page.on('console', msg => { if (['warn', 'error'].includes(msg.type())) console.error(name + ': ' + msg.text()); });
        await signIn(page, { appOrigin: served.origin, cssUrl: css.url, cookies: account.cookies });
        // Retain references to capture and peer connections so cleanup is
        // verified independently of the app's own state flags.
        await page.evaluate(() => {
            window.__voiceTracks = []; window.__voicePcs = []; window.__toastLog = [];
            // Toasts expire before a 40 s wait fails; keep their text for diagnostics.
            new MutationObserver(records => records.forEach(r => r.addedNodes.forEach(node => {
                if (node.classList?.contains('toast')) window.__toastLog.push(`${new Date().toISOString().slice(11, 23)} ${node.textContent}`);
            }))).observe(document.body, { childList: true, subtree: true });
            const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = async opts => {
                // Chromium's fake-media UI bypasses permission overrides. Inject
                // the platform error once to exercise the app's denial path.
                if (window.__denyRoomCaptureOnce) {
                    window.__denyRoomCaptureOnce = false;
                    throw new DOMException('Fixture microphone denial', 'NotAllowedError');
                }
                const stream = await capture(opts); window.__voiceTracks.push(...stream.getTracks()); return stream;
            };
            const display = navigator.mediaDevices.getDisplayMedia?.bind(navigator.mediaDevices);
            if (display) navigator.mediaDevices.getDisplayMedia = async opts => { const stream = await display(opts); window.__voiceTracks.push(...stream.getTracks()); return stream; };
            const Native = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends Native { constructor(...args) { super(...args); window.__voicePcs.push(this); } };
        });
    }
    const [a, b, c] = pages;
    await a.evaluate(() => {
        const play = HTMLMediaElement.prototype.play; window.__blockRoomAudioOnce = true;
        HTMLMediaElement.prototype.play = function(...args) {
            if (this.tagName === 'AUDIO' && this.dataset.vcWebid && window.__blockRoomAudioOnce) {
                window.__blockRoomAudioOnce = false;
                return Promise.reject(new DOMException('Fixture autoplay denial', 'NotAllowedError'));
            }
            return play.apply(this, args);
        };
    });
    step = 'create'; await click(a, 'create-room-btn'); await a.type('#room-name-input', 'Gaming voice'); await click(a, 'room-create-submit');
    await wait(a, () => document.getElementById('room-invite-url')?.textContent.includes('?join='));
    const invite = await a.$eval('#room-invite-url', el => el.textContent.trim());
    const roomId = new URL(invite).searchParams.get('join').split('~')[0]; await click(a, 'room-create-done-btn');
    for (const page of [b, c]) {
        step = 'approve-member'; await click(page, 'join-room-btn'); await page.type('#join-room-input', invite); await click(page, 'join-room-submit-btn');
        await wait(a, () => getComputedStyle(document.getElementById('confirm-modal')).display !== 'none'); await click(a, 'confirm-ok');
        await wait(page, id => !!document.getElementById('nav-' + id), roomId);
    }
    for (const page of pages) await page.evaluate(id => document.getElementById('nav-' + id).querySelector('.room-item-body').click(), roomId);
    const joined = page => wait(page, () => document.getElementById('voice-channel-panel')?.style.display !== 'none');
    step = 'microphone-denial';
    await c.evaluate(() => { window.__denyRoomCaptureOnce = true; });
    await click(c, 'join-voice-btn');
    await wait(c, () => !document.getElementById('join-voice-btn').disabled
        && [...document.querySelectorAll('.toast')].some(e => e.textContent.includes('Microphone is required')));
    assert.equal(await c.evaluate(() => window.proxionRoomVoice.state()), null);
    assert(await c.evaluate(() => !window.__denyRoomCaptureOnce && window.__voiceTracks.every(track => track.readyState === 'ended')));
    console.log('  ✓ a simulated microphone permission error leaves room voice closed and retryable');
    step = 'failed-presence-write';
    let refused = false;
    const rejectPresence = request => {
        if (request.method() === 'PUT' && request.url().startsWith(accounts[0].storageRoot + `proxion/rooms/${roomId}/voice/`) && request.url().endsWith('.json')) {
            refused = true; request.respond({ status: 503, contentType: 'application/json', body: '{}' }).catch(() => {});
        } else request.continue().catch(() => {});
    };
    await b.setRequestInterception(true); b.on('request', rejectPresence);
    try {
        await click(b, 'join-voice-btn');
        await wait(b, () => !document.getElementById('join-voice-btn').disabled
            && [...document.querySelectorAll('.toast')].some(e => e.textContent.includes('Could not join room voice')));
        assert(refused, 'the actual participant presence write was refused');
        assert.equal(await b.evaluate(() => window.proxionRoomVoice.state()), null);
        assert(await b.evaluate(() => window.__voiceTracks.length > 0 && window.__voiceTracks.every(track => track.readyState === 'ended')));
    } finally { await b.setRequestInterception(false); b.off('request', rejectPresence); }
    console.log('  ✓ a failed join write releases microphone capture and leaves Join voice retryable');
    step = 'join-three';
    for (const page of pages) { await click(page, 'join-voice-btn'); await joined(page); }
    await wait(a, () => document.getElementById('voice-channel-play-btn')?.hidden === false);
    await a.click('#voice-channel-play-btn');
    await wait(a, () => document.getElementById('voice-channel-play-btn').hidden
        && getComputedStyle(document.getElementById('voice-channel-play-btn')).display === 'none');
    console.log('  ✓ an autoplay denial exposes Enable sound and a real click resumes playback');
    const receivesTwo = async page => {
        await wait(page, async () => {
            const peers = window.__voicePcs.filter(pc => pc.connectionState === 'connected');
            let count = 0;
            for (const pc of peers) {
                let received = false;
                (await pc.getStats()).forEach(row => { if (row.type === 'inbound-rtp' && row.kind === 'audio' && row.bytesReceived > 0) received = true; });
                if (received) count++;
            }
            return count === 2;
        }, null, 60000);
        await wait(page, () => [...document.querySelectorAll('audio[data-vc-webid]')]
            .filter(audio => audio.srcObject?.getAudioTracks().some(track => track.readyState === 'live')
                && !audio.paused && !audio.muted && audio.currentTime > 0).length === 2);
    };
    for (const page of pages) await receivesTwo(page);
    console.log('  ✓ three accepted members exchange RTP audio without friend requests or a gateway');
    step = 'voice-ui'; await roomVoiceUiJourney(a);
    step = 'text-during-voice';
    const desktopText = 'Desktop text while room voice is active';
    const compactText = 'Phone-width text while room voice is active';
    const seesText = (page, text) => wait(page, value => [...document.querySelectorAll('#message-feed .message')]
        .some(message => message.textContent.includes(value)), text);
    await a.click('#message-input'); await a.type('#message-input', desktopText); await a.keyboard.press('Enter');
    for (const page of pages) await seesText(page, desktopText);
    const memberViewport = b.viewport();
    try {
        await b.setViewport({ width: 390, height: 844 });
        await b.click('#message-input'); await b.type('#message-input', compactText); await b.keyboard.press('Enter');
        for (const page of pages) await seesText(page, compactText);
    } finally { await b.setViewport(memberViewport); }
    for (const page of pages) await receivesTwo(page);
    console.log('  ✓ desktop and phone-width members exchange text while three-way voice stays connected');
    step = 'delayed-old-poll-rejoin';
    let held, releaseCapture, leaveWrite, rejoinWrite, conflict = false;
    const captured = new Promise(resolve => { releaseCapture = resolve; });
    const beaconSlot = accounts[0].storageRoot + `proxion/rooms/${roomId}/voice/`;
    const settled = request => request === leaveWrite && rejoinWrite && !rejoinWrite.isInterceptResolutionHandled() && rejoinWrite.continue().catch(() => {});
    const intercept = request => {
        const beaconPut = request.method() === 'PUT' && request.url().startsWith(beaconSlot);
        if (!held && request.method() === 'GET' && request.url() === accounts[0].storageRoot + 'proxion/identity/signer.json') {
            held = request; releaseCapture();
        } else if (held && !leaveWrite && beaconPut && request.postData()?.includes('"active":false')) {
            // Force the leave's final beacon to land after the rejoin read the
            // slot and before the rejoin writes it, as a slow pod can.
            leaveWrite = request;
        } else if (leaveWrite && !rejoinWrite && beaconPut && request.url() === leaveWrite.url()) {
            rejoinWrite = request; conflict = true; leaveWrite.continue().catch(() => {});
        } else request.continue().catch(() => {});
    };
    a.on('requestfinished', settled); a.on('requestfailed', settled);
    await a.setRequestInterception(true); a.on('request', intercept);
    try {
        await a.evaluate(() => { void window.proxionRoomVoice.poll(); });
        await Promise.race([captured, new Promise((_, reject) => setTimeout(() => reject(Error('Old poll was not held')), 15000))]);
        await click(a, 'leave-voice-channel-btn'); await click(a, 'join-voice-btn'); await joined(a);
        assert(conflict, 'the leave beacon was written between the rejoin read and write');
        for (const page of pages) await receivesTwo(page);
        console.log('  ✓ leave/rejoin restores the mesh while the previous session request and leave beacon are delayed');
    } finally {
        for (const request of [held, leaveWrite, rejoinWrite]) if (request && !request.isInterceptResolutionHandled()) await request.continue().catch(() => {});
        a.off('request', intercept); a.off('requestfinished', settled); a.off('requestfailed', settled); await a.setRequestInterception(false);
    }
    step = 'reconnect';
    await b.evaluate(() => {
        const pc = window.__voicePcs.find(pc => pc.connectionState === 'connected');
        window.__restartedPeer = pc;
        Object.defineProperty(pc, 'iceConnectionState', { configurable: true, get: () => 'failed' });
        pc.oniceconnectionstatechange();
    });
    await wait(b, () => window.__restartedPeer.connectionState === 'closed' && window.__voicePcs.length >= 3);
    for (const page of pages) await receivesTwo(page);
    console.log('  ✓ a failed mesh peer rebuilds through a fresh signed negotiation and resumes audio');
    step = 'mute'; await click(b, 'voice-channel-mute-btn');
    assert(await b.evaluate(() => document.querySelector('#voice-channel-mute-btn').getAttribute('aria-pressed') === 'true'
        && window.__voiceTracks.filter(t => t.kind === 'audio' && t.readyState === 'live').every(t => !t.enabled)));
    await click(b, 'voice-channel-mute-btn');
    assert(await b.evaluate(() => window.__voiceTracks.filter(t => t.kind === 'audio' && t.readyState === 'live').every(t => t.enabled)));
    console.log('  ✓ mute/unmute changes the actual microphone tracks');
    const receivesVideo = page => wait(page, async () => {
        for (const pc of window.__voicePcs.filter(pc => pc.connectionState === 'connected')) {
            let received = false;
            (await pc.getStats()).forEach(row => { if (row.type === 'inbound-rtp' && row.kind === 'video' && row.bytesReceived > 0 && row.framesDecoded > 0) received = true; });
            if (received) return true;
        }
        return false;
    }, null, 40000);
    step = 'camera'; await click(b, 'voice-channel-camera-btn');
    await receivesVideo(a); await receivesVideo(c); await click(b, 'voice-channel-camera-btn');
    console.log('  ✓ camera video is decoded by both other participants');
    step = 'screen-share'; await click(a, 'voice-channel-screenshare-btn');
    await wait(a, () => document.getElementById('voice-channel-screenshare-btn').getAttribute('aria-pressed') === 'true');
    await receivesVideo(b); await receivesVideo(c);
    await a.evaluate(() => {
        window.__sharedScreen = window.__voicePcs.find(pc => pc.connectionState === 'connected').getSenders().find(s => s.track?.kind === 'video').track;
    });
    for (const expected of ['true', 'false']) {
        await click(a, 'voice-channel-camera-btn');
        await wait(a, value => document.getElementById('voice-channel-camera-btn').getAttribute('aria-pressed') === value, expected);
        assert(await a.evaluate(() => window.__sharedScreen.readyState === 'live'
            && window.__voicePcs.filter(pc => pc.connectionState === 'connected').every(pc => pc.getSenders().find(s => s.track?.kind === 'video')?.track === window.__sharedScreen)));
    }
    console.log('  ✓ camera on/off preserves the live screen on every peer sender');
    step = 'leave-rejoin'; await click(c, 'leave-voice-channel-btn');
    assert(await c.evaluate(() => window.__voiceTracks.every(t => t.readyState === 'ended') && window.__voicePcs.every(pc => pc.connectionState === 'closed')));
    for (const page of [a, b]) await wait(page, () => window.proxionRoomVoice.state()?.peers.length === 1);
    await click(c, 'join-voice-btn'); await joined(c);
    for (const page of pages) await receivesTwo(page);
    await receivesVideo(c);
    await click(a, 'voice-channel-camera-btn');
    await wait(a, () => document.getElementById('voice-channel-camera-btn').getAttribute('aria-pressed') === 'true');
    await a.evaluate(() => { window.__restoreCamera = window.__voiceTracks.find(track => track.kind === 'video' && track.readyState === 'live' && track !== window.__sharedScreen); });
    await click(a, 'voice-channel-screenshare-btn');
    await wait(a, () => document.getElementById('voice-channel-screenshare-btn').getAttribute('aria-pressed') === 'false');
    assert(await a.evaluate(() => window.__sharedScreen.readyState === 'ended' && window.__restoreCamera?.readyState === 'live'
        && window.__voicePcs.filter(pc => pc.connectionState === 'connected').every(pc => pc.getSenders().find(s => s.track?.kind === 'video')?.track === window.__restoreCamera)));
    await click(a, 'voice-channel-camera-btn');
    console.log('  ✓ stopping screen sharing restores the current camera track');
    console.log('  ✓ screen sharing reaches both peers and a late joiner, then stops');
    console.log('  ✓ leaving stops capture and connections; rejoining creates a working fresh mesh');
    step = 'owner-leaves'; await click(a, 'leave-voice-channel-btn');
    for (const page of [b, c]) await wait(page, () => window.proxionRoomVoice.state()?.peers.length === 1);
    assert(await b.evaluate(() => window.__voicePcs.some(pc => pc.connectionState === 'connected')));
    assert(await c.evaluate(() => window.__voicePcs.some(pc => pc.connectionState === 'connected')));
    await click(a, 'join-voice-btn'); await joined(a);
    for (const page of pages) await receivesTwo(page);
    console.log('  ✓ the owner can leave while members stay connected, then join their channel again');
    step = 'revoke';
    await click(a, 'members-toggle');
    await wait(a, webid => !!document.querySelector(`#members-list [data-webid="${CSS.escape(webid)}"]`), accounts[2].webId);
    // Use the real owner command; the member's poll must observe its revoked
    // Solid policy and release capture without a peer-only local mock.
    // Owner moderation is exercised through the actual member context menu.
    await a.evaluate(webid => document.querySelector(`#members-list [data-webid="${CSS.escape(webid)}"]`).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 500, clientY: 200 })), accounts[2].webId);
    const kick = await a.$('#member-context-menu [data-role-action="kick"]');
    assert(kick, 'owner kick control exists'); await kick.click();
    await wait(a, () => getComputedStyle(document.getElementById('confirm-modal')).display !== 'none'); await click(a, 'confirm-ok');
    await wait(c, () => !window.proxionRoomVoice.state(), null, 30000);
    assert(await c.evaluate(() => window.__voiceTracks.every(t => t.readyState === 'ended')));
    console.log('  ✓ owner removal revokes room voice and stops the removed member microphone');
    step = 'reload'; await b.reload({ waitUntil: 'load' }); await wait(b, () => !!window.proxionRoomVoice);
    assert.equal(await b.evaluate(() => window.proxionRoomVoice.state()), null);
    await wait(a, () => window.proxionRoomVoice.state()?.peers.length === 0, null, 35000);
    await wait(b, id => !!document.getElementById('nav-' + id), roomId);
    await b.evaluate(id => document.getElementById('nav-' + id).querySelector('.room-item-body').click(), roomId);
    await seesText(b, desktopText); await seesText(b, compactText);
    await click(b, 'join-voice-btn'); await joined(b);
    for (const page of [a, b]) await wait(page, () => [...document.querySelectorAll('audio[data-vc-webid]')]
        .filter(audio => !audio.paused && !audio.muted && audio.currentTime > 0).length === 1);
    console.log('  ✓ reload preserves the room, expires old voice, and resumes audio after a fresh explicit join');
    await click(b, 'leave-voice-channel-btn');
    await click(a, 'leave-voice-channel-btn');
    assert.deepEqual(errors, []);
    console.log('SMOKE PASSED: Solid browser group voice, mute, leave/rejoin, removal and explicit reload join');
} catch (error) {
    console.error(`SMOKE FAILED [${step}]: ${error.stack}`);
    for (const [n, page] of pages.entries()) {
        const { log, failed, pending } = traces[n].dump(), list = lines => lines.join('\n  ') || '(none)';
        console.error(`${n} ${traces[n].name} recent:\n  ${list(log.slice(-40))}\n${n} unsuccessful:\n  ${list(failed.slice(-30))}\n${n} pending:\n  ${list(pending)}`);
        try { console.error(n, await page.evaluate(() => ({ state: window.proxionRoomVoice?.state(), join: ((b, l) => ({ disabled: b?.disabled, shown: b?.style.display, leave: l?.style.display }))(document.getElementById('join-voice-btn'), document.getElementById('leave-voice-channel-btn')), toasts: [...document.querySelectorAll('.toast')].map(e => e.textContent), toastLog: window.__toastLog?.slice(-10), audio: [...document.querySelectorAll('audio[data-vc-webid]')].map(el => ({ paused: el.paused, time: el.currentTime, muted: el.muted })), peers: window.__voicePcs?.map(pc => ({ connection: pc.connectionState, ice: pc.iceConnectionState, local: pc.localDescription?.type, remote: pc.remoteDescription?.type })) }))); } catch { /* page closed */ }
    }
    process.exitCode = 1;
} finally { await browser?.close(); served?.server.close(); css?.stop(); }
