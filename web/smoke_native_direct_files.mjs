// Native contacts on two gateways send a file device to device. The gateways
// only relay sealed controls (`native_direct_control`) and never hold the file:
// no native media custody command, no plaintext name, nothing stored.
//
//   node web/smoke_native_direct_files.mjs
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!CHROME) skipSmoke('Set PROXION_CHROME for the native direct-file journey.');
const wait = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, { timeout, polling: 250 }, arg);
let browser, step = 'start'; const gateways = [], errors = [];
const ok = text => console.log('  ✓ ' + text);
async function client(gateway, label) {
    const page = await (await browser.createBrowserContext()).newPage();
    page.on('pageerror', error => errors.push(label + ': ' + error.message));
    await page.evaluateOnNewDocument(label => {
        localStorage.setItem('proxion_display_name', label); localStorage.setItem('proxion_pod_setup_skipped', '1');
        window.__frames = []; window.__events = [];
        const desc = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
        Object.defineProperty(WebSocket.prototype, 'onmessage', { configurable: true, get: desc.get,
            set(listener) { desc.set.call(this, typeof listener !== 'function' ? listener : event => {
                try { const p = JSON.parse(event.data); if (/native_direct|native_media_capability|peer_device_keys|device_xwing_published/.test(p.type || '')) window.__events.push(p); } catch { /* other */ }
                return listener.call(this, event);
            }); } });
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (wire) {
            window.__ws = this;
            try { window.__frames.push(JSON.parse(wire)); } catch { /* other frame */ }
            return send.call(this, wire);
        };
    }, label);
    await page.goto(gateway.url, { waitUntil: 'load' });
    await wait(page, () => document.querySelector('.dot')?.classList.contains('online'));
    return page;
}
async function befriend(sender, receiver) {
    await receiver.bringToFront(); await receiver.click('#settings-btn');
    await wait(receiver, () => !!localStorage.getItem('proxion_my_address'));
    const address = await receiver.evaluate(() => localStorage.getItem('proxion_my_address'));
    await receiver.click('#settings-cancel-btn');
    await sender.bringToFront(); await sender.click('#add-peer-btn'); await sender.waitForSelector('#add-peer-input', { visible: true });
    await sender.type('#add-peer-input', address); await sender.click('#add-peer-submit-btn');
    await receiver.bringToFront(); await receiver.waitForSelector('[data-fr-action="accept"]', { visible: true });
    await receiver.click('[data-fr-action="accept"]');
}
async function thread(page, label) {
    await wait(page, label => [...document.querySelectorAll('#dm-list li.dm-item')].some(row => row.querySelector('.dm-item-label')?.getAttribute('title') === label), label);
    return page.evaluate(label => [...document.querySelectorAll('#dm-list li.dm-item')].find(row => row.querySelector('.dm-item-label')?.getAttribute('title') === label).id.slice(4), label);
}
async function open(page, id) {
    await page.bringToFront(); await page.locator(`[id="nav-${id}"] [data-roving-target]`).click();
    await wait(page, id => document.getElementById('nav-' + id)?.classList.contains('active'), id);
}
async function sendText(page, text) { await page.focus('#message-input'); await page.type('#message-input', text); await page.keyboard.press('Enter'); }
async function gatewayDid(page) {
    await page.bringToFront(); await page.click('#settings-btn');
    await wait(page, () => !!localStorage.getItem('proxion_my_address'));
    const did = await page.evaluate(() => localStorage.getItem('proxion_my_address').split('@')[0]);
    await page.click('#settings-cancel-btn');
    return did;
}
try {
    step = 'gateways';
    for (const name of ['a', 'b']) gateways.push(await federatedGateway(name));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
    const a = await client(gateways[0], 'Direct A'), b = await client(gateways[1], 'Direct B');
    step = 'friendship'; await befriend(a, b);
    const ab = await thread(a, 'Direct B'), ba = await thread(b, 'Direct A');
    // A message each way sets up the ratchet and each side's view of the other's key.
    step = 'keys'; await open(a, ab); await sendText(a, 'hello-b'); await open(b, ba); await sendText(b, 'hello-a');
    await wait(a, () => document.getElementById('message-feed')?.innerText.includes('hello-a'));
    await wait(b, () => document.getElementById('message-feed')?.innerText.includes('hello-b'));
    step = 'ready';
    await wait(a, () => window.proxionNativeDirectFiles?.service.ready()); await wait(b, () => window.proxionNativeDirectFiles?.service.ready());
    const didA = await gatewayDid(a), didB = await gatewayDid(b);
    ok('both desktops registered for direct files with native contacts');

    step = 'xwing';
    // Each device signs its X-Wing key into its gateway roster; the contact on the
    // other gateway reads it through federation (as B's gateway DID, with the
    // gateway's cert for its owner) and checks the signature and the chain.
    for (const page of [a, b]) await wait(page, () => window.__events.some(e => e.type === 'device_xwing_published' && e.ok));
    const roster = await a.evaluate(async peer => {
        for (let i = 0; i < 160; i++) {
            if (i % 50 === 0) window.__ws.send(JSON.stringify({ cmd: 'get_peer_device_keys', peer_webid: peer }));
            const hit = window.__events.find(e => e.type === 'peer_device_keys' && e.peer_webid === peer && e.devices?.some(d => d.xwing_pub));
            if (hit) {
                const { verifiedRosterXwing } = await import('/device-xwing.js');
                const flip = d => ({ ...d, xwing_pub: (d.xwing_pub[0] === 'A' ? 'B' : 'A') + d.xwing_pub.slice(1) });
                return { verified: await verifiedRosterXwing(peer, hit.devices), forged: await verifiedRosterXwing(peer, hit.devices.map(flip)) };
            }
            await new Promise(r => setTimeout(r, 500));
        }
        return { events: window.__events.filter(e => e.type === 'peer_device_keys').map(e => ({ p: e.peer_webid, d: e.devices?.map(d => Object.keys(d)) })) };
    }, didB);
    if (roster?.verified?.length !== 1 || roster.forged.length) throw Error('roster X-Wing key: ' + JSON.stringify(roster));
    ok('a contact on another gateway reads and verifies the device-signed X-Wing key');

    step = 'send';
    const bytes = Array.from({ length: 200000 }, (_, i) => (i * 31 + 7) & 255), name = 'native-direct-' + Date.now() + '.pdf';
    await open(a, ab);
    const sent = await a.evaluate(async ({ peer, bytes, name }) => window.proxionNativeDirectFiles.service.send(peer,
        new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), { name, mime: 'application/pdf' }), { peer: didB, bytes, name });
    if (!sent?.ok) throw Error('send refused: ' + JSON.stringify(sent));
    ok('A offered the file to B over the gateway relay');

    step = 'accept'; await open(b, ba);
    await wait(b, ({ peer, id }) => window.proxionNativeDirectFiles.service.list(peer).some(item => item.offer.transferId === id), { peer: didA, id: sent.transferId }, 60000);
    const accepted = await b.evaluate(id => window.proxionNativeDirectFiles.service.action(id, 'accept'), sent.transferId);
    if (!accepted?.ok) throw Error('accept failed: ' + JSON.stringify(accepted));
    try {
        await wait(b, ({ peer, id }) => window.proxionNativeDirectFiles.service.list(peer).some(item => item.offer.transferId === id && item.received), { peer: didA, id: sent.transferId }, 90000);
    } catch (error) {
        const pick = ({ peer, id }) => window.proxionNativeDirectFiles.service.list(peer).filter(i => i.offer.transferId === id).map(i => ({ phase: i.phase, reason: i.reason, bytes: i.bytes }));
        throw Error(`transfer did not finish: a=${JSON.stringify(await a.evaluate(pick, { peer: didB, id: sent.transferId }))} b=${JSON.stringify(await b.evaluate(pick, { peer: didA, id: sent.transferId }))}`);
    }
    const got = await b.evaluate(async id => {
        const source = await window.proxionNativeDirectFiles.service.readSource(id);
        return source ? Array.from(new Uint8Array(await source.blob.arrayBuffer())) : null;
    }, sent.transferId);
    if (!got || got.length !== bytes.length || got.some((v, i) => v !== bytes[i])) throw Error('received bytes differ');
    ok('B received the exact bytes directly from A');

    step = 'chat';
    await wait(b, name => document.getElementById('message-feed')?.innerText.includes(name), name, 30000);
    ok('the file appears in the native chat on the receiving side');

    step = 'composer';
    // The ordinary file picker takes the same direct route.
    const pickerName = 'picked-' + Date.now() + '.txt';
    const { writeFileSync, mkdtempSync, mkdirSync, rmSync } = await import('node:fs'), { join } = await import('node:path'), { homedir } = await import('node:os');
    const pickerBase = join(homedir(), 'Downloads'); mkdirSync(pickerBase, { recursive: true });
    const pickerDir = mkdtempSync(join(pickerBase, 'proxion-native-direct-'));
    const pickerPath = join(pickerDir, pickerName);
    try {
        writeFileSync(pickerPath, 'chosen through the composer');
        await open(a, ab);
        await (await a.$('#file-input')).uploadFile(pickerPath);
        await a.waitForSelector('#file-confirm-ok', { visible: true }); await a.click('#file-confirm-ok');
        await wait(b, ({ peer, name }) => window.proxionNativeDirectFiles.service.list(peer).some(item => item.offer.file.name === name), { peer: didA, name: pickerName }, 60000);
        ok('a file chosen in the composer is offered directly too');
    } finally { rmSync(pickerDir, { recursive: true, force: true }); }

    step = 'audit';
    for (const [page, label] of [[a, 'A'], [b, 'B']]) {
        const frames = await page.evaluate(() => window.__frames);
        const custody = frames.filter(f => ['native_media_begin', 'native_media_part', 'native_media_commit', 'send_file'].includes(f.cmd));
        if (custody.length) throw Error(label + ' used gateway custody: ' + custody.map(f => f.cmd).join(','));
        if (frames.some(f => JSON.stringify(f).includes(name) || JSON.stringify(f).includes(pickerName))) throw Error(label + ' sent a file name to its gateway in plaintext');
        const controls = frames.filter(f => f.cmd === 'native_direct_control');
        if (!controls.length || controls.some(f => f.frame?.e2e !== true)) throw Error(label + ' sent no sealed controls');
        if (frames.some(f => f.cmd === 'local_dm' && typeof f.content === 'string' && f.content.startsWith('[proxion-direct-file:'))) throw Error(label + ' sent a control as a chat DM');
    }
    if (errors.length) throw Error('page errors: ' + errors.join(' | '));
    ok('no gateway custody, no plaintext file name, controls only as sealed relays, no page errors');
    console.log('NATIVE DIRECT FILES SMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}] ${error.stack}`);
    for (const page of await browser?.pages() || []) console.error('diag', JSON.stringify(await page.evaluate(() => ({
        sent: window.__frames?.filter(f => /native_direct|native_media_capability/.test(f.cmd || '')).map(f => ({ cmd: f.cmd, id: f.message_id || f.request_id, to: f.to_device_id, direct: f.native_direct_v })),
        got: window.__events?.map(e => ({ type: e.type, id: e.message_id || e.request_id, supported: e.supported, delivered: e.delivered, device: e.peer_device })),
        account: window.proxionNativeDirectFiles && 'ready=' + window.proxionNativeDirectFiles.service.ready(),

    })).catch(e => e.message)).slice(0, 3000));
    process.exitCode = 1;
} finally { if (browser) await browser.close(); for (const gateway of gateways.reverse()) await gateway.stop(); }
