import { describe, it, expect, afterEach } from 'vitest';
import {
  didSuffix, escHtml, formatTimestamp, webidColor, renderMarkdown, markdownToPlain, didIdTag, dmFallbackName, nameWithIdTag,
  expireLabel, timeAgo, u8ToB64, b64ToU8, b64attr, scrollBehavior,
  composerEnterAction, isCoarsePointer, supportsFieldSizing, canShareLinks, shareLink, formatFileSize,
} from './util.js';

describe('composerEnterAction (Enter in the message composer)', () => {
  const key = (o = {}) => ({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false,
    isComposing: false, keyCode: 13, ...o });
  it('desktop: Enter sends, Shift+Enter is a newline', () => {
    expect(composerEnterAction(key(), false)).toBe('send');
    expect(composerEnterAction(key({ shiftKey: true }), false)).toBe('newline');
    expect(composerEnterAction(key({ ctrlKey: true }), false)).toBe('send');
  });
  it('touch: Enter is a newline, the Send button sends', () => {
    expect(composerEnterAction(key(), true)).toBe('newline');
    expect(composerEnterAction(key({ shiftKey: true }), true)).toBe('newline');
  });
  it('touch with a keyboard: Ctrl/Cmd+Enter still sends', () => {
    expect(composerEnterAction(key({ ctrlKey: true }), true)).toBe('send');
    expect(composerEnterAction(key({ metaKey: true }), true)).toBe('send');
  });
  it('an Enter that confirms an IME candidate never sends', () => {
    expect(composerEnterAction(key({ isComposing: true }), false)).toBe('none');
    expect(composerEnterAction(key({ keyCode: 229 }), false)).toBe('none');
  });
  it('ignores other keys', () => {
    expect(composerEnterAction({ key: 'a' }, false)).toBe('none');
    expect(composerEnterAction(null, false)).toBe('none');
  });
});

describe('isCoarsePointer', () => {
  const orig = globalThis.matchMedia;
  afterEach(() => { globalThis.matchMedia = orig; });
  it('follows (pointer: coarse)', () => {
    globalThis.matchMedia = (q) => ({ matches: q === '(pointer: coarse)' });
    expect(isCoarsePointer()).toBe(true);
    globalThis.matchMedia = () => ({ matches: false });
    expect(isCoarsePointer()).toBe(false);
  });
  it('is false without matchMedia', () => {
    globalThis.matchMedia = undefined;
    expect(isCoarsePointer()).toBe(false);
  });
});

describe('canShareLinks / shareLink (Web Share)', () => {
  it('is unsupported without navigator.share, so only Copy shows', async () => {
    expect(canShareLinks({})).toBe(false);
    expect(canShareLinks(undefined)).toBe(false);
    expect(await shareLink('https://x.test/i', {}, {})).toBe('unsupported');
  });
  it('passes the title and the text with the link in it to the share sheet', async () => {
    const calls = [];
    const nav = { share: async (d) => { calls.push(d); } };
    expect(canShareLinks(nav)).toBe(true);
    expect(await shareLink('https://x.test/i', { title: 'T', text: 'Join' }, nav)).toBe('shared');
    expect(calls).toEqual([{ title: 'T', text: 'Join https://x.test/i' }]);
    await shareLink('https://x.test/i', {}, nav);
    expect(calls[1]).toEqual({ text: 'https://x.test/i' });
  });
  it('a closed sheet is a cancel, other errors and canShare=false fall back', async () => {
    const abort = Object.assign(new Error('x'), { name: 'AbortError' });
    expect(await shareLink('https://x.test', {}, { share: async () => { throw abort; } })).toBe('cancelled');
    expect(await shareLink('https://x.test', {}, { share: async () => { throw new Error('denied'); } })).toBe('failed');
    expect(await shareLink('https://x.test', {}, { share: async () => {}, canShare: () => false })).toBe('unsupported');
  });
});

