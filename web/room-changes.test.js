import { describe, it, expect } from 'vitest';
import { roomPollRevision } from './room-polls.js';
import { formatPoll, POLL_EMOJI } from './polls.js';
import { signLongChatChange } from './dmsig.js';
import { applyMessageChanges, parseMessageChanges, changeOps, CHANGE_PAYLOAD } from './room-changes.js';
import { createPodRoomIo } from './podroomio.js';
import { NS, parseLongChatJsonLd, messageIriAt } from './longchat.js';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58encode(bytes) {
    let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
    const digits = [0];
    for (let i = zeros; i < bytes.length; i++) {
        let carry = bytes[i];
        for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
        while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    let s = ''; for (let k = 0; k < zeros; k++) s += '1';
    for (let q = digits.length - 1; q >= 0; q--) s += B58[digits[q]];
    return s;
}
function didFromPub(pub) {
    const mc = new Uint8Array(2 + pub.length); mc[0] = 0xed; mc[1] = 0x01; mc.set(pub, 2);
    return 'did:key:z' + b58encode(mc);
}
async function makeIdentity() {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    return { priv: kp.privateKey, did: didFromPub(rawPub) };
}
const root = 'https://pod.example/alice/';
const owner = root + 'profile/card#me';
const author = 'https://pod.example/bob/profile/card#me';
const stranger = 'https://pod.example/eve/profile/card#me';
const container = root + 'proxion/rooms/test-room/';
const timestamp = '2026-11-07T12:00:00.000Z';
const target = messageIriAt(container, 'm1', timestamp);
const original = () => ({ iri: target, message_id: 'm1', from_webid: author, content: 'Original', timestamp });
const node = c => ({ '@id': c.id, [CHANGE_PAYLOAD]: [{ '@value': JSON.stringify(c) }] });
async function fixture() {
    const keys = new Map(await Promise.all([owner, author, stranger].map(async actor => [actor, await makeIdentity()])));
    const trust = { ownerWebId: owner, peerPodRoot: actor => actor,
        fetchPeerSigner: async actor => ({ signer: keys.get(actor)?.did }) };
    async function signed(overrides = {}) {
        const c = { id: target.split('#')[0] + '#change-a', target, actor: author,
            kind: 'edit', content: 'Edited', created: timestamp, previous: '', ...overrides };
        c.proof = await signLongChatChange(c, keys.get(c.actor).priv, keys.get(c.actor).did);
        return c;
    }
    async function apply(changes, message = original()) { return (await applyMessageChanges([message], changes.map(node), trust))[0]; }
    return { keys, trust, signed, apply };
}

describe('signed append-only room changes', () => {
    it('edits without replacing the original Long Chat graph', async () => {
        const f = await fixture(), c = await f.signed();
        expect(await f.apply([c])).toMatchObject({ content: 'Edited', revision_id: c.id, edited_at: timestamp });
        expect(parseLongChatJsonLd([node(c)])).toEqual([]);
        expect(changeOps(c).deletes).toBeUndefined();
    });
    it('authenticates every field and the published key', async () => {
        const f = await fixture(), c = await f.signed();
        for (const field of ['content', 'target', 'actor', 'created', 'previous', 'kind', 'id']) {
            const altered = { ...c, [field]: field === 'actor' ? owner : field === 'kind' ? 'delete' : c[field] + 'x' };
            expect((await f.apply([altered])).content).toBe('Original');
        }
        expect((await f.apply([{ ...c, proof: '' }])).content).toBe('Original');
        f.trust.fetchPeerSigner = async () => ({ signer: f.keys.get(stranger).did });
        expect((await f.apply([c])).content).toBe('Original');
    });
    it('permits author changes and owner withdrawal while refusing other writers', async () => {
        const f = await fixture();
        for (const actor of [owner, stranger]) expect((await f.apply([await f.signed({ actor })])).content).toBe('Original');
        expect((await f.apply([await f.signed({ actor: stranger, kind: 'delete', content: '' })])).deleted).not.toBe(true);
        for (const actor of [owner, author]) expect((await f.apply([await f.signed({ actor, kind: 'delete', content: '' })])).deleted).toBe(true);
    });
    it('keeps withdrawals permanent and resolves concurrent edits consistently', async () => {
        const f = await fixture(), a = await f.signed(), b = await f.signed({ id: a.id + 'b', content: 'Second' });
        expect((await f.apply([a,b])).content).toBe('Second');
        expect((await f.apply([b,a])).content).toBe('Second');
        const deleted = await f.signed({ kind: 'delete', content: '' });
        expect(await f.apply([deleted,b])).toMatchObject({ deleted: true, content: '' });
        expect(await f.apply([b,deleted])).toMatchObject({ deleted: true, content: '' });
    });
    it('ignores malformed and oversized payloads without masking valid records', async () => {
        const f = await fixture(), c = await f.signed();
        const n = node(c); n[CHANGE_PAYLOAD].unshift({ '@value': 'null' }, { '@value': 'x'.repeat(65537) });
        expect(parseMessageChanges([n])).toEqual([c]);
    });
});

async function ioFixture({ roomCrypto = null } = {}) {
    const f = await fixture();
    let actor = author, live = true, status = 200, writes = 0, failConfirmation = false, stopAtHead = false;
    const graph = [{ '@id': target, [NS.sioc + 'content']: [{ '@value': 'Original' }],
        [NS.foaf + 'maker']: [{ '@id': author }], [NS.dct + 'created']: [{ '@value': timestamp }] }];
    const fetch = async (_url, opts = {}) => {
        if (opts.method === 'HEAD' && stopAtHead) live = false;
        if (!opts.method && failConfirmation && writes) return { ok: false, status: 503 };
        if (opts.method === 'PATCH') {
            writes++;
            if (status >= 400) return { ok: false, status };
            const literal = opts.body.match(/<[^>]*changePayload>\s+("(?:[^"\\]|\\.)*")/);
            if (!literal) throw Error('Missing change payload: ' + opts.body);
            graph.push(node(JSON.parse(JSON.parse(literal[1]))));
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(graph), headers: { get: () => null } };
    };
    const io = createPodRoomIo({ fetch, isLoggedIn: () => true, storageRoot: () => root,
        webId: () => actor, getSigner: () => ({ privKey: f.keys.get(actor).priv, signerDid: f.keys.get(actor).did }),
        fetchPeerSigner: async podRoot => ({ signer: f.keys.get(podRoot + 'profile/card#me')?.did }), roomCrypto });
    return { io, graph, writes: () => writes, setStatus: v => status = v,
        switchActor: v => actor = v, stop: () => live = false,
        breakConfirmation: v => failConfirmation = v, stopDuringHead: () => stopAtHead = true,
        change: change => io.podChangeMessageAt(container, 'm1', timestamp, change, owner, () => live) };
}

describe('edits in an encrypted room', () => {
    // A stand-in for room-e2e-keys.js: reversible, and bound to room, message and sender.
    const sealed = [];
    const roomCrypto = {
        seal: async (room, roomOwner, messageId, text) => { sealed.push([room, roomOwner, messageId]); return 'SEALED:' + JSON.stringify([messageId, text]); },
        open: async (room, roomOwner, { content, message_id: messageId, from_webid: sender }) => {
            if (!content.startsWith('SEALED:')) return { text: content };
            const [boundId, text] = JSON.parse(content.slice(7));
            return boundId === messageId && sender === author ? { text } : { text: null, locked: true };
        },
    };
    it('stores the edit sealed and reads it back as text', async () => {
        const h = await ioFixture({ roomCrypto });
        expect(await h.change({ kind: 'edit', content: 'Secret edit' })).toMatchObject({ ok: true, message: { content: 'Secret edit' } });
        expect(JSON.stringify(h.graph)).not.toContain('Secret edit"');
        expect(JSON.stringify(h.graph)).toContain('SEALED:');
        expect(sealed.at(-1)).toEqual([container, owner, 'm1']);
        expect((await h.io.podReadChatDayAt(container, timestamp, 'test-room', owner))[0].content).toBe('Secret edit');
        // A retry of the same edit is recognized from the opened text.
        expect(await h.change({ kind: 'edit', content: 'Secret edit' })).toMatchObject({ ok: true });
        expect(h.writes()).toBe(1);
    });
    it('refuses to write an edit it cannot seal', async () => {
        const h = await ioFixture({ roomCrypto: { ...roomCrypto, seal: async () => { throw Error('room_key_unavailable'); } } });
        expect(await h.change({ kind: 'edit', content: 'Would leak' })).toMatchObject({ ok: false, reason: 'room_key_unavailable' });
        expect(h.writes()).toBe(0);
    });
});

describe('confirmed room changes', () => {
    it('persists an edit, confirms reads, and retries without duplicate writes', async () => {
        const h = await ioFixture();
        expect(await h.change({ kind: 'edit', content: 'New text' })).toMatchObject({ ok: true, message: { content: 'New text' } });
        expect(h.graph[0][NS.sioc + 'content'][0]['@value']).toBe('Original');
        expect(await h.change({ kind: 'edit', content: 'New text' })).toMatchObject({ ok: true });
        expect(h.writes()).toBe(1);
        expect(await h.change({ kind: 'edit', content: 'Stale draft' })).toMatchObject({ ok: false, reason: 'conflict' });
        const messages = await h.io.podReadChatDayAt(container, timestamp, 'test-room', owner);
        expect(messages[0].content).toBe('New text');
        expect(await h.change({ kind: 'delete', expectedRevision: messages[0].revision_id })).toMatchObject({ ok: true, message: { deleted: true } });
        expect(await h.change({ kind: 'edit', content: 'Restore' })).toMatchObject({ ok: false, reason: 'deleted' });
    });
    it('retains the message after rejected writes and allows retry', async () => {
        const h = await ioFixture(); h.setStatus(403);
        expect(await h.change({ kind: 'delete' })).toMatchObject({ ok: false, status: 403 });
        expect((await h.io.podReadChatDayAt(container, timestamp))[0].deleted).not.toBe(true);
        h.setStatus(200);
        expect(await h.change({ kind: 'delete' })).toMatchObject({ ok: true });
    });
    it('can recover a saved edit after losing its confirmation read', async () => {
        const h = await ioFixture(); h.breakConfirmation(true);
        expect(await h.change({ kind: 'edit', content: 'Saved but unread' })).toMatchObject({ ok: false, reason: 'confirmation_failed' });
        h.breakConfirmation(false);
        expect(await h.change({ kind: 'edit', content: 'Saved but unread' })).toMatchObject({ ok: true });
        expect(h.writes()).toBe(1);
    });
    it('does not PATCH with a stale session after capability discovery', async () => {
        const h = await ioFixture(); h.stopDuringHead();
        expect(await h.change({ kind: 'edit', content: 'Stale' })).toMatchObject({ ok: false, reason: 'account_changed' });
        expect(h.writes()).toBe(0);
    });
    it('blocks foreign authors and stale sessions, and permits owner moderation', async () => {
        const h = await ioFixture(); h.switchActor(stranger);
        expect(await h.change({ kind: 'delete' })).toMatchObject({ ok: false, reason: 'forbidden' });
        expect(h.writes()).toBe(0);
        h.switchActor(owner);
        expect(await h.change({ kind: 'delete' })).toMatchObject({ ok: true });
        h.stop();
        expect(await h.change({ kind: 'delete' })).toMatchObject({ ok: false });
    });
});

describe('authenticated room reactions', () => {
    it('allows each participant to add, remove, and re-add independently of the author', async () => {
        const f = await fixture();
        const a = await f.signed({ kind: 'react', actor: stranger, content: '👍' });
        const b = await f.signed({ kind: 'react', actor: owner, content: '👍', id: a.id + 'b' });
        const remove = await f.signed({ kind: 'unreact', actor: stranger, content: '👍', id: a.id + 'c', previous: a.id });
        const again = await f.signed({ kind: 'react', actor: stranger, content: '👍', id: a.id + 'd', previous: remove.id });
        expect((await f.apply([a,b])).reactions['👍'].sort()).toEqual([owner,stranger].sort());
        expect((await f.apply([remove,b,a])).reactions['👍']).toEqual([owner]);
        expect((await f.apply([again,remove,b,a])).reactions['👍'].sort()).toEqual([owner,stranger].sort());
        expect((await f.apply([a])).content).toBe('Original');
    });
    it('ignores forged actors, unsigned changes, malformed keys and tampered removals', async () => {
        const f = await fixture(), a = await f.signed({ kind: 'react', content: '👍' });
        expect((await f.apply([{ ...a, actor: stranger }])).reactions).toEqual({});
        expect((await f.apply([{ ...a, proof: '' }])).reactions).toEqual({});
        expect((await f.apply([a, { ...a, kind: 'unreact' }])).reactions).toEqual({ '👍': [author] });
        for (const content of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'a b', '', 'x'.repeat(65)]) {
            const bad = await f.signed({ kind: 'react', content });
            expect(parseMessageChanges([node(bad)])).toEqual([]);
        }
    });
    it('withdrawals clear reactions regardless of operation ordering or timestamps', async () => {
        const f = await fixture();
        const react = await f.signed({ kind: 'react', actor: stranger, content: '👍' });
        const deleted = await f.signed({ kind: 'delete', content: '', id: react.id + 'd' });
        expect((await f.apply([react,deleted])).reactions).toEqual({});
        expect((await f.apply([deleted,react])).reactions).toEqual({});
    });
    it('does not turn a reaction into a text edit or alter the edit revision', async () => {
        const f = await fixture(), edit = await f.signed();
        const react = await f.signed({ kind: 'react', content: '👍', id: edit.id + 'b' });
        expect(await f.apply([react])).toMatchObject({ content: 'Original', reactions: { '👍': [author] } });
        expect((await f.apply([react])).edited_at).toBeUndefined();
        expect(await f.apply([edit,react])).toMatchObject({ content: 'Edited', revision_id: edit.id });
    });
});

