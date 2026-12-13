// How direct file transfers may reach the other device. Chosen by the user in
// Settings > Calls; only the user's own relay is ever used for files (never the
// public default call relay).
//   direct  : direct paths only (default). The other device sees this one's IP.
//   fallback: direct first, the user's own relay when no direct path exists.
//   relay   : only the user's own relay, so the other device never learns this
//             device's IP address. No STUN server is contacted either.
import { buildIceServers } from './connectivity.js';

export const FILE_ROUTES = Object.freeze(['direct', 'fallback', 'relay']);
const KEY = 'proxion_file_route';

export function loadFileRoute(storage = globalThis.localStorage) {
    try { const value = storage?.getItem(KEY); return FILE_ROUTES.includes(value) ? value : 'direct'; } catch { return 'direct'; }
}
export function saveFileRoute(route, storage = globalThis.localStorage) {
    if (!FILE_ROUTES.includes(route)) throw Error('Invalid file route');
    try { if (route === 'direct') storage?.removeItem(KEY); else storage?.setItem(KEY, route); } catch { /* In-memory only. */ }
}

// Self-deleting transfer metadata: how long after an offer a settled transfer's
// name, size and records stay on this device.
export const TRANSFER_RETENTION = Object.freeze({ hour: 3600000, day: 86400000, week: 604800000 });
const RETENTION_KEY = 'proxion_transfer_retention';
export function loadTransferRetention(storage = globalThis.localStorage) {
    try { const value = storage?.getItem(RETENTION_KEY); return Object.hasOwn(TRANSFER_RETENTION, value) ? value : 'day'; } catch { return 'day'; }
}
export function saveTransferRetention(value, storage = globalThis.localStorage) {
    if (!Object.hasOwn(TRANSFER_RETENTION, value)) throw Error('Invalid transfer retention');
    try { if (value === 'day') storage?.removeItem(RETENTION_KEY); else storage?.setItem(RETENTION_KEY, value); } catch { /* In-memory only. */ }
}

/**
 * The ICE settings for file transfers. `userRelay` is the relay saved in
 * Settings > Calls ({ url, username, password } or { raw }). Returns
 * `{ rtcConfiguration, allowRelay, relayMissing }`; with `relay` and no relay
 * configured, transfers refuse to connect rather than reveal the address.
 */
export function fileTransferIce(route, userRelay) {
    const relayServers = userRelay ? buildIceServers({ stun: [], turn: userRelay, includeDefaultRelay: false })
        .filter(server => [server.urls].flat().some(url => /^turns?:/i.test(url))) : [];
    if (route === 'relay') {
        return { rtcConfiguration: { iceServers: relayServers, iceTransportPolicy: 'relay' }, allowRelay: true, relayMissing: relayServers.length === 0 };
    }
    if (route === 'fallback' && relayServers.length) {
        return { rtcConfiguration: { iceServers: [...buildIceServers({ includeDefaultRelay: false }), ...relayServers] }, allowRelay: true, relayMissing: false };
    }
    return { rtcConfiguration: undefined, allowRelay: false, relayMissing: route === 'fallback' };
}
