// "Share directly instead" for a legacy pod attachment. Alice has an older DM
// attachment stored as encrypted chunks on her pod (the route used before direct
// transfers). From the message menu she re-shares it: Bob receives a direct
// offer for the same bytes, and Alice's signed message is left unchanged.
import { existsSync } from 'fs';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn } from './scripts/e2e-signin.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const CHROME = [process.env.PROXION_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(p => existsSync(p));
if (!CHROME) skipSmoke('No Chrome found; set PROXION_CHROME.');
let step = 'init', browser = null, served = null, css = null;
const ok = m => console.log(`  ✓ ${m}`);
const waitFor = (page, fn, arg, timeout = 60000) => page.waitForFunction(fn, { timeout, polling: 500 }, arg);

try {
    step = 'setup';
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts', 'build-web.mjs'));
    if (!served) skipSmoke('could not build/serve over https.');
    css = await startCss({ allowSelfSignedClientId: true }).catch(() => null);
    if (!css) skipSmoke('no CSS pod available.');
    const stamp = Date.now();
    const alice = await provisionAccount(css.url, { email: `reshare-a-${stamp}@test.example`, password: 'pw-12345678', label: 'reshare-a' });
    const bob = await provisionAccount(css.url, { email: `reshare-b-${stamp}@test.example`, password: 'pw-12345678', label: 'reshare-b' });
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    const a = await (await browser.createBrowserContext()).newPage(), b = await (await browser.createBrowserContext()).newPage();
    const errors = [];
    for (const [page, tag] of [[a, 'A'], [b, 'B']]) page.on('pageerror', e => errors.push(tag + ': ' + e.message));
    await signIn(a, { appOrigin: served.origin, cssUrl: css.url, cookies: alice.cookies, name: 'Alice' });
    await signIn(b, { appOrigin: served.origin, cssUrl: css.url, cookies: bob.cookies, name: 'Bob' });
    for (const page of [a, b]) await waitFor(page, () => !!window.proxionDirectFiles?.ready());
    for (const [page, other] of [[a, bob.webId], [b, alice.webId]]) {
        await page.evaluate(() => document.getElementById('add-peer-btn').click());
        await page.waitForSelector('#add-peer-input', { visible: true });
        await page.type('#add-peer-input', other);
        await page.click('#add-peer-submit-btn');
        await waitFor(page, w => !!document.getElementById('nav-' + w), other);
    }
    ok('Alice and Bob are signed in and know each other');

    step = 'legacy attachment';
    const legacy = await a.evaluate(async ({ peer, self }) => {
        const { prepareDmAttachment, createDmAttachments } = await import('./dm-attachments.js');
        const { solidSession } = await import('./auth.js');
        const { dmHistorySave } = await import('./dmhistory.js');
        const bytes = new Uint8Array(5000).map((_, i) => (i * 13 + 7) & 255);
        const prepared = await prepareDmAttachment(new Blob([bytes], { type: 'application/pdf' }), { name: 'old-report.pdf', mime: 'application/pdf' });
        const uploaded = await createDmAttachments({ fetch: (u, o) => solidSession.fetch(u, o), getSelfWebId: () => self }).upload(self, prepared);
        if (!uploaded.ok) throw Error('legacy upload failed: ' + uploaded.reason);
        const id = 'legacy-' + crypto.randomUUID();
        await dmHistorySave({ message_id: id, thread_id: peer, from_webid: self, own: true, content: prepared.content,
            timestamp: new Date().toISOString(), sender_verified: true });
        return { id, bytes: Array.from(bytes) };
    }, { peer: bob.webId, self: alice.webId });
    await a.reload({ waitUntil: 'networkidle2' });
    await waitFor(a, () => !!window.proxionDirectFiles?.ready());
    await a.evaluate(w => document.getElementById('nav-' + w)?.querySelector('[data-roving-target], .dm-item-body')?.click(), bob.webId);
    await a.waitForSelector(`[id="msg-${legacy.id}"]`, { timeout: 30000 });
    ok('Alice\'s older pod-stored attachment is in her chat history');

    step = 'reshare';
    await a.click(`[id="msg-${legacy.id}"]`, { button: 'right' });
    await a.waitForSelector('#ctx-reshare', { visible: true });
    await a.click('#ctx-reshare');
    await waitFor(b, ({ peer }) => window.proxionDirectFiles.list(peer).some(item => item.offer.file.name === 'old-report.pdf'), { peer: alice.webId }, 90000);
    const transferId = await b.evaluate(peer => window.proxionDirectFiles.list(peer).find(item => item.offer.file.name === 'old-report.pdf').offer.transferId, alice.webId);
    if (!(await b.evaluate(id => window.proxionDirectFiles.action(id, 'accept'), transferId))?.ok) throw Error('accept failed');
    await waitFor(b, ({ peer, id }) => window.proxionDirectFiles.list(peer).some(item => item.offer.transferId === id && item.received), { peer: alice.webId, id: transferId }, 90000);
    const got = await b.evaluate(async id => Array.from(new Uint8Array(await (await window.proxionDirectFiles.readSource(id)).blob.arrayBuffer())), transferId);
    if (got.length !== legacy.bytes.length || got.some((v, i) => v !== legacy.bytes[i])) throw Error('re-shared bytes differ');
    ok('"Share directly instead" sent Bob the exact bytes of the old pod attachment as a direct transfer');

    step = 'unchanged';
    const kept = await a.evaluate(async id => (await (await import('./dmhistory.js')).dmHistoryGet(id))?.content?.startsWith('[proxion-dm-attachment:v1]'), legacy.id);
    if (!kept) throw Error('the original message changed');
    if (errors.length) throw Error('page errors: ' + errors.join(' | '));
    ok('Alice\'s original signed message is unchanged; no page errors');
    console.log('LEGACY RESHARE SMOKE PASSED');
} catch (error) {
    console.error(`  ✗ [${step}]`, error?.message || error);
    process.exitCode = 1;
} finally {
    try { await browser?.close(); } catch { /**/ }
    try { served?.server.close(); } catch { /**/ }
    try { css?.stop(); } catch { /**/ }
}
