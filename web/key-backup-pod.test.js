// Pod copy of the v2 key backup with a mocked pod (docs/KEY_BACKUP.md, "Pod copy").
import { describe, it, expect, vi } from 'vitest';
import { createKeyBackupPod, keyBackupUrl, keyBackupContainerUrl, ownerOnlyWacAcl, ownerOnlyAcpAcr } from './key-backup-pod.js';
import { b64u } from './key-backup.js';

const ROOT = 'https://alice.pod.example/';
const WEBID = 'https://alice.pod.example/profile/card#me';
const FILE = keyBackupUrl(ROOT), DIR = keyBackupContainerUrl(ROOT);
const enc = new TextEncoder();
const bytes = (n) => crypto.getRandomValues(new Uint8Array(n));

// A structurally valid envelope (parseEnvelope accepts it); its ciphertext is
// random, which is all this module needs: it never decrypts.
function envelope() {
    const hdr = `{"v":2,"kdf":{"alg":"argon2id","m":65536,"t":3,"p":1,"salt":"${b64u(bytes(16))}"},"aead":"A256GCM","iv":"${b64u(bytes(12))}","secret":"code"}`;
    return JSON.stringify({ '@type': 'ProxionKeyBackup', v: 2, hdr: b64u(enc.encode(hdr)), ct: b64u(bytes(16 * 1024 + 16)) });
}

// In-memory pod with ETags and conditional requests, recording every call.
function pod({ link = null } = {}) {
    const files = new Map(), calls = [];
    let n = 0;
    const reply = (status, body = '', headers = {}) => ({ status, ok: status >= 200 && status < 300,
        headers: new Headers(headers), text: async () => body });
    const state = { files, calls, hook: null,
        put(url, body) { files.set(url, { body, etag: `"e${++n}"` }); return files.get(url); },
        fetch: vi.fn(async (url, options = {}) => {
            const method = options.method || 'GET', headers = options.headers || {};
            calls.push({ url, method, headers, body: options.body, redirect: options.redirect });
            if (state.hook) { const r = await state.hook(url, options); if (r) return r; }
            const entry = files.get(url);
            if (method === 'HEAD') return entry || url.endsWith('/') ? reply(200, '', { ...(entry ? { etag: entry.etag } : {}), ...(link ? { link: link(url) } : {}) }) : reply(404);
            if (method === 'GET') return entry ? reply(200, entry.body, { etag: entry.etag }) : reply(404);
            if (method === 'DELETE') { if (!entry) return reply(404); files.delete(url); return reply(205); }
            if (method === 'PUT') {
                if (headers['If-None-Match'] === '*' && entry) return reply(412);
                if (headers['If-Match'] && headers['If-Match'] !== entry?.etag) return reply(412);
                const made = state.put(url, options.body);
                return reply(entry ? 205 : 201, '', { etag: made.etag });
            }
            return reply(405);
        }) };
    return state;
}

function setup(opts = {}) {
    const data = pod(opts);
    const session = { id: 's1', webId: WEBID, root: ROOT, ready: true };
    const timers = [];
    const backup = createKeyBackupPod({ fetch: data.fetch, getSession: () => session,
        setTimer: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length - 1; },
        clearTimer: (id) => { timers[id].live = false; } });
    const fire = async () => { const live = timers.filter(t => t.live); live.forEach(t => { t.live = false; }); for (const t of live) await t.fn(); };
    return { data, session, backup, timers, fire };
}

