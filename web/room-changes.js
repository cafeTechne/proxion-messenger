// Signed, append-only message revisions. Original Long Chat statements and
// proofs remain intact; an unsigned or unauthorized change has no effect.
import { projectRoomVotes } from './room-polls.js';
import { POLL_EMOJI } from './polls.js';
import { verifyLongChatChange } from './dmsig.js';
import { NS, escapeTurtleLiteral, iriRef, literalCounts, proofSignerOf, tryProofCandidates, createProofBudget, PROOF_LIMITS } from './longchat.js';

export const CHANGE_TYPE = NS.px + 'MessageChange';
export const CHANGE_PAYLOAD = NS.px + 'changePayload';
// A 512 KiB day file holds fewer well-formed changes than this, so the cap never
// decides which genuine change is read; the proof checks are bounded separately.
const MAX_CHANGES = 4000;
// An edit in an encrypted room is stored sealed (room-e2e.js); 16 KiB of text seals to under this.
export const MAX_SEALED_EDIT_BYTES = 24576;
export const isReactionChange = kind => kind === 'react' || kind === 'unreact';
export function isRoomReaction(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 64
        && new TextEncoder().encode(value).length <= 128 && !/[\s\x00-\x1f\x7f]/u.test(value)
        && !Object.hasOwn(Object.prototype, value) && value !== 'prototype';
}
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const compareChanges = (a, b) => compare(a.created, b.created) || compare(a.id, b.id) || compare(a.proof, b.proof);

export function changeOps(change) {
    return { inserts: [
        `${iriRef(change.id)} a ${iriRef(CHANGE_TYPE)} .`,
        `${iriRef(change.id)} ${iriRef(CHANGE_PAYLOAD)} "${escapeTurtleLiteral(JSON.stringify(change))}" .`,
    ] };
}

/**
 * Well-formed changes in a day file, proofs not yet checked. A change node can
 * carry several values (a re-sign adds one; any member can append more), so the
 * values of one node keep pod order with those unique in the file first, and at
 * most PROOF_LIMITS.candidates distinct values of a node are read.
 */
export function parseMessageChanges(json) {
    const nodes = Array.isArray(json) ? json : Array.isArray(json?.['@graph']) ? json['@graph'] : [json];
    const changes = [];
    const counts = literalCounts(nodes, 20000);
    for (const node of nodes.slice(0, 20000)) {
        const values = node?.[CHANGE_PAYLOAD];
        const raws = [...new Set((Array.isArray(values) ? values : values ? [values] : [])
            .map(value => typeof value === 'string' ? value : value?.['@value'])
            .filter(raw => typeof raw === 'string' && raw.length <= 65536))];
        const ordered = [...raws.filter(raw => counts.get(raw) <= 1), ...raws.filter(raw => counts.get(raw) > 1)]
            .slice(0, PROOF_LIMITS.candidates);
        for (const raw of ordered) {
            if (changes.length >= MAX_CHANGES) return changes;
            try {
                const c = JSON.parse(raw);
                if (c.id !== node['@id'] || !['edit', 'delete', 'react', 'unreact', 'vote'].includes(c.kind)) continue;
                if (![c.id, c.target, c.actor, c.created, c.content, c.previous, c.proof].every(v => typeof v === 'string')) continue;
                if (c.id.length > 4096 || c.target.length > 4096 || c.actor.length > 2048 || c.previous.length > 4096 || c.proof.length > 512) continue;
                if (new TextEncoder().encode(c.content).length > (c.kind === 'edit' ? MAX_SEALED_EDIT_BYTES : 16384)) continue;
                if (!Number.isFinite(Date.parse(c.created)) || new Date(c.created).toISOString() !== c.created) continue;
                if (c.kind === 'delete' && c.content !== '') continue;
                if (isReactionChange(c.kind) && !isRoomReaction(c.content)) continue;
                if (c.kind === 'vote' && (typeof c.poll_revision !== 'string' || !/^[a-f0-9]{64}$/.test(c.poll_revision || '')
                    || (c.content !== '' && !POLL_EMOJI.includes(c.content)))) continue;
                changes.push(c);
            } catch { /* malformed changes cannot alter the message */ }
        }
    }
    return changes;
}

