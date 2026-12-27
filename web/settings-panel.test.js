import { describe, it, expect, vi } from 'vitest';
import { activeSectionId, createDebouncedSaver, initSettingsNav, openSettingsSection } from './settings-panel.js';

const SECTIONS = [
    { id: 'profile', top: 0 },
    { id: 'privacy', top: 300 },
    { id: 'pod', top: 700 },
    { id: 'danger', top: 1200 },
];

describe('activeSectionId', () => {
    it('returns null with no sections', () => {
        expect(activeSectionId([], 0)).toBeNull();
    });

    it('picks the first section at the top', () => {
        expect(activeSectionId(SECTIONS, 0)).toBe('profile');
    });

    it('picks the last section whose top has scrolled past the offset', () => {
        expect(activeSectionId(SECTIONS, 280, { offset: 32 })).toBe('privacy');
        expect(activeSectionId(SECTIONS, 650, { offset: 32 })).toBe('privacy');
        expect(activeSectionId(SECTIONS, 680, { offset: 32 })).toBe('pod');
    });

    it('picks the last section once the pane is scrolled to the end', () => {
        expect(activeSectionId(SECTIONS, 900, { atEnd: true })).toBe('danger');
    });
});

describe('createDebouncedSaver', () => {
    function fakeTimers() {
        let next = 1;
        const pending = new Map();
        return {
            setTimeout(fn) { const id = next++; pending.set(id, fn); return id; },
            clearTimeout(id) { pending.delete(id); },
            runAll() { const fns = [...pending.values()]; pending.clear(); fns.forEach((f) => f()); },
            get size() { return pending.size; },
        };
    }

    it('runs once after repeated schedules', () => {
        const timers = fakeTimers();
        const save = vi.fn();
        const s = createDebouncedSaver(save, 800, timers);
        s.schedule(); s.schedule(); s.schedule();
        expect(timers.size).toBe(1);
        expect(s.pending).toBe(true);
        timers.runAll();
        expect(save).toHaveBeenCalledTimes(1);
        expect(s.pending).toBe(false);
    });

    it('flush saves now and drops the pending timer', () => {
        const timers = fakeTimers();
        const save = vi.fn();
        const s = createDebouncedSaver(save, 800, timers);
        s.schedule();
        s.flush();
        expect(save).toHaveBeenCalledTimes(1);
        expect(timers.size).toBe(0);
        timers.runAll();
        expect(save).toHaveBeenCalledTimes(1);
    });

    it('cancel drops the pending save', () => {
        const timers = fakeTimers();
        const save = vi.fn();
        const s = createDebouncedSaver(save, 800, timers);
        s.schedule();
        s.cancel();
        timers.runAll();
        expect(save).not.toHaveBeenCalled();
    });
});

describe('autosave scope',()=>{
 it('discards a scheduled save after account replacement',()=>{vi.useFakeTimers();try{let scope='a';const save=vi.fn(),s=createDebouncedSaver(save,800,globalThis,{getScope:()=>scope});s.schedule();scope='b';vi.runAllTimers();expect(save).not.toHaveBeenCalled();}finally{vi.useRealTimers();}});
});

describe('openSettingsSection', () => {
    it('opens Settings if closed and expands #settings-advanced when targeting a section inside it', () => {
        const callsSec = { id: 'settings-calls-section', offsetTop: 420, offsetParent: {}, focus: vi.fn() };
        const podSec = { id: 'settings-sec-pod', offsetTop: 120, offsetParent: {}, focus: vi.fn() };
        const advanced = { style: { display: 'none' }, contains: (el) => el === callsSec };
        const advToggle = { click: vi.fn(() => { advanced.style.display = 'block'; }) };
        const modal = { style: { display: 'none' } };
        const settingsBtn = { click: vi.fn(() => { modal.style.display = 'flex'; advanced.style.display = 'none'; }) };
        const pane = { scrollTop: 0, clientHeight: 400, scrollHeight: 1000, addEventListener() {} };
        const makeNavItem = (target) => ({
            dataset: { settingsTarget: target },
            attrs: {},
            setAttribute(k, v) { this.attrs[k] = v; },
            removeAttribute(k) { delete this.attrs[k]; },
            addEventListener() {},
        });
        const navItems = [makeNavItem('settings-sec-pod'), makeNavItem('settings-calls-section')];
        const byId = {
            'settings-modal': modal,
            'settings-btn': settingsBtn,
            'settings-content': pane,
            'settings-advanced': advanced,
            'settings-advanced-toggle': advToggle,
            'settings-sec-pod': podSec,
            'settings-calls-section': callsSec,
        };
        const doc = {
            getElementById: (id) => byId[id] || null,
            querySelectorAll: () => navItems,
        };

        const nav = initSettingsNav(doc);
        openSettingsSection(nav, 'settings-calls-section', doc);
        expect(settingsBtn.click).toHaveBeenCalledOnce();
        expect(advToggle.click).toHaveBeenCalledOnce();
        expect(advanced.style.display).toBe('block');
        expect(callsSec.focus).toHaveBeenCalledOnce();
        expect(navItems[1].attrs['aria-current']).toBe('true');

        // When Settings is already open, openSettingsSection jumps without clicking #settings-btn again.
        openSettingsSection(nav, 'settings-sec-pod', doc);
        expect(settingsBtn.click).toHaveBeenCalledOnce();
        expect(podSec.focus).toHaveBeenCalledOnce();
        expect(navItems[0].attrs['aria-current']).toBe('true');
    });
});