describe('save', () => {
    it('creates the container and its owner-only ACL before the first PUT of the file, with If-None-Match: *', async () => {
        const { data, backup } = setup();
        const env = envelope();
        const result = await backup.save(env);
        expect(result).toEqual({ ok: true, etag: data.files.get(FILE).etag });
        const order = data.calls.map(c => `${c.method} ${c.url}`);
        expect(order).toEqual([`PUT ${DIR}`, `HEAD ${DIR}`, `PUT ${DIR}.acl`, `PUT ${FILE}`]);
        const put = data.calls.at(-1);
        expect(put.headers).toEqual({ 'Content-Type': 'application/json', 'If-None-Match': '*' });
        expect(put.body).toBe(env);
        expect(put.redirect).toBe('error');
        expect(data.files.get(FILE).body).toBe(env);
    });

    it('writes the access control once per session', async () => {
        const { data, backup, session } = setup();
        const first = await backup.save(envelope());
        await backup.save(envelope(), { etag: first.etag });
        expect(data.calls.filter(c => c.url === DIR + '.acl')).toHaveLength(1);
        session.id = 's2';
        await backup.save(envelope(), { etag: data.files.get(FILE).etag });
        expect(data.calls.filter(c => c.url === DIR + '.acl')).toHaveLength(2);
    });

    it('replaces with If-Match and returns the new etag', async () => {
        const { data, backup } = setup();
        const { etag } = await backup.save(envelope());
        const next = envelope();
        const result = await backup.save(next, { etag });
        expect(result.ok).toBe(true);
        expect(result.etag).not.toBe(etag);
        expect(data.calls.at(-1).headers).toEqual({ 'Content-Type': 'application/json', 'If-Match': etag });
        expect(data.files.get(FILE).body).toBe(next);
    });

    it('reports 412 as a conflict and leaves the other copy in place', async () => {
        const { data, backup } = setup();
        await backup.save(envelope());
        const theirs = data.files.get(FILE).body;
        expect(await backup.save(envelope(), { etag: '"stale"' })).toEqual({ ok: false, reason: 'conflict', status: 412 });
        expect(await backup.save(envelope())).toEqual({ ok: false, reason: 'conflict', status: 412 });
        expect(data.files.get(FILE).body).toBe(theirs);
    });

    it('reads the etag with HEAD when the PUT response has none', async () => {
        const { data, backup } = setup();
        data.hook = (url, o) => {
            if (url === FILE && o.method === 'PUT') { data.put(url, o.body); return { status: 201, ok: true, headers: new Headers() }; }
        };
        const result = await backup.save(envelope());
        expect(result).toEqual({ ok: true, etag: data.files.get(FILE).etag });
        expect(data.calls.at(-1)).toMatchObject({ method: 'HEAD', url: FILE });
    });

    it('refuses a malformed envelope without touching the pod', async () => {
        const { data, backup } = setup();
        expect(await backup.save('{"@type":"ProxionKeyBackup"}')).toEqual({ ok: false, reason: 'invalid' });
        expect(await backup.save(null)).toEqual({ ok: false, reason: 'invalid' });
        expect(data.calls).toHaveLength(0);
    });

    it('does not write the file when the ACL cannot be written', async () => {
        const { data, backup } = setup();
        data.hook = (url) => url.endsWith('.acl') ? { status: 403, ok: false, headers: new Headers() } : null;
        expect(await backup.save(envelope())).toEqual({ ok: false, reason: 'acl' });
        expect(data.calls.some(c => c.url === FILE)).toBe(false);
    });

    it('does not write the file when the container cannot be made', async () => {
        const { data, backup } = setup();
        data.hook = (url) => url === DIR ? { status: 403, ok: false, headers: new Headers() } : null;
        expect(await backup.save(envelope())).toEqual({ ok: false, reason: 'acl' });
        expect(data.calls.some(c => c.url === FILE)).toBe(false);
    });

    it('refuses an advertised ACL on another origin', async () => {
        const { data, backup } = setup({ link: () => '<https://evil.example/x.acl>; rel="acl"' });
        expect(await backup.save(envelope())).toEqual({ ok: false, reason: 'acl' });
        expect(data.calls.some(c => c.url.startsWith('https://evil.example'))).toBe(false);
        expect(data.calls.some(c => c.url === FILE)).toBe(false);
    });

    it('stops when the account changes mid-write', async () => {
        const { data, backup, session } = setup();
        data.hook = (url, o) => { if (o.method === 'HEAD') session.id = 'other'; };
        expect(await backup.save(envelope())).toEqual({ ok: false, reason: 'account_changed' });
        expect(data.calls.some(c => c.url === FILE)).toBe(false);
    });

    it('refuses while signed out', async () => {
        const { data, backup, session } = setup();
        session.ready = false;
        expect(await backup.save(envelope())).toEqual({ ok: false, reason: 'account_changed' });
        expect(data.calls).toHaveLength(0);
    });
});