describe('confirmed reaction writes', () => {
    it('supports non-author add/remove/re-add with idempotent retry and fresh history', async () => {
        const h = await ioFixture(); h.switchActor(stranger);
        expect(await h.change({ kind: 'react', content: '👍' })).toMatchObject({ ok: true, message: { reactions: { '👍': [stranger] } } });
        expect(await h.change({ kind: 'react', content: '👍' })).toMatchObject({ ok: true });
        expect(h.writes()).toBe(1);
        expect(await h.change({ kind: 'unreact', content: '👍' })).toMatchObject({ ok: true, message: { reactions: {} } });
        expect(await h.change({ kind: 'react', content: '👍' })).toMatchObject({ ok: true });
        expect((await h.io.podReadChatDayAt(container, timestamp))[0]).toMatchObject({ content: 'Original', reactions: { '👍': [stranger] } });
        expect(h.writes()).toBe(3);
    });
    it('serializes rapid emoji changes without dropping the other confirmed reaction', async () => {
        const h = await ioFixture();
        const results = await Promise.all([h.change({ kind: 'react', content: '👍' }), h.change({ kind: 'react', content: '🎉' })]);
        expect(results.every(r => r.ok)).toBe(true);
        expect(results[1].message.reactions).toEqual({ '👍': [author], '🎉': [author] });
    });
    it('keeps failed changes invisible and recovers from a lost confirmation response', async () => {
        const h = await ioFixture(); h.setStatus(403);
        expect(await h.change({ kind: 'react', content: '👍' })).toMatchObject({ ok: false });
        expect((await h.io.podReadChatDayAt(container, timestamp))[0].reactions).toEqual({});
        const lost = await ioFixture(); lost.breakConfirmation(true);
        expect(await lost.change({ kind: 'react', content: '👍' })).toMatchObject({ ok: false, reason: 'confirmation_failed' });
        lost.breakConfirmation(false);
        expect(await lost.change({ kind: 'react', content: '👍' })).toMatchObject({ ok: true });
        expect(lost.writes()).toBe(1);
    });
    it('does not run queued changes after a session switch or react to a withdrawn message', async () => {
        const h = await ioFixture(); h.stopDuringHead();
        const results = await Promise.all([h.change({ kind: 'react', content: '👍' }), h.change({ kind: 'react', content: '🎉' })]);
        expect(results.every(r => !r.ok)).toBe(true);
        expect(h.writes()).toBe(0);
        const other = await ioFixture();
        expect(await other.change({ kind: 'delete' })).toMatchObject({ ok: true });
        expect(await other.change({ kind: 'react', content: '👍' })).toMatchObject({ ok: false, reason: 'deleted' });
    });
});


