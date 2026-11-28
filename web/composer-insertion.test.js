import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmoji } from './emoji.js';
import { createMentions } from './mentions.js';

function element() {
    const handlers = {}, attributes = {}, children = [];
    return {
        style: {display:'none'}, dataset:{}, className:'', value:'', selectionStart:0, selectionEnd:0,
        classList:{toggle(){}}, focus:vi.fn(),
        setAttribute(k,v){attributes[k]=v;}, getAttribute(k){return attributes[k];}, removeAttribute(k){delete attributes[k];},
        addEventListener(k,fn){(handlers[k] ||= []).push(fn);},
        fire(k,e={}){for(const fn of handlers[k]||[]) fn(e);},
        dispatchEvent:vi.fn(function(e){this.fire(e.type,e);return true;}),
        setSelectionRange(a,b){this.selectionStart=a;this.selectionEnd=b;},
        appendChild(el){children.push(el);}, prepend(el){children.unshift(el);},
        querySelector(){return children[0] || null;}, querySelectorAll(selector){return selector === '.custom-entry' ? children.filter(el=>el.className==='custom-entry') : children;},
        get innerHTML(){return '';},set innerHTML(v){children.length=0;},
    };
}
function fixture() {
    const ids=['mention-dropdown','emoji-dropdown','composer-emoji-panel','composer-emoji-btn'];
    const els=Object.fromEntries(ids.map(id=>[id,element()]));
    const input=element();input.style.display='';
    vi.stubGlobal('document',{getElementById:id=>els[id]||null,createElement:()=>element(),addEventListener(){}});
    return {els,input};
}
afterEach(()=>vi.unstubAllGlobals());

describe('mention insertion',()=>{
    it('notifies draft/typing listeners after selection',()=>{
        const {input}=fixture();const mentions=createMentions({getCurrentRoomMembers:()=>[]});mentions.attach(input);
        input.value='hey @bo tail';input.setSelectionRange(7,7);mentions.state.mentionStart=4;
        mentions._selectMention('Bob');
        expect(input.value).toBe('hey @Bob  tail');
        expect(input.dispatchEvent).toHaveBeenCalledTimes(1);
        expect(input.dispatchEvent.mock.calls[0][0].type).toBe('input');
    });
    it('ignores a stale click after the dropdown has been closed',()=>{
        const {input}=fixture();const mentions=createMentions({getCurrentRoomMembers:()=>[]});mentions.attach(input);
        input.value='keep this draft';input.setSelectionRange(4,4);
        mentions.closeMentionDropdown();mentions._selectMention('Bob');
        expect(input.value).toBe('keep this draft');
        expect(input.dispatchEvent).not.toHaveBeenCalled();
    });
    it('leaves IME Enter to the composing input',()=>{
        const {input,els}=fixture();const mentions=createMentions({getCurrentRoomMembers:()=>[]});mentions.attach(input);
        input.value='@bo';input.setSelectionRange(3,3);mentions.state.mentionStart=0;
        els['mention-dropdown'].style.display='block';mentions._renderMentionDropdown([{display_name:'Bob',webid:'bob'}]);
        const e={key:'Enter',isComposing:true,preventDefault:vi.fn(),stopImmediatePropagation:vi.fn()};input.fire('keydown',e);
        expect(input.value).toBe('@bo');expect(e.preventDefault).not.toHaveBeenCalled();
    });
});

describe('emoji insertion',()=>{
    it('replaces selected text and notifies draft/typing listeners for picker insertion',()=>{
        const {input,els}=fixture();const emoji=createEmoji();emoji.attach(input);
        input.value='before replace after';input.setSelectionRange(7,14);emoji.openPanel();
        els['composer-emoji-panel'].querySelector('button').fire('click');
        expect(input.value).toBe('before 😀 after');
        expect(input.selectionStart).toBe(9);
        expect(input.dispatchEvent).toHaveBeenCalledTimes(1);
    });
    it('preserves a complete room custom shortcode that shadows a built-in name',()=>{
        const {input}=fixture();const emoji=createEmoji({getCustomEmoji:()=>({fire:{mime:'image/png',data_b64:'AA=='}})});emoji.attach(input);
        input.value=':fire:';input.setSelectionRange(6,6);input.fire('input');
        expect(input.value).toBe(':fire:');
    });
    it('does not expand shortcodes while IME composition is active',()=>{
        const {input}=fixture();createEmoji().attach(input);
        input.value=':fire:';input.setSelectionRange(6,6);input.fire('input',{isComposing:true});
        expect(input.value).toBe(':fire:');
    });
    it('still expands complete built-in shortcodes outside composition',()=>{
        const {input}=fixture();createEmoji().attach(input);
        input.value=':fire:';input.setSelectionRange(6,6);input.fire('input');
        expect(input.value).toBe('🔥 ');
    });
});
