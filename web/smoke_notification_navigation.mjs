// Injected notification-click coverage with a real registered service worker,
// real WindowClients and the actual app. This does not prove external Web Push
// delivery or a physical OS notification click.
import { existsSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const chrome = [process.env.PROXION_CHROME, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => path && existsSync(path));
if (!chrome) skipSmoke('Set PROXION_CHROME for notification navigation.');
let browser, gateway, friendGateway, proxy, step = 'boot';
const wait = (page, fn, value) => page.waitForFunction(fn, { timeout: 30000, polling: 200 }, value);
try {
    proxy = createServer((incoming, response) => {
        const path = incoming.url.startsWith('/chat/') ? incoming.url.slice(5) : incoming.url;
        const upstream = httpRequest(new URL(path, gateway.url), { method: incoming.method, headers: incoming.headers }, remote => {
            response.writeHead(remote.statusCode, remote.headers); remote.pipe(response);
        });
        upstream.on('error', () => { response.writeHead(502); response.end(); }); incoming.pipe(upstream);
    });
    proxy.on('upgrade', (incoming, socket, head) => {
        const upstream = connect(Number(new URL(gateway.url).port), '127.0.0.1', () => {
            const path = incoming.url.startsWith('/chat/') ? incoming.url.slice(5) : incoming.url;
            upstream.write(`${incoming.method} ${path} HTTP/1.1\r\n` + Object.entries(incoming.headers).map(([key, value]) => `${key}: ${value}\r\n`).join('') + '\r\n');
            if (head.length) upstream.write(head);
            upstream.pipe(socket); socket.pipe(upstream);
        });
        upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
        socket.on('close', () => upstream.destroy());
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const appUrl = `http://127.0.0.1:${proxy.address().port}/chat/`;
    gateway = await federatedGateway('notifications', { allowedOrigins: new URL(appUrl).origin });

    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
    const context = await browser.createBrowserContext(), page = await context.newPage();
    await context.overridePermissions(new URL(appUrl).origin, []);
    const errors = []; page.on('pageerror', error => { errors.push(error.message); console.error('page error:', error.message); });
    await page.evaluateOnNewDocument(() => { localStorage.setItem('proxion_pod_setup_skipped', '1'); localStorage.setItem('proxion_display_name', 'Notification tester'); });
    await page.evaluateOnNewDocument(() => {
        const handler = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
        Object.defineProperty(WebSocket.prototype, 'onmessage', { configurable: true, get: handler.get,
            set(listener) {
                handler.set.call(this, typeof listener !== 'function' ? listener : event => {
                    let packet; try { packet = JSON.parse(event.data); } catch { /* non-JSON */ }
                    if (packet?.type === 'relationships') window.__notificationRelationships = packet.contacts;
                    if (sessionStorage.getItem('notification_test_slow_sidebar') && packet?.type === 'rooms') {
                        setTimeout(() => listener.call(this, event), 12000);
                    } else listener.call(this, event);
                });
            } });
    });
    await page.goto(appUrl, { waitUntil: 'load' });
    await wait(page, () => document.querySelector('.dot')?.classList.contains('online'));
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({ waitUntil: 'load' });
    await wait(page, () => !!navigator.serviceWorker.controller && document.querySelector('.dot')?.classList.contains('online'));
    console.log('  · real worker activated and app reloaded');
    const rooms = [];
    for (const name of ['notification-one', 'notification-two']) {
        step = 'create-' + name;
        await page.waitForFunction(() => typeof document.getElementById('create-room-btn')?.onclick === 'function', { timeout: 30000 });
        await page.click('#create-room-btn');
        await page.waitForSelector('#room-name-input', { visible: true });
        await page.type('#room-name-input', name); await page.click('#room-create-submit');
        await wait(page, name => [...document.querySelectorAll('#room-list li')].some(row => row.textContent.includes(name)), name);
        const roomId = await page.evaluate(name => [...document.querySelectorAll('#room-list li')].find(row => row.textContent.includes(name)).id.slice(4), name);
        rooms.push(roomId);
        await page.click('#room-create-done-btn');
        await wait(page, id => document.getElementById('nav-' + id)?.classList.contains('active'), roomId);
    }
    const intent = await page.evaluate(async id => ({ id: crypto.randomUUID(), thread_id: id, kind: 'message', created_at: Date.now(),
        recipient_tag: await (await import('./notification-navigation.js')).notificationAccountTag((window.proxionAppStorage || localStorage).getItem('proxion_identity_did')) }), rooms[0]);
    const worker = await (await browser.waitForTarget(target => target.type() === 'service_worker' && target.url() === appUrl + 'sw.js')).worker();
    const landing = await context.newPage(); await landing.goto(new URL('/icons/', appUrl).href);
    await landing.bringToFront(); step = 'warm-worker-click';
    await worker.evaluate(async intent => {
        let completion;
        _handleNotificationClick({ notification: { data: { ...intent, type: intent.kind }, close() {} }, waitUntil(value) { completion = value; } });
        try { await completion; } catch (error) {
            // Synthetic clicks lack the trusted OS activation needed for focus().
            // postMessage selection still crosses the actual worker/client boundary.
            if (error.name !== 'InvalidAccessError') throw error;
        }
    }, intent);
    await wait(page, id => document.getElementById('nav-' + id)?.classList.contains('active'), rooms[0]);
    console.log('  ✓ real registered worker selects the app rather than a same-origin non-app tab and navigates the intended conversation');
    step = 'cold-url-consumption';
    const url = new URL(appUrl); url.searchParams.set('notification', JSON.stringify({ ...intent, id: 'cold-' + intent.id, thread_id: rooms[1] }));
    await page.evaluate(() => sessionStorage.setItem('notification_test_slow_sidebar', '1'));
    const coldStarted = Date.now();
    await page.goto(url.href, { waitUntil: 'load' });
    await wait(page, id => document.getElementById('nav-' + id)?.classList.contains('active'), rooms[1]);
    if (Date.now() - coldStarted < 11000) throw Error('Slow sidebar fixture did not exercise the old timeout');
    await page.evaluate(() => sessionStorage.removeItem('notification_test_slow_sidebar'));
    if (new URL(page.url()).searchParams.has('notification')) throw Error('Handled cold intent was not consumed');
    await page.evaluate(id => document.getElementById('nav-' + id).click(), rooms[0]);
    await page.reload({ waitUntil: 'load' });
    await wait(page, ids => ids.every(id => !!document.getElementById('nav-' + id)), rooms);
    if (await page.evaluate(id => document.getElementById('nav-' + id)?.classList.contains('active'), rooms[1])) throw Error('Consumed notification replayed after reload');
    console.log('  ✓ cold bound URL waits for actual sidebar restore, is consumed, and cannot replay after a later reload');
    step = 'dm-peer-reference';
    friendGateway = await federatedGateway('notification-friend');
    const friend = await (await browser.createBrowserContext()).newPage();
    friend.on('pageerror', error => errors.push(error.message));
    await friend.evaluateOnNewDocument(() => { localStorage.setItem('proxion_pod_setup_skipped', '1'); localStorage.setItem('proxion_display_name', 'Notification friend'); });
    await friend.goto(friendGateway.url, { waitUntil: 'load' }); await wait(friend, () => document.querySelector('.dot')?.classList.contains('online'));
    await friend.click('#settings-btn'); await wait(friend, () => !!(window.proxionAppStorage || localStorage).getItem('proxion_my_address'));
    const address = await friend.evaluate(() => (window.proxionAppStorage || localStorage).getItem('proxion_my_address'));
    await friend.click('#settings-cancel-btn'); await page.bringToFront();
    await page.click('#add-peer-btn'); await page.waitForSelector('#add-peer-input', { visible: true });
    await page.type('#add-peer-input', address); await page.click('#add-peer-submit-btn');
    await friend.bringToFront(); await friend.waitForSelector('[data-fr-action="accept"]', { visible: true }); await friend.click('[data-fr-action="accept"]');
    await wait(page, () => !!document.querySelector('#dm-list li.dm-item'));
    const peer = await page.evaluate(() => window.__notificationRelationships?.[0]?.peer_did);
    if (!peer) throw Error('Authenticated relationship peer reference missing');
    const dmId = await page.$eval('#dm-list li.dm-item', row => row.id.slice(4));
    await page.evaluate(id => document.getElementById('nav-' + id).click(), rooms[0]);
    await wait(page, id => document.getElementById('nav-' + id)?.classList.contains('active'), rooms[0]);
    await worker.evaluate(async intent => {
        let completion;
        _handleNotificationClick({ notification: { data: { ...intent, type: 'message' }, close() {} }, waitUntil(value) { completion = value; } });
        try { await completion; } catch (error) { if (error.name !== 'InvalidAccessError') throw error; }
    }, { ...intent, id: 'peer-' + intent.id, thread_id: peer });
    await wait(page, id => document.getElementById('nav-' + id)?.classList.contains('active'), dmId);
    await friend.close(); await friendGateway.stop(); friendGateway = null;
    console.log('  ✓ recipient-bound peer references resolve through the existing contact to the actual DM thread');
    step = 'wrong-account';
    const wrong = new URL(appUrl); wrong.searchParams.set('notification', JSON.stringify({ ...intent, id: 'wrong', recipient_tag: '0'.repeat(64), thread_id: rooms[1] }));
    await page.goto(wrong.href, { waitUntil: 'load' });
    await wait(page, () => document.body.innerText.includes('different account'));
    if (await page.evaluate(id => document.getElementById('nav-' + id)?.classList.contains('active'), rooms[1])) throw Error('Wrong-account notification selected a conversation');
    if (await page.evaluate(() => Notification.permission) !== 'denied') throw Error('Notification denial fixture was not active');
    if (errors.length) throw Error(errors.join(' | '));
    console.log('  ✓ wrong-account notification refuses navigation with an explicit outcome; permission denial does not prevent normal chat');
    console.log('SMOKE PASSED');
} catch (error) { console.error(`  ✗ [${step}] ${error.stack}`); for (const page of await browser?.pages() || []) console.error('navigation diagnostics', await page.evaluate(() => ({ url: location.href, toasts: document.getElementById('toast-container')?.innerText, active: [...document.querySelectorAll('li.active')].map(row => row.id) })).catch(() => null)); process.exitCode = 1; }
finally { await browser?.close(); await new Promise(resolve => proxy ? proxy.close(resolve) : resolve()); await gateway?.stop(); await friendGateway?.stop(); }
