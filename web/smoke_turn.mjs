// The gateway's built-in first-party TURN relay serves a real browser:
// with PROXION_TURN_ENABLED=1 and PROXION_TURN_ALLOW_PRIVATE=1, Chromium
// with iceTransportPolicy: 'relay' gathers a relay candidate from the
// gateway's TURN server and transfers bytes over an RTCDataChannel.
import { existsSync } from 'fs';
import { createSocket } from 'dgram';
import { networkInterfaces } from 'os';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(p => existsSync(p));
if (!CHROME) skipSmoke('No Chrome found; set PROXION_CHROME.');
const lan = Object.values(networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)?.address;
if (!lan) skipSmoke('No non-loopback IPv4 interface for TURN relay smoke.');
const udpPort = () => new Promise(res => { const s = createSocket('udp4'); s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const turnPort = await udpPort();
process.env.PROXION_STUN_PORT = String(turnPort);
process.env.PROXION_STUN_HOST = '0.0.0.0';
process.env.PROXION_TURN_ADVERTISED_IP = '127.0.0.1';
process.env.PROXION_TURN_ENABLED = '1';
process.env.PROXION_TURN_ALLOW_PRIVATE = '1';
const { smokeGateway } = await import('./scripts/gw-harness.mjs');

let step = 'init', browser = null, gw = null;
try {
    step = 'gateway';
    gw = await smokeGateway();
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => {
        localStorage.setItem('proxion_display_name', 'TurnSmoke');
        localStorage.setItem('proxion_pod_setup_skipped', '1');
        window.__events = [];
        const desc = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
        Object.defineProperty(WebSocket.prototype, 'onmessage', { configurable: true, get: desc.get,
            set(listener) { desc.set.call(this, typeof listener !== 'function' ? listener : event => {
                try { window.__events.push(JSON.parse(event.data)); } catch { /* ignore */ }
                return listener.call(this, event);
            }); } });
    });
    await page.goto(gw.url, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 30000, polling: 500 });

    step = 'credentials';
    const creds = await page.evaluate(async () => {
        const res = await fetch('/turn-credentials');
        if (!res.ok) return null;
        return res.json();
    });
    const turnUrl = `turn:127.0.0.1:${turnPort}`;
    if (!creds || !creds.urls?.[0]?.startsWith('turn:127.0.0.1:') || !creds.username || !creds.credential) {
        throw Error('missing first-party /turn-credentials: ' + JSON.stringify(creds));
    }
    console.log('  ✓ gateway issued first-party TURN credentials for', creds.urls[0]);

    step = 'relay-datachannel';
    const result = await page.evaluate(async (iceServer, lanIp) => {
        const pcA = new RTCPeerConnection({ iceServers: [iceServer], iceTransportPolicy: 'relay' });
        const pcB = new RTCPeerConnection({ iceServers: [{ urls: 'stun:' + lanIp + ':' + iceServer.urls.split(':').at(-1) }] });
        const typesA = [];
        let gotMsg = null;

        pcA.onicecandidate = e => {
            if (e.candidate) {
                typesA.push(e.candidate.type);
                pcB.addIceCandidate(e.candidate).catch(() => {});
            }
        };
        pcB.onicecandidate = e => {
            // Only forward non-loopback LAN candidate so pcA's TURN self-IP guard stays intact.
            if (e.candidate && e.candidate.candidate.includes(lanIp)) {
                pcA.addIceCandidate(e.candidate).catch(() => {});
            }
        };

        const dcA = pcA.createDataChannel('turn-probe');
        const received = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('datachannel timeout typesA=' + JSON.stringify(typesA) + ' iceA=' + pcA.iceConnectionState + ' iceB=' + pcB.iceConnectionState)), 20000);
            pcB.ondatachannel = ev => {
                ev.channel.onmessage = msg => { clearTimeout(timer); gotMsg = msg.data; resolve(msg.data); };
            };
        });
        dcA.onopen = () => dcA.send('hello-via-first-party-turn');

        await pcA.setLocalDescription(await pcA.createOffer());
        await pcB.setRemoteDescription(pcA.localDescription);
        await pcB.setLocalDescription(await pcB.createAnswer());
        await pcA.setRemoteDescription(pcB.localDescription);

        await received;
        pcA.close();
        pcB.close();
        return { typesA, gotMsg };
    }, { urls: turnUrl, username: creds.username, credential: creds.credential }, lan);

    if (!result.typesA.includes('relay')) throw Error('no relay candidate gathered: ' + JSON.stringify(result));
    if (result.gotMsg !== 'hello-via-first-party-turn') throw Error('unexpected datachannel payload: ' + JSON.stringify(result));
    console.log('  ✓ Chromium gathered a relay candidate from the gateway TURN server and moved bytes over RTCDataChannel');
    console.log('TURN SMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}]`, error?.message || error);
    process.exitCode = 1;
} finally {
    try { await browser?.close(); } catch { /**/ }
    try { await gw?.stop(); } catch { /**/ }
}
