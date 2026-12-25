import { describe, it, expect, vi } from 'vitest';
import { computeInset, installViewportInsets } from './viewport.js';

function mkEnv({ innerHeight = 844, vvHeight = 844, offsetTop = 0, withVv = true } = {}) {
  const handlers = {};
  const vv = {
    height: vvHeight, offsetTop,
    addEventListener: (t, f) => { handlers[t] = f; },
    removeEventListener: (t) => { delete handlers[t]; },
  };
  const props = {};
  const thread = { scrollTop: 0, scrollHeight: 999 };
  const doc = {
    documentElement: { style: {
      setProperty: (k, v) => { props[k] = v; },
      removeProperty: (k) => { delete props[k]; },
    } },
    activeElement: { id: 'message-input' },
    getElementById: (id) => (id === 'message-feed' ? thread : null),
  };
  const win = { innerHeight, visualViewport: withVv ? vv : undefined };
  return { win, doc, vv, props, handlers, thread };
}

describe('computeInset', () => {
  it('is 0 without a visual viewport', () => expect(computeInset(844, null)).toBe(0));
  it('ignores toolbar-sized changes', () => expect(computeInset(844, { height: 790, offsetTop: 0 })).toBe(0));
  it('reports the keyboard height', () => expect(computeInset(844, { height: 508, offsetTop: 0 })).toBe(336));
  it('subtracts the viewport offset', () => expect(computeInset(844, { height: 508, offsetTop: 36 })).toBe(300));
});

describe('installViewportInsets', () => {
  it('is a no-op without visualViewport', () => {
    const e = mkEnv({ withVv: false });
    const off = installViewportInsets(e);
    expect(e.props).toEqual({});
    expect(() => off()).not.toThrow();
  });
  it('sets zero inset initially and tracks resize', () => {
    const e = mkEnv();
    installViewportInsets(e);
    expect(e.props['--keyboard-inset']).toBe('0px');
    e.vv.height = 508;
    e.handlers.resize();
    expect(e.props['--keyboard-inset']).toBe('336px');
    expect(e.props['--vv-height']).toBe('508px');
    expect(e.thread.scrollTop).toBe(999);
  });
  it('does not scroll the thread when the composer is not focused', () => {
    const e = mkEnv();
    e.doc.activeElement = { id: 'other' };
    installViewportInsets(e);
    e.vv.height = 508;
    e.handlers.resize();
    expect(e.thread.scrollTop).toBe(0);
  });
  it('cleans up listeners and properties', () => {
    const e = mkEnv();
    const off = installViewportInsets(e);
    off();
    expect(e.handlers).toEqual({});
    expect(e.props).toEqual({});
  });
});
