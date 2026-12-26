// Pod copy of the v2 key backup against a throwaway Community Solid Server, under
// both WAC and ACP: the owner can write, read, replace and delete it; an
// anonymous request and a second WebID on the same server cannot read or write
// the file, its container or its access control.
//   PROXION_LIVE_POD=1 npm run test:integration
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startCss, provisionAccount, makeAuthSession } from './scripts/css-harness.mjs';
import { createKeyBackupPod, keyBackupUrl, keyBackupContainerUrl } from './key-backup-pod.js';
import { encryptBackup, decryptBackup, generateRecoveryCode, b64u } from './key-backup.js';
import { argon2idWasm } from './argon2-worker.js';
import { accessControlUrl } from './acl.js';

const LIVE = !!process.env.PROXION_LIVE_POD;
const WASM = readFileSync(fileURLToPath(new URL('./argon2.wasm', import.meta.url)));
const argon2 = (pass, salt, opts) => argon2idWasm(WASM, { pass: pass.slice(), salt, ...opts });
const uid = (p) => `${p}${Math.random().toString(36).slice(2, 9)}`;
const rand = (n) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const big = (n) => { const out = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, i + 65536)); return b64u(out); };

describe.skipIf(!LIVE).each(['wac', 'acp'])('key backup pod copy (live CSS, %s)', (accessControl) => {
    let css, alice, bob, aliceSession, bobSession, backup, code, sealed;
    const anon = (url, options = {}) => fetch(url, { redirect: 'manual', ...options });

    beforeAll(async () => {
        css = await startCss({ accessControl });
        alice = await provisionAccount(css.url, { email: `${uid('alice')}@test.example`, password: 'pw-12345678', label: 'alice' });
        bob = await provisionAccount(css.url, { email: `${uid('bob')}@test.example`, password: 'pw-12345678', label: 'bob' });
        aliceSession = await makeAuthSession(alice);
        bobSession = await makeAuthSession(bob);
        backup = createKeyBackupPod({ fetch: aliceSession.fetch,
            getSession: () => ({ id: 'alice', webId: alice.webId, root: alice.storageRoot, ready: true }) });
        code = generateRecoveryCode();
        const section = { type: 'browser-account', webId: alice.webId, podRoot: alice.storageRoot, epoch: 0,
            keys: { ed25519_seed: rand(32), x25519_priv: rand(32), xwing_seed: rand(32), mldsa87_seed: rand(32) },
            pubs: { ed25519: rand(32), x25519: rand(32), xwing: big(1665), mldsa87: big(2592) } };
        sealed = await encryptBackup({ plaintextObject: { sections: [section] }, secret: code.normalised, secretKind: 'code', argon2 });
    }, 240000);

    afterAll(() => css?.stop());

    it('owner creates, reads, replaces and deletes; others get 401/403', async () => {
        const file = keyBackupUrl(alice.storageRoot), dir = keyBackupContainerUrl(alice.storageRoot);

        expect(await backup.load()).toBeNull();
        const created = await backup.save(sealed);
        expect(created.ok).toBe(true);
        expect(created.etag).toBeTruthy();

        const loaded = await backup.load();
        expect(loaded.envelope).toBe(sealed);
        expect(loaded.etag).toBe(created.etag);
        const opened = await decryptBackup({ envelope: loaded.envelope, secret: code.formatted, argon2, expectWebId: alice.webId });
        expect(opened.sections[0].webId).toBe(alice.webId);

        // A second create is refused (If-None-Match: *); a stale etag is a conflict.
        expect((await backup.save(sealed)).reason).toBe('conflict');
        const replaced = await backup.save(sealed, { etag: created.etag });
        expect(replaced.ok).toBe(true);
        expect(replaced.etag).not.toBe(created.etag);
        expect(await backup.save(sealed, { etag: created.etag })).toMatchObject({ ok: false, reason: 'conflict', status: 412 });

        // Access control resources the server advertises for the file and container.
        const dirAcl = accessControlUrl((await aliceSession.fetch(dir, { method: 'HEAD' })).headers.get('link'), dir);
        expect(dirAcl).toMatch(accessControl === 'acp' ? /\.acr$/ : /\.acl$/);

        for (const url of [file, dir, dirAcl]) {
            const anonGet = await anon(url);
            expect([401, 403], `anonymous GET ${url}`).toContain(anonGet.status);
            const bobGet = await bobSession.fetch(url);
            expect(bobGet.status, `second WebID GET ${url}`).toBe(403);
        }
        for (const [who, f] of [['anonymous', anon], ['second WebID', bobSession.fetch]]) {
            const put = await f(file, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            expect([401, 403], `${who} PUT`).toContain(put.status);
            const del = await f(file, { method: 'DELETE' });
            expect([401, 403], `${who} DELETE`).toContain(del.status);
        }
        expect((await backup.load()).envelope).toBe(sealed);

        expect(await backup.remove()).toEqual({ ok: true, existed: true });
        expect(await backup.load()).toBeNull();
        expect(await backup.remove()).toEqual({ ok: true, existed: false });
    }, 120000);

    it('a public grant inherited from proxion/ does not reach the recovery container', async () => {
        const parent = alice.storageRoot + 'proxion/';
        await aliceSession.fetch(parent, { method: 'PUT', headers: { 'Content-Type': 'text/turtle',
            Link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' }, body: '' });
        const parentAcl = accessControlUrl((await aliceSession.fetch(parent, { method: 'HEAD' })).headers.get('link'), parent);
        const open = accessControl === 'acp'
            ? '@prefix acp: <http://www.w3.org/ns/solid/acp#>.\n@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n'
                + `<> a acp:AccessControlResource; acp:resource <${parent}>; acp:accessControl <#owner-ac>, <#public-ac>;\n`
                + '   acp:memberAccessControl <#owner-ac>, <#public-ac>.\n'
                + '<#owner-ac> a acp:AccessControl; acp:apply <#owner-policy>.\n'
                + `<#owner-policy> a acp:Policy; acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf <#owner-matcher>.\n`
                + `<#owner-matcher> a acp:Matcher; acp:agent <${alice.webId}>.\n`
                + '<#public-ac> a acp:AccessControl; acp:apply <#public-policy>.\n'
                + '<#public-policy> a acp:Policy; acp:allow acl:Read; acp:anyOf <#public-matcher>.\n'
                + '<#public-matcher> a acp:Matcher; acp:agent acp:PublicAgent.\n'
            : '@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n@prefix foaf: <http://xmlns.com/foaf/0.1/>.\n'
                + `<#owner> a acl:Authorization; acl:agent <${alice.webId}>; acl:accessTo <${parent}>; acl:default <${parent}>; acl:mode acl:Read, acl:Write, acl:Control.\n`
                + `<#public> a acl:Authorization; acl:agentClass foaf:Agent, acl:AuthenticatedAgent; acl:accessTo <${parent}>; acl:default <${parent}>; acl:mode acl:Read.\n`;
        expect((await aliceSession.fetch(parentAcl, { method: 'PUT', headers: { 'Content-Type': 'text/turtle' }, body: open })).ok).toBe(true);
        // The grant works on a sibling, so the test would notice if it did not apply.
        const sibling = parent + uid('probe') + '.json';
        expect((await aliceSession.fetch(sibling, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' })).ok).toBe(true);
        expect((await anon(sibling)).status).toBe(200);

        const freshId = uid('alice');
        const fresh = createKeyBackupPod({ fetch: aliceSession.fetch,
            getSession: () => ({ id: freshId, webId: alice.webId, root: alice.storageRoot, ready: true }) });
        expect((await fresh.save(sealed)).ok).toBe(true);
        const file = keyBackupUrl(alice.storageRoot);
        expect([401, 403]).toContain((await anon(file)).status);
        expect((await bobSession.fetch(file)).status).toBe(403);
        expect((await fresh.remove()).existed).toBe(true);
    }, 60000);

    it('the background refresher updates an existing copy with If-Match and re-reads after another device wrote', async () => {
        const created = await backup.save(sealed);
        expect(created.ok).toBe(true);
        // Another device (same account, separate module instance) replaces it.
        const other = createKeyBackupPod({ fetch: aliceSession.fetch,
            getSession: () => ({ id: 'alice-2', webId: alice.webId, root: alice.storageRoot, ready: true }) });
        expect((await other.save(sealed, { etag: created.etag })).ok).toBe(true);
        let produced = 0;
        const result = await backup.scheduleRefresh(async () => { produced++; return sealed; });
        expect(result.ok).toBe(true);
        expect(produced).toBe(2);
        expect((await backup.load()).etag).toBe(result.etag);
        expect((await backup.remove()).existed).toBe(true);
        expect(await backup.scheduleRefresh(async () => sealed)).toEqual({ ok: false, reason: 'missing' });
        expect(await backup.load()).toBeNull();
    }, 60000);
});
