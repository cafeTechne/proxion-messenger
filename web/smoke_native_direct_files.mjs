// Native contacts on two gateways send a file device to device. The gateways
// only relay sealed controls (`native_direct_control`) and never hold the file:
// no native media custody command, no plaintext name, nothing stored.
//
//   node web/smoke_native_direct_files.mjs
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!CHROME) skipSmoke('Set PROXION_CHROME for the native direct-file journey.');
const wait = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, { timeout, polling: 250 }, arg);
let browser, step = 'start'; const gateways = [], errors = [], warnings = [];
const ok = text => console.log('  ✓ ' + text);
async function client(gateway, label) {
    const page = await (await browser.createBrowserContext()).newPage();
    page.on('pageerror', error => errors.push(label + ': ' + (error.stack || error.message)));
    page.on('console', msg => {
        if (msg.type() === 'error') errors.push(label + ' console: ' + msg.text() + ' @ ' + JSON.stringify(msg.location()));
        else if (msg.type() === 'warn' || msg.type() === 'warning') { warnings.push(label + ': ' + msg.text().slice(0, 300)); if (warnings.length > 60) warnings.shift(); }
    });
    await page.evaluateOnNewDocument(label => {
        localStorage.setItem('proxion_display_name', label); localStorage.setItem('proxion_pod_setup_skipped', '1');
        window.__frames = []; window.__events = [];
        const desc = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
        Object.defineProperty(WebSocket.prototype, 'onmessage', { configurable: true, get: desc.get,
            set(listener) { desc.set.call(this, typeof listener !== 'function' ? listener : event => {
                try {
                    const p = JSON.parse(event.data);
                    if (/native_direct|native_media_capability|peer_device_keys|device_xwing_published/.test(p.type || '')) window.__events.push(p);
                    // Every event, trimmed, for the failure report.
                    (window.__trace ||= []).push({ at: Math.round(performance.now()), in: p.type, id: p.message_id || p.request_id || p.id,
                        from: p.from_webid?.slice(-10), e2e: p.e2e, err: p.error || p.reason, status: p.status });
                    if (window.__trace.length > 80) window.__trace.shift();
                } catch { /* other */ }
                // __holdIn parks incoming frames (in order) until the step releases them.
                if (window.__holdIn) { (window.__held ||= []).push(() => listener.call(this, event)); return; }
                return listener.call(this, event);
            }); } });
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (wire) {
            window.__ws = this;
            try {
                const f = JSON.parse(wire); window.__frames.push(f);
                (window.__trace ||= []).push({ at: Math.round(performance.now()), out: f.cmd, id: f.message_id || f.request_id,
                    to: (f.cert_id || f.target_webid || f.to_device_id || '').slice(-10), e2e: f.e2e, fanout: f.fanout?.length });
                if (window.__trace.length > 80) window.__trace.shift();
            } catch { /* other frame */ }
            return send.call(this, wire);
        };
    }, label);
    await page.goto(gateway.url, { waitUntil: 'load' });
    await wait(page, () => document.querySelector('.dot')?.classList.contains('online'));
    return page;
}
async function befriend(sender, receiver) {
    await receiver.bringToFront(); await receiver.click('#settings-btn');
    await wait(receiver, () => !!(window.proxionAppStorage || localStorage).getItem('proxion_my_address'));
    const address = await receiver.evaluate(() => (window.proxionAppStorage || localStorage).getItem('proxion_my_address'));
    await receiver.click('#settings-cancel-btn');
    await sender.bringToFront(); await sender.click('#add-peer-btn'); await sender.waitForSelector('#add-peer-input', { visible: true });
    await sender.evaluate(() => { document.getElementById('add-peer-input').value = ''; });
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
    await wait(page, () => !!(window.proxionAppStorage || localStorage).getItem('proxion_my_address'));
    const did = await page.evaluate(() => (window.proxionAppStorage || localStorage).getItem('proxion_my_address').split('@')[0]);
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
    // The two first messages cross: B writes before it has read A's, so each side
    // starts its own session and both must still read the other's first message.
    step = 'keys'; await open(a, ab); await open(b, ba);
    await b.evaluate(() => { window.__holdIn = true; });
    await sendText(a, 'hello-b');
    await wait(b, () => (window.__trace || []).some(t => t.in === 'message'));
    await b.evaluate(() => { window.__holdIn = false; });
    await sendText(b, 'hello-a');
    await wait(b, () => window.__frames.some(f => f.cmd === 'send_dm'));
    await b.evaluate(() => { for (const deliver of (window.__held || []).splice(0)) deliver(); });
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

    step = 'same-gateway';
    const c = await client(gateways[0], 'Direct C');
    const c2 = await (await browser.createBrowserContext()).newPage();
    c2.on('pageerror', error => errors.push('Direct C2: ' + error.message));
    await c2.goto(gateways[0].url, { waitUntil: 'load' });
    await wait(c2, () => document.querySelector('.dot')?.classList.contains('online'));
    await c.bringToFront(); await c.evaluate(() => document.getElementById('link-device-btn').click());
    await wait(c, () => (document.getElementById('device-link-code')?.textContent || '').trim().length > 0);
    const linkCode = await c.evaluate(() => document.getElementById('device-link-code').textContent.trim());
    await c2.bringToFront();
    await c2.evaluate(code => {
        document.getElementById('ob-link-device').click();
        document.getElementById('pair-code-input').value = code;
        document.getElementById('pair-device-submit').click();
    }, linkCode);
    await c.bringToFront();
    await wait(c, () => getComputedStyle(document.getElementById('device-link-approve-row')).display !== 'none');
    await c.evaluate(() => document.getElementById('device-link-approve').click());
    await wait(c2, () => !!(window.proxionAppStorage || localStorage).getItem('proxion_delegation_cert'));
    await c.bringToFront(); await c.click('#device-link-close').catch(() => {});
    await c2.reload({ waitUntil: 'load' });
    await wait(c2, () => document.querySelector('.dot')?.classList.contains('online'));

    // Start a single same-gateway DM thread between Direct A and Direct C on gateways[0].
    const didA_local = await a.evaluate(() => (window.proxionAppStorage || localStorage).getItem('proxion_identity_did'));
    const didC = await c.evaluate(() => (window.proxionAppStorage || localStorage).getItem('proxion_identity_did'));
    await a.evaluate(peer => window.__ws.send(JSON.stringify({
        cmd: 'local_dm', target_webid: peer, message_id: 'sg-init-ac',
        content: 'same-gw-init-ac', timestamp: new Date().toISOString(),
    })), didC);
    const ac = didC, ca = didC;
    await wait(c, id => !!document.getElementById('nav-' + id), ca);
    await open(c, ca); await sendText(c, 'same-gw-hello-a');
    await c.waitForSelector('#confirm-ok', { visible: true, timeout: 2000 }).then(() => c.click('#confirm-ok')).catch(() => {});
    await wait(a, id => !!document.getElementById('nav-' + id), ac);
    await open(a, ac); await sendText(a, 'same-gw-hello-c');
    await a.waitForSelector('#confirm-ok', { visible: true, timeout: 2000 }).then(() => a.click('#confirm-ok')).catch(() => {});
    await wait(a, () => document.getElementById('message-feed')?.innerText.includes('same-gw-hello-a'));
    await wait(c, () => document.getElementById('message-feed')?.innerText.includes('same-gw-hello-c'));
    await wait(c, () => window.proxionNativeDirectFiles?.service.ready());
    const sgBytes = Array.from({ length: 65536 }, (_, i) => (i * 17 + 3) & 255), sgName = 'same-gw-' + Date.now() + '.pdf';
    await open(a, ac);
    const sgSent = await a.evaluate(async ({ peer, bytes, name }) => window.proxionNativeDirectFiles.service.send(peer,
        new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), { name, mime: 'application/pdf' }), { peer: didC, bytes: sgBytes, name: sgName });
    if (!sgSent?.ok) throw Error('same-gateway send refused: ' + JSON.stringify(sgSent));
    await open(c, ca);
    await wait(c, ({ peer, id }) => window.proxionNativeDirectFiles.service.list(peer).some(item => item.offer.transferId === id), { peer: didA_local, id: sgSent.transferId }, 60000);
    const sgAcc = await c.evaluate(id => window.proxionNativeDirectFiles.service.action(id, 'accept'), sgSent.transferId);
    if (!sgAcc?.ok) throw Error('same-gateway accept failed: ' + JSON.stringify(sgAcc));
    await wait(c, ({ peer, id }) => window.proxionNativeDirectFiles.service.list(peer).some(item => item.offer.transferId === id && item.received), { peer: didA_local, id: sgSent.transferId }, 90000);
    const sgGot = await c.evaluate(async id => {
        const source = await window.proxionNativeDirectFiles.service.readSource(id);
        return source ? Array.from(new Uint8Array(await source.blob.arrayBuffer())) : null;
    }, sgSent.transferId);
    if (!sgGot || sgGot.length !== sgBytes.length || sgGot.some((v, i) => v !== sgBytes[i])) throw Error('same-gateway received bytes differ');
    ok('two native accounts on the same gateway (with a linked second device on the receiver) exchanged a file directly');

    step = 'audit';
    for (const [page, label] of [[a, 'A'], [b, 'B'], [c, 'C']]) {
        const frames = await page.evaluate(() => window.__frames);
        const custody = frames.filter(f => ['native_media_begin', 'native_media_part', 'native_media_commit', 'send_file'].includes(f.cmd) || /^file_/.test(f.cmd || ''));
        if (custody.length) throw Error(label + ' used gateway custody: ' + custody.map(f => f.cmd).join(','));
        if (frames.some(f => JSON.stringify(f).includes(name) || JSON.stringify(f).includes(pickerName) || JSON.stringify(f).includes(sgName))) throw Error(label + ' sent a file name to its gateway in plaintext');
        const controls = frames.filter(f => f.cmd === 'native_direct_control');
        if (!controls.length || controls.some(f => f.frame?.e2e !== true)) throw Error(label + ' sent no sealed controls');
        if (frames.some(f => f.cmd === 'local_dm' && typeof f.content === 'string' && f.content.startsWith('[proxion-direct-file:'))) throw Error(label + ' sent a control as a chat DM');
    }
    if (errors.length) throw Error('page errors: ' + errors.join(' | '));
    ok('no gateway custody, no plaintext file name, controls only as sealed relays, no page errors');
    console.log('NATIVE DIRECT FILES SMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}] ${error.stack}`);
    if (errors.length) console.error('errors', errors);
    if (warnings.length) console.error('warnings', warnings);
    for (const page of await browser?.pages() || []) {
        if (page.url() === 'about:blank') continue;
        console.error('diag', JSON.stringify(await page.evaluate(() => ({
            did: (window.proxionAppStorage || localStorage).getItem('proxion_identity_did'),
            dmItems: [...document.querySelectorAll('#dm-list li.dm-item')].map(r => ({ id: r.id, active: r.classList.contains('active'), title: r.querySelector('.dm-item-label')?.getAttribute('title') })),
            feed: document.getElementById('message-feed')?.innerText?.slice(0, 400),
            rows: [...document.querySelectorAll('#message-feed [data-message-id]')].slice(-8).map(r => ({ id: r.dataset.messageId, cls: r.className })),
            online: document.querySelector('.dot')?.className,
            sent: window.__frames?.filter(f => /native_direct|_dm|dm_/.test(f.cmd || '')).slice(-8).map(f => ({ cmd: f.cmd, id: f.message_id || f.request_id, to: f.to_device_id || f.target_webid || f.cert_id, e2e: f.e2e })),
            got: window.__events?.slice(-6).map(e => ({ type: e.type, id: e.message_id || e.request_id, delivered: e.delivered })),
        })).catch(e => e.message)).slice(0, 4000));
        console.error('trace', JSON.stringify(await page.evaluate(() => window.__trace || []).catch(e => e.message)).slice(0, 8000));
    }
    // Gateway side of the story: DM relay, federation and warnings.
    for (const [i, gateway] of gateways.entries()) {
        const lines = (gateway.log?.() || '').split('\n').filter(l => /dm|federat|relay|WARN|ERROR|Traceback|refus|denied|rate/i.test(l));
        console.error(`gateway ${'ab'[i] || i} log (${lines.length} matching lines):\n` + lines.slice(-60).join('\n'));
    }
    process.exitCode = 1;
} finally { if (browser) await browser.close(); for (const gateway of gateways.reverse()) await gateway.stop(); }
