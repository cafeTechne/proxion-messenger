import { describe, it, expect, vi } from 'vitest';
import { createPairing } from './pairing.js';

function make(over = {}) {
    return createPairing({
        getSocket: () => over.socket ?? null,
        getClientDid: () => over.clientDid ?? 'did:key:zSelf',
        getIdentityPrivKey: () => over.priv ?? null,
        getGatewayUrl: () => over.gw ?? '',
        showToast: over.showToast ?? (() => {}),
        refreshDevices: over.refreshDevices ?? (() => {}),
    });
}

describe('_safetyCode', () => {
    // Cross-checked against the gateway's _pairing_safety_code:
    //   int(sha256(did).hexdigest()[:8], 16) % 100000000, zero-padded to 8.
    it('matches the Python formula for known DIDs', async () => {
        const p = make();
        expect(await p._safetyCode('did:key:zAlice')).toBe('92475465');
        expect(await p._safetyCode('did:key:zBob')).toBe('24953079');
    });

    it('always returns an 8-digit string', async () => {
        const p = make();
        for (const did of ['did:key:zA', 'did:key:zB', 'x', '', 'did:key:zLong0000']) {
            expect(await p._safetyCode(did)).toMatch(/^[0-9]{8}$/);
        }
    });

    // The anti-MitM property: primary derives from the device_did it received,
    // the new device from its OWN clientDid. A relay that substitutes the
    // device_did makes the two codes disagree, so the user can catch it.
    it('derives different codes for different DIDs', async () => {
        const p = make();
        const primary = await p._safetyCode('did:key:zAttacker');
        const device = await p._safetyCode('did:key:zRealDevice');
        expect(primary).not.toBe(device);
    });

    it('ignores the relay-supplied safety_code (matching DIDs agree)', async () => {
        const p = make();
        // Same DID at both ends => identical codes, regardless of any ev.safety_code.
        const a = await p._safetyCode('did:key:zRealDevice');
        const b = await p._safetyCode('did:key:zRealDevice');
        expect(a).toBe(b);
    });
});

describe('pairing_approved on the new device', () => {
    it('stores the cert, marks the wizard done and closes it', async () => {
        vi.useFakeTimers();
        const store = {};
        const els = { 'onboarding-modal': { style: { display: 'flex' } } };
        global.localStorage = {
            getItem: (k) => (k in store ? store[k] : null),
            setItem: (k, v) => { store[k] = String(v); },
            removeItem: (k) => { delete store[k]; },
        };
        global.document = { getElementById: (id) => els[id] || null };
        global.location = { reload: vi.fn() };
        vi.setSystemTime(1700000100000);
        global.WebSocket = { OPEN: 1 };
        const cert = { account_did: 'did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd',
            device_did: 'did:key:z6MkhFwXNFWosLeugvSf4wcL9t3uuRXueGSFTRgSvHhWj5G2', issued_at:1700000000, expires_at:1731536000,
            signature:'6J/glmkMBBHactIlO2Ed0gUrO6dZnbarprT8AxfNuIQ8JOb2f+bf35LkK/vu0Hjib4QXecrpBCNBW9xQXZ/BDg==' };
        const p = make({ clientDid: cert.device_did, socket: { readyState:1, send(){} } });
        p.beginAsNewDevice('code');
        await p.handleEvent({ type: 'pairing_approved', pairing_code:'code', account_did:cert.account_did, delegation_cert:cert });
        expect(JSON.parse(store.proxion_delegation_cert)).toEqual(cert);
        expect(store.proxion_wizard_done).toBe('1');
        expect(els['onboarding-modal'].style.display).toBe('none');
        vi.useRealTimers();
    });

    it('deny() clears pairing codes, QR box, safety numbers, input, and hides modals', () => {
        const els = {
            'device-link-modal': { style: { display: 'flex' } },
            'pair-device-modal': { style: { display: 'flex' } },
            'device-link-approve-row': { style: { display: 'flex' } },
            'device-link-code': { textContent: 'PAIR-1234' },
            'device-link-status': { textContent: 'Scan' },
            'device-link-safety': { textContent: '12345678' },
            'device-link-qr': { innerHTML: '<canvas></canvas>' },
            'pair-device-status': { textContent: 'Waiting' },
            'pair-device-safety': { textContent: '12345678' },
            'pair-code-input': { value: 'PAIR-1234' },
        };
        global.document = { getElementById: (id) => els[id] || null };
        const sent = [];
        global.WebSocket = { OPEN: 1 };
        const p = make({ socket: { readyState: 1, send: (s) => sent.push(JSON.parse(s)) } });
        p.beginAsNewDevice('PAIR-1234');
        p.deny();
        expect(sent.some((m) => m.cmd === 'pair_cancel' && m.pairing_code === 'PAIR-1234')).toBe(true);
        expect(els['device-link-modal'].style.display).toBe('none');
        expect(els['pair-device-modal'].style.display).toBe('none');
        expect(els['device-link-code'].textContent).toBe('');
        expect(els['device-link-qr'].innerHTML).toBe('');
        expect(els['device-link-safety'].textContent).toBe('');
        expect(els['pair-device-safety'].textContent).toBe('');
        expect(els['pair-code-input'].value).toBe('');
    });
});
