import {it,expect,vi} from 'vitest';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('./main.js',import.meta.url),'utf8');
for(const mode of ['read','write']) for(const name of ['_saveDisplayName','_saveStatusMessage']) it(`${name} preserves retryable fields after storage ${mode} failure`,()=>{
 const start=source.indexOf(`        function ${name}(`),end=source.indexOf('\n        }',start)+10;
 const field={value:'retry this'},username={innerText:'old'},send=vi.fn(),toast=vi.fn();
 const deps={document:{getElementById:id=>id==='username'?username:field},localStorage:{getItem:()=>{if(mode==='read')throw Error('denied');return '';},setItem:()=>{throw Error('quota');}},setFieldError:vi.fn(),t:k=>k,socketSendOrQueue:send,podWriteProfile:vi.fn(),podEnsureProfileName:vi.fn(),_renderSettingsDid:vi.fn(),_flashProfileSaved:vi.fn(),showToast:toast,socket:{readyState:1,send},WebSocket:{OPEN:1}};
 const run=new Function(...Object.keys(deps),source.slice(start,end)+`;return ${name};`)(...Object.values(deps));
 expect(()=>run()).not.toThrow();expect(field.value).toBe('retry this');expect(send).not.toHaveBeenCalled();expect(username.innerText).toBe('old');expect(toast).toHaveBeenCalled();
});
