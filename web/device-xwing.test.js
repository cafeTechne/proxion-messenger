import { describe, it, expect } from 'vitest';
import { ed25519PubToDid } from './callsec.js';
import { issueDeviceCert } from './device-cert.js';
import { signedDeviceXwing, verifiedDeviceXwing, verifiedRosterXwing, XWING_PUB_BYTES } from './device-xwing.js';

async function identity() {
    const kp = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    return { privKey: kp.privateKey, did: ed25519PubToDid(raw) };
}
function xwing(fill) {
    const b = new Uint8Array(XWING_PUB_BYTES).fill(fill);
    let s = ''; for (const x of b) s += String.fromCharCode(x);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const signed = async (id, fill) => ({ device_id: id.did, ...await signedDeviceXwing({ device: id.did, xwingPub: xwing(fill), privKey: id.privKey }) });

describe('device X-Wing keys', () => {
    it('accepts a primary device key signed by the account itself', async () => {
        const a = await identity();
        const entry = await signed(a, 1);
        expect(await verifiedDeviceXwing(a.did, entry)).toBe(xwing(1));
        expect(await verifiedDeviceXwing(a.did, { ...entry, xwing_pub: xwing(2) })).toBeNull();
    });

    it('follows the cert chain from a gateway to its owner and a linked device', async () => {
        const gw = await identity(), owner = await identity(), linked = await identity();
        const toOwner = await issueDeviceCert(gw.privKey, gw.did, owner.did);
        const toLinked = await issueDeviceCert(owner.privKey, owner.did, linked.did);
        expect(await verifiedDeviceXwing(gw.did, { ...await signed(owner, 3), device_certs: [toOwner] })).toBe(xwing(3));
        expect(await verifiedDeviceXwing(gw.did, { ...await signed(linked, 4), device_certs: [toOwner, toLinked] })).toBe(xwing(4));
        expect(await verifiedDeviceXwing(owner.did, { ...await signed(linked, 4), device_certs: [toLinked] })).toBe(xwing(4));
        expect(await verifiedDeviceXwing(gw.did, { ...await signed(linked, 4), device_certs: [toLinked] })).toBeNull();
        expect(await verifiedDeviceXwing(owner.did, await signed(linked, 4))).toBeNull();
    });

    it('refuses a device certified by anyone but the account', async () => {
        const a = await identity(), stranger = await identity(), d = await identity();
        const foreign = await issueDeviceCert(stranger.privKey, stranger.did, d.did);
        expect(await verifiedDeviceXwing(a.did, { ...await signed(d, 5), device_certs: [foreign] })).toBeNull();
        const cert = await issueDeviceCert(a.privKey, a.did, d.did);
        expect(await verifiedRosterXwing(a.did, [
            { ...await signed(d, 5), device_certs: [cert] },
            { device_id: a.did, pub_b64u: 'x' },
            { ...await signed(stranger, 6), device_id: d.did, device_certs: [cert] },
        ])).toEqual([{ device: d.did, xwingPub: xwing(5) }]);
    });

    it('verifies a key signed by the gateway implementation', async () => {
        const did = 'did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd';
        const sig = 'xKDH5xAgBImYKgYAQd0HDHGJdIFwsIe3jfFf4lInb0ySMfn0SZdXZ7Ql3R2jU55JjxCC/IuhCAuK/9FSrehEBg==';
        expect(await verifiedDeviceXwing(did, { device_id: did, xwing_pub: xwing(9), xwing_sig: `${did}|${sig}` })).toBe(xwing(9));
    });
});
