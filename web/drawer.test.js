import { describe, it, expect, vi } from 'vitest';
import { closeDrawer } from './drawer.js';

const mk = (active) => ({ classList: { contains: (c) => c === 'active' && active } });

describe('closeDrawer (Escape on the phone drawer)', () => {
  it('closes an open drawer on a narrow screen and focuses the toggle', () => {
    const close = vi.fn(); const toggle = { focus: vi.fn() };
    expect(closeDrawer({ sidebar: mk(true), toggle, close, narrow: true })).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(toggle.focus).toHaveBeenCalledOnce();
  });
  it('does nothing on a wide screen', () => {
    const close = vi.fn();
    expect(closeDrawer({ sidebar: mk(true), toggle: { focus() {} }, close, narrow: false })).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });
  it('does nothing when the drawer is closed', () => {
    const close = vi.fn();
    expect(closeDrawer({ sidebar: mk(false), toggle: null, close, narrow: true })).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });
});
