// account-sync.js: display name, mutes and settings shared by every device
// of one account, through the gateway.
//
// A linked device registers AS the account (the gateway verifies its
// delegation cert), so the gateway keeps one record per account and pushes
// each change to the account's other sessions as an `account_sync` event. A
// snapshot (`full: true`) answers get_account_sync after every register.
//
// Only events for the account this socket registered as are applied, and
// only the allowlisted settings below; device-specific keys (gateway URL,
// local DM history, sync toggles) never travel.

export const SYNCED_PREFS = [
    'proxion_receipts_enabled',
    'proxion_link_previews_enabled',
    'proxion_locale',
    'proxion_theme',
];

const MAX_PREF_LEN = 32;

/**
 * @param {object} deps
 * @param {(payload:object)=>void} deps.send       socketSendOrQueue
 * @param {Storage} deps.storage
 * @param {()=>Set<string>} deps.getMutedThreads
 * @param {(threadId:string, muted:boolean)=>void} deps.applyMute  local mute/unmute + icon
 * @param {(threadId:string, muted:boolean)=>void} deps.sendMute   tell the gateway
 * @param {(name:string)=>void} deps.onName        a synced name arrived
 * @param {(keys:string[])=>void} deps.onPrefs     these synced prefs changed locally
 */
export function createAccountSync({ send, storage, getMutedThreads, applyMute, sendMute, onName, onPrefs }) {
    let account = null, pendingName = null;
    const pendingPrefs = new Set();
    function emitPrefs(keys) {
        for (const key of keys) pendingPrefs.add(key);
        if (!pendingPrefs.size) return;
        try { onPrefs?.([...pendingPrefs]); pendingPrefs.clear(); } catch { /* retry on the next matching snapshot */ }
    }
    const UNAVAILABLE = Symbol('storage unavailable');
    function read(key) { try { return storage.getItem(key); } catch { return UNAVAILABLE; } }
    function transmit(payload) { try { return send(payload) !== false; } catch { return false; } }

    const seededKey = (webid) => `proxion_account_sync_seeded:${webid}`;
    // The value this device last exchanged with the account, per pref. A local
    // value that differs from it was changed here since (offline, or before the
    // push went out), so it is pushed instead of being overwritten.
    const syncedKey = (key) => `proxion_account_sync_last:${account}:${key}`;
    function _readSynced(key) {
        try { return storage.getItem(syncedKey(key)); } catch (_) { return null; }
    }
    function _markSynced(key, value) {
        try { storage.setItem(syncedKey(key), value); } catch (_) { /* private mode */ }
    }

    function setAccount(webid) {
        if (account !== webid) { pendingPrefs.clear(); pendingName = null; }
        account = typeof webid === 'string' && webid ? webid : null;
    }

    function request() {
        if (account) return transmit({ cmd: 'get_account_sync' });
        return false;
    }

    function pushPref(key) {
        if (!account || !SYNCED_PREFS.includes(key)) return false;
        const v = read(key);
        if (v === UNAVAILABLE) return false;
        const value = v === null ? '' : String(v);
        if (!transmit({ cmd: 'set_account_pref', key, value })) return false;
        _markSynced(key, value);
        return true;
    }

    // Write one pref locally; true when the stored value changed.
    function _setPref(key, value) {
        if (!SYNCED_PREFS.includes(key) || typeof value !== 'string' || value.length > MAX_PREF_LEN) return false;
        const cur = read(key);
        if (cur === UNAVAILABLE) return false;
        const changed = (cur === null ? '' : cur) !== value;
        try {
            if (changed) {
                if (value === '') storage.removeItem(key);
                else storage.setItem(key, value);
            }
        } catch { return false; }
        if (read(key) !== (value === '' ? null : value)) return false;
        _markSynced(key, value);
        return changed;
    }

    function _applyName(name) {
        if (typeof name !== 'string') return;
        const n = name.trim().slice(0, 100), current = read('proxion_display_name');
        if (!n || current === UNAVAILABLE) return;
        if (n !== current) {
            try { storage.setItem('proxion_display_name', n); } catch { return; }
            if (read('proxion_display_name') !== n) return;
            pendingName = n;
        }
        if (pendingName === n) {
            try { onName?.(n); pendingName = null; } catch { /* retry on the next snapshot */ }
        }
    }

    function _applyFull(event) {
        // Name: the account's name wins; a device holding one seeds an
        // account that has none.
        if (event.display_name) _applyName(event.display_name);
        else {
            const local = read('proxion_display_name');
            if (local !== UNAVAILABLE && local) transmit({ cmd: 'set_identity', display_name: local });
        }
        // Prefs: synced values win, except a local change made since this
        // device last synced; a local value the account lacks seeds it.
        const prefs = event.prefs && typeof event.prefs === 'object' ? event.prefs : {};
        const changed = [];
        for (const key of SYNCED_PREFS) {
            const last = _readSynced(key);
            const cur = read(key);
            if (cur === UNAVAILABLE) continue;
            if (last !== null && (cur === null ? '' : cur) !== last) {
                pushPref(key);
            } else if (Object.prototype.hasOwnProperty.call(prefs, key)) {
                if (_setPref(key, prefs[key])) changed.push(key);
            } else if (cur !== null) {
                pushPref(key);
            }
        }
        emitPrefs(changed);
        // Mutes: the first snapshot on this device merges both ways (mutes
        // made before linking are kept); after that the account's set is
        // the truth, so an unmute on another device sticks here too.
        const server = new Set((Array.isArray(event.muted_threads) ? event.muted_threads : [])
            .filter((t) => typeof t === 'string' && t));
        const local = getMutedThreads();
        let seeded = false;
        try { seeded = storage.getItem(seededKey(account)) === '1'; } catch (_) { /* private mode */ }
        if (!seeded) {
            for (const tid of [...local]) if (!server.has(tid)) sendMute(tid, true);
            try { storage.setItem(seededKey(account), '1'); } catch (_) { /* private mode */ }
        } else {
            for (const tid of [...local]) if (!server.has(tid)) applyMute(tid, false);
        }
        for (const tid of server) if (!local.has(tid)) applyMute(tid, true);
    }

    /** Apply an account_sync event. Returns false when it was ignored. */
    function apply(event) {
        if (!event || !account || event.webid !== account) return false;
        if (event.full === true) { _applyFull(event); return true; }
        if (typeof event.display_name === 'string') _applyName(event.display_name);
        if (event.prefs && typeof event.prefs === 'object') {
            const changed = Object.keys(event.prefs).filter((k) => _setPref(k, event.prefs[k]));
            emitPrefs(changed);
        }
        if (event.mutes && typeof event.mutes === 'object') {
            const local = getMutedThreads();
            for (const [tid, muted] of Object.entries(event.mutes)) {
                if (!tid || typeof muted !== 'boolean' || local.has(tid) === muted) continue;
                applyMute(tid, muted);
            }
        }
        return true;
    }

    return { setAccount, request, pushPref, apply, get account() { return account; } };
}
