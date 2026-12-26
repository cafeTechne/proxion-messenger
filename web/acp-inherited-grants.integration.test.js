// ACP grants add up down the tree: an ancestor's acp:memberAccessControl also
// applies to every descendant. Against a throwaway Community Solid Server under
// ACP, this places a public and an authenticated-agent member grant on an
// ancestor and checks that the access control resources the app writes still
// hold their audience: owner-only stays owner-only, members-only stays with the
// members, and a drop box still takes anonymous Append on the container only.
//   PROXION_LIVE_POD=1 npm run test:integration
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startCss, provisionAccount, makeAuthSession } from './scripts/css-harness.mjs';
import { accessControlUrl, buildAcpAcr } from './acl.js';
import { inboxAclBody } from './podio.js';

const LIVE = !!process.env.PROXION_LIVE_POD;
const uid = (p) => `${p}${Math.random().toString(36).slice(2, 9)}`;
const CONTAINER = { 'Content-Type': 'text/turtle', Link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' };
const DENIED = [401, 403];
const insertPatch = '@prefix solid: <http://www.w3.org/ns/solid/terms#>.\n'
    + '_:p a solid:InsertDeletePatch; solid:inserts { <#x> <https://example.test/p> "tamper". }.\n';

// Everyone, signed in or not, may read, write and append below `url`.
const openAncestorAcr = (owner, url) => '@prefix acp: <http://www.w3.org/ns/solid/acp#>.\n@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n'
    + `<> a acp:AccessControlResource; acp:resource <${url}>; acp:accessControl <#owner-ac>;\n`
    + '   acp:memberAccessControl <#owner-ac>, <#public-ac>, <#signed-in-ac>.\n'
    + '<#owner-ac> a acp:AccessControl; acp:apply <#owner-policy>.\n'
    + '<#owner-policy> a acp:Policy; acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf <#owner-matcher>.\n'
    + `<#owner-matcher> a acp:Matcher; acp:agent <${owner}>.\n`
    + '<#public-ac> a acp:AccessControl; acp:apply <#public-policy>.\n'
    + '<#public-policy> a acp:Policy; acp:allow acl:Read, acl:Write, acl:Append; acp:anyOf <#public-matcher>.\n'
    + '<#public-matcher> a acp:Matcher; acp:agent acp:PublicAgent.\n'
    + '<#signed-in-ac> a acp:AccessControl; acp:apply <#signed-in-policy>.\n'
    + '<#signed-in-policy> a acp:Policy; acp:allow acl:Read, acl:Write, acl:Append; acp:anyOf <#signed-in-matcher>.\n'
    + '<#signed-in-matcher> a acp:Matcher; acp:agent acp:AuthenticatedAgent.\n';

describe.skipIf(!LIVE)('ACP access control under an open ancestor (live CSS)', () => {
    let css, alice, bob, carol, as, bs, cs, parent;
    const anon = (url, options = {}) => fetch(url, { redirect: 'manual', ...options });
    const acrOf = async (url) => accessControlUrl((await as.fetch(url, { method: 'HEAD' })).headers.get('link'), url);
    const put = (f, url, body = '<#a> <https://example.test/p> "v".', type = 'text/turtle') =>
        f(url, { method: 'PUT', headers: { 'Content-Type': type }, body });
    const post = (f, url) => f(url, { method: 'POST', headers: { 'Content-Type': 'text/turtle' }, body: '<#n> <https://example.test/p> "n".' });
    const patch = (f, url) => f(url, { method: 'PATCH', headers: { 'Content-Type': 'text/n3' }, body: insertPatch });

    // Create a container below the open ancestor with the given ACR and one child.
    async function place(name, acr, base = parent) {
        const url = `${base}${name}/`;
        expect((await as.fetch(url, { method: 'PUT', headers: CONTAINER, body: '' })).ok).toBe(true);
        const acl = await acrOf(url);
        expect(acl).toMatch(/\.acr$/);
        const saved = await as.fetch(acl, { method: 'PUT', headers: { 'Content-Type': 'text/turtle' }, body: acr(url) });
        expect(saved.ok, await saved.text()).toBe(true);
        const child = url + 'child.ttl';
        expect((await put(as.fetch, child)).ok).toBe(true);
        return { url, acl, child };
    }

    beforeAll(async () => {
        css = await startCss({ accessControl: 'acp' });
        const make = (p) => provisionAccount(css.url, { email: `${uid(p)}@test.example`, password: 'pw-12345678', label: p });
        [alice, bob, carol] = await Promise.all([make('alice'), make('bob'), make('carol')]);
        [as, bs, cs] = await Promise.all([alice, bob, carol].map(makeAuthSession));
        parent = alice.storageRoot + 'proxion/';
        expect((await as.fetch(parent, { method: 'PUT', headers: CONTAINER, body: '' })).ok
            || (await as.fetch(parent, { method: 'HEAD' })).ok).toBe(true);
        const saved = await as.fetch(await acrOf(parent), { method: 'PUT', headers: { 'Content-Type': 'text/turtle' },
            body: openAncestorAcr(alice.webId, parent) });
        expect(saved.ok).toBe(true);
    }, 240000);

    afterAll(() => css?.stop());

    it('the ancestor grant reaches a sibling without its own ACR', async () => {
        const sibling = parent + uid('open') + '.ttl';
        expect((await put(as.fetch, sibling)).ok).toBe(true);
        expect((await anon(sibling)).status).toBe(200);
        expect((await bs.fetch(sibling)).status).toBe(200);
        expect((await patch(bs.fetch, sibling)).ok).toBe(true);
        expect((await patch(anon, sibling)).ok).toBe(true);
    }, 60000);

    it('owner only: anonymous and a second WebID get nothing on the container, child or ACR', async () => {
        const { url, acl, child } = await place('owner-only', (u) => buildAcpAcr(alice.webId, [], u));
        expect((await as.fetch(child)).status).toBe(200);
        expect((await put(as.fetch, child)).ok).toBe(true);
        for (const [who, f, bad] of [['anonymous', anon, DENIED], ['second WebID', bs.fetch, [403]]]) {
            for (const target of [url, child, acl]) expect(bad, `${who} GET ${target}`).toContain((await f(target)).status);
            expect(bad, `${who} PUT child`).toContain((await put(f, child)).status);
            expect(bad, `${who} PATCH child`).toContain((await patch(f, child)).status);
            expect(bad, `${who} POST container`).toContain((await post(f, url)).status);
            expect(bad, `${who} DELETE child`).toContain((await f(child, { method: 'DELETE' })).status);
            expect(bad, `${who} PUT acr`).toContain((await put(f, acl, openAncestorAcr(bob.webId, url))).status);
        }
        expect((await as.fetch(child)).status).toBe(200);
    }, 60000);

    it('members only: a member reads the container and child; a non-member and anonymous do not', async () => {
        const { url, child } = await place('members', (u) => buildAcpAcr(alice.webId, [bob.webId], u, 'acl:Read, acl:Append'));
        expect((await bs.fetch(url)).status).toBe(200);
        expect((await bs.fetch(child)).status).toBe(200);
        expect((await post(bs.fetch, url)).status).toBe(201);
        for (const [who, f, bad] of [['anonymous', anon, DENIED], ['non-member', cs.fetch, [403]]]) {
            for (const target of [url, child]) expect(bad, `${who} GET ${target}`).toContain((await f(target)).status);
            expect(bad, `${who} POST`).toContain((await post(f, url)).status);
            expect(bad, `${who} PATCH child`).toContain((await patch(f, child)).status);
            expect(bad, `${who} PUT child`).toContain((await put(f, child)).status);
        }
    }, 60000);

    it('closed room voice under a chat container: chat participants lose the inherited grant', async () => {
        // The app's own grants only, outside the open ancestor: proxion/rooms/<id>/
        // grants participants Read + Append on members, and the voice/ ACR of a
        // closed room lists only the owner.
        const chat = await place(uid('chat'), (u) => buildAcpAcr(alice.webId, [bob.webId], u, 'acl:Read, acl:Append'), alice.storageRoot);
        expect([401, 403]).toContain((await anon(chat.child)).status);
        const voice = chat.url + 'voice/';
        expect((await as.fetch(voice, { method: 'PUT', headers: CONTAINER, body: '' })).ok).toBe(true);
        const saved = await as.fetch(await acrOf(voice), { method: 'PUT', headers: { 'Content-Type': 'text/turtle' },
            body: buildAcpAcr(alice.webId, [], voice, 'acl:Read, acl:Write') });
        expect(saved.ok).toBe(true);
        const beacon = voice + 'beacon.ttl';
        expect((await put(as.fetch, beacon)).ok).toBe(true);
        expect((await bs.fetch(chat.child)).status).toBe(200);
        expect((await bs.fetch(voice)).status).toBe(403);
        expect((await bs.fetch(beacon)).status).toBe(403);
        expect((await post(bs.fetch, voice)).status).toBe(403);
    }, 60000);

    it('a room container without the child deny lets its voice.json roster grant a member', async () => {
        // rooms/<id>/ is owner-only, and voice.json below it names the voice members.
        const room = await place('room', (u) => buildAcpAcr(alice.webId, [], u, 'acl:Read', null, { denyBelow: false }));
        const roster = room.url + 'voice.json';
        expect((await put(as.fetch, roster, '{}', 'application/json')).ok).toBe(true);
        const saved = await as.fetch(await acrOf(roster), { method: 'PUT', headers: { 'Content-Type': 'text/turtle' },
            body: buildAcpAcr(alice.webId, [bob.webId], roster, 'acl:Read') });
        expect(saved.ok).toBe(true);
        expect((await bs.fetch(roster)).status).toBe(200);
        expect((await cs.fetch(roster)).status).toBe(403);
        expect(DENIED).toContain((await anon(roster)).status);
        expect((await bs.fetch(room.url)).status).toBe(403);
        expect(DENIED).toContain((await anon(room.url)).status);
    }, 60000);

    it('drop box: anonymous may Append to the container, never read it or touch a child', async () => {
        const { url, child } = await place('drop-inbox', (u) => inboxAclBody('acp', u, alice.webId, []));
        for (const [who, f, bad] of [['anonymous', anon, DENIED], ['second WebID', bs.fetch, [403]]]) {
            expect((await post(f, url)).status, `${who} POST`).toBe(201);
            expect(bad, `${who} GET container`).toContain((await f(url)).status);
            expect(bad, `${who} GET child`).toContain((await f(child)).status);
            expect(bad, `${who} PATCH child`).toContain((await patch(f, child)).status);
            expect(bad, `${who} PUT child`).toContain((await put(f, child)).status);
            expect(bad, `${who} DELETE child`).toContain((await f(child, { method: 'DELETE' })).status);
            expect(bad, `${who} PUT container`).toContain((await put(f, url, '')).status);
        }
        expect((await as.fetch(child)).status).toBe(200);
    }, 60000);

    it('drop box with a reader: the reader reads the children, others still only Append', async () => {
        const { url, child } = await place('read-inbox', (u) => inboxAclBody('acp', u, alice.webId, [bob.webId]));
        expect((await bs.fetch(url)).status).toBe(200);
        expect((await bs.fetch(child)).status).toBe(200);
        expect((await post(cs.fetch, url)).status).toBe(201);
        expect((await cs.fetch(child)).status).toBe(403);
        expect((await patch(cs.fetch, child)).status).toBe(403);
    }, 60000);
});
