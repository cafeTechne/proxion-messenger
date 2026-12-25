// The gateway's own STUN responder serves a real browser. With PROXION_STUN_PORT
// set, the gateway answers STUN and advertises it as stun_urls; the app picks it
// up on connect (no third-party STUN), and Chromium's ICE gathering gets answers
// from it. A closed port, as a control, makes the same gathering report an error.
import { existsSync } from 'fs';
import { createSocket } from 'dgram';
import { networkInterfaces } from 'os';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(p => existsSync(p));
if (!CHROME) skipSmoke('No Chrome found; set PROXION_CHROME.');
const lan = Object.values(networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)?.address;
if (!lan) skipSmoke('No non-loopback IPv4 interface for a STUN round trip.');
const udpPort = () => new Promise(res => { const s = createSocket('udp4'); s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const [stunPort, closedPort] = [await udpPort(), await udpPort()];
process.env.PROXION_STUN_PORT = String(stunPort);
process.env.PROXION_STUN_URL = `stun:${lan}:${stunPort}`;
const { smokeGateway } = await import('./scripts/gw-harness.mjs');

let step = 'init', browser = null, gw = null;
try {
    step = 'gateway';
    gw = await smokeGateway();
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => { localStorage.setItem('proxion_display_name', 'Stun'); localStorage.setItem('proxion_pod_setup_skipped', '1'); });
    await page.goto(gw.url, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { timeout: 30000, polling: 500 });

    step = 'advertised';
    const url = `stun:${lan}:${stunPort}`;
    await page.waitForFunction(async u => (await import('./connectivity.js')).currentStun().includes(u), { timeout: 20000, polling: 500 }, url);
    const list = await page.evaluate(async () => (await import('./connectivity.js')).currentStun());
    if (list.some(u => /google/.test(u))) throw Error('third-party STUN in the default list: ' + list.join(','));
    console.log('  ✓ the app learned the gateway\'s STUN URL on connect and lists no third-party STUN');

    step = 'gather';
    const gather = u => page.evaluate(async stunUrl => {
        const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });
        const errors = [], types = [];
        pc.onicecandidateerror = e => errors.push(e.errorCode);
        pc.onicecandidate = e => { if (e.candidate) types.push(e.candidate.type); };
        pc.createDataChannel('probe');
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise(res => { const t = setTimeout(res, 45000); pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } }; });
        pc.close();
        return { errors, types };
    }, u);
    const live = await gather(url);
    const closed = await gather(`stun:${lan}:${closedPort}`);
    if (!closed.errors.length || closed.types.includes('srflx')) throw Error('control: a closed STUN port did not fail, so the check is not meaningful: ' + JSON.stringify(closed));
    if (live.errors.length || !live.types.includes('srflx')) throw Error(`gateway STUN did not answer: ${JSON.stringify(live)}`);
    console.log(`  ✓ Chromium got a server-reflexive candidate from the gateway's STUN (control on a closed port: error ${closed.errors[0]}, none)`);
    console.log('STUN SMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}]`, error?.message || error);
    process.exitCode = 1;
} finally {
    try { await browser?.close(); } catch { /**/ }
    try { await gw?.stop(); } catch { /**/ }
}
