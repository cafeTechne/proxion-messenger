import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createNotifications } from './notifications.js';

// Minimal DOM + Notification/window stubs (the suite runs under node, no jsdom).
function mkEl(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    attrs: {},
    listeners: {},
    classes: new Set(),
    style: {},
    textContent: '',
    innerHTML: '',
    title: '',
    hidden: false,
    removed: false,
    get className() { return [...el.classes].join(' '); },
    set className(v) { el.classes = new Set(String(v).split(/\s+/).filter(Boolean)); },
    classList: {
      add: (c) => el.classes.add(c),
      remove: (c) => el.classes.delete(c),
      contains: (c) => el.classes.has(c),
    },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return k in el.attrs ? el.attrs[k] : null; },
    appendChild(c) { el.children.push(c); c.parent = el; return c; },
    addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
    fire(type, ev = {}) { (el.listeners[type] || []).forEach(fn => fn({ stopPropagation() {}, ...ev })); },
    remove() {
      el.removed = true;
      if (el.parent) el.parent.children = el.parent.children.filter(c => c !== el);
    },
  };
  return el;
}

let container;
beforeEach(() => {
  container = mkEl();
  global.document = {
    getElementById: (id) => (id === 'toast-container' ? container : null),
    createElement: (tag) => mkEl(tag),
    hasFocus: () => false,
    body: mkEl('body'),   // a11y.announce() appends its live regions here
  };
  global.window = {};
  global.requestAnimationFrame = (cb) => { cb(); return 1; };
  vi.useFakeTimers();
});

function make(soundEnabled = true, desktopNotifEnabled = true) {
  return createNotifications({
    getSoundEnabled: () => soundEnabled,
    getDesktopNotifEnabled: () => desktopNotifEnabled,
  });
}

const msgOf = (toast) => toast.children.find(c => c.classes.has('toast__msg'));
const countOf = (toast) => toast.children.find(c => c.classes.has('toast__count'));
const closeOf = (toast) => toast.children.find(c => c.classes.has('toast__close'));