const pollText = formatPoll('Lunch?', ['Soup', 'Salad']);
const pollMessage = () => ({ ...original(), content: pollText });
describe('signed atomic room votes', () => {
    it('projects one latest choice per actor regardless of record order', async () => {
        const f = await fixture(), revision = await roomPollRevision(pollMessage());
        const a = await f.signed({ kind: 'vote', content: POLL_EMOJI[0], poll_revision: revision });
        const b = await f.signed({ ...a, content: POLL_EMOJI[1], id: a.id + 'b', previous: a.id });
        const other = await f.signed({ kind: 'vote', actor: stranger, content: POLL_EMOJI[0], poll_revision: revision, id: a.id + 'c' });
        for (const votes of [[a,b,other], [other,b,a], [b,a,other]]) {
            const result = await f.apply(votes, pollMessage());
            expect(result.reactions).toEqual({ [POLL_EMOJI[0]]: [stranger], [POLL_EMOJI[1]]: [author] });
            expect(result.content).toBe(pollText);
            expect(result.edited_at).toBeUndefined();
        }
    });
    it('clears and recasts only the signing actor’s vote', async () => {
        const f = await fixture(), revision = await roomPollRevision(pollMessage());
        const vote = await f.signed({ kind: 'vote', content: POLL_EMOJI[0], poll_revision: revision });
        const ownerClear = await f.signed({ kind: 'vote', actor: owner, content: '', poll_revision: revision, id: vote.id + 'b' });
        expect((await f.apply([vote,ownerClear], pollMessage())).reactions).toEqual({ [POLL_EMOJI[0]]: [author] });
        const clear = await f.signed({ ...vote, content: '', id: vote.id + 'c' });
        expect((await f.apply([vote,clear], pollMessage())).reactions).toEqual({});
        const again = await f.signed({ ...vote, content: POLL_EMOJI[1], id: vote.id + 'd' });
        expect((await f.apply([clear,again,vote], pollMessage())).reactions).toEqual({ [POLL_EMOJI[1]]: [author] });
    });
    it('rejects actor/revision tampering and cannot replay ordinary reaction proofs as votes', async () => {
        const f = await fixture(), revision = await roomPollRevision(pollMessage());
        const vote = await f.signed({ kind: 'vote', content: POLL_EMOJI[0], poll_revision: revision });
        for (const bad of [{ ...vote, actor: owner }, { ...vote, poll_revision: '0'.repeat(64) }, { ...vote, content: POLL_EMOJI[1] }]) {
            expect((await f.apply([bad], pollMessage())).reactions).toEqual({});
        }
        const reaction = await f.signed({ kind: 'react', content: POLL_EMOJI[0] });
        expect((await f.apply([{ ...reaction, kind: 'vote', poll_revision: revision }], pollMessage())).reactions).toEqual({});
        expect((await f.apply([reaction], pollMessage())).reactions).toEqual({});
        expect((await f.apply([vote], original())).reactions).toEqual({});
    });
    it('does not let a delayed vote for an older poll displace a current choice', async () => {
        const f = await fixture(), revision = await roomPollRevision(pollMessage());
        const current = await f.signed({ kind: 'vote', content: POLL_EMOJI[0], poll_revision: revision });
        const stale = await f.signed({ kind: 'vote', content: POLL_EMOJI[1], poll_revision: '0'.repeat(64),
            id: current.id + 'z', created: '2030-01-01T00:00:00.000Z' });
        expect((await f.apply([stale,current], pollMessage())).reactions).toEqual({ [POLL_EMOJI[0]]: [author] });
    });
    it('invalidates previous votes after a poll edit while preserving normal emoji', async () => {
        const f = await fixture(), revision = await roomPollRevision(pollMessage());
        const vote = await f.signed({ kind: 'vote', content: POLL_EMOJI[0], poll_revision: revision });
        const edit = await f.signed({ kind: 'edit', content: formatPoll('Dinner?', ['Rice','Pasta']), id: vote.id + 'b' });
        const reaction = await f.signed({ kind: 'react', actor: stranger, content: '👍', id: vote.id + 'c' });
        const result = await f.apply([edit,vote,reaction], pollMessage());
        expect(result.reactions).toEqual({ '👍': [stranger] });
        expect(result.poll_votes_reset).toBe(true);
        expect(result.poll_revision).not.toBe(revision);
        const next = await f.signed({ kind: 'vote', content: POLL_EMOJI[1], poll_revision: result.poll_revision, id: vote.id + 'd' });
        expect((await f.apply([next,vote,edit], pollMessage())).reactions).toEqual({ [POLL_EMOJI[1]]: [author] });
    });
});

