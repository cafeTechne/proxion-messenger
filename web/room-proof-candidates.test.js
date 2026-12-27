// Planted proof values: day files are append-only for members, so anyone can add
// sec:proofValue, px:resignProof, px:deleteProof or px:changePayload values to
// another member's node. A genuine value must still be found, and the work spent
// on a node or a file stuffed with junk must stay bounded.
import { describe, it, expect } from 'vitest';
import * as dmsig from './dmsig.js';
import {
    parseLongChatJsonLd, verifyLongChatMessages, P, PROOF_LIMITS, createProofBudget,
    tryProofCandidates, messageIriAt,
} from './longchat.js';
import { applyMessageChanges, CHANGE_PAYLOAD } from './room-changes.js';
import { signedEntries } from './room-resign.js';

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
async function makeIdentity() {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const mc = new Uint8Array(2 + pub.length); mc[0] = 0xed; mc[1] = 0x01; mc.set(pub, 2);
    return { priv: kp.privateKey, did: 'did:key:z' + b58encode(mc) };
}
const junkSig = i => btoa(String.fromCharCode(...new Uint8Array(64).map((_, j) => (i * 7 + j) & 255)));
const junkFor = (did, n, from = 0) => Array.from({ length: n }, (_, i) => `${did}|${junkSig(from + i)}`);

const container = 'https://alice.pod/proxion/rooms/general/';
const ALICE = 'https://alice.pod/profile/card#me';
const BOB = 'https://bob.pod/profile/card#me';
const rootOf = w => `https://${new URL(w).host}/`;
const at = i => `2026-08-25T10:${String(i % 60).padStart(2, '0')}:00.000Z`;
const iriOf = i => messageIriAt(container, `m${i}`, at(i));
const core = i => ({ id: iriOf(i), created: at(i), content: `hello ${i}`, maker: ALICE, from_display_name: 'Alice' });
function msgNode(i, { proofValues = [], resign = [], dates = [], deleteProofs = [] } = {}) {
    const c = core(i);
    const lit = values => values.map(v => ({ '@value': v }));
    return {
        '@id': c.id,
        [P.content]: [{ '@value': c.content }],
        [P.created]: [{ '@value': c.created, '@type': P.dateTime }],
        [P.maker]: [{ '@id': ALICE }],
        [P.fromName]: [{ '@value': 'Alice' }],
        ...(proofValues.length ? { [P.proofValue]: lit(proofValues) } : {}),
        ...(resign.length ? { [P.resignProof]: lit(resign) } : {}),
        ...(dates.length ? { [P.dateDeleted]: dates.map(d => ({ '@value': d, '@type': P.dateTime })) } : {}),
        ...(deleteProofs.length ? { [P.deleteProof]: lit(deleteProofs) } : {}),
    };
}
function deps(published, extra = {}) {
    const byRoot = Object.fromEntries(Object.entries(published).map(([w, did]) => [rootOf(w), { signer: did }]));
    return { peerPodRoot: rootOf, fetchPeerSigner: async root => byRoot[root] || null, ...extra };
}

