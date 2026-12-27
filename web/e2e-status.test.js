import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';

const safety = vi.hoisted(() => ({ compute: async () => '12345 67890 11111' }));
let e2eEnabled, supported, verifiedPeers;
const pqPeers = new Set();
vi.mock('./e2e.js', () => ({
  get e2eSupported() { return supported; },
  isE2EEnabled: (id) => e2eEnabled.has(id),
  isPeerVerified: (id) => verifiedPeers.has(id),
  myX25519PubB64u: () => 'MYPUBKEYbase64url0000',
  safetyNumber: (...args) => safety.compute(...args),
  e2eScopedKey: (k) => k,
  ratchetSessionQuantumSafe: async (id) => pqPeers.has(id),
}));

import { createE2EStatus } from './e2e-status.js';

let els, store;
function mkEl(over = {}) {
  const classes = new Set();
  const classList = { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) };
  return { style: {}, dataset: {}, classList, textContent: '', innerHTML: '', title: '', value: '', disabled: false, ...over };
}
beforeEach(() => {
  safety.compute = async () => '12345 67890 11111';
  els = {};
  store = {};
  e2eEnabled = new Set();
  verifiedPeers = new Set();
  supported = true;
  global.document = { getElementById: (id) => (id in els ? els[id] : null) };
  global.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
  };
});

describe('_updateE2EStatus', () => {
  it('shows the E2E badge for an encrypted peer', () => {
    e2eEnabled.add('did:key:zAlice');
    els['dm-e2e-status'] = mkEl({ style: { display: 'none' } });
    els['dm-e2e-verify-btn'] = mkEl({ style: { display: 'none' } });
    createE2EStatus()._updateE2EStatus('did:key:zAlice');
    expect(els['dm-e2e-status'].style.display).toBe('inline-flex');
    expect(els['dm-e2e-status'].disabled).toBe(false);
    expect(els['dm-e2e-status'].innerHTML).toContain('E2E');
    expect(els['dm-e2e-verify-btn'].style.display).toBe('inline');
    expect(els['dm-e2e-status'].dataset.state).toBe('encrypted');
  });
  it('shows a verified contact as verified, keeps badge clickable, and drops the Verify button', () => {
    e2eEnabled.add('did:key:zAlice');
    verifiedPeers.add('did:key:zAlice');
    els['dm-e2e-status'] = mkEl();
    els['dm-e2e-verify-btn'] = mkEl();
    createE2EStatus()._updateE2EStatus('did:key:zAlice');
    expect(els['dm-e2e-status'].dataset.state).toBe('verified');
    expect(els['dm-e2e-status'].disabled).toBe(false);
    expect(els['dm-e2e-status'].title).toBe('e2e.tip.verified');
    expect(els['dm-e2e-verify-btn'].style.display).toBe('none');
  });
  it('shows "No E2E" disabled when supported but key not exchanged', () => {
    els['dm-e2e-status'] = mkEl();
    createE2EStatus()._updateE2EStatus('did:key:zBob');
    expect(els['dm-e2e-status'].innerHTML).toContain('<span class="e2e-label">e2e.none</span>');
    // Styled neutral, not with the encrypted state's green.
    expect(els['dm-e2e-status'].dataset.state).toBe('none');
    expect(els['dm-e2e-status'].disabled).toBe(true);
  });
  it('says "unencrypted" disabled when the user opted this keyless peer in to plaintext', () => {
    store['proxion_dm_plaintext_ok_did:key:zBot'] = '1';
    els['dm-e2e-status'] = mkEl();
    createE2EStatus()._updateE2EStatus('did:key:zBot');
    expect(els['dm-e2e-status'].textContent).toBe('e2e.plain');
    expect(els['dm-e2e-status'].style.display).toBe('inline-flex');
    expect(els['dm-e2e-status'].disabled).toBe(true);
  });
  it('hides the badge entirely with no peer', () => {
    els['dm-e2e-status'] = mkEl({ style: { display: 'inline-flex' } });
    createE2EStatus()._updateE2EStatus(null);
    expect(els['dm-e2e-status'].style.display).toBe('none');
    expect(els['dm-e2e-status'].disabled).toBe(true);
  });
});

describe('_updateIdentityFingerprint', () => {
  beforeEach(() => {
    els['fingerprint-bar'] = mkEl();
    els['fingerprint-words'] = mkEl();
  });
  it('keeps the bar collapsed when keys are missing or cleared', async () => {
    const e = createE2EStatus();
    await e._updateIdentityFingerprint('did:key:zCarol');   // no peer key yet
    expect(els['fingerprint-bar'].style.display).toBe('none');
    await e._updateIdentityFingerprint(null);
    expect(els['fingerprint-bar'].style.display).toBe('none');
    expect(e.state._fingerprintBarDid).toBeNull();
  });
  it('keeps #fingerprint-bar collapsed by default even when both keys are known', async () => {
    store['proxion_e2e_peer_pub_did:key:zCarol'] = 'CAROLPUB';
    const e = createE2EStatus();
    await e._updateIdentityFingerprint('did:key:zCarol');
    expect(els['fingerprint-bar'].style.display).toBe('none');
    expect(els['fingerprint-words'].textContent).toBe('12345 67890 11111');   // safetyNumber()
    expect(e.state._fingerprintBarDid).toBe('did:key:zCarol');
  });
});