export async function applyMessageChanges(messages, json, { ownerWebId, fetchPeerSigner, peerPodRoot, openEdit = null, acceptRetired = null, retiredSigners = null, proofBudget = null }) {
    if (typeof fetchPeerSigner !== 'function' || typeof peerPodRoot !== 'function') return messages;
    const byTarget = new Map(messages.map(m => [m.iri, m]));
    const signers = new Map(), valid = new Map();
    const signerFor = async (actor) => {
        const root = peerPodRoot(actor);
        if (!root) return null;
        if (!signers.has(root)) {
            try { signers.set(root, await fetchPeerSigner(root)); }
            catch { signers.set(root, null); }
        }
        return signers.get(root)?.signer || null;
    };
    const withRetired = typeof acceptRetired === 'function';
    // One job per signed change (node and signed fields): its proofs, those
    // naming the actor's published signer first (see PROOF_LIMITS in longchat.js).
    const byChange = new Map();
    for (const change of parseMessageChanges(json)) {
        const message = byTarget.get(change.target);
        if (!message || !change.id.startsWith(change.target.split('#')[0] + '#change-')) continue;
        if (change.kind !== 'vote' && !isReactionChange(change.kind) && change.actor !== message.from_webid
            && !(change.kind === 'delete' && change.actor === ownerWebId)) continue;
        const named = proofSignerOf(change.proof);
        if (!named) continue;
        const signer = await signerFor(change.actor);
        if (named !== signer && !(withRetired && (!(retiredSigners instanceof Set) || retiredSigners.has(named)))) continue;
        const fields = { ...change };
        delete fields.proof;
        const key = JSON.stringify(Object.keys(fields).sort().map(k => [k, fields[k]]));
        if (!byChange.has(key)) byChange.set(key, { named: [], others: [] });
        byChange.get(key)[named === signer ? 'named' : 'others'].push({ change, signer });
    }
    const accept = async ({ change, signer }) => {
        const recovered = await verifyLongChatChange(change);
        if (!recovered) return false;
        if (!signer || recovered !== signer) {
            // A change this browser listed before it replaced its keys (room-resign.js).
            const { proof, ...payload } = change;
            if (!withRetired || !await acceptRetired({ kind: 'change', subject: change.id, payload, proof }, recovered)) return false;
        }
        if (!valid.has(change.target)) valid.set(change.target, []);
        valid.get(change.target).push(change);
        return true;
    };
    // The proofs of one change are its signature and its re-signs, so the change
    // is done once one of them is accepted.
    const jobs = [...byChange.values()].map(({ named, others }) => ({ candidates: [...named, ...others], attempt: accept }));
    await tryProofCandidates(jobs, proofBudget || createProofBudget());
    for (const message of messages) {
        message.reactions = {};
        message.reaction_versions = {};
    }
    for (const [target, changes] of valid) {
        const message = byTarget.get(target);
        changes.sort(compareChanges);
        const reactions = new Map();
        for (const c of changes.filter(operation => isReactionChange(operation.kind))) {
            const key = JSON.stringify([c.content, c.actor]);
            reactions.set(key, c);
        }
        const active = new Map();
        for (const c of reactions.values()) {
            if (!message.reaction_versions[c.content]) message.reaction_versions[c.content] = {};
            message.reaction_versions[c.content][c.actor] = { id: c.id, created: c.created, active: c.kind === 'react' };
            if (c.kind === 'react') {
                if (!active.has(c.content)) active.set(c.content, []);
                active.get(c.content).push(c.actor);
            }
        }
        message.reactions = Object.fromEntries([...active].sort(([a], [b]) => compare(a, b))
            .map(([emoji, actors]) => [emoji, actors.sort(compare)]));
        if (message.deleted) message.reactions = {};
        const revisions = changes.filter(c => c.kind === 'edit' || c.kind === 'delete');
        if (!revisions.length) continue;
        // Withdrawal is permanent: an edit, regardless of timestamp, cannot
        // bring a message back after its author or room owner deletes it.
        const deleted = revisions.filter(c => c.kind === 'delete').at(-1);
        const latest = deleted || revisions.at(-1);
        if (message.deleted && !deleted) continue;
        message.revision_id = latest.id;
        message.change_actor = latest.actor;
        if (deleted) {
            message.deleted = true;
            message.deleted_at = deleted.created;
            message.content = '';
            message.reactions = {};
        } else {
            message.content = openEdit ? await openEdit(latest.content, message, latest.actor) : latest.content;
            message.edited_at = latest.created;
            message.edited_by = latest.actor;
        }
    }
    return projectRoomVotes(messages, valid);
}