describe('room proof candidates', () => {
    it('a genuine sec:proofValue verifies with junk planted before and after it', async () => {
        const alice = await makeIdentity(), mallory = await makeIdentity();
        const genuine = await dmsig.signLongChat(core(1), alice.priv, alice.did);
        // Junk copied in from other literals of the file sorts before the genuine value.
        const before = junkFor(alice.did, 20);
        const copies = { '@id': container + 'x#copies', ['https://example.org/note']: before.map(v => ({ '@value': v })) };
        const node = msgNode(1, { proofValues: [...before, genuine, ...junkFor(alice.did, 20, 50), ...junkFor(mallory.did, 300)],
            resign: junkFor(alice.did, 300, 100) });
        const msgs = parseLongChatJsonLd([copies, node], 'general');
        expect(msgs[0].proofs[0]).toBe(genuine);
        await verifyLongChatMessages(msgs, deps({ [ALICE]: alice.did }));
        expect(msgs[0].sender_verified).toBe(true);
    });

    it('a re-sign in px:resignProof verifies when the old proof and junk come first', async () => {
        const old = await makeIdentity(), fresh = await makeIdentity();
        const oldProof = await dmsig.signLongChat(core(2), old.priv, old.did);
        const resigned = await dmsig.signLongChat(core(2), fresh.priv, fresh.did);
        const node = msgNode(2, { proofValues: [oldProof, ...junkFor(fresh.did, 8)], resign: [...junkFor(fresh.did, 5, 30), resigned] });
        const msgs = parseLongChatJsonLd([node], 'general');
        await verifyLongChatMessages(msgs, deps({ [ALICE]: fresh.did }));
        expect(msgs[0].sender_verified).toBe(true);
    });

    it('a genuine delete is honoured with planted dates and proofs, a planted one is not', async () => {
        const alice = await makeIdentity(), mallory = await makeIdentity();
        const iso = '2026-08-25T12:00:00.000Z';
        const genuine = await dmsig.signLongChatDelete({ iri: iriOf(3), deletedIso: iso }, alice.priv, alice.did);
        const node = msgNode(3, { dates: [iso, '2026-08-25T12:00:01.000Z', '2026-08-25T12:00:02.000Z'],
            deleteProofs: [...junkFor(mallory.did, 200), genuine, ...junkFor(alice.did, 4)] });
        const msgs = parseLongChatJsonLd([node], 'general');
        await verifyLongChatMessages(msgs, deps({ [ALICE]: alice.did }));
        expect(msgs[0]).toMatchObject({ deleted: true, deleted_at: iso, content: '' });

        const forged = await dmsig.signLongChatDelete({ iri: iriOf(4), deletedIso: iso }, mallory.priv, mallory.did);
        const other = parseLongChatJsonLd([msgNode(4, { dates: [iso], deleteProofs: [forged, ...junkFor(alice.did, 3)] })], 'general');
        await verifyLongChatMessages(other, deps({ [ALICE]: alice.did }));
        expect(other[0].deleted).toBe(false);
    });

    it('a reaction stays when junk change payloads are planted on its node and on new nodes', async () => {
        const alice = await makeIdentity(), bob = await makeIdentity();
        const message = { iri: iriOf(5), message_id: 'm5', from_webid: ALICE, content: 'hello 5', timestamp: at(5) };
        const c = { id: iriOf(5).split('#')[0] + '#change-r', target: iriOf(5), actor: BOB, kind: 'react',
            content: '👍', created: at(5), previous: '' };
        c.proof = await dmsig.signLongChatChange(c, bob.priv, bob.did);
        const junk = junkFor(bob.did, 40).map(proof => JSON.stringify({ ...c, proof }));
        const flood = Array.from({ length: 1200 }, (_, i) => ({ '@id': `${c.id}-${i}`,
            [CHANGE_PAYLOAD]: [{ '@value': JSON.stringify({ ...c, id: `${c.id}-${i}`, proof: `${bob.did}|${junkSig(i)}` }) }] }));
        // The first 20 junk values are copies of literals already in the file.
        const copies = { '@id': container + 'x#copies', ['https://example.org/note']: junk.slice(0, 20).map(v => ({ '@value': v })) };
        const json = [copies, ...flood, { '@id': c.id, [CHANGE_PAYLOAD]: [...junk.slice(0, 20), JSON.stringify(c), ...junk.slice(20)].map(v => ({ '@value': v })) }];
        const [out] = await applyMessageChanges([message], json, deps({ [ALICE]: alice.did, [BOB]: bob.did }));
        expect(out.reactions).toEqual({ '👍': [BOB] });
    });

    it('checks only proofs naming an accepted signer, and caps checks per node and per file', async () => {
        const alice = await makeIdentity(), mallory = await makeIdentity();
        // 40 messages, each stuffed with 300 junk proofs naming Alice and 300 naming Mallory.
        const nodes = Array.from({ length: 40 }, (_, i) => msgNode(10 + i,
            { proofValues: [...junkFor(alice.did, 150, i * 1000), ...junkFor(mallory.did, 300, i * 1000)], resign: junkFor(alice.did, 150, i * 1000 + 500) }));
        const msgs = parseLongChatJsonLd(nodes, 'general');
        expect(msgs[0].proofs.length).toBeLessThanOrEqual(PROOF_LIMITS.candidates * 2);
        const budget = createProofBudget();
        await verifyLongChatMessages(msgs, deps({ [ALICE]: alice.did }, { proofBudget: budget }));
        expect(msgs.every(m => !m.sender_verified)).toBe(true);
        // One check per node plus the shared extra budget, never more.
        expect(budget.used).toBe(40 + PROOF_LIMITS.extra);
        // Proofs naming another signer cost no check at all.
        const foreign = parseLongChatJsonLd([msgNode(60, { proofValues: junkFor(mallory.did, 1000) })], 'general');
        const none = createProofBudget();
        await verifyLongChatMessages(foreign, deps({ [ALICE]: alice.did }, { proofBudget: none }));
        expect(none.used).toBe(0);
    });

    it('one stuffed node cannot use up the checks other nodes need', async () => {
        const done = [];
        const jobs = [
            { candidates: Array(1000).fill('junk'), attempt: async () => false },
            ...Array.from({ length: 5 }, (_, i) => ({ candidates: ['a', 'b', 'good'], attempt: async c => { if (c === 'good') done.push(i); return c === 'good'; } })),
        ];
        const budget = createProofBudget(12);
        await tryProofCandidates(jobs, budget);
        expect(done).toEqual([0, 1, 2, 3, 4]);
        expect(budget.used).toBe(6 + 12);
        const capped = { candidates: Array(100).fill('x'), attempt: async () => false };
        const big = createProofBudget(1000);
        await tryProofCandidates([capped], big);
        expect(big.used).toBe(PROOF_LIMITS.node);
    });

    it('checks proofs naming another signer only for the signers listed before a key replace', async () => {
        const alice = await makeIdentity(), old = await makeIdentity(), mallory = await makeIdentity();
        const listed = await dmsig.signLongChat(core(7), old.priv, old.did);
        const accepted = [];
        const acceptRetired = async (entry, signer) => { accepted.push(signer); return signer === old.did && entry.proof === listed; };
        const node = () => msgNode(7, { proofValues: [...junkFor(mallory.did, 300), listed] });
        const budget = createProofBudget();
        const msgs = parseLongChatJsonLd([node()], 'general');
        await verifyLongChatMessages(msgs, deps({ [ALICE]: alice.did }, { acceptRetired, retiredSigners: new Set([old.did]), proofBudget: budget }));
        expect(msgs[0].sender_verified).toBe(true);
        expect(budget.used).toBe(1);
        expect(accepted).toEqual([old.did]);
        // Nothing listed: no check at all.
        const none = createProofBudget();
        const other = parseLongChatJsonLd([node()], 'general');
        await verifyLongChatMessages(other, deps({ [ALICE]: alice.did }, { acceptRetired, retiredSigners: new Set(), proofBudget: none }));
        expect(other[0].sender_verified).toBe(false);
        expect(none.used).toBe(0);
    });

    it('re-sign listing ignores planted proofs that do not name the signer', async () => {
        const alice = await makeIdentity(), mallory = await makeIdentity();
        const genuine = await dmsig.signLongChat(core(6), alice.priv, alice.did);
        const json = [msgNode(6, { proofValues: [...junkFor(mallory.did, 100), genuine] })];
        const entries = signedEntries(json, ALICE, [alice.did]);
        expect(entries.map(e => e.proof)).toEqual([genuine]);
    });
});
