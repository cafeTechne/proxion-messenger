import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const chrome = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(path => path && existsSync(path));
if (!chrome) skipSmoke('Set PROXION_CHROME to a browser executable.');
let browser, owner, peer, step = 'setup';
try {
    owner = await federatedGateway('contact-entry-owner'); peer = await federatedGateway('contact-entry-peer');
    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', protocolTimeout: 20000, defaultViewport: { width: 1280, height: 900 }, args: ['--no-sandbox', '--disable-gpu'] });
    const pages = [await browser.newPage(), await browser.newPage()], errors = [];
    for (const [index, page] of pages.entries()) {
        page.on('pageerror', error => errors.push(error.message));
        await page.evaluateOnNewDocument(index => {
            localStorage.setItem('proxion_display_name', index ? 'Peer' : 'Owner');
            localStorage.setItem('proxion_pod_setup_skipped', '1');
            window.__contactCommands = []; window.__heldDiscovery = [];
            const Native = window.WebSocket;
            window.WebSocket = class extends Native {
                constructor(...args) {
                    super(...args);
                    super.addEventListener('message', event => {
                        let data; try { data = JSON.parse(event.data); } catch { return; }
                        if (window.__holdContactDiscovery && data.type === 'peer_discovered'
                            || window.__holdContactAck && data.type === 'friend_request_sent') {
                            event.stopImmediatePropagation(); window.__heldDiscovery.push({ socket: this, data: event.data });
                        }
                    });
                }
                send(raw) { try { window.__contactCommands.push(JSON.parse(raw)); } catch { /* other traffic */ } return super.send(raw); }
            };
        }, index);
        step = 'boot-' + index; console.log(step);
        await page.bringToFront(); await page.goto(index ? peer.url : owner.url, { waitUntil: 'load' });
        await page.waitForFunction(() => document.querySelector('.dot')?.classList.contains('online'), { polling: 200 });
    }
    const [a, b] = pages;
    step = 'read-address'; console.log(step);
    const address = await b.waitForFunction(() => window.proxionAddress, { polling: 200 }).then(handle => handle.jsonValue());
    step = 'held-lookup'; console.log(step); await a.bringToFront();
    await a.click('#add-peer-btn'); await a.type('#add-peer-input', address);
    await a.evaluate(() => { window.__holdContactDiscovery = true; document.getElementById('add-peer-submit-btn').click(); });
    await a.waitForFunction(() => window.__heldDiscovery.length === 1, { polling: 200 });
    await a.click('#add-peer-cancel-btn'); await a.click('#add-peer-btn');
    await a.type('#add-peer-input', 'replacement draft');
    await a.evaluate(() => {
        window.__holdContactDiscovery = false;
        const held = window.__heldDiscovery.shift(); held.socket.dispatchEvent(new MessageEvent('message', { data: held.data }));
    });
    await a.waitForFunction(() => !document.getElementById('add-peer-submit-btn').disabled, { polling: 200 });
    assert.equal(await a.evaluate(() => window.__contactCommands.filter(command => command.cmd === 'send_friend_request').length), 0,
        'a cancelled lookup must not send a friend request');
    assert.equal(await a.$eval('#add-peer-input', input => input.value), 'replacement draft');
    assert.equal(await a.$eval('#add-peer-modal', modal => modal.style.display), 'flex');
    console.log('  ✓ cancelled discovery cannot send a request or replace the reopened dialog');
    step = 'refused-discovery'; console.log(step);
    const ownAddress = await a.evaluate(() => window.proxionAddress);
    const mismatched = ownAddress.slice(0, ownAddress.lastIndexOf('@')) + '@' + peer.url.replace(/\/$/, '');
    await a.click('#add-peer-cancel-btn'); await a.click('#add-peer-btn'); await a.type('#add-peer-input', mismatched); await a.click('#add-peer-submit-btn');
    await a.waitForFunction(() => !document.getElementById('add-peer-submit-btn').disabled
        && !!document.getElementById('add-peer-error').textContent, { timeout: 10000, polling: 200 });
    assert.equal(await a.$eval('#add-peer-modal', modal => modal.style.display), 'flex');
    console.log('  ✓ a real lookup refusal is inline and retryable without sending a friend request');
    step = 'out-of-order-discovery'; console.log(step);
    await a.click('#add-peer-cancel-btn'); await a.click('#add-peer-btn'); await a.type('#add-peer-input', address);
    await a.evaluate(() => { window.__holdContactDiscovery = true; document.getElementById('add-peer-submit-btn').click(); });
    await a.waitForFunction(() => window.__heldDiscovery.length === 1, { polling: 200 });
    await a.click('#add-peer-cancel-btn'); await a.click('#add-peer-btn'); await a.type('#add-peer-input', address); await a.click('#add-peer-submit-btn');
    await a.waitForFunction(() => window.__heldDiscovery.length === 2, { polling: 200 });
    await a.evaluate(() => {
        window.__holdContactDiscovery = false;
        const old = window.__heldDiscovery.shift(); old.socket.dispatchEvent(new MessageEvent('message', { data: old.data }));
        window.__holdContactDiscovery = true;
    });
    assert.equal(await a.evaluate(() => window.__contactCommands.filter(command => command.cmd === 'send_friend_request').length), 0,
        'an old response cannot complete the replacement discovery');
    assert(await a.$eval('#add-peer-submit-btn', button => button.disabled));
    await a.evaluate(() => {
        window.__holdContactDiscovery = false; window.__holdContactAck = true;
        const fresh = window.__heldDiscovery.shift();
        if (!JSON.parse(fresh.data).request_id) throw Error('Gateway discovery omitted the operation ID');
        fresh.socket.dispatchEvent(new MessageEvent('message', { data: fresh.data }));
    });
    await a.waitForFunction(() => window.__heldDiscovery.some(row => JSON.parse(row.data).type === 'friend_request_sent'), { polling: 200 });
    step = 'late-acknowledgement'; console.log(step);
    await a.click('#add-peer-cancel-btn'); await a.click('#add-peer-btn'); await a.type('#add-peer-input', 'new acknowledgement draft');
    await a.evaluate(() => {
        window.__holdContactAck = false;
        const ack = window.__heldDiscovery.shift();
        if (!JSON.parse(ack.data).request_id) throw Error('Gateway acknowledgement omitted the operation ID');
        ack.socket.dispatchEvent(new MessageEvent('message', { data: ack.data }));
    });
    assert.equal(await a.$eval('#add-peer-modal', modal => modal.style.display), 'flex');
    assert.equal(await a.$eval('#add-peer-input', input => input.value), 'new acknowledgement draft');
    await a.click('#add-peer-cancel-btn');
    console.log('  ✓ out-of-order discovery and acknowledgements preserve the replacement dialog');
    step = 'fresh-request'; console.log(step); await b.bringToFront();
    await b.waitForFunction(() => !!document.querySelector('#friend-request-list li [data-fr-action="accept"]'), { timeout: 20000, polling: 200 });
    await b.click('#friend-request-list li [data-fr-action="accept"]');
    for (const page of pages) await page.waitForFunction(() => !!document.querySelector('#dm-list li.dm-item'), { timeout: 20000, polling: 200 });
    assert.deepEqual(errors, []);
    console.log('SMOKE PASSED: contact cancel/reopen, late response rejection and successful retry across real gateways');
} catch (error) {
    console.error('SMOKE FAILED [' + step + ']:', error.stack); process.exitCode = 1;
} finally {
    await browser?.close(); await owner?.stop(); await peer?.stop();
}