describe('supportsFieldSizing', () => {
  const orig = globalThis.CSS;
  afterEach(() => { globalThis.CSS = orig; });
  it('asks CSS.supports for field-sizing: content', () => {
    const seen = [];
    globalThis.CSS = { supports: (p, v) => { seen.push([p, v]); return true; } };
    expect(supportsFieldSizing()).toBe(true);
    expect(seen).toEqual([['field-sizing', 'content']]);
    globalThis.CSS = { supports: () => false };
    expect(supportsFieldSizing()).toBe(false);
  });
  it('is false without CSS.supports, so the JS resize runs', () => {
    globalThis.CSS = undefined;
    expect(supportsFieldSizing()).toBe(false);
  });
});

describe('scrollBehavior (reduced motion)', () => {
  const orig = globalThis.matchMedia;
  afterEach(() => { globalThis.matchMedia = orig; });
  it('is smooth when the user has no motion preference', () => {
    globalThis.matchMedia = () => ({ matches: false });
    expect(scrollBehavior()).toBe('smooth');
  });
  it('is instant when prefers-reduced-motion is set', () => {
    globalThis.matchMedia = (q) => ({ matches: q === '(prefers-reduced-motion: reduce)' });
    expect(scrollBehavior()).toBe('auto');
  });
  it('falls back to smooth without matchMedia', () => {
    globalThis.matchMedia = undefined;
    expect(scrollBehavior()).toBe('smooth');
  });
});

