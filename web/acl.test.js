// acl.test.js — R100 A2.1: header-based access-control discovery + model detect.
import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
    parseLinkHeader, accessControlUrl, detectAclModel, buildAcpAcr, ACP_ACCESS_CONTROL_REL,
} from './acl.js';

const RES = 'https://alice.example/proxion/rooms/r1/';

describe('parseLinkHeader', () => {
    it('parses a single rel=acl link', () => {
        expect(parseLinkHeader('<r1.acl>; rel="acl"')).toEqual([{ uri: 'r1.acl', rel: 'acl' }]);
    });
    it('parses multiple links and space-separated rels', () => {
        const h = '<a.acl>; rel="acl", <desc>; rel="describedby", <x>; rel="type foaf:Agent"';
        const parsed = parseLinkHeader(h);
        expect(parsed).toContainEqual({ uri: 'a.acl', rel: 'acl' });
        expect(parsed).toContainEqual({ uri: 'desc', rel: 'describedby' });
        expect(parsed).toContainEqual({ uri: 'x', rel: 'type' });
        expect(parsed).toContainEqual({ uri: 'x', rel: 'foaf:Agent' });
    });
    it('is safe on empty/null input', () => {
        expect(parseLinkHeader('')).toEqual([]);
        expect(parseLinkHeader(null)).toEqual([]);
    });
});

describe('accessControlUrl', () => {
    it('resolves a relative rel=acl URI against the resource', () => {
        expect(accessControlUrl('<r1.acl>; rel="acl"', RES))
            .toBe('https://alice.example/proxion/rooms/r1/r1.acl');
    });
    it('prefers the ACP accessControl link over rel=acl', () => {
        const h = `<r1.acl>; rel="acl", <acr>; rel="${ACP_ACCESS_CONTROL_REL}"`;
        expect(accessControlUrl(h, RES)).toBe('https://alice.example/proxion/rooms/r1/acr');
    });
    it('returns null when no access-control link is advertised', () => {
        expect(accessControlUrl('<desc>; rel="describedby"', RES)).toBeNull();
    });
});

describe('detectAclModel', () => {
    it('detects acp, wac, or unknown', () => {
        expect(detectAclModel(`<acr>; rel="${ACP_ACCESS_CONTROL_REL}"`)).toBe('acp');
        expect(detectAclModel('<r1.acl>; rel="acl"')).toBe('wac');
        expect(detectAclModel('<desc>; rel="describedby"')).toBeNull();
    });

    it('detects ACP from a .acr ACR advertised via rel="acl" (CSS-ACP, verified live)', () => {
        // CSS in ACP mode advertises <...foo.acr>; rel="acl", so the rel alone
        // says wac; the .acr suffix is the reliable ACP signal.
        expect(detectAclModel('<foo.acr>; rel="acl"', 'https://p/foo.acr')).toBe('acp');
        expect(detectAclModel('<foo.acl>; rel="acl"', 'https://p/foo.acl')).toBe('wac');
    });
});

