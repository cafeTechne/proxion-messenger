import {it,expect,vi,beforeEach,afterEach} from 'vitest';
const mocks=vi.hoisted(()=>({sign:vi.fn(),verify:vi.fn()}));
vi.mock('./device-cert.js',()=>({issueDeviceCert:mocks.sign,verifyDeviceCert:mocks.verify}));
import {createPairing} from './pairing.js';
const defer=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
let elements,store,socket,scope,toast,reload,history;
function fixture(over={}){
 const p=createPairing({getSocket:()=>socket,getClientDid:()=> 'did:key:device',getIdentityPrivKey:()=>({}),getGatewayUrl:()=>'',getScope:()=>scope,showToast:toast,importHistoryBundle:history,...over});
 return p;
}
beforeEach(()=>{
 vi.useFakeTimers();mocks.sign.mockReset().mockResolvedValue({signature:'signed'});mocks.verify.mockReset().mockResolvedValue('did:key:account');
 elements={};store={};socket={readyState:1,send:vi.fn()};scope='a';toast=vi.fn();reload=vi.fn();history=vi.fn(async()=>{});
 vi.stubGlobal('WebSocket',{OPEN:1});vi.stubGlobal('document',{getElementById:id=>elements[id] ||= {style:{},textContent:'',innerHTML:''}});
 vi.stubGlobal('localStorage',{getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=v;}});vi.stubGlobal('location',{reload});
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
async function primary(p){p.startLinking();p.handleEvent({type:'pairing_started',pairing_code:'one'});await p.handleEvent({type:'pairing_request',pairing_code:'one',device_did:'did:key:peer'});}
function submitted(p){p.beginAsNewDevice('one');p.handleEvent({type:'pairing_submitted',pairing_code:'one'});}
it('rejects a closed socket without opening the primary flow',()=>{socket.readyState=3;const p=fixture();p.startLinking();expect(socket.send).not.toHaveBeenCalled();expect(p.state.active).toBeNull();});
it('contains send failure and leaves cancellation usable',()=>{socket.send.mockImplementation(()=>{throw Error('closed');});const p=fixture();expect(()=>p.startLinking()).not.toThrow();expect(()=>p.deny()).not.toThrow();});
it('does not approve after cancellation during signing',async()=>{const d=defer();mocks.sign.mockReturnValue(d.promise);const p=fixture();await primary(p);const task=p.approve();p.deny();d.resolve({signature:'x'});await expect(task).resolves.toBeDefined();expect(socket.send.mock.calls.map(([s])=>JSON.parse(s).cmd)).not.toContain('pair_approve');});
it('does not retarget an approval after starting a new context',async()=>{const d=defer();mocks.sign.mockReturnValue(d.promise);const p=fixture();await primary(p);const task=p.approve();p.deny();p.startLinking();p.handleEvent({type:'pairing_started',pairing_code:'two'});d.resolve({signature:'x'});await task;expect(socket.send.mock.calls.map(([s])=>JSON.parse(s).cmd)).not.toContain('pair_approve');});
it('deduplicates an approval while history is being exported',async()=>{const d=defer();const p=fixture({getHistoryBundle:()=>d.promise});await primary(p);const a=p.approve(),b=p.approve();await Promise.resolve();d.resolve([]);await Promise.all([a,b]);expect(mocks.sign).toHaveBeenCalledTimes(1);});
it('ignores requests for another pairing code',()=>{const p=fixture();p.startLinking();p.handleEvent({type:'pairing_started',pairing_code:'one'});p.handleEvent({type:'pairing_request',pairing_code:'wrong',device_did:'did:key:other'});expect(p.state.active.deviceDid).toBeNull();});
it('ignores unsolicited approval with no active new-device flow',async()=>{const p=fixture();await p.handleEvent({type:'pairing_approved',delegation_cert:{id:'x'}});expect(store.proxion_delegation_cert).toBeUndefined();expect(history).not.toHaveBeenCalled();});
it('rejects an invalid certificate before storage/import',async()=>{mocks.verify.mockResolvedValue(null);const p=fixture();submitted(p);await p.handleEvent({type:'pairing_approved',pairing_code:'one',delegation_cert:{id:'bad'},history_bundle:[1]});expect(store.proxion_delegation_cert).toBeUndefined();expect(history).not.toHaveBeenCalled();});
it('does not claim success or reload when cert storage fails',async()=>{global.localStorage.setItem=()=>{throw Error('quota');};const p=fixture();submitted(p);await p.handleEvent({type:'pairing_approved',pairing_code:'one',delegation_cert:{id:'valid'},history_bundle:[1]});await vi.runAllTimersAsync();expect(history).not.toHaveBeenCalled();expect(reload).not.toHaveBeenCalled();expect(toast).not.toHaveBeenCalledWith('pairing.thisDeviceLinked','success');});
it('cancels delayed reload after account replacement',async()=>{const p=fixture();submitted(p);await p.handleEvent({type:'pairing_approved',pairing_code:'one',delegation_cert:{id:'valid'}});scope='b';await vi.runAllTimersAsync();expect(reload).not.toHaveBeenCalled();});
it('does not render an old safety digest after cancellation',async()=>{const d=defer();vi.stubGlobal('crypto',{subtle:{digest:()=>d.promise}});const p=fixture();primary(p);p.deny();d.resolve(new Uint8Array(32).buffer);await Promise.resolve();await Promise.resolve();expect(elements['device-link-safety'].textContent).toBe('');});

for(const event of [{type:'pairing_submitted'},{type:'pairing_cancelled'},{type:'pairing_invalid'},{type:'error',cmd:'pair_submit'}]) it(`preserves committed pairing after late ${event.type}`,async()=>{
 const p=fixture();submitted(p);await p.handleEvent({type:'pairing_approved',pairing_code:'one',delegation_cert:{id:'valid'}});
 await p.handleEvent({...event,pairing_code:'one'});await vi.runAllTimersAsync();expect(reload).toHaveBeenCalledTimes(1);
});