describe('b64attr (attribute-injection guard)', () => {
  it('keeps a valid base64 string intact', () => {
    expect(b64attr('SGVsbG8gd29ybGQ=')).toBe('SGVsbG8gd29ybGQ=');
    expect(b64attr('a+/9Z=')).toBe('a+/9Z=');
  });
  it('strips characters that could break out of a src attribute', () => {
    // A malicious peer avatar/voice-note payload trying to inject markup.
    // '=' and '/' and '+' are valid base64 and stay; the injection depends on
    // '"', '<', '>' and spaces, which are all stripped, so no breakout remains.
    expect(b64attr('AAAA" onerror="alert(1)')).toBe('AAAAonerror=alert1');
    expect(b64attr('x"><img src=x onerror=alert(1)>')).toBe('ximgsrc=xonerror=alert1');
    expect(b64attr('data" onload="evil')).not.toMatch(/["<>]/);
    expect(b64attr('any" attack')).not.toMatch(/[\s"]/);   // no quote or whitespace survives
  });
  it('handles null/undefined/non-strings', () => {
    expect(b64attr(null)).toBe('');
    expect(b64attr(undefined)).toBe('');
    expect(b64attr(123)).toBe('123');
  });
});

describe('escHtml (XSS guard)', () => {
  it('escapes all dangerous characters', () => {
    expect(escHtml('<script>alert("x")</script>'))
      .toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });
  it('escapes ampersands and single quotes', () => {
    expect(escHtml(`a & b's`)).toBe('a &amp; b&#39;s');
  });
  it('stringifies non-strings safely', () => {
    expect(escHtml(42)).toBe('42');
    expect(escHtml(null)).toBe('null');
  });
});

describe('didSuffix', () => {
  it('returns last 5 chars', () => {
    expect(didSuffix('did:key:z6MkABCDE')).toBe('ABCDE');
  });
  it('returns empty for short/empty input', () => {
    expect(didSuffix('abcd')).toBe('');
    expect(didSuffix('')).toBe('');
    expect(didSuffix(null)).toBe('');
  });
});

describe('webidColor', () => {
  it('is deterministic for the same input', () => {
    expect(webidColor('did:key:zAlice')).toBe(webidColor('did:key:zAlice'));
  });
  it('returns an hsl string', () => {
    expect(webidColor('x')).toMatch(/^hsl\(\d+, 55%, var\(--webid-l, 68%\)\)$/);
  });
  it('handles empty/undefined without throwing', () => {
    expect(webidColor('')).toMatch(/^hsl\(/);
    expect(webidColor(undefined)).toMatch(/^hsl\(/);
  });
});

describe('dmFallbackName', () => {
  it('shows the distinguishing tail of a did:key', () => {
    expect(dmFallbackName('did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK')).toBe('did:key:…nnEGta2doK');
  });
  it('keeps a short id whole and clips a long non-did one', () => {
    expect(dmFallbackName('peer-1')).toBe('peer-1');
    expect(dmFallbackName('https://alice.solidcommunity.net/profile/card#me')).toBe('alice');
    expect(dmFallbackName('http://localhost:3000/alice/profile/card#me')).toBe('alice');
    expect(dmFallbackName('https://alice.example/profile/card#me')).toBe('alice.example');
    expect(dmFallbackName('')).toBe('');
  });
});

describe('didIdTag', () => {
  it('takes the last ten characters, past the shared z6Mk prefix', () => {
    expect(didIdTag('did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK')).toBe('nnEGta2doK');
  });
  it('ends with the message-header suffix so rows match their messages', () => {
    const id = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
    expect(didIdTag(id).endsWith(didSuffix(id))).toBe(true);
  });
  it('is the server for an https WebID, not the shared /profile/card#me tail', () => {
    expect(didIdTag('https://alice.solidcommunity.net/profile/card#me')).toBe('alice.solidcommunity.net');
    expect(didIdTag('http://localhost:3000/alice/profile/card#me')).toBe('localhost:3000');
  });
  it('is empty for a missing or short id', () => {
    expect(didIdTag('')).toBe('');
    expect(didIdTag(undefined)).toBe('');
  });
});

describe('markdownToPlain', () => {
  it('drops formatting markers and folds lines', () => {
    expect(markdownToPlain('**bold**, _italic_, `code`\nand ~~old~~'))
      .toBe('bold, italic, code and old');
  });
  it('leaves snake_case alone and masks spoilers', () => {
    expect(markdownToPlain('see my_var_name ||the ending||')).toBe('see my_var_name •••');
  });
  it('handles empty input', () => {
    expect(markdownToPlain(undefined)).toBe('');
  });
});

describe('renderMarkdown', () => {
  it('escapes HTML before formatting (no injection)', () => {
    expect(renderMarkdown('<b>x</b>')).toBe('&lt;b&gt;x&lt;/b&gt;');
  });
  it('renders bold, italic, strikethrough, inline code', () => {
    expect(renderMarkdown('**b**')).toBe('<b>b</b>');
    expect(renderMarkdown('*i*')).toBe('<i>i</i>');
    expect(renderMarkdown('~~s~~')).toBe('<s>s</s>');
    expect(renderMarkdown('`c`')).toBe('<code class="inline-code">c</code>');
  });
  it('converts newlines to <br>', () => {
    expect(renderMarkdown('a\nb')).toBe('a<br>b');
  });
  it('returns empty string for falsy input', () => {
    expect(renderMarkdown('')).toBe('');
  });
});

describe('expireLabel', () => {
  it('formats durations', () => {
    expect(expireLabel(0)).toBe('expired');
    expect(expireLabel(30_000)).toBe('30s');
    expect(expireLabel(120_000)).toBe('2m');
    expect(expireLabel(3 * 3600_000)).toBe('3h');
    expect(expireLabel(2 * 24 * 3600_000)).toBe('2d');
  });
});

describe('timeAgo', () => {
  it('returns "Just now" for the present', () => {
    expect(timeAgo(new Date())).toBe('time.justNow');
  });
  it('returns minutes for a few minutes ago', () => {
    expect(timeAgo(new Date(Date.now() - 5 * 60_000))).toBe('5m ago');
  });
});

describe('base64 <-> Uint8Array', () => {
  it('round-trips arbitrary bytes', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255, 127, 128]);
    expect(Array.from(b64ToU8(u8ToB64(bytes)))).toEqual(Array.from(bytes));
  });
  it('b64ToU8 handles empty input', () => {
    expect(b64ToU8('').length).toBe(0);
    expect(b64ToU8(null).length).toBe(0);
  });
});

describe('formatTimestamp', () => {
  it('returns empty for falsy', () => {
    expect(formatTimestamp(0)).toBe('');
    expect(formatTimestamp('')).toBe('');
  });
  it('passes through unparseable as string', () => {
    expect(formatTimestamp('not-a-date')).toBe('not-a-date');
  });
});

describe('renderMarkdown spoilers (R59D)', () => {
  it('wraps ||text|| in an activatable spoiler span', async () => {
    const { renderMarkdown } = await import('./util.js');
    const html = renderMarkdown('the killer is ||the butler||!');
    expect(html).toContain('class="spoiler"');
    expect(html).toContain('role="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('the butler');
    expect(html.startsWith('the killer is ')).toBe(true);
  });
  it('keeps markup inside spoilers escaped', async () => {
    const { renderMarkdown } = await import('./util.js');
    const html = renderMarkdown('||<img src=x onerror=alert(1)>||');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
  it('does not match single pipes or spanning newlines', async () => {
    const { renderMarkdown } = await import('./util.js');
    expect(renderMarkdown('a | b | c')).not.toContain('spoiler');
    expect(renderMarkdown('||a\nb||')).not.toContain('class="spoiler"');
  });
  it('supports multiple spoilers in one message', async () => {
    const { renderMarkdown } = await import('./util.js');
    const html = renderMarkdown('||one|| and ||two||');
    expect(html.match(/class="spoiler"/g)).toHaveLength(2);
  });
});

describe('renderMarkdown code spans, autolinks and underscores', () => {
  const A = (href) => `<a href="${href}" rel="noopener noreferrer" target="_blank">${href}</a>`;
  it('leaves formatting markers inside inline code alone', () => {
    expect(renderMarkdown('`my_var_name` and `**x**`'))
      .toBe('<code class="inline-code">my_var_name</code> and <code class="inline-code">**x**</code>');
  });
  it('keeps newlines inside fenced code blocks', () => {
    expect(renderMarkdown('```\na_b_c\nx\n```')).toBe('<pre class="code-block"><code>a_b_c\nx</code></pre>');
  });
  it('drops the language tag on an opening fence', () => {
    expect(renderMarkdown('```js\nconst a = 1;\n```')).toBe('<pre class="code-block"><code>const a = 1;</code></pre>');
    expect(renderMarkdown('```one line```')).toBe('<pre class="code-block"><code>one line</code></pre>');
  });
  it('renders "> " lines as one blockquote, escaped', () => {
    expect(renderMarkdown('> a **b**\n> <c>\nafter'))
      .toBe('<blockquote class="md-quote">a <b>b</b><br>&lt;c&gt;</blockquote>after');
  });
  it('renders bullet and numbered lists', () => {
    expect(renderMarkdown('intro\n- one\n* *two*')).toBe('intro<ul class="md-list"><li>one</li><li><i>two</i></li></ul>');
    expect(renderMarkdown('1. a\n2. b')).toBe('<ol class="md-list"><li>a</li><li>b</li></ol>');
    expect(renderMarkdown('3) c')).toBe('<ol class="md-list" start="3"><li>c</li></ol>');
  });
  it('leaves list-like text without the space alone', () => {
    expect(renderMarkdown('-1 degrees\n*bold*')).toBe('-1 degrees<br><i>bold</i>');
  });
  it('drops quote and list markers from previews', () => {
    expect(markdownToPlain('> quoted\n- item')).toBe('quoted item');
    expect(markdownToPlain('```js\nx = 1\n```')).toBe('x = 1');
  });
  it('does not italicise snake_case text', () => {
    expect(renderMarkdown('call my_var_name now')).toBe('call my_var_name now');
    expect(renderMarkdown('a __init__ method')).toBe('a <b>init</b> method');
    expect(renderMarkdown('foo__bar__baz')).toBe('foo__bar__baz');
    expect(renderMarkdown('_hi_ there')).toBe('<i>hi</i> there');
  });
  it('autolinks http and https URLs', () => {
    expect(renderMarkdown('see https://example.com/a')).toBe('see ' + A('https&#58;//example.com/a'));
    expect(renderMarkdown('http://x.org')).toBe(A('http&#58;//x.org'));
  });
  it('does not swallow trailing punctuation', () => {
    expect(renderMarkdown('go to https://x.com/a.')).toBe('go to ' + A('https&#58;//x.com/a') + '.');
    expect(renderMarkdown('(https://x.com/a), ok;')).toBe('(' + A('https&#58;//x.com/a') + '), ok;');
    expect(renderMarkdown('https://en.wikipedia.org/wiki/Foo_(bar)'))
      .toBe(A('https&#58;//en.wikipedia.org/wiki/Foo_(bar)'));
  });
  it('keeps underscores in URLs intact', () => {
    expect(renderMarkdown('https://x.com/some_long_path_name'))
      .toBe(A('https&#58;//x.com/some_long_path_name'));
  });
  it('does not link a URL inside code', () => {
    expect(renderMarkdown('`https://x.com`')).toBe('<code class="inline-code">https://x.com</code>');
  });
  it('never links a javascript: or other non-http scheme', () => {
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:x']) {
      expect(renderMarkdown(bad)).not.toContain('<a ');
    }
    expect(renderMarkdown('javascript:https://x.com')).not.toMatch(/href="javascript/i);
  });
  it('cannot break out of the href attribute', () => {
    expect(renderMarkdown('https://x.com/"onmouseover=alert(1)'))
      .toBe(A('https&#58;//x.com/') + '"onmouseover=alert(1)');
    const html2 = renderMarkdown("https://x.com/'onmouseover=alert(1) https://x.com/<img/src=x>");
    expect(html2).not.toMatch(/<a [^>]*onmouseover/);
    expect(html2).not.toContain('<img');
    expect(renderMarkdown('https://x.com/&quot;onmouseover=alert(1)'))
      .toContain('href="https&#58;//x.com/&amp;quot;onmouseover=alert(1)"');
  });
  it('hides @ and : in links from the mention and emoji passes', () => {
    const html = renderMarkdown('https://x.com/@bob/:smile:');
    expect(html).not.toMatch(/@\w/);
    expect(html).not.toMatch(/:[a-z0-9_]{2,32}:/);
  });
  it('strips placeholder sentinels from input', () => {
    expect(renderMarkdown('0 `x`')).toBe('0 <code class="inline-code">x</code>');
  });
});

describe('avatarInitial', () => {
    it('takes the first letter or digit, skipping punctuation and emoji', async () => {
        const { avatarInitial } = await import('./util.js');
        expect(avatarInitial('alice')).toBe('A');
        expect(avatarInitial('…Alice')).toBe('A');
        expect(avatarInitial('🎉 party')).toBe('P');
        expect(avatarInitial('علي')).toBe('ع');
        expect(avatarInitial('9lives')).toBe('9');
        expect(avatarInitial('')).toBe('?');
        expect(avatarInitial('<<>>')).toBe('?');
        expect(avatarInitial(null)).toBe('?');
    });
});

describe('formatFileSize', () => {
    it('never shows a small file as 0 KB', () => {
        expect(formatFileSize(18)).toBe('18 bytes');
        expect(formatFileSize(0)).toBe('0 bytes');
        expect(formatFileSize(6345)).toMatch(/^6\.2\s?kB|^6\.2\s?KB/);
        expect(formatFileSize(2097152)).toMatch(/^2\s?MB$/);
        expect(formatFileSize(undefined)).toBe('');
    });
});

describe('nameWithIdTag', () => {
  const did = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
  it('is the name plus the same tag the rows show', () => {
    expect(nameWithIdTag('Bob', did)).toBe('Bob ·' + didIdTag(did));
  });
  it('never falls back to a raw did:key prefix', () => {
    expect(nameWithIdTag('', did)).toBe('did:key:…nnEGta2doK');
    expect(nameWithIdTag('', did)).not.toContain('z6Mk');
  });
});

describe('optional sidebar preference recovery', () => {
  it.each(['{', 'null', '{}', '[1]', '[""]', JSON.stringify(Array(1001).fill('peer'))])('contains malformed or unbounded data: %s', async raw => {
    const { readStringListPreference } = await import('./util.js');
    const values = new Map([['sidebar', raw], ['identity', 'keep'], ['history', 'keep']]);
    const onInvalid = vi.fn();
    expect(readStringListPreference('sidebar', {storage:{getItem:k=>values.get(k),removeItem:k=>values.delete(k)},onInvalid})).toEqual([]);
    expect(values.get('identity')).toBe('keep'); expect(values.get('history')).toBe('keep');
    expect(values.has('sidebar')).toBe(false); expect(onInvalid).toHaveBeenCalledOnce();
  });
  it('retains valid lists and contains unavailable storage', async () => {
    const { readStringListPreference } = await import('./util.js');
    expect(readStringListPreference('key',{storage:{getItem:()=> '["a","b","a"]'}})).toEqual(['a','b']);
    expect(readStringListPreference('key',{storage:{getItem(){throw Error('denied');},removeItem(){throw Error('denied');}}})).toEqual([]);
  });
});