describe('_openVerifyModal', () => {
  function installModalEls() {
    els['e2e-verify-modal'] = mkEl({ style: { display: 'none' } });
    els['e2e-modal-peer-name'] = mkEl({ hidden: true });
    els['e2e-modal-my-key'] = mkEl();
    els['e2e-modal-their-key'] = mkEl();
    els['e2e-modal-safety-number'] = mkEl();
    els['e2e-modal-current-peer'] = mkEl();
    els['e2e-modal-verify'] = mkEl();
  }
  it('fills key fields, contact name + safety number and enables verification for an unverified contact', async () => {
    store['proxion_e2e_peer_pub_did:key:zDan'] = 'THEIRPUBKEYbase64url9999';
    installModalEls();
    await createE2EStatus({ resolveName: () => 'Dan' })._openVerifyModal('did:key:zDan');
    expect(els['e2e-verify-modal'].style.display).toBe('flex');
    expect(els['e2e-modal-peer-name'].textContent).toBe('Dan');
    expect(els['e2e-modal-peer-name'].hidden).toBe(false);
    expect(els['e2e-modal-safety-number'].textContent).toBe('12345 67890 11111');
    expect(els['e2e-modal-current-peer'].value).toBe('did:key:zDan');
    expect(els['e2e-modal-verify'].disabled).toBe(false);
    expect(els['e2e-modal-verify'].textContent).toContain('e2e.markVerified');
    expect(els['e2e-modal-verify'].classList.contains('is-verified')).toBe(false);
  });
  it('marks the modal verify button done for an already-verified contact', async () => {
    store['proxion_e2e_peer_pub_did:key:zDan'] = 'THEIRPUBKEYbase64url9999';
    verifiedPeers.add('did:key:zDan');
    installModalEls();
    await createE2EStatus()._openVerifyModal('did:key:zDan');
    expect(els['e2e-verify-modal'].style.display).toBe('flex');
    expect(els['e2e-modal-verify'].disabled).toBe(true);
    expect(els['e2e-modal-verify'].innerHTML).toContain('e2e.verified');
    expect(els['e2e-modal-verify'].innerHTML).toContain('<svg');
    expect(els['e2e-modal-verify'].classList.contains('is-verified')).toBe(true);
  });
  it('ignores the old gateway-computed mark in the verify modal', async () => {
    store['proxion_e2e_peer_pub_did:key:zDan'] = 'THEIRPUBKEYbase64url9999';
    store['proxion_verified_did:key:zDan'] = '1';
    installModalEls();
    await createE2EStatus()._openVerifyModal('did:key:zDan');
    expect(els['e2e-modal-verify'].disabled).toBe(false);
    expect(els['e2e-modal-verify'].classList.contains('is-verified')).toBe(false);
  });
  it('shows an error toast and keeps modal closed without the peer public key', async () => {
    els['e2e-verify-modal'] = mkEl({ style: { display: 'none' } });
    const showToast = vi.fn();
    await createE2EStatus({ showToast })._openVerifyModal('did:key:zNobody');
    expect(els['e2e-verify-modal'].style.display).toBe('none');
    expect(showToast).toHaveBeenCalledWith('e2e.noPeerKey', 'error');
  });
});

it('hides the fingerprint safely when browser storage access is denied', async () => {
  for (const id of ['fingerprint-bar','fingerprint-words']) els[id]=mkEl();
  global.localStorage.getItem=()=>{throw Error('denied');};
  await expect(createE2EStatus()._updateIdentityFingerprint('peer')).resolves.toBeUndefined();
  expect(els['fingerprint-bar'].style.display).toBe('none');
});
it('does not render a safety number calculated for the previous account', async () => {
  for (const id of ['fingerprint-bar','fingerprint-words']) els[id]=mkEl();
  store['proxion_e2e_peer_pub_peer']='PEER'; let scope='alice', done;
  safety.compute=()=>new Promise(resolve=>{done=resolve;});
  const status=createE2EStatus({getScope:()=>scope});
  const pending=status._updateIdentityFingerprint('peer'); scope='bob'; done('OLD ACCOUNT NUMBER'); await pending;
  expect(els['fingerprint-bar'].style.display).toBe('none');
  expect(els['fingerprint-words'].textContent).not.toBe('OLD ACCOUNT NUMBER');
});
it('contains a rejected safety-number calculation when opening Verify', async () => {
  store['proxion_e2e_peer_pub_peer']='PEER'; safety.compute=async()=>{throw Error('crypto unavailable');};
  await expect(createE2EStatus()._openVerifyModal('peer')).resolves.toBeUndefined();
});

describe('post-quantum badge', () => {
  it('marks a conversation whose session began with the post-quantum handshake', async () => {
    els['dm-e2e-status'] = mkEl({ style: { display: 'none' } });
    els['dm-e2e-verify-btn'] = mkEl({ style: { display: 'none' } });
    const { _updateE2EStatus } = createE2EStatus();
    e2eEnabled.add('pq-peer'); e2eEnabled.add('classic-peer'); pqPeers.add('pq-peer');
    _updateE2EStatus('pq-peer');
    await vi.waitFor(() => expect(els['dm-e2e-status'].dataset.pq).toBe('1'));
    expect(els['dm-e2e-status'].title).toContain('e2e.tip.quantumSafe');
    _updateE2EStatus('classic-peer');
    await vi.waitFor(() => expect(els['dm-e2e-status'].dataset.pq).toBe('0'));
    expect(els['dm-e2e-status'].title).toContain('e2e.tip.notQuantumSafe');
  });
});

describe('verification markup contract', () => {
  it('renders #dm-e2e-status as a button and omits one-tap #fingerprint-verify-btn outside the dialog', () => {
    const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
    expect(html).toMatch(/<button[^>]*type="button"[^>]*id="dm-e2e-status"/);
    expect(html).not.toContain('id="fingerprint-verify-btn"');
  });
});
