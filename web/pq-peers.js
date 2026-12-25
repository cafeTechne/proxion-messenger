// Which peer devices have advertised post-quantum direct-file protection
// (`direct_file_pq_v: 1` in their signer document). The record is sticky: once a
// device has advertised it, transfers with that device always use it and refuse
// a channel without it, so an attacker who blocks a later signer fetch cannot
// downgrade the connection. Keyed by WebID and device; nothing else is stored.
import { appStorage } from './sealed-local.js';
const KEY = 'proxion_pq_peers_v1';
const MAX_PEERS = 2048;

export function createPqPeers({ storage = appStorage } = {}) {
    let known = new Set();
    try {
        const saved = JSON.parse(storage?.getItem(KEY) || '[]');
        if (Array.isArray(saved)) known = new Set(saved.filter(value => typeof value === 'string').slice(-MAX_PEERS));
    } catch { /* Start empty. */ }
    const tag = principal => principal?.webId && principal?.deviceId ? `${principal.webId}#${principal.deviceId}` : null;
    const save = () => { try { storage?.setItem(KEY, JSON.stringify([...known].slice(-MAX_PEERS))); } catch { /* In-memory only. */ } };
    return {
        /** Record a signer document's advertisement; a missing flag never clears it. */
        observe(principal, version) {
            const key = tag(principal);
            if (!key || version !== 1 || known.has(key)) return;
            known.add(key); save();
        },
        supports: principal => known.has(tag(principal)),
    };
}

export const pqPeers = createPqPeers();
