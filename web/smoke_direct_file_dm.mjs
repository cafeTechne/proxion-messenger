// Signed-in Solid DM metadata + real device byte transport. The transfer UI
// driver is a fixture; controls use the application's actual protected adapter.
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import './scripts/smoke-applock-hook.mjs';
import { startCss, provisionAccount } from './scripts/css-harness.mjs';
import { buildAndServeHttps, signIn, consentClick, settleName } from './scripts/e2e-signin.mjs';
import { skipSmoke } from './scripts/smoke-status.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const executable = [process.env.PROXION_CHROME, '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean).find(existsSync);
if (!executable) skipSmoke('No Chromium configured for the protected file journey.');
const browsers = [], errors = [], writes = [], fixtureWarnings = [];
let css, served, pages, auditing = false, step = 'build';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
try {
    served = await buildAndServeHttps(HERE, join(HERE, 'scripts/build-web.mjs'), { keepLocalPodCsp: true });
    if (!served) skipSmoke('Local HTTPS build unavailable.');
    css = await startCss({ allowSelfSignedClientId: true }).catch(() => null);
    if (!css) skipSmoke('Local Solid server unavailable.');
    const stamp = Date.now();
    const accounts = await Promise.all(['direct-a', 'direct-b'].map(label => provisionAccount(css.url,
        { email: `${label}-${stamp}@test.example`, password: 'pw-12345678', label })));
    const chrome = await puppeteer.launch({ executablePath: executable, headless: 'new', args: ['--no-sandbox', '--ignore-certificate-errors'] });
    browsers.push(chrome);
    const firefox = process.env.PROXION_DIRECT_FILE_FIREFOX;
    if (firefox && !existsSync(firefox)) throw Error('Configured Firefox unavailable');
    const receiverBrowser = firefox ? await puppeteer.launch({ browser: 'firefox', executablePath: firefox, headless: true, acceptInsecureCerts: true }) : chrome;
    if (receiverBrowser !== chrome) browsers.push(receiverBrowser);
    pages = await Promise.all([chrome, receiverBrowser].map(async browser => (await browser.createBrowserContext()).newPage()));
    for (const page of pages) {
        page.on('pageerror', error => {
            const message = error.message;
            // Firefox reports these local HTTP CSS diagnostics as pageerror.
            // Keep them in evidence, separate from application JS exceptions.
            const cookie = ['_session', '_session.sig'].some(name => message === `Cookie “${name}” rejected because it has the “SameSite=None” attribute but is missing the “secure” attribute.`);
            const font = message.startsWith('downloadable font:') && message.includes('source: ' + new URL('/.well-known/css/fonts/raleway.woff2', css.url).href);
            if (firefox && css.url.startsWith('http:') && (cookie || font)) fixtureWarnings.push(message);
            else errors.push(message);
        });
        page.on('request', request => {
            if (auditing && request.url().startsWith(css.url) && request.url().includes('/proxion/') && ['POST', 'PUT', 'PATCH'].includes(request.method())) {
                let body = null; try { body = request.postData() || ''; } catch { /* Firefox BiDi does not expose request bodies. */ }
                writes.push({ url: request.url(), method: request.method(), body });
            }
        });
    }
    step = 'real Solid sign-in';
    for (let index = 0; index < pages.length; index++) {
        const page = pages[index], account = accounts[index];
        if (index === 1 && firefox) {
            // Firefox's isolated cookie jar need not accept a seeded Node account
            // cookie. Exercise the provider's actual password/consent screens.
            await page.goto(served.origin + '?mode=web', { waitUntil: 'networkidle2' });
            await page.waitForFunction(() => typeof window.proxionWebLogin === 'function');
            await page.evaluate(url => { window.proxionWebLogin(url); }, css.url);
            await page.waitForSelector('input[type="email"]', { visible: true });
            await page.type('input[type="email"]', account.email); await page.type('input[type="password"]', account.password);
            await page.keyboard.press('Enter');
            await page.waitForSelector('input[name="webId"]', { visible: true });
            await page.click('input[name="webId"]'); await consentClick(page, '#authorize');
            await page.waitForFunction(() => !!window.proxionDirectFileControls);
            await settleName(page, `Direct ${index}`);
        } else await signIn(page, { appOrigin: served.origin, cssUrl: css.url, cookies: account.cookies, name: `Direct ${index}` });
    }
    await sleep(1500);
    async function identity(page) {
        await page.waitForFunction(() => !!window.proxionDirectFileControls);
        return page.evaluate(async () => {
            window.proxionDirectFiles?.stop();
            const { solidSession } = await import('./auth.js'), { peerPodRootFromWebId } = await import('./webdm.js');
            const { podFetchPeerSigner, podPublishSigner } = await import('./pod.js');
            if (!window.directPodAudit) {
                const audit = window.directPodAudit = [], prior = solidSession.fetch.bind(solidSession);
                solidSession.fetch = async (input, options) => {
                    const url = typeof input === 'string' ? input : input.url || String(input), method = options?.method || input.method || 'GET';
                    if (url.includes('/proxion/') && ['POST', 'PUT', 'PATCH'].includes(method)) {
                        const body = typeof options?.body === 'string' ? options.body : input instanceof Request ? await input.clone().text() : '';
                        audit.push({ url, method, body });
                    }
                    return prior(input, options);
                };
            }
            const webId = solidSession.info.webId, doc = await podFetchPeerSigner(peerPodRootFromWebId(webId));
            if (!doc?.signer) throw Error('Own signer not published');
            // The fixture installs the session owner below. Ordinary clients do
            // not advertise this capability before their offer UI is ready.
            if (!await podPublishSigner(doc.signer, null, { directFileVersion: 1, directFileResumeVersion: 1, directFileAvailabilityVersion: 1, directFileRecoveryVersion: 1, requirePublic: true })) throw Error('Could not publish fixture capability');
            return { webId, deviceId: doc.signer };
        });
    }
    const identities = await Promise.all(pages.map(identity)); auditing = true;
    async function install(page, self, peer, offer = null, refuseStorage = false, resumeOnly = false) {
        await page.evaluate(async (self, peer, value, refuseStorage, resumeOnly) => {
            window.proxionDirectFiles?.stop();
            window.dmFileProbe?.session?.dispose();
            const protocol = await import('./direct-file-protocol.js'), { createDirectFileStore } = await import('./direct-file-store.js');
            const { createDirectFileOutbox } = await import('./direct-file-outbox.js'), { createDirectFileSession } = await import('./direct-file-session.js');
            const { createDirectFileReconnect } = await import('./direct-file-reconnect.js');
            const { createDirectFileAvailability } = await import('./direct-file-availability.js');
            const { createDirectFileRepair } = await import('./direct-file-repair.js');
            const auth = await import('./auth.js'), history = await import('./dmhistory.js');
            const store = createDirectFileStore(), epoch = auth.authContext().epoch;
            const current = () => epoch === auth.authContext().epoch && auth.solidSession.info.webId === self.webId;
            const scope = protocol.directFileScope(self, peer), probe = window.dmFileProbe = { self, peer, store, scope, offer: value, refuseStorage, commits: 0 };
            const controls = window.proxionDirectFileControls;
            const outbox = probe.outbox = createDirectFileOutbox({ store, getContext: () => ({ self, peer, epoch, ready: current(), peerVersion: 1 }),
                sendProtected: controls.sendProtected, authorize: control => probe.session?.authorizes(control) || probe.reconnect?.authorizes(control) || probe.availability?.authorizes(control),
                verifyLeaseSource: (control, context) => probe.availability.verifySource(control, context.current) });
            probe.ensureAvailability = () => probe.availability ||= createDirectFileAvailability({ offer: probe.offer, self, current,
                canPublish: () => probe.session?.snapshot().role === 'sender' && probe.session.snapshot().phase === 'waiting-peer',
                resolvePeer: async () => {
                    const { podFetchPeerSigner } = await import('./pod.js'), { peerPodRootFromWebId } = await import('./webdm.js');
                    const signer = await podFetchPeerSigner(peerPodRootFromWebId(peer.webId), { fresh: true });
                    return { version: signer?.direct_file_v, availabilityVersion: signer?.direct_file_availability_v, principal: { webId: peer.webId, deviceId: signer?.signer } };
                },
                loadSource: async ({ current: active }) => (await store.source(scope, probe.offer.transferId, active))?.blob,
                publish: outbox.publish });
            probe.makeSession = (offer, resume = null, live = current) => createDirectFileSession({ offer, self, authenticatedFrom: offer.from, current: () => current() && live(), resume,
                rtcConfiguration: { iceServers: [] }, publish: outbox.publish, journal: store.checkpoints,
                loadSource: async ({ current: active }) => (await store.source(scope, offer.transferId, active))?.blob,
                commitReceived: async ({ offer: incoming, blob, sessionId, current: active }) => {
                    if (probe.refuseStorage) throw Error('Injected storage refusal');
                    await store.retainSource(scope, incoming.transferId, incoming.file, blob, active);
                    const message = { message_id: incoming.transferId, thread_id: peer.webId, from_webid: incoming.from.webId,
                        content: incoming.file.name, timestamp: new Date(incoming.createdAt).toISOString(), sender_verified: true,
                        file: { filename: incoming.file.name, mime_type: incoming.file.mime, size: incoming.file.size } };
                    if (!await history.dmHistorySaveFile(message, blob, { current: active })) throw Error('Readable history commit refused');
                    probe.commits++;
                    return { committed: true, transferId: incoming.transferId, offerEventId: incoming.eventId, sessionId,
                        digest: incoming.file.digest, size: incoming.file.size };
                } });
            probe.ensureReconnect = () => probe.reconnect ||= createDirectFileReconnect({ offer: probe.offer, self, store, current,
                publish: outbox.publish, loadSource: async ({ current: active }) => (await store.source(scope, probe.offer.transferId, active))?.blob,
                resolvePeer: async () => {
                    const { podFetchPeerSigner } = await import('./pod.js'), { peerPodRootFromWebId } = await import('./webdm.js');
                    const signer = await podFetchPeerSigner(peerPodRootFromWebId(peer.webId), { fresh: true });
                    return { version: signer?.direct_file_v, resumeVersion: signer?.direct_file_resume_v, principal: { webId: peer.webId, deviceId: signer?.signer } };
                },
                stopSession: () => { probe.session?.dispose(); probe.session = null; },
                installSession: (resume, active) => { probe.session = probe.makeSession(probe.offer, resume, active); return probe.session; },
                onStatus: phase => { probe.resumeStatus = phase; } });
            probe.ensureRepair = () => probe.repair ||= createDirectFileRepair({ offer: probe.offer, self, epoch, store, current,
                rtcConfiguration: { iceServers: [] }, sendProtected: controls.sendProtected,
                resolvePeer: async () => {
                    const { podFetchPeerSigner } = await import('./pod.js'), { peerPodRootFromWebId } = await import('./webdm.js');
                    const signer = await podFetchPeerSigner(peerPodRootFromWebId(peer.webId), { fresh: true });
                    return { version: signer?.direct_file_v, recoveryVersion: signer?.direct_file_recovery_v, principal: { webId: peer.webId, deviceId: signer?.signer } };
                },
                loadSource: async ({ current: active }) => (await store.source(scope, probe.offer.transferId, active))?.blob,
                captureHistory: options => history.dmHistoryDirectRestoreSnapshot(probe.offer.transferId, options),
                historyCurrent: history.dmHistoryDirectRestoreCurrent,
                commitFile: (blob, expected, active) => history.dmHistoryRestoreDirectFile({
                    message_id: probe.offer.transferId, thread_id: peer.webId, from_webid: probe.offer.from.webId,
                    content: probe.offer.file.name, timestamp: new Date(probe.offer.createdAt).toISOString(),
                    file: { filename: probe.offer.file.name, mime_type: probe.offer.file.mime, size: probe.offer.file.size,
                        _directHash: probe.offer.file.digest, _directKind: probe.offer.file.kind, spoiler: false },
                }, blob, { expected, current: active }) });
            if (value && !resumeOnly) probe.session = probe.makeSession(value);
            if (value) probe.ensureAvailability().restore({ outgoing: await store.outgoingTo(self, peer.webId), incoming: await store.incoming(self) });
            probe.drain = () => controls.drain(async (control, from) => {
                if (control.v === 3 && probe.offer) return probe.ensureRepair().receive(control, from);
                if (control.kind === 'lease' && probe.offer) { probe.ensureAvailability().receive(control, from); return true; }
                if (control.v === 2 && probe.offer) return probe.ensureReconnect().receive(control, from);
                if (control.kind === 'offer' && !probe.session) { probe.offer = control; probe.session = probe.makeSession(control); return true; }
                if (!probe.session || control.transferId !== probe.offer.transferId) return false;
                await probe.session.receive(control, from); return true;
            });
            navigator.mediaDevices.getUserMedia = () => { throw Error('File route requested capture'); };
        }, self, peer, offer, refuseStorage, resumeOnly);
    }
    async function pumpUntil(predicate, timeout = 30000) {
        const until = Date.now() + timeout;
        while (Date.now() < until) {
            await Promise.all(pages.map(page => page.evaluate(async () => { await window.proxionWebDm.drainOnce(); await window.dmFileProbe.drain(); })));
            const states = await Promise.all(pages.map(page => page.evaluate(() => window.dmFileProbe.session
                ? { ...window.dmFileProbe.session.snapshot(), ...window.dmFileProbe.availability?.snapshot(), ...window.dmFileProbe.repair?.snapshot() } : null)));
            if (predicate(states)) return states;
            await sleep(50);
        }
        throw Error('Transfer states: ' + JSON.stringify(await Promise.all(pages.map(page => page.evaluate(() => window.dmFileProbe.session?.snapshot() || null)))));
    }
    async function makeOffer(size) {
        return pages[0].evaluate(async (size, self, peer) => {
            const protocol = await import('./direct-file-protocol.js'), { createDirectFileStore } = await import('./direct-file-store.js');
            const blob = new Blob(['x'.repeat(size)], { type: 'text/plain' }), stamp = Date.now();
            const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('');
            const value = { v: 1, kind: 'offer', eventId: crypto.randomUUID(), transferId: crypto.randomUUID(),
                conversationId: await protocol.directFileConversation(self, peer), from: self, to: peer, createdAt: stamp, expiresAt: stamp + 3600000,
                file: { name: 'direct-proof.txt', mime: 'text/plain', size, digest, kind: 'file', spoiler: false } };
            await createDirectFileStore().retainSource(protocol.directFileScope(self, peer), value.transferId, value.file, blob); return value;
        }, size, identities[0], identities[1]);
    }
    async function checkHistory(value) {
        const saved = await pages[1].evaluate(async id => {
            const row = await (await import('./dmhistory.js')).dmHistoryGet(id);
            if (!row?.file?.data_b64) return null;
            const bytes = Uint8Array.from(atob(row.file.data_b64), character => character.charCodeAt(0));
            return { size: bytes.length, digest: [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('') };
        }, value.transferId);
        assert.deepEqual(saved, { size: value.file.size, digest: value.file.digest });
    }
    step = 'lost real pod acknowledgement and sender reload';
    let offer = await makeOffer(2 * 1024 * 1024);
    await install(pages[0], identities[0], identities[1], offer); await install(pages[1], identities[1], identities[0]);
    await pages[0].evaluate(async () => {
        const { solidSession } = await import('./auth.js'), prior = solidSession.fetch.bind(solidSession); let lost = false;
        solidSession.fetch = async (url, options) => {
            const response = await prior(url, options);
            if (!lost && options?.method === 'POST' && String(url).includes('/proxion/dm-inbox/')) { lost = true; return new Response(null, { status: 503 }); }
            return response;
        };
    });
    assert.equal(await pages[0].evaluate(() => window.dmFileProbe.session.announce()), false);
    await pumpUntil(states => !!states[1]);
    assert.equal(await pages[1].evaluate(() => document.getElementById('msg-' + window.dmFileProbe.offer.eventId)), null);
    const originalWire = writes.filter(row => row.method === 'POST' && row.url.includes('/dm-inbox/') && row.body).map(row => JSON.parse(row.body)).find(row => row.message_id === offer.eventId);
    assert.ok(originalWire?.e2e && originalWire.sig);
    await pages[0].reload({ waitUntil: 'networkidle2' });
    assert.deepEqual(await identity(pages[0]), identities[0]);
    await install(pages[0], identities[0], identities[1], offer);
    assert.equal((await pages[0].evaluate(id => window.dmFileProbe.outbox.retry(id), offer.eventId)).ok, true);
    const offerCopies = writes.filter(row => row.method === 'POST' && row.url.includes('/dm-inbox/') && row.body).map(row => JSON.parse(row.body)).filter(row => row.message_id === offer.eventId);
    assert.equal(offerCopies.length, 2); assert.deepEqual(offerCopies[0], offerCopies[1]);
    step = 'source availability lost acknowledgement and reload';
    await pages[0].evaluate(async () => {
        const { solidSession } = await import('./auth.js'), prior = solidSession.fetch.bind(solidSession); let lose = true;
        solidSession.fetch = async (url, options) => {
            const response = await prior(url, options);
            if (lose && options?.method === 'POST' && String(url).includes('/proxion/dm-inbox/')) { lose = false; return new Response(null, { status: 503 }); }
            return response;
        };
    });
    assert.equal((await pages[0].evaluate(() => window.dmFileProbe.ensureAvailability().update())).ok, false);
    const reportId = await pages[0].evaluate(() => window.dmFileProbe.availability.snapshot().availabilityEventId);
    let reportStates = await pumpUntil(values => values[1]?.sourceStatus === 'available');
    assert.equal(reportStates[1].sessionId, null); assert.equal(reportStates[1].received, false);
    await pages[0].reload({ waitUntil: 'networkidle2' }); await identity(pages[0]); await install(pages[0], identities[0], identities[1], offer);
    assert.equal((await pages[0].evaluate(() => window.dmFileProbe.availability.update({ retry: true }))).ok, true);
    const reportCopies = writes.filter(row => row.method === 'POST' && row.url.includes('/dm-inbox/') && row.body).map(row => JSON.parse(row.body)).filter(row => row.message_id === reportId);
    assert.equal(reportCopies.length, 2); assert.deepEqual(reportCopies[0], reportCopies[1]);
    console.log('✓ Authenticated source availability reaches the recipient without accepting the file; sender reload retries the exact lost-acknowledgement encrypted report');
    step = 'lost real pod acknowledgement and sender reload';
    assert.equal(await pages[1].evaluate(() => window.dmFileProbe.session.accept()), true);
    await pumpUntil(states => states[0]?.delivered && states[1]?.received); await checkHistory(offer);
    console.log('✓ Two signed-in accounts exchange authenticated encrypted DM controls; sender reload preserves the exact lost-ACK envelope and the full 2 MiB file travels over a data channel');

    step = 'local history refusal and receipt ordering';
    offer = await makeOffer(180000);
    await install(pages[0], identities[0], identities[1], offer); await install(pages[1], identities[1], identities[0], null, true);
    assert.equal(await pages[0].evaluate(() => window.dmFileProbe.session.announce()), true);
    await pumpUntil(states => !!states[1]); await pages[1].evaluate(() => window.dmFileProbe.session.accept());
    let states = await pumpUntil(states => states[1]?.phase === 'waiting-storage');
    assert.equal(states[0].delivered, false); assert.equal(states[1].received, false);
    assert.equal(states[1].checkpointComplete, true);
    assert.deepEqual(await pages[1].evaluate(async () => {
        const probe = window.dmFileProbe, store = (await import('./direct-file-store.js')).createDirectFileStore();
        const saved = await store.checkpoints.load({ offer: probe.offer, self: probe.self });
        return { bytes: saved.bytes, digest: saved.prefixDigest, complete: saved.complete, sessionId: saved.sessionId };
    }), { bytes: offer.file.size, digest: offer.file.digest, complete: true, sessionId: states[1].sessionId });
    assert.equal(await pages[1].evaluate(async () => { window.dmFileProbe.refuseStorage = false; return window.dmFileProbe.session.retryCommit(); }), true);
    states = await pumpUntil(states => states[0]?.delivered && states[1]?.received); await checkHistory(offer);
    assert.equal(states[1].checkpointPresent, false);
    console.log('✓ Durable received checkpoints preserve verified bytes during history refusal; protected receipts wait for source/history commit and exact-session retry');

    step = 'resume a retained prefix after both endpoints reload';
    offer = await makeOffer(180000);
    await install(pages[0], identities[0], identities[1], offer); await install(pages[1], identities[1], identities[0]);
    await pages[0].evaluate(id => {
        const send = RTCDataChannel.prototype.send; let sent = 0;
        RTCDataChannel.prototype.send = function (data) {
            if (this.label.includes(id) && (typeof data === 'string' || ++sent > 2)) return;
            return send.call(this, data);
        };
    }, offer.transferId);
    assert.equal(await pages[0].evaluate(() => window.dmFileProbe.session.announce()), true);
    await pumpUntil(states => !!states[1]); await pages[1].evaluate(() => window.dmFileProbe.session.accept());
    states = await pumpUntil(states => states[1]?.checkpointBytes === 2 * 16372);
    const originalSession = states[1].sessionId;
    const priorRecipientAudit = await pages[1].evaluate(() => window.directPodAudit);
    await Promise.all(pages.map(page => page.reload({ waitUntil: 'networkidle2' })));
    assert.deepEqual(await identity(pages[0]), identities[0]); assert.deepEqual(await identity(pages[1]), identities[1]);
    await install(pages[0], identities[0], identities[1], offer, false, true); await install(pages[1], identities[1], identities[0], offer, false, true);
    await pages[0].evaluate(id => {
        const send = RTCDataChannel.prototype.send; window.resumedChunks = { indices: [], bytes: 0 };
        RTCDataChannel.prototype.send = function (data) {
            if (this.label.includes(id) && data instanceof ArrayBuffer) { window.resumedChunks.indices.push(new DataView(data).getUint32(4)); window.resumedChunks.bytes += data.byteLength - 12; }
            return send.call(this, data);
        };
    }, offer.transferId);
    assert.equal((await pages[1].evaluate(() => window.dmFileProbe.ensureReconnect().request())).ok, true);
    states = await pumpUntil(values => values[0]?.delivered && values[1]?.received); await checkHistory(offer);
    assert.equal(states[1].sessionId, originalSession); assert.equal(states[1].checkpointPresent, false);
    const trace = await pages[0].evaluate(() => window.resumedChunks);
    assert.equal(trace.indices[0], 2); assert.equal(trace.bytes, offer.file.size - 2 * 16372);
    console.log('✓ Both endpoints reload and use a fresh authenticated connection to send only missing chunks, preserving the original session and exact verified history');

    step = 'retire settled protected journals and consume archived replay';
    for (const page of pages) {
        const result = await page.evaluate(async () => {
            const probe = window.dmFileProbe; probe.reconnect?.dispose(); probe.session?.dispose();
            return window.proxionDirectFileControls.compact(probe.peer.webId);
        });
        assert.equal(result.ok, true); assert.equal(result.archived, 3); assert.ok(result.removed > 3);
    }
    assert.equal(await pages[1].evaluate(async value => {
        const { encodeDirectFileControl } = await import('./direct-file-protocol.js'), controls = window.proxionDirectFileControls;
        const packet = { text: encodeDirectFileControl(value), messageId: value.eventId, authenticatedFrom: value.from, receiveId: 'a'.repeat(64), current: () => true };
        return await controls.persist(packet) && await controls.ready(packet) && (await controls.pending()).length === 0
            && (await window.dmFileProbe.store.incoming(window.dmFileProbe.self)).length === 0;
    }, offer), true);
    await checkHistory(offer);
    console.log('✓ Both account/device journals retire settled transfers without deleting local files; authenticated replay stays consumed without recreating an incoming offer');

    step = 'recipient-approved reverse recovery over the protected browser transport';
    await pages[0].evaluate(async () => {
        const probe = window.dmFileProbe; await probe.store.removeSource(probe.scope, probe.offer.transferId);
        await probe.ensureRepair().refresh();
    });
    await pages[1].evaluate(() => window.dmFileProbe.ensureRepair().refresh());
    assert.equal((await pages[0].evaluate(() => window.dmFileProbe.repair.action('recover'))).ok, true);
    await pumpUntil(values => values[1]?.recoveryCanApprove);
    assert.equal(await pages[0].evaluate(async () => !!await (await import('./dmhistory.js')).dmHistoryGet(window.dmFileProbe.offer.transferId)), false);
    assert.equal((await pages[1].evaluate(() => {
        const repair = window.dmFileProbe.repair;
        return repair.action('repair-allow', { requestId: repair.snapshot().recoveryRequestId });
    })).ok, true);
    await pumpUntil(values => values[0]?.recoveryPhase === 'restored' && values[1]?.recoveryPhase === 'served');
    assert.deepEqual(await pages[0].evaluate(async () => {
        const row = await (await import('./dmhistory.js')).dmHistoryGet(window.dmFileProbe.offer.transferId);
        const bytes = Uint8Array.from(atob(row.file.data_b64), char => char.charCodeAt(0));
        const { directFileDigest } = await import('./direct-file-frames.js');
        return { author: row.from_webid, size: bytes.length, digest: await directFileDigest(bytes) };
    }), { author: identities[0].webId, size: offer.file.size, digest: offer.file.digest });
    console.log('✓ The original recipient explicitly serves a verified copy back to the original sender over fresh protected metadata and a reverse data channel, preserving original completion authority');

    step = 'history isolation, reload and pod write audit';
    for (const page of pages) assert.equal(await page.evaluate(async () => {
        const rows = await (await import('./direct-file-store.js')).createDirectFileStore().incoming(window.dmFileProbe.self);
        const history = await import('./dmhistory.js');
        return (await Promise.all(rows.map(row => history.dmHistoryGet(row.id)))).some(Boolean);
    }), false);
    const authenticatedWrites = [...priorRecipientAudit, ...(await Promise.all(pages.map(page => page.evaluate(() => window.directPodAudit)))).flat()];
    await pages[1].reload({ waitUntil: 'networkidle2' }); await identity(pages[1]); await checkHistory(offer);
    assert.equal(await pages[1].evaluate(async ({ self, peer, id }) => {
        const archive = await (await import('./direct-file-store.js')).createDirectFileStore().journal.lookup(self, peer.webId, id);
        return !!archive && archive.records.some(row => row.kind === 'receipt');
    }, { self: identities[1], peer: identities[0], id: offer.transferId }), true);
    const payloadWrites = writes.filter(row => /\/proxion\/(?:dm-assets|room-assets|files)\//.test(row.url));
    assert.deepEqual(payloadWrites, []);
    const drops = writes.filter(row => row.method === 'POST' && row.url.includes('/dm-inbox/'));
    assert.ok(drops.length > 5 && drops.length < 64);
    const bodies = [...drops.filter(row => row.body), ...authenticatedWrites.filter(row => row.method === 'POST' && row.url.includes('/dm-inbox/'))];
    assert.ok(authenticatedWrites.some(row => row.method === 'POST' && row.url.startsWith(accounts[0].podUrl) && row.url.includes('/dm-inbox/')), 'Recipient authenticated fetch bodies are audited too');
    for (const row of bodies) {
        assert.ok(Buffer.byteLength(row.body) < 32768, 'Control envelopes stay bounded independently of file size');
        const envelope = JSON.parse(row.body); assert.equal(envelope.e2e, true); assert.ok(envelope.sig && envelope.signer);
        assert.ok(!row.body.includes('x'.repeat(200)), 'File bytes must not enter metadata envelopes');
    }
    assert.deepEqual(errors, []);
    for (const warning of fixtureWarnings) console.log('Local provider diagnostic:', warning);
    console.log('✓ Control IDs never become chat history; received bytes remain readable after reload; audited pod writes contain bounded encrypted controls and no attachment payload resources');
    console.log('PROTECTED FILE JOURNEY PASSED: actual Solid DM transport and durable session probe');
} catch (error) {
    console.error(`✗ ${step}:`, error);
    for (const [index, page] of (pages || []).entries()) {
        try { console.error('Page state', index, await page.evaluate(() => ({ path: location.origin + location.pathname,
            title: document.title, text: document.body.innerText.slice(0, 800) }))); } catch { /* Closed. */ }
    }
    console.error('Page errors:', errors); process.exitCode = 1;
}
finally {
    for (const browser of browsers) await browser.close(); served?.server.close(); css?.stop();
    for (const dir of [served?.buildDir, served?.certDir]) if (dir) rmSync(dir, { recursive: true, force: true });
}
