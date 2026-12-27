import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { mainSource } from './main-source.test-helper.js';
import { fileURLToPath } from 'node:url';

// main.js is the composition root and cannot be imported in the node test env,
// so these guards read its source (same approach as main-empty-states.test.js).
// The live behaviour is covered by smoke_rooms.mjs.
const src = mainSource();

const caseBody = (name) => {
  const start = src.indexOf(`case "${name}":`);
  expect(start).toBeGreaterThan(-1);
  const rest = src.slice(start + 1);
  return rest.slice(0, rest.search(/\n {16}case "/));
};

describe('room member list stays current', () => {
  it('re-requests members when someone joins the open room', () => {
    expect(caseBody('room_member_joined')).toContain('requestRoomMembers(event.room_id)');
  });
  it('handles room_member_left by re-requesting members', () => {
    const body = caseBody('room_member_left');
    expect(body).toContain('requestRoomMembers(event.room_id)');
    expect(body).toContain('memberWebIds?.delete(event.webid)');
  });
});

describe('a room that goes away leaves no stale header', () => {
  const fn = src.slice(src.indexOf('function _showThreadClosed('));
  const body = fn.slice(0, fn.indexOf('\n        }\n'));
  it('resets the title and hides the room controls', () => {
    expect(body).toContain("t('heading.welcome')");
    for (const id of ['invite-btn', 'members-toggle', 'integrations-btn', 'leave-room-btn', 'delete-room-btn']) {
      expect(body).toContain(`"${id}"`);
    }
    expect(body).toContain('"room-opt-disappear"');
    expect(body).toContain('_syncRoomOptionsBtn()');
  });
  it('re-syncs owner-only items after an ownership transfer', () => {
    expect(caseBody('ownership_transferred')).toContain('_syncDisappearOption()');
  });
});

describe('moderation notes', () => {
  it('ban / mute lines are translated and only shown in their own room', () => {
    for (const [ev, key] of [['member_banned', 'room.memberBanned'], ['member_unbanned', 'room.memberUnbanned'],
      ['member_muted', 'room.memberMuted'], ['member_unmuted', 'room.memberUnmuted']]) {
      const body = caseBody(ev);
      expect(body).toContain(`'${key}`);
      expect(body).not.toContain('_appendSystemMsg(`');
    }
    const fn = src.slice(src.indexOf('function _moderationNote('));
    const body = fn.slice(0, fn.indexOf('\n        }\n'));
    expect(body).toContain('activeView.id !== event.room_id');
    expect(body).toContain('currentRoomMembers.find');
  });
});

describe('room integrations list', () => {
  it('drops a deleted webhook from the open list', () => {
    const body = caseBody('webhook_deleted');
    expect(body).toContain('getElementById("webhook-list-area")');
    expect(body).toContain('row.remove()');
    expect(body).toContain("t('empty.webhooks')");
  });
});

describe('banned members can be listed and unbanned', () => {
  const html = readFileSync(fileURLToPath(new URL('./index.html', import.meta.url)), 'utf8');
  it('the room options menu has an owner-only Banned members item', () => {
    expect(html).toMatch(/<button id="room-opt-bans" role="menuitem" hidden/);
    const sync = src.slice(src.indexOf('function _syncDisappearOption('));
    expect(sync.slice(0, sync.indexOf('\n        }\n'))).toContain('getElementById("room-opt-bans")');
    expect(src).toContain('#room-opt-bans:not([hidden])');
  });
  it('the item opens the bans dialog and asks the gateway for the list', () => {
    const i = src.indexOf("attachListener('#room-opt-bans', 'click'");
    expect(i).toBeGreaterThan(-1);
    const handler = src.slice(i, src.indexOf('});', i));
    expect(handler).toContain("getElementById('room-bans-panel').style.display = 'flex'");
    expect(handler).toContain("cmd: 'get_room_bans'");
  });
});

describe('room options menu proxies integrations on phones', () => {
  const html = readFileSync(fileURLToPath(new URL('./index.html', import.meta.url)), 'utf8');
  const css = readFileSync(fileURLToPath(new URL('./style.css', import.meta.url)), 'utf8');

  it('wires #room-opt-integrations with data-proxy-for and hides #integrations-btn on phones', () => {
    expect(html).toMatch(/<button id="room-opt-integrations" role="menuitem" data-proxy-for="integrations-btn" hidden data-i18n="ui\.roomIntegrations">/);
    expect(css).toMatch(/@media \(max-width: 768px\)\s*\{\s*#chat-header-actions :is\([^)]*#integrations-btn[^)]*\)\s*\{\s*display:\s*none !important;\s*\}/);
    const obsIdx = src.indexOf('const _obs = new MutationObserver(_syncRoomOptionsBtn);');
    expect(obsIdx).toBeGreaterThan(-1);
    expect(src.slice(obsIdx, obsIdx + 260)).toContain('"integrations-btn"');
  });

  it('mirrors #integrations-btn visibility into #room-opt-integrations only at phone width', () => {
    const start = src.indexOf('function _syncRoomOptionsBtn()');
    const end = src.indexOf('\n        }\n', start) + '\n        }\n'.length;
    const fnSrc = src.slice(start, end);

    const optBtn = { style: { display: 'none' } };
    const intBtn = { style: { display: 'inline-block' } };
    const intProxy = { dataset: { proxyFor: 'integrations-btn' }, hidden: true };
    const mainEl = { classList: { contains: () => false } };
    const phoneQuery = { matches: true };
    const byId = { 'room-options-btn': optBtn, 'integrations-btn': intBtn };
    const doc = {
      getElementById: (id) => byId[id] || null,
      querySelector: (sel) => {
        if (sel === 'main') return mainEl;
        if (sel.includes('[data-proxy-for]:not([hidden])')) return intProxy.hidden ? null : intProxy;
        return null;
      },
      querySelectorAll: (sel) => (sel === '#room-options-menu [data-proxy-for]' ? [intProxy] : []),
    };
    const sync = new Function('document', '_phoneQuery', '_closeRoomOptionsMenu', `${fnSrc}; return _syncRoomOptionsBtn;`)(doc, phoneQuery, () => {});

    // Phone + open room + visible integrations button -> proxy shown, options button visible.
    sync();
    expect(intProxy.hidden).toBe(false);
    expect(optBtn.style.display).toBe('');

    // Non-owner or DM (integrations button hidden) -> proxy hidden, options button hidden.
    intBtn.style.display = 'none';
    sync();
    expect(intProxy.hidden).toBe(true);
    expect(optBtn.style.display).toBe('none');

    // Desktop width -> proxy stays hidden even when integrations button is visible in the header.
    intBtn.style.display = 'inline-block';
    phoneQuery.matches = false;
    sync();
    expect(intProxy.hidden).toBe(true);
  });
});
