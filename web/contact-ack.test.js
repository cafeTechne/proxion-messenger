import { it,expect,vi } from 'vitest';
import {readFileSync}from'node:fs';
import {createContactEntry}from'./contact-entry.js';
const main=readFileSync(new URL('./main.js',import.meta.url),'utf8');
const handler=main.slice(main.indexOf('case "friend_request_sent": {'),main.indexOf('case "friend_request_delivered":'));
it('does not let an earlier acknowledgement close a replacement contact dialog',async()=>{
 const elements={'add-peer-input':{value:'did:key:peer@https://gateway.example'},'add-peer-error':{style:{}},'add-peer-submit-btn':{disabled:false},'add-peer-modal':{style:{display:'flex'}}};
 const doc={getElementById:id=>elements[id]},socket={readyState:1,send:vi.fn()};
 const entry=createContactEntry({getContext:()=>'',getMode:()=> 'gateway',getPurpose:()=> 'contact',getSocket:()=>socket,
 getFriends:()=>null,canLookupWebId:()=>false,lookupWebId:async()=>{},openWebId:vi.fn(),discoverPeer:async()=>({did:'did:key:peer'}),
 setPendingRequest:vi.fn(),showToast:vi.fn(),document:doc,delay:()=>{}});
 await entry.submit();const requestId=JSON.parse(socket.send.mock.calls[0][0]).request_id;entry.reset();elements['add-peer-input'].value='new draft';
 const dispatch=new Function('document','contactEntry','showToast','renderSentRequest','t',`let _pendingFriendRequest=false;return event=>{switch(event.type){${handler}}};`)(doc,entry,vi.fn(),vi.fn(),key=>key);
 dispatch({type:'friend_request_sent',target_address:'did:key:peer@https://gateway.example',invitation_id:'old',request_id:requestId});
 expect(elements['add-peer-modal'].style.display).toBe('flex');expect(elements['add-peer-input'].value).toBe('new draft');
});
