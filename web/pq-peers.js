// Which peer devices have advertised post-quantum direct-file protection
// (`direct_file_pq_v: 1` in their signer document). The record is sticky: once a
// device has advertised it, transfers with that device always use it and refuse
// a channel without it, so an attacker who blocks a later signer fetch cannot
// downgrade the connection. Keyed by WebID and device; nothing else is stored.
import { appStorage } from './sealed-local.js';
const KEY = 'proxion_pq_peers_v1';
const MAX_PEERS = 2048;

export function createPqPeers({ storage = appStorage } = {}) {
    // Read on use, not when the module loads: the app's storage opens at App
    // Lock unlock, after this module is imported. A copy taken at load is empty,
    // so a reloaded sender would offer an unprotected channel to a protected
    // peer (who refuses it), and the first save would drop every other record.
    const known = new Set();
    const load = () => {
        try {
            const saved = JSON.parse(storage?.getItem(KEY) || '[]');
            if (Array.isArray(saved)) for (const value of saved.slice(-MAX_PEERS)) if (typeof value === 'string') known.add(value);
        } catch { /* Keep what is in memory. */ }
    };
    const tag = principal => principal?.webId && principal?.deviceId ? `${principal.webId}#${principal.deviceId}` : null;
    const save = () => { try { storage?.setItem(KEY, JSON.stringify([...known].slice(-MAX_PEERS))); } catch { /* In-memory only. */ } };
    return {
        /** Record a signer document's advertisement; a missing flag never clears it. */
        observe(principal, version) {
            const key = tag(principal);
            if (!key || version !== 1) return;
            load();
            if (known.has(key)) return;
            known.add(key); save();
        },
        supports(principal) {
            const key = tag(principal);
            if (!key) return false;
            if (!known.has(key)) load();
            return known.has(key);
        },
    };
}

export const pqPeers = createPqPeers();