describe('access control body', () => {
    it('WAC: owner only, inherited by the file through acl:default, no public or authenticated agents', async () => {
        const { data, backup } = setup();
        await backup.save(envelope());
        const acl = data.calls.find(c => c.url === DIR + '.acl');
        expect(acl.headers['Content-Type']).toBe('text/turtle');
        const body = acl.body;
        expect(body).toBe(ownerOnlyWacAcl(WEBID, DIR));
        expect(body).toContain(`acl:agent <${WEBID}>`);
        expect(body).toContain(`acl:accessTo <${DIR}>`);
        expect(body).toContain(`acl:default <${DIR}>`);
        expect(body.match(/a acl:Authorization/g)).toHaveLength(1);
        expect(body.match(/acl:agent </g)).toHaveLength(1);
        for (const banned of ['agentClass', 'foaf:Agent', 'AuthenticatedAgent', 'agentGroup', 'acl:origin', 'acl:Append']) expect(body).not.toContain(banned);
    });

    it('ACP: allows the owner and denies every other agent on the container and its members', async () => {
        const { data, backup } = setup({ link: (url) => `<${url}.acr>; rel="acl"` });
        await backup.save(envelope());
        const acr = data.calls.find(c => c.url === DIR + '.acr');
        expect(acr).toBeTruthy();
        const body = acr.body;
        expect(body).toBe(ownerOnlyAcpAcr(WEBID, DIR));
        expect(body).toContain(`acp:resource <${DIR}>`);
        expect(body).toContain('acp:accessControl <#owner-ac>, <#others-ac>;');
        expect(body).toContain('acp:memberAccessControl <#owner-ac>, <#others-ac>.');
        expect(body).toContain(`<#owner-matcher> a acp:Matcher; acp:agent <${WEBID}>.`);
        expect(body).toContain('acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf <#owner-matcher>.');
        // The only grant is to the owner; the public matcher appears only in the deny policy.
        expect(body.match(/acp:allow /g)).toHaveLength(1);
        expect(body).toContain('acp:deny acl:Read, acl:Write, acl:Append, acl:Control;\n   acp:allOf <#anyone>; acp:noneOf <#owner-matcher>.');
        expect(body.match(/acp:PublicAgent/g)).toHaveLength(1);
        for (const banned of ['AuthenticatedAgent', 'acp:client', 'acp:issuer', 'members-', 'public-']) expect(body).not.toContain(banned);
    });

    it('rejects a WebID that would break out of the turtle IRI', () => {
        const evil = 'https://a.example/x> ; acl:agentClass <http://xmlns.com/foaf/0.1/Agent';
        expect(() => ownerOnlyWacAcl(evil, DIR)).toThrow();
        expect(() => ownerOnlyAcpAcr(evil, DIR)).toThrow();
    });
});

describe('load', () => {
    it('returns null when there is no pod copy', async () => {
        const { backup } = setup();
        expect(await backup.load()).toBeNull();
    });

    it('returns the envelope and its etag', async () => {
        const { data, backup } = setup();
        const env = envelope();
        data.put(FILE, env);
        expect(await backup.load()).toEqual({ envelope: env, etag: data.files.get(FILE).etag });
        expect(data.calls.at(-1).headers).toEqual({ Accept: 'application/json' });
    });

    it('reports a malformed pod file instead of throwing', async () => {
        const { data, backup } = setup();
        for (const bad of ['not json', '{}', JSON.stringify({ '@type': 'ProxionKeyBackup', v: 2, hdr: 'AA', ct: 'AA' }), envelope().replace('"v":2', '"v":3')]) {
            data.put(FILE, bad);
            expect(await backup.load()).toEqual({ error: 'malformed' });
        }
    });

    it('refuses an oversized body before reading it', async () => {
        const { data, backup } = setup();
        const text = vi.fn();
        data.hook = () => ({ status: 200, ok: true, headers: new Headers({ 'content-length': String(3 * 1024 * 1024) }), text });
        expect(await backup.load()).toEqual({ error: 'malformed' });
        expect(text).not.toHaveBeenCalled();
    });

    it('reports other failures', async () => {
        const { data, backup } = setup();
        data.hook = () => ({ status: 403, ok: false, headers: new Headers() });
        expect(await backup.load()).toEqual({ error: 'unavailable', status: 403 });
        data.hook = () => { throw new TypeError('network'); };
        expect(await backup.load()).toEqual({ error: 'unavailable' });
    });
});

describe('remove', () => {
    it('deletes the pod copy and says whether it existed', async () => {
        const { data, backup } = setup();
        await backup.save(envelope());
        expect(await backup.remove()).toEqual({ ok: true, existed: true });
        expect(data.files.has(FILE)).toBe(false);
        expect(data.calls.at(-1)).toMatchObject({ method: 'DELETE', url: FILE });
        expect(await backup.remove()).toEqual({ ok: true, existed: false });
    });

    it('reports a refused delete', async () => {
        const { data, backup } = setup();
        data.hook = () => ({ status: 403, ok: false, headers: new Headers() });
        expect(await backup.remove()).toEqual({ ok: false, reason: 'unavailable', status: 403 });
    });
});

