// An encrypted DM sent while the recipient is offline on the same gateway is
// readable when they come back.
//
//   node web/smoke_dm_offline.mjs
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { federatedGateway } from './scripts/federated-gateway-harness.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(existsSync);
if (!CHROME) skipSmoke('Set PROXION_CHROME for the offline DM journey.');
const wait = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, { timeout, polling: 250 }, arg);
const ok = text => console.log('  ✓ ' + text);
let browser, gateway, step = 'start';
const errors = [];

async function open(context, name) {
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(`${name}: ${e.message}`));
    await page.evaluateOnNewDocument(n => {
        localStorage.setItem('proxion_display_name', n); localStorage.setItem('proxion_pod_setup_skipped', '1');
    }, name);
    await page.goto(gateway.url, { waitUntil: 'load' });
    await wait(page, () => document.querySelector('.dot')?.classList.contains('online'));
    await page.evaluate(() => { const m = document.getElementById('onboarding-modal'); if (m) m.style.display = 'none'; });
    return page;
}
const openDm = async page => {
    await wait(page, () => document.querySelector('#dm-list li.dm-item'));
    await page.evaluate(() => document.querySelector('#dm-list li.dm-item').click());
};
const send = async (page, text) => {
    const state = what => page.evaluate(() => JSON.stringify({ input: document.getElementById('message-input')?.value,
        disabled: document.getElementById('message-input')?.disabled, head: document.getElementById('chat-header-name')?.textContent,
        feed: document.getElementById('message-feed')?.innerText.slice(-300) })).then(v => { throw Error(`${what} "${text}": ${v}`); });
    await wait(page, () => document.getElementById('message-input')?.value === '').catch(() => state('input still full before'));   // the last send finished
    await page.focus('#message-input');
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    await wait(page, t => document.getElementById('message-feed')?.innerText.includes(t), text).catch(() => state('not shown after sending'));
};
const shows = (page, text) => wait(page, t => document.getElementById('message-feed')?.innerText.includes(t), text);

try {
    gateway = await federatedGateway('offline-dm');
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
    const [aliceCtx, bobCtx] = [await browser.createBrowserContext(), await browser.createBrowserContext()];
    const alice = await open(aliceCtx, 'Alice');
    let bob = await open(bobCtx, 'Bob');

    // Two users of one gateway share its address, so they meet in a room.
    step = 'room';
    await alice.evaluate(() => document.getElementById('create-room-btn').click());
    await alice.waitForSelector('#room-name-input', { visible: true });
    await alice.type('#room-name-input', 'kitchen');
    await alice.evaluate(() => document.getElementById('room-create-submit').click());
    await wait(alice, () => (document.getElementById('room-invite-url')?.textContent || '').includes('?join='));
    const link = await alice.evaluate(() => document.getElementById('room-invite-url').textContent.trim());
    await alice.evaluate(() => document.getElementById('room-create-done-btn').click());
    await bob.goto(new URL('?join=' + new URL(link).searchParams.get('join'), gateway.url).href, { waitUntil: 'load' });
    await wait(bob, () => [...document.querySelectorAll('#room-list li')].some(li => li.textContent.includes('kitchen')));
    await alice.evaluate(() => [...document.querySelectorAll('#room-list li')].find(li => li.textContent.includes('kitchen'))
        .querySelector('[data-room-id], button, a')?.click());
    await alice.evaluate(() => document.getElementById('members-toggle').click());

    step = 'dm';
    await wait(alice, () => [...document.querySelectorAll('#members-list .member-item')].some(el => el.textContent.includes('Bob')));
    await alice.evaluate(() => [...document.querySelectorAll('#members-list .member-item')].find(el => el.textContent.includes('Bob')).click());
    await alice.waitForSelector('#profile-dm-btn', { visible: true });
    await alice.evaluate(() => document.getElementById('profile-dm-btn').click());

    step = 'online';
    await send(alice, 'while you are here');
    await openDm(bob);
    await shows(bob, 'while you are here');
    await send(bob, 'yes I am');
    await shows(alice, 'yes I am');
    ok('both read each other while online');

    step = 'quick';
    // The second Enter lands while the first message is still being sent.
    await alice.evaluate(() => {
        const input = document.getElementById('message-input'), form = document.getElementById('message-form');
        input.value = 'quick one'; form.requestSubmit();
        input.value = 'quick two'; form.requestSubmit();
    });
    await shows(bob, 'quick one');
    await shows(bob, 'quick two');
    ok('a message sent right after another is not dropped');

    step = 'offline';
    await bob.close();
    await new Promise(r => setTimeout(r, 1000));
    await send(alice, 'sent while you were away 1');
    await send(alice, 'sent while you were away 2');
    await new Promise(r => setTimeout(r, 1000));

    step = 'return';
    bob = await open(bobCtx, 'Bob');
    await openDm(bob);
    await shows(bob, 'sent while you were away 1');
    await shows(bob, 'sent while you were away 2');
    ok('messages sent while offline are readable on return');
    await send(bob, 'got both');
    await shows(alice, 'got both');
    ok('the session continues afterwards');
    if (errors.length) throw Error('page errors: ' + errors.join('; '));
} catch (err) {
    console.error(`  ✗ [${step}] ${err.message}`);
    process.exitCode = 1;
} finally {
    await browser?.close().catch(() => {});
    await gateway?.stop?.();
}
