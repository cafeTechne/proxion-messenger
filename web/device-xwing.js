// Per-device X-Wing keys for native accounts. Each device signs its own key, and
// a chain of delegation certs ties the device to the account a contact knows:
// a contact on another gateway knows the account by its gateway DID, so the
// chain starts with the gateway's cert for its owner. A reader accepts a key only
// when the signature and every link check out, so a roster can drop devices but
// cannot add one or swap a key.
import { signDeviceXwing, verifyDeviceXwing } from './dmsig.js';
import { verifyDeviceCert } from './device-cert.js';

export const KEM_PUB_BYTES = 1665;
export const XWING_PUB_BYTES = KEM_PUB_BYTES;
const MAX_CHAIN = 3;

function _xwingLength(b64u) {
    if (typeof b64u !== 'string' || !/^[A-Za-z0-9_-]+$/.test(b64u)) return -1;
    return Math.floor(b64u.length * 3 / 4);
}

export async function signedDeviceXwing({ device, xwingPub, privKey }) {
    if (!device || _xwingLength(xwingPub) !== XWING_PUB_BYTES) return null;
    const xwing_sig = await signDeviceXwing({ device, xwing_pub: xwingPub }, privKey, device);
    return xwing_sig ? { xwing_pub: xwingPub, xwing_sig } : null;
}

async function _chainReaches(account, device, certs, now) {
    let current = account;
    for (const cert of certs) {
        if (current === device) break;
        if (await verifyDeviceCert(cert, { expectedAccountDid: current, now }) !== current) return false;
        current = cert.device_did;
    }
    return current === device;
}

/** The entry's X-Wing key when it is signed by its device and that device belongs to `account`. */
export async function verifiedDeviceXwing(account, entry, { now } = {}) {
    if (!account || !entry || typeof entry.device_id !== 'string') return null;
    const device = entry.device_id;
    if (_xwingLength(entry.xwing_pub) !== XWING_PUB_BYTES) return null;
    if (await verifyDeviceXwing({ device, xwing_pub: entry.xwing_pub }, entry.xwing_sig) !== device) return null;
    const certs = Array.isArray(entry.device_certs) ? entry.device_certs.slice(0, MAX_CHAIN) : [];
    return (await _chainReaches(account, device, certs, now)) ? entry.xwing_pub : null;
}

/** [{device, xwingPub}] for every device in a roster whose key verifies. */
export async function verifiedRosterXwing(account, devices, opts) {
    const out = [];
    for (const entry of Array.isArray(devices) ? devices.slice(0, 16) : []) {
        const xwingPub = await verifiedDeviceXwing(account, entry, opts);
        if (xwingPub) out.push({ device: entry.device_id, xwingPub });
    }
    return out;
}
