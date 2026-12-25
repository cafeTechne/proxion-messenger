// Real gateway UI: attachment reads and recordings stay with their original
// conversation, and successful file/voice messages survive reload.
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { smokeGateway } from './scripts/gw-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const chrome = [process.env.PROXION_CHROME, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => path && existsSync(path));
if (!chrome) skipSmoke('Set PROXION_CHROME to a Chromium executable.');
let gateway, browser, page, step = 'start';
const wire = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = (fn, arg) => page.waitForFunction(fn, { polling: 100, timeout: 20000 }, arg);
const click = selector => page.evaluate(selector => document.querySelector(selector).click(), selector);
const ok = message => console.log('  ✓ ' + message);
async function open(id) {
    await wait(id => !!document.getElementById('nav-' + id)?.querySelector('.room-item-body'), id);
    await page.evaluate(id => document.getElementById('nav-' + id).querySelector('.room-item-body').click(), id);
    await wait(id => document.getElementById('nav-' + id)?.classList.contains('active'), id);
    await sleep(250);
}
async function create(name) {
    await click('#create-room-btn'); await page.type('#room-name-input', name);
    await page.evaluate(() => { document.getElementById('room-e2e-toggle').checked = false; });
    await click('#room-create-submit');
    await wait(() => document.getElementById('room-invite-result')?.style.display !== 'none');
    await click('#room-create-done-btn');
    await wait(name => [...document.querySelectorAll('#room-list li')].some(row => row.textContent.includes(name)), name);
    const id = await page.evaluate(name => [...document.querySelectorAll('#room-list li')].find(row => row.textContent.includes(name)).id.slice(4), name);
    // room_created schedules opening the new room. Finish that navigation
    // before the fixture explicitly chooses the attachment destination.
    await wait(id => document.getElementById('nav-' + id)?.classList.contains('active'), id);
    return id;
}
async function file(name) {
    await page.evaluate(name => {
        const transfer = new DataTransfer(); transfer.items.add(new File(['attachment test'], name, { type: 'text/plain' }));
        const input = document.getElementById('file-input'); input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true }));
    }, name);
    await page.waitForSelector('#file-confirm-modal', { visible: true }); await click('#file-confirm-ok');
}
try {
    gateway = await smokeGateway();
    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors',
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    page = await (await browser.createBrowserContext()).newPage(); const errors = [];
    const cdp = await page.createCDPSession(); await cdp.send('Network.enable');
    cdp.on('Network.webSocketFrameSent', event => {
        try { const message = JSON.parse(event.response.payloadData);
            if (['send_voice_message', 'get_local_history'].includes(message.cmd)) wire.push({ cmd: message.cmd, room: message.room_id, thread: message.thread_id });
        } catch { /* unrelated socket data */ }
    });
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluateOnNewDocument(() => {
        localStorage.setItem('proxion_display_name', 'Media Tester'); localStorage.setItem('proxion_pod_setup_skipped', '1');
    });
    await page.goto(gateway.url, { waitUntil: 'load' });
    await wait(() => document.querySelector('.dot')?.classList.contains('online'));
    await page.evaluate(() => { const modal = document.getElementById('onboarding-modal'); if (modal) modal.style.display = 'none'; });
    const first = await create('media-first'), second = await create('media-second');
    await open(first);
    step = 'delayed-file';
    // Room files go device to device; hold the offer's roster read open.
    await wait(() => !!window.proxionNativeRoomDirect);
    await page.evaluate(() => {
        const io = window.proxionNativeRoomDirect.io, original = io.prepareOffer;
        io.prepareOffer = roomId => new Promise(resolve => {
            window.resumeMediaRead = () => { io.prepareOffer = original; resolve(original(roomId)); };
        });
    });
    await file('delayed.txt'); await wait(() => typeof window.resumeMediaRead === 'function');
    await open(second); await page.evaluate(() => window.resumeMediaRead()); await sleep(500);
    if (await page.evaluate(() => [...document.querySelectorAll('#message-feed .attachment')].some(el => el.textContent.includes('delayed.txt')))) throw Error('Delayed attachment moved to the new room');
    await open(first);
    if (await page.evaluate(() => [...document.querySelectorAll('#message-feed .attachment')].some(el => el.textContent.includes('delayed.txt')))) throw Error('Cancelled attachment was sent');
    ok('a delayed file read is cancelled when its original conversation changes');
    step = 'normal-file'; await file('confirmed.txt');
    await wait(() => document.querySelector('#message-feed a[download="confirmed.txt"]')?.getAttribute('href')
        === 'data:application/octet-stream;base64,YXR0YWNobWVudCB0ZXN0');
    ok('a confirmed attachment sends to the selected room');
    step = 'changed-recording';
    await page.evaluate(() => document.getElementById('voice-record-btn').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await wait(() => document.getElementById('voice-recording-bar')?.classList.contains('active'));
    await sleep(700); await open(second);
    await page.evaluate(() => document.getElementById('voice-record-btn').dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));
    await sleep(500);
    if (await page.evaluate(() => !!document.querySelector('#message-feed .audio-message'))) throw Error('Recording moved to the new room');
    await open(first);
    if (await page.evaluate(() => !!document.querySelector('#message-feed .audio-message'))) throw Error('Changed-conversation recording was sent');
    ok('a recording cannot move into another room');
    step = 'cancel-pending-recording';
    await page.evaluate(() => {
        const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async options => {
            const stream = await original(options);
            if (!window.__heldRecording) {
                window.__heldRecording = stream;
                return new Promise(resolve => { window.__resumeRecording = () => resolve(stream); });
            }
            window.__replacementRecording = stream; return stream;
        };
    });
    await page.click('#voice-record-btn'); await wait(() => !!window.__resumeRecording);
    await page.click('#voice-record-cancel'); await page.click('#voice-record-btn');
    await wait(() => document.getElementById('voice-recording-bar')?.classList.contains('active'));
    await wait(() => window.__replacementRecording?.getTracks().some(track => track.readyState === 'live')
        && document.getElementById('voice-recording-bar')?.classList.contains('active'));
    await page.evaluate(() => window.__resumeRecording());
    await wait(() => window.__heldRecording.getTracks().every(track => track.readyState === 'ended'));
    if (!await page.evaluate(() => window.__replacementRecording.getTracks().some(track => track.readyState === 'live')
        && document.getElementById('voice-recording-bar').classList.contains('active'))) throw Error('Old permission result stopped the replacement recorder');
    await click('#voice-record-cancel');
    await wait(() => window.__replacementRecording.getTracks().every(track => track.readyState === 'ended'));
    ok('cancelled pending microphone capture cannot block or stop its replacement');
    step = 'normal-recording'; await page.click('#voice-record-btn');
    await wait(() => document.getElementById('voice-recording-bar')?.classList.contains('active'));
    await sleep(800); await page.click('#voice-record-btn');
    await wait(() => !!document.querySelector('#message-feed .audio-message audio'));
    ok('a normal voice message sends with real recorded audio');
    step = 'reload'; await page.reload({ waitUntil: 'load' });
    await wait(() => document.querySelector('.dot')?.classList.contains('online')); await open(first);
    await wait(() => {
        const msgs = [...document.querySelectorAll('#message-feed .message')];
        return msgs.some(el => el.textContent.includes('confirmed.txt'))
            && msgs.some(el => el.textContent.includes('voice.webm'));
    });
    ok('file and voice history survive reload');
    if (errors.length) throw Error('Uncaught page errors: ' + errors.join('; '));
    console.log('\nSMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}] ${error.stack || error}`);
    if (page) console.error(JSON.stringify({ wire, ui: await page.evaluate(() => ({
        active: [...document.querySelectorAll('#room-list li.active')].map(el => el.id),
        header: document.getElementById('chat-header-name')?.innerText, feed: document.getElementById('message-feed')?.innerText,
    })) }));
    process.exitCode = 1;
} finally {
    if (browser) await browser.close(); if (gateway) await gateway.stop();
}