describe('showToast', () => {
  it('appends a toast element with its message', () => {
    const { showToast } = make();
    showToast('hello');
    expect(container.children).toHaveLength(1);
    expect(msgOf(container.children[0]).textContent).toBe('hello');
  });

  it('sits just above the topmost visible part of the composer', () => {
    const form = { getBoundingClientRect: () => ({ top: 740, height: 60 }) };
    const reply = { getBoundingClientRect: () => ({ top: 700, height: 40 }) };
    const hidden = { getBoundingClientRect: () => ({ top: 0, height: 0 }) };
    const byId = { 'toast-container': container, 'message-form': form, 'reply-bar': reply, 'voice-recording-bar': hidden };
    global.document.getElementById = (id) => byId[id] || null;
    global.window = { innerHeight: 800 };
    make().showToast('pinned');
    expect(container.style.bottom).toBe('108px');
  });

  it('falls back to the CSS offset when no composer is showing', () => {
    container.style.bottom = '300px';
    global.window = { innerHeight: 800 };
    make().showToast('saved');
    expect(container.style.bottom).toBe('');
  });

  it('keeps toasts above composer bars as pending panels change height', () => {
    let resize, top = 650;
    vi.stubGlobal('ResizeObserver', class { constructor(callback) { resize = callback; } observe() {} });
    try {
      const byId = { 'toast-container': container,
        'message-form': { getBoundingClientRect: () => ({ top: 740, height: 60 }) },
        'voice-recording-bar': { getBoundingClientRect: () => ({ top, height: 740 - top }) } };
      global.document.getElementById = id => byId[id] || null;
      global.window = { innerHeight: 800 };
      make().showToast('upload failed', 'error');
      expect(container.style.bottom).toBe('158px');
      top = 600; resize();
      expect(container.style.bottom).toBe('208px');
    } finally { vi.unstubAllGlobals(); }
  });

  it('is a no-op when the container is missing', () => {
    global.document.getElementById = () => null;
    const { showToast } = make();
    expect(() => showToast('hi')).not.toThrow();
  });

  it('uses a type class instead of inline colors', () => {
    const { showToast } = make();
    const kinds = [];
    for (const [m, type] of [['ok', 'success'], ['bad', 'error'], ['hm', 'warning'], ['fyi', undefined]]) {
      showToast(m, type);
      const last = container.children[container.children.length - 1];
      kinds.push(last.className);
      expect(last.style.background).toBeUndefined();
    }
    expect(kinds).toEqual(['toast toast--success', 'toast toast--error', 'toast toast--warning', 'toast toast--info']);
  });

  it('caps the stack at 3, dropping the oldest', () => {
    const { showToast } = make();
    ['a', 'b', 'c', 'd'].forEach(m => showToast(m));
    expect(container.children.map(c => msgOf(c).textContent)).toEqual(['b', 'c', 'd']);
  });

  it('collapses a repeat into one toast with a count', () => {
    const { showToast } = make();
    showToast('Saved', 'success');
    showToast('Saved', 'success');
    expect(container.children).toHaveLength(1);
    const count = countOf(container.children[0]);
    expect(count.hidden).toBe(false);
    expect(count.textContent).toBe('toast.count'); // i18n key in the test env
  });

  it('does not collapse the same text with a different type', () => {
    const { showToast } = make();
    showToast('x', 'error');
    showToast('x', 'success');
    expect(container.children).toHaveLength(2);
  });

  it('has a labelled close button that dismisses it', () => {
    const { showToast } = make();
    showToast('bye');
    const toast = container.children[0];
    const close = closeOf(toast);
    expect(close.tagName).toBe('BUTTON');
    expect(close.attrs['aria-label']).toBe('toast.dismiss');
    expect(close.innerHTML).toContain('<svg');
    close.fire('click');
    expect(toast.inert).toBe(true);
    expect(toast.attrs['aria-hidden']).toBe('true');
    vi.advanceTimersByTime(400);
    expect(container.children).toHaveLength(0);
  });

  it('times out ordinary toasts', () => {
    const { showToast } = make();
    showToast('short');
    vi.advanceTimersByTime(3500 + 400);
    expect(container.children).toHaveLength(0);
  });

  it('keeps an error toast with an action until it is dismissed', () => {
    const onClick = vi.fn();
    const { showToast } = make();
    showToast('failed', 'error', { action: { label: 'Retry', onClick } });
    vi.advanceTimersByTime(60000);
    expect(container.children).toHaveLength(1);
    const action = container.children[0].children.find(c => c.classes.has('toast__action'));
    action.fire('click');
    expect(onClick).toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    expect(container.children).toHaveLength(0);
  });

  it('gives warning toasts an 8s dwell and makes warning toasts with an action sticky', () => {
    const { showToast } = make();
    showToast('heads up', 'warning');
    vi.advanceTimersByTime(4000);
    expect(container.children).toHaveLength(1);
    vi.advanceTimersByTime(4400);
    expect(container.children).toHaveLength(0);

    const onClick = vi.fn();
    showToast('key changed', 'warning', { action: { label: 'Open conversation', onClick } });
    vi.advanceTimersByTime(60000);
    expect(container.children).toHaveLength(1);
    const action = container.children[0].children.find(c => c.classes.has('toast__action'));
    action.fire('click');
    expect(onClick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(400);
    expect(container.children).toHaveLength(0);
  });

  it('a toast that dropped off the cap can be shown again', () => {
    const { showToast } = make();
    ['a', 'b', 'c', 'd'].forEach(m => showToast(m));
    showToast('a');
    expect(container.children.map(c => msgOf(c).textContent)).toEqual(['c', 'd', 'a']);
  });
});

describe('showOsNotification', () => {
  it('prefers the Tauri invoke bridge when present', () => {
    const invoke = vi.fn(() => Promise.resolve());
    global.window = { __TAURI__: { core: { invoke } } };
    const { showOsNotification } = make();
    showOsNotification('Title', 'Body', 't1');
    expect(invoke).toHaveBeenCalledWith('show_notification', { title: 'Title', body: 'Body' });
  });
  it('does nothing without Notification support', () => {
    global.window = {};
    const { showOsNotification } = make();
    expect(() => showOsNotification('a', 'b', 'c')).not.toThrow();
  });
  it('shows a web notification when sound is OFF but desktop notifications are ON', () => {
    const ctor = vi.fn(function () { this.close = () => {}; });
    global.Notification = Object.assign(ctor, { permission: 'granted' });
    global.window = { Notification: global.Notification };
    const { showOsNotification } = make(false, true); // sound off, desktop on
    showOsNotification('a', 'b', 'c');
    expect(ctor).toHaveBeenCalled(); // no longer conflated with the sound setting
  });
  it('suppresses web notifications when desktop notifications are OFF', () => {
    const ctor = vi.fn();
    global.Notification = Object.assign(ctor, { permission: 'granted' });
    global.window = { Notification: global.Notification };
    const { showOsNotification } = make(true, false); // sound on, desktop off
    showOsNotification('a', 'b', 'c');
    expect(ctor).not.toHaveBeenCalled();
  });
  it('suppresses the Tauri bridge when desktop notifications are OFF', () => {
    const invoke = vi.fn(() => Promise.resolve());
    global.window = { __TAURI__: { core: { invoke } } };
    const { showOsNotification } = make(true, false);
    showOsNotification('Title', 'Body', 't1');
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('playNotificationSound', () => {
  it('is a no-op when sound is disabled', () => {
    const AudioContext = vi.fn();
    global.window = { AudioContext };
    const { playNotificationSound } = make(false);
    playNotificationSound();
    expect(AudioContext).not.toHaveBeenCalled();
  });
});

describe('requestNotifPermission', () => {
  it('requests permission when default', () => {
    const requestPermission = vi.fn();
    global.window = {};
    global.Notification = { permission: 'default', requestPermission };
    global.window.Notification = global.Notification;
    const { requestNotifPermission } = make();
    requestNotifPermission();
    expect(requestPermission).toHaveBeenCalled();
  });
  it('resolves to the outcome of the prompt', async () => {
    const requestPermission = vi.fn(async () => 'granted');
    global.window = {};
    global.Notification = { permission: 'default', requestPermission };
    global.window.Notification = global.Notification;
    const { requestNotifPermission } = make();
    await expect(requestNotifPermission()).resolves.toBe('granted');
  });
  it('does not prompt again once the user has decided', async () => {
    const requestPermission = vi.fn();
    global.window = {};
    global.Notification = { permission: 'denied', requestPermission };
    global.window.Notification = global.Notification;
    const { requestNotifPermission } = make();
    await expect(requestNotifPermission()).resolves.toBe('denied');
    expect(requestPermission).not.toHaveBeenCalled();
  });
});

describe('requestNotifPermission gating', () => {
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1';
  const realNavigator = globalThis.navigator;
  const setNav = (nav) => Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
  afterEach(() => setNav(realNavigator));
  it('does not prompt in an iOS Safari tab and says the app must be installed', async () => {
    const requestPermission = vi.fn(async () => 'granted');
    global.Notification = { permission: 'default', requestPermission };
    global.window = { Notification: global.Notification, matchMedia: () => ({ matches: false }) };
    setNav({ userAgent: IPHONE, standalone: false });
    await expect(make().requestNotifPermission()).resolves.toBe('needs-install');
    expect(requestPermission).not.toHaveBeenCalled();
  });
  it('prompts inside the installed iOS app during a user gesture only', async () => {
    const requestPermission = vi.fn(async () => 'granted');
    global.Notification = { permission: 'default', requestPermission };
    global.window = { Notification: global.Notification, matchMedia: () => ({ matches: false }) };
    setNav({ userAgent: IPHONE, standalone: true, userActivation: { isActive: false } });
    await expect(make().requestNotifPermission()).resolves.toBe('default');
    expect(requestPermission).not.toHaveBeenCalled();
    setNav({ userAgent: IPHONE, standalone: true, userActivation: { isActive: true } });
    await expect(make().requestNotifPermission()).resolves.toBe('granted');
    expect(requestPermission).toHaveBeenCalledOnce();
  });
});

describe('notification permission is asked in context', () => {
  it('main.js never prompts on connect, only from the composer and the settings toggle', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('./main.js', import.meta.url), 'utf8');
    const calls = src.split('\n').filter((l) => /requestNotifPermission\(\)/.test(l));
    // The settings toggle and _askNotifInContext.
    expect(calls).toHaveLength(2);
    expect(src).toMatch(/_sendInFlight = true;[\s\S]{0,200}_askNotifInContext\(\);/);
  });
});

describe('foreground notification lifecycle',()=>{
 it('contains constructor failure on platforms that require service-worker notifications',()=>{global.Notification=Object.assign(function(){throw Error('unsupported constructor');},{permission:'granted'});global.window.Notification=global.Notification;expect(()=>make().showOsNotification('a','b','c')).not.toThrow();});
 it('does not navigate an old notification after account replacement',()=>{let scope='a',n;global.Notification=Object.assign(function(){n=this;this.close=vi.fn();},{permission:'granted'});global.window={Notification:global.Notification,focus:vi.fn()};const navigate=vi.fn(),notify=createNotifications({getSoundEnabled:()=>false,navigateToThread:navigate,getScope:()=>scope});notify.showOsNotification('a','b','thread');scope='b';n.onclick();expect(navigate).not.toHaveBeenCalled();});
 it('keeps a repeated toast paused while the pointer remains over it',()=>{const n=make();n.showToast('repeat');const t=container.children[0];t.fire('mouseenter');n.showToast('repeat');vi.advanceTimersByTime(10000);expect(t.removed).toBe(false);});
 it('does not merge identical text with different actions',()=>{const n=make();n.showToast('Retry','error',{action:{label:'One',onClick:vi.fn()}});n.showToast('Retry','error',{action:{label:'Two',onClick:vi.fn()}});expect(container.children).toHaveLength(2);});
 it('does not run a retained action after its toast was removed',()=>{const action=vi.fn(),n=make();n.showToast('Retry','error',{action:{label:'Retry',onClick:action}});const t=container.children[0],button=t.children.find(c=>c.classes.has('toast__action'));closeOf(t).fire('click');button.fire('click');expect(action).not.toHaveBeenCalled();});
 it('closes its AudioContext when the sound ends',()=>{let osc;const close=vi.fn(async()=>{});global.window.AudioContext=function(){this.state='running';this.currentTime=0;this.destination={};this.close=close;this.createGain=()=>({gain:{setValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}});this.createOscillator=()=>osc={frequency:{setValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){},start(){},stop(){}};};make().playNotificationSound();osc.onended?.();expect(close).toHaveBeenCalledOnce();});
});