async function pollIo() {
    const h = await ioFixture();
    h.graph[0][NS.sioc + 'content'][0]['@value'] = pollText;
    const revision = await roomPollRevision(pollMessage());
    return { ...h, revision, vote: (content, expectedPollRevision = revision) => h.change({ kind: 'vote', content, expectedPollRevision }) };
}
describe('confirmed atomic vote writes', () => {
    it('moves and clears a vote with exactly one append per transition and idempotent retries', async () => {
        const h = await pollIo();
        expect(await h.vote(POLL_EMOJI[0])).toMatchObject({ ok: true });
        expect(await h.vote(POLL_EMOJI[0])).toMatchObject({ ok: true }); expect(h.writes()).toBe(1);
        expect(await h.vote(POLL_EMOJI[1])).toMatchObject({ ok: true, message: { reactions: { [POLL_EMOJI[1]]: [author] } } });
        expect(h.writes()).toBe(2);
        expect(await h.vote('')).toMatchObject({ ok: true, message: { reactions: {} } }); expect(h.writes()).toBe(3);
        expect(await h.vote('')).toMatchObject({ ok: true }); expect(h.writes()).toBe(3);
        expect(h.graph[0][NS.sioc + 'content'][0]['@value']).toBe(pollText);
    });
    it('keeps the confirmed vote after a rejected transition and allows retry', async () => {
        const h = await pollIo(); await h.vote(POLL_EMOJI[0]); h.setStatus(403);
        expect(await h.vote(POLL_EMOJI[1])).toMatchObject({ ok: false });
        expect((await h.io.podReadChatDayAt(container, timestamp))[0].reactions).toEqual({ [POLL_EMOJI[0]]: [author] });
        h.setStatus(200);
        expect(await h.vote(POLL_EMOJI[1])).toMatchObject({ ok: true });
        const lost = await pollIo(); lost.breakConfirmation(true);
        expect(await lost.vote(POLL_EMOJI[0])).toMatchObject({ ok: false, reason: 'confirmation_failed' });
        lost.breakConfirmation(false);
        expect(await lost.vote(POLL_EMOJI[0])).toMatchObject({ ok: true }); expect(lost.writes()).toBe(1);
    });
    it('requires confirmation before editing a voted poll and rejects stale option selections', async () => {
        const h = await pollIo(); await h.vote(POLL_EMOJI[0]);
        const content = formatPoll('Dinner?', ['Rice','Pasta']);
        expect(await h.change({ kind: 'edit', content })).toMatchObject({ ok: false, reason: 'poll_has_votes' });
        expect(h.writes()).toBe(1);
        expect(await h.change({ kind: 'edit', content, allowPollReset: true })).toMatchObject({ ok: true, message: { reactions: {} } });
        expect(await h.vote(POLL_EMOJI[1])).toMatchObject({ ok: false, reason: 'poll_changed', message: { content } });
        expect(h.writes()).toBe(2);
        const current = (await h.io.podReadChatDayAt(container, timestamp))[0];
        expect(await h.vote(POLL_EMOJI[1], current.poll_revision)).toMatchObject({ ok: true });
        expect(await h.change({ kind: 'edit', content: pollText, expectedRevision: current.revision_id, allowPollReset: true })).toMatchObject({ ok: true, message: { reactions: {} } });
        expect((await h.io.podReadChatDayAt(container, timestamp))[0].poll_revision).not.toBe(h.revision);
    });
    it('merges different actors, blocks generic keycap writes, and refuses invalid options/deleted polls', async () => {
        const h = await pollIo(); await h.vote(POLL_EMOJI[0]); h.switchActor(stranger);
        expect(await h.vote(POLL_EMOJI[1])).toMatchObject({ ok: true });
        expect((await h.io.podReadChatDayAt(container, timestamp))[0].reactions).toEqual({ [POLL_EMOJI[0]]: [author], [POLL_EMOJI[1]]: [stranger] });
        expect(await h.change({ kind: 'react', content: POLL_EMOJI[0] })).toMatchObject({ ok: false, reason: 'invalid_change' });
        expect(await h.vote(POLL_EMOJI[4])).toMatchObject({ ok: false, reason: 'invalid_poll' });
        h.switchActor(author);
        expect(await h.change({ kind: 'delete' })).toMatchObject({ ok: true });
        expect(await h.vote(POLL_EMOJI[0])).toMatchObject({ ok: false, reason: 'deleted' });
    });
    it('does not run queued votes after session changes during patch negotiation', async () => {
        const h = await pollIo(); h.stopDuringHead();
        const results = await Promise.all([h.vote(POLL_EMOJI[0]), h.vote(POLL_EMOJI[1])]);
        expect(results.every(result => !result.ok)).toBe(true); expect(h.writes()).toBe(0);
    });
});
