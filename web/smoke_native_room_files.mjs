// A file shared in an encrypted native room, between members on two gateways.
// The offer is a sealed room message; signaling goes device to device as
// `room_direct_control`; the bytes go over WebRTC. Neither gateway is sent the
// file, its name, or any file custody command.
//
//   node web/smoke_native_room_files.mjs
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!CHROME) skipSmoke('Set PROXION_CHROME for the native room file journey.');
const wait = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, { timeout, polling: 250 }, arg);
let browser, step = 'start', pickerDir = null; const gateways = [], errors = [];
const ok = text => console.log('  ✓ ' + text);
async function client(gateway, label) {
    const page = await (await browser.createBrowserContext()).newPage();
    page.on('pageerror', error => errors.push(label + ': ' + error.message));
    await page.evaluateOnNewDocument(label => {
        localStorage.setItem('proxion_display_name', label); localStorage.setItem('proxion_pod_setup_skipped', '1');
        window.__frames = [];
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (wire) {
            try { window.__frames.push(JSON.parse(wire)); } catch { /* other frame */ }
            return send.call(this, wire);
        };
    }, label);
    await page.goto(gateway.url, { waitUntil: 'load' });
    await wait(page, () => document.querySelector('.dot')?.classList.contains('online'));
    return page;
}
const openRoom = (page, name) => page.evaluate(name => {
    const li = [...document.querySelectorAll('#room-list li')].find(l => l.textContent.includes(name));
    (li.querySelector('[data-room-id]') || li.querySelector('button,a') || li).click();
}, name);
try {
    step = 'gateways';
    for (const name of ['a', 'b']) gateways.push(await federatedGateway(name));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
    const alice = await client(gateways[0], 'Room A'), bob = await client(gateways[1], 'Room B');

    step = 'room';
    const ROOM = 'files-' + Math.random().toString(36).slice(2, 6);
    await alice.evaluate(() => document.getElementById('create-room-btn').click());
    await alice.waitForSelector('#room-name-input', { visible: true });
    if (!await alice.evaluate(() => document.getElementById('room-e2e-toggle').checked)) throw Error('encryption is not on by default');
    await alice.type('#room-name-input', ROOM);
    await alice.evaluate(() => document.getElementById('room-create-submit').click());
    await wait(alice, () => (document.getElementById('room-invite-url')?.textContent || '').includes('?join='));
    const link = await alice.evaluate(() => document.getElementById('room-invite-url').textContent.trim());
    await alice.evaluate(() => document.getElementById('room-create-done-btn').click());
    await bob.evaluate(() => document.getElementById('join-room-btn').click());
    await bob.waitForSelector('#join-room-input', { visible: true });
    await bob.type('#join-room-input', link);
    await bob.evaluate(() => document.getElementById('join-room-submit-btn').click());
    await wait(bob, name => [...document.querySelectorAll('#room-list li')].some(l => l.textContent.includes(name)), ROOM);
    await openRoom(alice, ROOM); await openRoom(bob, ROOM);
    for (const page of [alice, bob]) await wait(page, () => !!window.proxionNativeRoomDirect);
    // A message each way, so both hold the room key before the offer.
    const hello = 'hello-' + Date.now();
    await bob.focus('#message-input'); await bob.type('#message-input', hello); await bob.keyboard.press('Enter');
    await wait(alice, text => document.getElementById('message-feed')?.innerText.includes(text), hello);
    ok('an encrypted native room with members on two gateways');

    step = 'offer';
    const name = 'room-file-' + Date.now() + '.txt', body = 'device to device in a native room ' + Date.now();
    const pickerBase = join(homedir(), 'Downloads'); mkdirSync(pickerBase, { recursive: true });
    pickerDir = mkdtempSync(join(pickerBase, 'proxion-native-room-'));
    writeFileSync(join(pickerDir, name), body);
    await alice.bringToFront();
    await (await alice.$('#file-input')).uploadFile(join(pickerDir, name));
    await alice.waitForSelector('#file-confirm-ok', { visible: true }); await alice.click('#file-confirm-ok');
    await wait(alice, name => [...document.querySelectorAll('#message-feed .message')].some(el => el.textContent.includes(name) && el.querySelector('a[download]')), name);
    ok('the composer offers the file as a room message, and the sender sees the file itself');

    step = 'download';
    await bob.bringToFront();
    await wait(bob, name => [...document.querySelectorAll('#message-feed [data-room-direct-card]')]
        .some(card => card.querySelector('.attachment-name')?.textContent === name && !card.querySelector('[data-room-direct-offer]')?.disabled), name, 60000);
    await bob.evaluate(name => [...document.querySelectorAll('#message-feed [data-room-direct-card]')]
        .find(card => card.querySelector('.attachment-name')?.textContent === name).querySelector('[data-room-direct-offer]').click(), name);
    const roomId = decodeURIComponent(new URL(link).searchParams.get('join').split('~')[0]);
    try {
        await wait(bob, name => [...document.querySelectorAll('#message-feed .message')].some(el => el.textContent.includes(name)
            && !el.querySelector('[data-room-direct-offer]')), name, 90000);
    } catch {
        const pick = id => window.proxionNativeRoomDirect?.controller.list(id).map(i => ({ phase: i.phase, reason: i.reason, name: i.offer.file.name }));
        const state = { alice: await alice.evaluate(pick, roomId), bob: await bob.evaluate(pick, roomId) };
        throw Error('download did not finish: ' + JSON.stringify({ roomId, state, errors }));
    }
    const got = await bob.evaluate(name => {
        const link = [...document.querySelectorAll('#message-feed .message')].find(el => el.textContent.includes(name))?.querySelector('a[download]');
        const b64 = link?.getAttribute('href')?.split('base64,')[1];
        return b64 ? new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0))) : null;
    }, name);
    if (got !== body) throw Error('received bytes differ: ' + JSON.stringify(got));
    ok('a member on the other gateway downloads the exact bytes from the sender');

    step = 'audit';
    for (const [page, label] of [[alice, 'A'], [bob, 'B']]) {
        const frames = await page.evaluate(() => window.__frames);
        const custody = frames.filter(f => /^(send_file|file_|native_media_)/.test(f.cmd || ''));
        if (custody.length) throw Error(label + ' used gateway custody: ' + [...new Set(custody.map(f => f.cmd))].join(','));
        const leaked = frames.filter(f => JSON.stringify(f).includes(name) || JSON.stringify(f).includes(body));
        if (leaked.length) throw Error(label + ' sent the file name or bytes to its gateway: ' + [...new Set(leaked.map(f => f.cmd))].join(','));
        if (!frames.some(f => f.cmd === 'room_direct_control')) throw Error(label + ' sent no room controls');
    }
    if (errors.length) throw Error('page errors: ' + errors.join(' | '));
    ok('no file custody command, no file name or bytes to either gateway, no page errors');
    console.log('NATIVE ROOM FILES SMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}] ${error.stack}`);
    for (const page of await browser?.pages() || []) console.error('diag', JSON.stringify(await page.evaluate(() => ({
        sent: window.__frames?.filter(f => /room_direct|send_room|get_room_members/.test(f.cmd || '')).map(f => ({ cmd: f.cmd, to: f.to_device_id, len: JSON.stringify(f).length })).slice(-20),
        ready: !!window.proxionNativeRoomDirect,
        feed: document.getElementById('message-feed')?.innerText.slice(-600),
    })).catch(e => e.message)).slice(0, 3000));
    if (errors.length) console.error('page errors', errors.join(' | '));
    process.exitCode = 1;
} finally {
    if (pickerDir) rmSync(pickerDir, { recursive: true, force: true });
    if (browser) await browser.close();
    for (const gateway of gateways.reverse()) await gateway.stop();
}