describe('buildAcpAcr', () => {
    const OWNER = 'https://alice.example/profile/card#me';
    const M1 = 'https://bob.example/profile/card#me';

    it('grants the owner full control and binds the resource', () => {
        const acr = buildAcpAcr(OWNER, [], RES);
        expect(acr).toContain('a acp:AccessControlResource');
        expect(acr).toContain(`acp:resource <${RES}>`);
        expect(acr).toContain(`<#owner-matcher> a acp:Matcher; acp:agent <${OWNER}>`);
        expect(acr).toMatch(/acp:allow acl:Read, acl:Write, acl:Control/);
        expect(acr).toContain('acp:memberAccessControl');   // inheritance to members
    });

    it('grants members read when present, and omits the block otherwise', () => {
        const withM = buildAcpAcr(OWNER, [M1], RES);
        expect(withM).toContain('<#members-matcher> a acp:Matcher; acp:agent <' + M1 + '>');
        expect(withM).toMatch(/<#members-policy> a acp:Policy; acp:allow acl:Read/);
        const noM = buildAcpAcr(OWNER, [], RES);
        expect(noM).not.toContain('members-ac');
    });

    it('filters non-WebID members and rejects a bad owner', () => {
        const acr = buildAcpAcr(OWNER, ['not-a-webid', M1], RES);
        expect(acr).toContain(`<${M1}>`);
        expect(acr).not.toContain('not-a-webid');
        expect(() => buildAcpAcr('nope', [], RES)).toThrow();
    });

    it('grants members the requested modes (chat participants get read/append, #4)', () => {
        const acr = buildAcpAcr(OWNER, [M1], RES, 'acl:Read, acl:Append');
        expect(acr).toMatch(/<#members-policy> a acp:Policy; acp:allow acl:Read, acl:Append/);
        // owner still full control
        expect(acr).toMatch(/acp:allow acl:Read, acl:Write, acl:Control/);
    });

    it('adds a public grant (inbox drop-boxes: public Append) via acp:PublicAgent', () => {
        const acr = buildAcpAcr(OWNER, [], RES, 'acl:Read', 'acl:Append');
        expect(acr).toContain('<#public-matcher> a acp:Matcher; acp:agent acp:PublicAgent');
        expect(acr).toMatch(/<#public-policy> a acp:Policy; acp:allow acl:Append/);
        expect(acr).toContain('<#public-ac>');           // wired into the controls
        expect(acr).not.toContain('members-ac');         // no members here
    });

    // The public grant applies to the container only. Propagating public
    // acl:Append to children (drop-box items) would let a third party tamper
    // another sender's dropped envelope.
    function acControls(acr, predicate) {
        // Capture the object list up to the statement terminator (; or .).
        const re = new RegExp(`acp:${predicate}\\s+([^;.]*)`);
        const m = acr.match(re);
        return m ? m[1] : '';
    }

    it('keeps the public grant out of memberAccessControl (drop-box tamper guard)', () => {
        const acr = buildAcpAcr(OWNER, [M1], RES, 'acl:Read', 'acl:Append');
        const access = acControls(acr, 'accessControl');
        const member = acControls(acr, 'memberAccessControl');
        // Public matcher is applied to the container itself...
        expect(access).toContain('<#public-ac>');
        // ...but never inherited by the container's members (children).
        expect(member).not.toContain('<#public-ac>');
        // Owner + members still apply on both levels as intended.
        expect(access).toContain('<#owner-ac>');
        expect(access).toContain('<#members-ac>');
        expect(member).toContain('<#owner-ac>');
        expect(member).toContain('<#members-ac>');
    });

    it('drop-box with no members: children get owner control, not public append', () => {
        const acr = buildAcpAcr(OWNER, [], RES, 'acl:Read', 'acl:Append');
        const member = acControls(acr, 'memberAccessControl');
        expect(member).toContain('<#owner-ac>');
        expect(member).not.toContain('<#public-ac>');
    });

    // ACP grants add up down the tree, so each ACR denies everyone outside its
    // audience. These read the generated Turtle back policy by policy.
    const ALL = ['acl:Read', 'acl:Write', 'acl:Append', 'acl:Control'];
    function policy(acr, control) {
        const ac = acr.match(new RegExp(`<#${control}> a acp:AccessControl; acp:apply <#([\\w-]+)>\\.`));
        if (!ac) return null;
        const body = acr.match(new RegExp(`<#${ac[1]}> a acp:Policy;([^]*?)\\.\\n`))[1];
        const list = (key) => (body.match(new RegExp(`acp:${key} ([^;]*)`))?.[1] || '').split(',').map((x) => x.trim()).filter(Boolean);
        return { allow: list('allow'), deny: list('deny'), allOf: list('allOf'), anyOf: list('anyOf'), noneOf: list('noneOf') };
    }
    const controls = (acr, predicate) => acControls(acr, predicate).split(',').map((x) => x.trim().slice(2, -1));
    const denies = (acr, predicate) => controls(acr, predicate).map((c) => policy(acr, c)).filter((p) => p.deny.length);

    it('owner only: every mode denied to everyone but the owner, on the resource and its members', () => {
        const acr = buildAcpAcr(OWNER, [], RES);
        for (const level of ['accessControl', 'memberAccessControl']) {
            const [d, ...rest] = denies(acr, level);
            expect(rest).toEqual([]);
            expect(d.deny).toEqual(ALL);
            expect(d.allOf).toEqual(['<#anyone>']);
            expect(d.noneOf).toEqual(['<#owner-matcher>']);
            expect(d.anyOf).toEqual([]);
        }
        expect(acr).toContain('<#anyone> a acp:Matcher; acp:agent acp:PublicAgent.');
        expect(acr.match(/acp:allow /g)).toHaveLength(1);
        expect(acr).not.toMatch(/AuthenticatedAgent|members-|public-/);
    });

    it('owner + members: the deny spares the members, so they keep their grant', () => {
        const M2 = 'https://carol.example/profile/card#me';
        const acr = buildAcpAcr(OWNER, [M1, M2, M1, OWNER], RES, 'acl:Read, acl:Append');
        expect(acr).toContain(`<#members-matcher> a acp:Matcher; acp:agent <${M1}>, <${M2}>.`);
        for (const level of ['accessControl', 'memberAccessControl']) {
            expect(controls(acr, level)).toEqual(['owner-ac', 'members-ac', 'others-ac']);
            const [d] = denies(acr, level);
            expect(d.deny).toEqual(ALL);
            expect(d.noneOf).toEqual(['<#owner-matcher>', '<#members-matcher>']);
        }
        expect(policy(acr, 'members-ac').allow).toEqual(['acl:Read', 'acl:Append']);
    });

    it('drop box: public may Append to the container only; nothing else for non-members', () => {
        const acr = buildAcpAcr(OWNER, [], RES, 'acl:Read', 'acl:Append');
        expect(controls(acr, 'accessControl')).toEqual(['owner-ac', 'public-ac', 'others-here-ac']);
        expect(controls(acr, 'memberAccessControl')).toEqual(['owner-ac', 'others-children-ac']);
        expect(policy(acr, 'public-ac')).toMatchObject({ allow: ['acl:Append'], anyOf: ['<#public-matcher>'] });
        expect(policy(acr, 'others-here-ac')).toMatchObject({ deny: ['acl:Read', 'acl:Write', 'acl:Control'],
            allOf: ['<#anyone>'], noneOf: ['<#owner-matcher>'] });
        expect(policy(acr, 'others-children-ac')).toMatchObject({ deny: ALL, noneOf: ['<#owner-matcher>'] });
    });

    it('drop box with a reader: the reader is spared both denies and reads the children', () => {
        const acr = buildAcpAcr(OWNER, [M1], RES, 'acl:Read', 'acl:Append');
        expect(controls(acr, 'memberAccessControl')).toEqual(['owner-ac', 'members-ac', 'others-children-ac']);
        for (const c of ['others-here-ac', 'others-children-ac']) {
            expect(policy(acr, c).noneOf).toEqual(['<#owner-matcher>', '<#members-matcher>']);
        }
        expect(policy(acr, 'others-here-ac').deny).not.toContain('acl:Append');
    });

    it('public read resource: others may only Read the resource itself', () => {
        const acr = buildAcpAcr(OWNER, [], RES, 'acl:Read', 'acl:Read');
        expect(policy(acr, 'public-ac').allow).toEqual(['acl:Read']);
        expect(policy(acr, 'others-here-ac').deny).toEqual(['acl:Write', 'acl:Append', 'acl:Control']);
        expect(policy(acr, 'others-children-ac').deny).toEqual(ALL);
    });

    it('denyBelow: false keeps the deny on the container only, so a child ACR can widen', () => {
        const acr = buildAcpAcr(OWNER, [M1], RES, 'acl:Read', null, { denyBelow: false });
        expect(controls(acr, 'accessControl')).toEqual(['owner-ac', 'members-ac', 'others-here-ac']);
        expect(controls(acr, 'memberAccessControl')).toEqual(['owner-ac', 'members-ac']);
        expect(policy(acr, 'others-here-ac')).toMatchObject({ deny: ALL, noneOf: ['<#owner-matcher>', '<#members-matcher>'] });
        expect(acr).not.toContain('others-children');
        const open = buildAcpAcr(OWNER, [], RES, 'acl:Read', 'acl:Read', { denyBelow: false });
        expect(controls(open, 'memberAccessControl')).toEqual(['owner-ac']);
        expect(policy(open, 'others-here-ac').deny).toEqual(['acl:Write', 'acl:Append', 'acl:Control']);
    });

    it('a member grant with no modes leaves members under the deny', () => {
        const acr = buildAcpAcr(OWNER, [M1], RES, '');
        expect(acr).not.toContain('members-');
        expect(policy(acr, 'others-ac').noneOf).toEqual(['<#owner-matcher>']);
    });

    it('rejects injected agents, resource URLs and modes', () => {
        const inject = 'https://evil.example/#me>; acp:agent acp:PublicAgent; <x:y';
        expect(() => buildAcpAcr(inject, [], RES)).toThrow();
        expect(() => buildAcpAcr(OWNER, [], `${RES}> ; acp:accessControl <#x`)).toThrow();
        expect(() => buildAcpAcr(OWNER, [], 'javascript:alert(1)')).toThrow();
        expect(() => buildAcpAcr(OWNER, [M1], RES, 'acl:Read; acp:anyOf <#public-matcher>')).toThrow();
        expect(() => buildAcpAcr(OWNER, [], RES, 'acl:Read', 'acl:Read, acp:Everything')).toThrow();
        const acr = buildAcpAcr(OWNER, [inject, 'https://ok.example/a b', M1], RES);
        expect(acr).not.toContain('evil.example');
        expect(acr).not.toContain('ok.example');
        expect(acr.match(/acp:PublicAgent/g)).toHaveLength(1);
    });
});

// ── discoverAccessControl + grant routing (network wrapper in pod.js) ────────
let _session = null;
vi.mock('./auth.js', () => ({
    get solidSession() { return _session; },
    podStorageRoot: () => 'https://alice.example/',
}));

import {
    discoverAccessControl, podSetContainerAcl,
    buildSparqlUpdate, buildN3Patch, patchFormatFor, podRdfPatch, podWriteReactionAction,
} from './pod.js';

describe('podWriteReactionAction (R101 reaction interop)', () => {
    function patchSession() {
        const patches = [];
        _session = {
            info: { isLoggedIn: true },
            fetch: vi.fn(async (url, opts) => {
                if (opts && opts.method === 'PATCH') { patches.push({ url, body: opts.body }); return { ok: true }; }
                return { headers: { get: () => null } };   // HEAD: no Accept-Patch -> SPARQL
            }),
        };
        return patches;
    }

    it('inserts a schema:LikeAction on add, into the message day file', async () => {
        const p = patchSession();
        const ok = await podWriteReactionAction('r1', 'm1', '2026-08-08T10:00:00Z',
            '👍', 'https://alice.example/profile/card#me', true);
        expect(ok).toBe(true);
        expect(p).toHaveLength(1);
        expect(p[0].url).toContain('/2026/08/08/');    // date-partitioned day file
        expect(p[0].body).toContain('INSERT DATA');
        expect(p[0].body).toContain('http://schema.org/LikeAction');
    });

    it('un-react is append-only: tombstones the action with schema:dateDeleted, no DELETE (#4)', async () => {
        const p = patchSession();
        await podWriteReactionAction('r1', 'm1', '2026-08-08T10:00:00Z', '👍', null, false);
        expect(p[0].body).toContain('INSERT DATA');
        expect(p[0].body).toContain('http://schema.org/dateDeleted');
        expect(p[0].body).not.toContain('DELETE');
    });

    it('is a no-op without the message timestamp', async () => {
        const p = patchSession();
        expect(await podWriteReactionAction('r1', 'm1', null, '👍', null, true)).toBe(false);
        expect(p).toHaveLength(0);
    });
});

describe('RDF patch builders (R101.3)', () => {
    const T = ['<a> <b> "c" .'];
    it('buildSparqlUpdate: INSERT/DELETE DATA for concrete triples', () => {
        expect(buildSparqlUpdate({ inserts: T })).toContain('INSERT DATA {');
        const both = buildSparqlUpdate({ inserts: T, deletes: ['<a> <b> "old" .'] });
        expect(both).toMatch(/DELETE DATA[\s\S]*"old"[\s\S]*INSERT DATA[\s\S]*"c"/);
    });
    it('buildSparqlUpdate: DELETE/INSERT ... WHERE when where is given', () => {
        const b = buildSparqlUpdate({ inserts: T, deletes: ['<a> <b> ?o .'], where: ['<a> <b> ?o .'] });
        expect(b).toContain('WHERE {');
        expect(b).not.toContain('DELETE DATA');
    });
    it('buildN3Patch: solid:InsertDeletePatch with the right clauses', () => {
        const b = buildN3Patch({ inserts: T, deletes: ['<a> <b> "old" .'], where: ['<a> <b> ?o .'] });
        expect(b).toContain('a solid:InsertDeletePatch');
        expect(b).toContain('solid:inserts {');
        expect(b).toContain('solid:deletes {');
        expect(b).toContain('solid:where {');
        expect(b).toContain('@prefix solid:');
    });
    it('patchFormatFor prefers n3 only when advertised', () => {
        expect(patchFormatFor('text/n3, application/sparql-update')).toBe('n3');
        expect(patchFormatFor('application/sparql-update')).toBe('sparql');
        expect(patchFormatFor(null)).toBe('sparql');
    });
});

describe('podRdfPatch negotiation', () => {
    function patchSession(acceptPatch) {
        const calls = [];
        _session = {
            info: { isLoggedIn: true },
            fetch: vi.fn(async (url, opts) => {
                if (opts && opts.method === 'PATCH') { calls.push(opts); return { ok: true }; }
                return { headers: { get: (k) => (k.toLowerCase() === 'accept-patch' ? acceptPatch : null) } };
            }),
        };
        return calls;
    }
    it('sends N3 Patch when the server advertises text/n3', async () => {
        const calls = patchSession('text/n3');
        await podRdfPatch('https://x/card', { inserts: ['<a> <b> "c" .'] });
        expect(calls[0].headers['Content-Type']).toBe('text/n3');
        expect(calls[0].body).toContain('solid:InsertDeletePatch');
    });
    it('falls back to SPARQL Update otherwise', async () => {
        const calls = patchSession('application/sparql-update');
        await podRdfPatch('https://x/card', { inserts: ['<a> <b> "c" .'] });
        expect(calls[0].headers['Content-Type']).toBe('application/sparql-update');
        expect(calls[0].body).toContain('INSERT DATA');
    });
});

describe('discoverAccessControl', () => {
    beforeEach(() => { _session = null; });

    it('uses the rel=acl URL from the Link header', async () => {
        _session = { info: { isLoggedIn: true }, fetch: vi.fn(async () => ({
            headers: { get: (k) => (k.toLowerCase() === 'link' ? '<r1.acl>; rel="acl"' : null) },
        })) };
        const { url, model } = await discoverAccessControl(RES);
        expect(url).toBe('https://alice.example/proxion/rooms/r1/r1.acl');
        expect(model).toBe('wac');
    });

    it('reports the acp model when advertised', async () => {
        _session = { info: { isLoggedIn: true }, fetch: vi.fn(async () => ({
            headers: { get: () => `<acr>; rel="${ACP_ACCESS_CONTROL_REL}"` },
        })) };
        const { model } = await discoverAccessControl(RES);
        expect(model).toBe('acp');
    });

    it('falls back to the .acl convention when nothing is advertised', async () => {
        _session = { info: { isLoggedIn: true }, fetch: vi.fn(async () => ({
            headers: { get: () => null },
        })) };
        const { url, model } = await discoverAccessControl(RES);
        expect(url).toBe(RES + '.acl');
        expect(model).toBe('wac');
    });

    it('falls back when the HEAD throws', async () => {
        _session = { info: { isLoggedIn: true }, fetch: vi.fn(async () => { throw new Error('down'); }) };
        const { url } = await discoverAccessControl(RES);
        expect(url).toBe(RES + '.acl');
    });
});

describe('podSetContainerAcl routing by model', () => {
    const OWNER = 'https://alice.example/profile/card#me';

    function sessionFor(linkHeader) {
        const puts = [];
        _session = {
            info: { isLoggedIn: true, webId: OWNER },
            fetch: vi.fn(async (url, opts) => {
                if (opts && opts.method === 'PUT') { puts.push({ url, body: opts.body }); return { ok: true }; }
                return { headers: { get: () => linkHeader } };   // HEAD
            }),
        };
        return puts;
    }

    it('writes an ACP ACR when the server advertises ACP', async () => {
        const puts = sessionFor(`<acr>; rel="${ACP_ACCESS_CONTROL_REL}"`);
        await podSetContainerAcl('proxion/rooms/r1/', OWNER, []);
        expect(puts).toHaveLength(1);
        expect(puts[0].url).toBe('https://alice.example/proxion/rooms/r1/acr');
        expect(puts[0].body).toContain('acp:AccessControlResource');
    });

    it('writes WAC turtle when the server advertises rel=acl', async () => {
        const puts = sessionFor('<r1.acl>; rel="acl"');
        await podSetContainerAcl('proxion/rooms/r1/', OWNER, []);
        expect(puts).toHaveLength(1);
        expect(puts[0].body).toContain('acl:Authorization');
        expect(puts[0].body).not.toContain('acp:AccessControlResource');
    });
});
