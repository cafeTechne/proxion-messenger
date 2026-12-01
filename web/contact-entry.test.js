import { it, expect, vi } from 'vitest';
import { createContactEntry } from './contact-entry.js';
const BOB = 'https://bob.example/profile/card#me';
const ADDRESS = 'did:key:bob@https://gateway.example';
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function harness(mode = 'gateway', raw = BOB) {
    let scope = 'alice', dialog = 0, purpose = 'contact', currentMode = mode, friends;
    const elements = { 'add-peer-input': { value: raw }, 'add-peer-error': { textContent: '', style: {} },
        'add-peer-submit-btn': { disabled: false, textContent: 'Add' }, 'add-peer-modal': { style: { display: 'flex' } } };
    const lookup = deferred(), discovery = deferred(), timers = [], firstSocket = { readyState: 1, send: vi.fn() }, secondSocket = { readyState: 1, send: vi.fn() };
    let socket = firstSocket;
    friends = { view: () => ({ ready: true }), request: vi.fn(async () => ({ ok: true })), stateFor: () => ({ queued: false }) };
    const deps = { getContext: () => JSON.stringify([scope, dialog]), getAccountContext: () => scope, getMode: () => currentMode, getPurpose: () => purpose,
        getSocket: () => socket, getFriends: () => friends, canLookupWebId: vi.fn(() => true), lookupWebId: vi.fn(() => lookup.promise),
        openWebId: vi.fn(), discoverPeer: vi.fn(() => discovery.promise), setPendingRequest: vi.fn(), showToast: vi.fn(),
        document: { getElementById: id => elements[id] }, delay: fn => timers.push(fn) };
    const app = createContactEntry(deps);
    return { ...app, deps, elements, lookup, discovery, firstSocket, secondSocket, friends, timers,
        reopen() { app.reset(); dialog++; elements['add-peer-modal'].style.display = 'flex'; },
        changeAccount() { scope = 'replacement-account'; }, replaceSocket() { socket = secondSocket; },
        changeMode() { currentMode = 'other'; }, friendPurpose() { purpose = 'friend'; },
        replaceFriends(value) { friends = value; } };
}
it.each(['reopen', 'changeAccount', 'replaceSocket', 'changeMode'])('does not adopt a late gateway WebID lookup after %s', async change => {
    const h = harness(); const pending = h.submit(); h[change](); h.lookup.resolve(true); await pending;
    expect(h.deps.openWebId).not.toHaveBeenCalled(); expect(h.elements['add-peer-modal'].style.display).toBe('flex');
});
it.each(['gateway', 'web'])('coalesces duplicate %s WebID submissions while lookup is pending', async mode => {
    const h = harness(mode), first = h.submit(), second = h.submit(); expect(h.deps.lookupWebId).toHaveBeenCalledOnce();
    h.lookup.resolve(true); await Promise.all([first, second]); expect(h.deps.openWebId).toHaveBeenCalledOnce();
});
it.each(['reopen', 'changeAccount', 'replaceSocket'])('does not send a gateway friend request after stale discovery: %s', async change => {
    const h = harness('gateway', ADDRESS), pending = h.submit(); h[change]();
    h.discovery.resolve({ did: 'did:key:bob', display_name: 'Bob' }); await pending;
    expect(h.firstSocket.send).not.toHaveBeenCalled(); expect(h.secondSocket.send).not.toHaveBeenCalled();
});
it.each(['web','gateway'])('opens a current %s WebID after lookup without a friend request', async mode => {
    const h = harness(mode), pending = h.submit(); h.lookup.resolve(true); expect(await pending).toBe(true);
    expect(h.deps.openWebId).toHaveBeenCalledWith(BOB); expect(h.firstSocket.send).not.toHaveBeenCalled();
    expect(h.elements['add-peer-modal'].style.display).toBe('none');
});
it.each(['', ADDRESS, 'not a webid'])('validates browser input %j before lookup', async raw => {
    const h = harness('web',raw); expect(await h.submit()).toBe(false); expect(h.deps.lookupWebId).not.toHaveBeenCalled();
    expect(h.elements['add-peer-error'].textContent).not.toBe('');
});
it('keeps direct DM entry available if fetching the peer key fails', async () => {
    const h = harness('web'), pending = h.submit(); h.lookup.reject(Error('pod unavailable')); await pending;
    expect(h.deps.openWebId).toHaveBeenCalledWith(BOB);
});
it('does not open a closed dialog after its late lookup finishes', async () => {
    const h = harness(), pending = h.submit(); h.elements['add-peer-modal'].style.display='none'; h.lookup.resolve(true); await pending;
    expect(h.deps.openWebId).not.toHaveBeenCalled();
});
it('does not let old completion clear the replacement lookup lock or busy state', async () => {
    const h = harness(), old = h.submit(), next = deferred(); h.reopen(); h.deps.lookupWebId.mockReturnValueOnce(next.promise);
    const pending = h.submit(); h.lookup.resolve(true); await old; const duplicate = h.submit();
    expect(h.deps.lookupWebId).toHaveBeenCalledTimes(2); expect(h.elements['add-peer-submit-btn'].disabled).toBe(true);
    next.resolve(true); await Promise.all([pending,duplicate]); expect(h.deps.openWebId).toHaveBeenCalledOnce();
});
it('refuses disconnected gateway and unavailable bridge input', async () => {
    const h = harness(); h.firstSocket.readyState=3; await h.submit(); expect(h.deps.lookupWebId).not.toHaveBeenCalled();
    h.firstSocket.readyState=1; h.deps.canLookupWebId.mockReturnValue(false); await h.submit(); expect(h.deps.lookupWebId).not.toHaveBeenCalled();
});
it('keeps invalid gateway addresses in the dialog without sending', async () => {
    const h=harness('gateway','invalid'); await h.submit(); expect(h.firstSocket.send).not.toHaveBeenCalled();
    expect(h.elements['add-peer-modal'].style.display).toBe('flex');
});
it('sends a current discovered address once and leaves pending acknowledgement busy', async () => {
    const h=harness('gateway',ADDRESS), pending=h.submit(); h.discovery.resolve({did:'did:key:bob',display_name:'Bob'}); await pending;
    expect(JSON.parse(h.firstSocket.send.mock.calls[0][0])).toMatchObject({cmd:'send_friend_request',target_address:ADDRESS});
    expect(h.elements['add-peer-submit-btn'].disabled).toBe(true); await h.submit(); expect(h.deps.discoverPeer).toHaveBeenCalledOnce();
});
it('resolves a short invite before sending the canonical target address', async () => {
    const h=harness('gateway','https://gateway.example/i/abcd1234'), pending=h.submit();
    h.discovery.resolve({did:'did:key:bob',address:ADDRESS}); await pending;
    expect(JSON.parse(h.firstSocket.send.mock.calls[0][0]).target_address).toBe(ADDRESS);
});
it('keeps failed discovery retryable and does not send a request', async () => {
    const h=harness('gateway',ADDRESS), pending=h.submit(); h.discovery.resolve(null); await pending;
    expect(h.firstSocket.send).not.toHaveBeenCalled(); expect(h.elements['add-peer-submit-btn'].disabled).toBe(false);
});
it('clears pending and re-enables retry after a synchronous send failure', async () => {
    const h=harness('gateway','did:key:bob'); h.firstSocket.send.mockImplementation(()=>{throw Error('socket closed');}); await h.submit();
    expect(h.deps.setPendingRequest).toHaveBeenLastCalledWith(false); expect(h.elements['add-peer-submit-btn'].disabled).toBe(false);
});
it('does not let the old Found timer erase a replacement error', async () => {
    const h=harness('gateway',ADDRESS), pending=h.submit(); h.discovery.resolve({did:'did:key:bob'}); await pending;
    h.reopen(); h.elements['add-peer-error'].textContent='new failure'; h.timers[0](); expect(h.elements['add-peer-error'].textContent).toBe('new failure');
});
it('does not send a friend request until browser relationships are ready', async () => {
    const h=harness('web');h.friendPurpose();h.friends.view=()=>({ready:false});await h.submit();expect(h.friends.request).not.toHaveBeenCalled();
});
it('coalesces a browser friend request and presents a queued result', async () => {
    const h=harness('web'), result=deferred();h.friendPurpose();h.friends.stateFor=()=>({queued:true});h.friends.request.mockReturnValueOnce(result.promise);
    const first=h.submit(),second=h.submit();result.resolve({ok:true});await Promise.all([first,second]);expect(h.friends.request).toHaveBeenCalledOnce();
    expect(h.deps.showToast).toHaveBeenCalledOnce();expect(h.elements['add-peer-modal'].style.display).toBe('none');
});
it('ignores a browser friend result after its relationship controller is replaced', async () => {
    const h=harness('web'),result=deferred();h.friendPurpose();h.friends.request.mockReturnValueOnce(result.promise);
    const pending=h.submit();h.replaceFriends({});result.resolve({ok:true});await pending;
    expect(h.deps.showToast).not.toHaveBeenCalled();expect(h.elements['add-peer-modal'].style.display).toBe('flex');
});
it('keeps a refused browser friendship request editable and retryable', async () => {
    const h=harness('web');h.friendPurpose();h.friends.request.mockResolvedValueOnce({ok:false,reason:'blocked'});await h.submit();
    expect(h.elements['add-peer-submit-btn'].disabled).toBe(false);expect(h.elements['add-peer-error'].textContent).not.toBe('');
});
async function pendingNative(h) {
 const pending=h.submit();h.discovery.resolve({did:'did:key:bob'});await pending;
 return JSON.parse(h.firstSocket.send.mock.calls.at(-1)[0]).request_id;
}
it('closes only the current native request acknowledgement and ignores its duplicate',async()=>{
 const h=harness('gateway',ADDRESS),id=await pendingNative(h),event={type:'friend_request_sent',request_id:id,target_address:ADDRESS};
 expect(h.acknowledge(event)).toBe(true);expect(h.elements['add-peer-modal'].style.display).toBe('none');expect(h.acknowledge(event)).toBe(false);
});
it('keeps acknowledgement of a cancelled same-account request visible without closing the new form',async()=>{
 const h=harness('gateway',ADDRESS),id=await pendingNative(h);h.reopen();h.elements['add-peer-input'].value='new draft';
 expect(h.acknowledge({type:'friend_request_sent',request_id:id})).toBe(true);
 expect(h.elements['add-peer-modal'].style.display).toBe('flex');expect(h.elements['add-peer-input'].value).toBe('new draft');
});
it.each(['changeAccount','replaceSocket'])('suppresses request notifications after %s',async change=>{
 const h=harness('gateway',ADDRESS),id=await pendingNative(h);h[change]();expect(h.acknowledge({type:'friend_request_sent',request_id:id})).toBe(false);
});
it('does not accept another request id while its own acknowledgement is pending',async()=>{
 const h=harness('gateway',ADDRESS),id=await pendingNative(h);expect(h.acknowledge({type:'friend_request_sent',request_id:'other'})).toBe(false);
 expect(h.elements['add-peer-submit-btn'].disabled).toBe(true);expect(h.acknowledge({type:'friend_request_sent',request_id:id})).toBe(true);
});
it('keeps a matching request refusal retryable with inline feedback',async()=>{
 const h=harness('gateway',ADDRESS),id=await pendingNative(h);
 expect(h.failed({type:'error',cmd:'send_friend_request',request_id:id,message:'delivery_failed'})).toBe(true);
 expect(h.elements['add-peer-modal'].style.display).toBe('flex');expect(h.elements['add-peer-submit-btn'].disabled).toBe(false);expect(h.elements['add-peer-error'].textContent).not.toBe('');
});
it('does not put an old refusal in a replacement form',async()=>{
 const h=harness('gateway',ADDRESS),id=await pendingNative(h);h.reopen();h.elements['add-peer-error'].textContent='new failure';
 expect(h.failed({type:'error',cmd:'send_friend_request',request_id:id,message:'invalid_address'})).toBe(true);
 expect(h.elements['add-peer-error'].textContent).toBe('new failure');
});
it('does not let an older refusal clear the next request busy state',async()=>{
 const h=harness('gateway',ADDRESS),oldId=await pendingNative(h);h.reopen();const id=await pendingNative(h);
 h.failed({type:'error',cmd:'send_friend_request',request_id:oldId,message:'delivery_failed'});
 expect(h.elements['add-peer-submit-btn'].disabled).toBe(true);expect(h.acknowledge({type:'friend_request_sent',request_id:id})).toBe(true);
});
it('supports an ordinary legacy acknowledgement before any cancellation',async()=>{
 const h=harness('gateway',ADDRESS);await pendingNative(h);expect(h.acknowledge({type:'friend_request_sent',target_address:ADDRESS})).toBe(true);
});
it('rejects ambiguous legacy acknowledgement after cancellation on that socket',async()=>{
 const h=harness('gateway',ADDRESS);await pendingNative(h);h.reopen();const id=await pendingNative(h);
 expect(h.acknowledge({type:'friend_request_sent',target_address:ADDRESS})).toBe(false);expect(h.elements['add-peer-submit-btn'].disabled).toBe(true);
 expect(h.acknowledge({type:'friend_request_sent',request_id:id})).toBe(true);
});
it('does not claim other feature errors or non-acknowledgement events',async()=>{
 const h=harness('gateway',ADDRESS),id=await pendingNative(h);
 expect(h.failed({type:'error',cmd:'another_feature',message:'invalid_address'})).toBe(false);
 expect(h.acknowledge({type:'error',request_id:id})).toBe(false);expect(h.failed({type:'friend_request_sent',request_id:id})).toBe(false);
});