describe('scheduleRefresh', () => {
    it('coalesces calls within the delay into one save with the latest producer', async () => {
        const { data, backup, timers, fire } = setup();
        await backup.save(envelope());
        const [a, b, c] = [envelope(), envelope(), envelope()];
        const pa = vi.fn(async () => a), pb = vi.fn(async () => b), pc = vi.fn(async () => c);
        const results = [backup.scheduleRefresh(pa), backup.scheduleRefresh(pb), backup.scheduleRefresh(pc)];
        expect(timers.filter(t => t.live)).toHaveLength(1);
        expect(timers.every(t => t.ms === 2000)).toBe(true);
        const before = data.calls.length;
        await fire();
        const outcomes = await Promise.all(results);
        expect(outcomes.every(r => r.ok)).toBe(true);
        expect(new Set(outcomes).size).toBe(1);
        expect(pa).not.toHaveBeenCalled();
        expect(pb).not.toHaveBeenCalled();
        expect(pc).toHaveBeenCalledTimes(1);
        const puts = data.calls.slice(before).filter(x => x.method === 'PUT' && x.url === FILE);
        expect(puts).toHaveLength(1);
        expect(puts[0].headers['If-Match']).toBeTruthy();
        expect(data.files.get(FILE).body).toBe(c);
    });

    it('re-reads once on 412 and retries with the new etag', async () => {
        const { data, backup, fire } = setup();
        const { etag: mineBefore } = await backup.save(envelope());
        const { etag: theirs } = data.put(FILE, envelope());   // another device wrote in between
        const mine = envelope();
        const producer = vi.fn(async () => mine);
        const result = backup.scheduleRefresh(producer);
        await fire();
        expect((await result).ok).toBe(true);
        expect(producer).toHaveBeenCalledTimes(2);
        const puts = data.calls.filter(x => x.method === 'PUT' && x.url === FILE);
        expect(puts.at(-2).headers['If-Match']).toBe(mineBefore);
        expect(puts.at(-1).headers['If-Match']).toBe(theirs);
        expect(theirs).not.toBe(mineBefore);
        expect(data.files.get(FILE).body).toBe(mine);
    });

    it('gives up with a conflict after one retry', async () => {
        const { data, backup, fire } = setup();
        await backup.save(envelope());
        data.hook = (url, o) => {
            if (url === FILE && o.method === 'PUT') { data.put(FILE, envelope()); return { status: 412, ok: false, headers: new Headers() }; }
        };
        const result = backup.scheduleRefresh(async () => envelope());
        await fire();
        expect(await result).toEqual({ ok: false, reason: 'conflict', status: 412 });
        expect(data.calls.filter(x => x.method === 'PUT' && x.url === FILE)).toHaveLength(3);
    });

    it('reads the etag first when it has none, and never creates a pod copy', async () => {
        const { data, backup, fire } = setup();
        const producer = vi.fn(async () => envelope());
        const result = backup.scheduleRefresh(producer);
        await fire();
        expect(await result).toEqual({ ok: false, reason: 'missing' });
        expect(producer).not.toHaveBeenCalled();
        expect(data.files.has(FILE)).toBe(false);

        data.put(FILE, envelope());
        const again = backup.scheduleRefresh(producer);
        await fire();
        expect((await again).ok).toBe(true);
        expect(data.calls.filter(x => x.method === 'PUT' && x.url === FILE).at(-1).headers['If-Match']).toBe('"e1"');
    });

    it('stops when the copy was deleted elsewhere', async () => {
        const { data, backup, fire } = setup();
        await backup.save(envelope());
        data.files.delete(FILE);
        const result = backup.scheduleRefresh(async () => envelope());
        await fire();
        expect(await result).toEqual({ ok: false, reason: 'missing' });
        expect(data.files.has(FILE)).toBe(false);
    });

    it('cancelRefresh drops the pending run', async () => {
        const { backup, fire } = setup();
        const producer = vi.fn(async () => envelope());
        const result = backup.scheduleRefresh(producer);
        backup.cancelRefresh();
        await fire();
        expect(await result).toEqual({ ok: false, reason: 'cancelled' });
        expect(producer).not.toHaveBeenCalled();
    });
});
