// solidchat-ui.js — the Solid-conversation panel: a list of cross-app
// conversations and a thread view. Distinct from Proxion DMs/rooms and clearly
// labelled as plaintext, because these messages are shared, not E2E.
//
// SECURITY: message content and author names come from ARBITRARY other Solid
// apps and users. Everything user-supplied is rendered with textContent /
// createElement, never innerHTML with interpolation, so a hostile message
// cannot inject markup. This mirrors the b64attr/escaping discipline elsewhere.

import { inviteActorVerified } from './ldn.js';

// Well-known WebID container names that do not identify the user; skip them so
// the label lands on the username (CSS puts it first: /{user}/profile/card#me)
// or on the host for a root-hosted pod (/profile/card#me).
const _GENERIC_SEG = new Set(['profile', 'card', 'public', 'private', 'me']);

function shortWebId(webid) {
    const s = String(webid || '');
    try {
        const u = new URL(s);
        const seg = u.pathname.split('/').filter(Boolean).find(x => !_GENERIC_SEG.has(x.toLowerCase()));
        return seg ? `${seg}@${u.host}` : u.host;
    } catch {
        return s.slice(0, 24) || 'someone';
    }
}

// English fallbacks, param-interpolated. Production injects i18n's real `t`; unit tests
// use the default so they can assert on stable English without loading a locale.
const _EN = {
    'solidchat.emptyList': 'No Solid conversations yet. Use + to host one, discover a contact’s chats by WebID, or invite someone to their Solid inbox.',
    'solidchat.new': 'New Solid conversation',
    'solidchat.created': 'Conversation created. Share its link to invite others.',
    'solidchat.joined': 'Joined the conversation.',
    'solidchat.noChatsFound': 'No chats found for that WebID.',
    'solidchat.noInvites': 'No pending invitations.',
    'solidchat.inviteFrom': '{title} from {who}',
    'voice.unverified': 'Unverified',
    'btn.accept': 'Accept',
    'btn.dismiss': 'Dismiss',
};
function _defaultT(key, params) {
    let s = _EN[key] || key;
    if (params) for (const k of Object.keys(params)) s = s.split('{' + k + '}').join(params[k]);
    return s;
}

export function createSolidChatUI({ model, getMyWebId = () => '', showToast = () => {}, t = _defaultT }) {
    let _unsub = null;
    let _openId = null;

    function _clearSub() {
        if (_unsub) { try { _unsub(); } catch { /* ignore */ } _unsub = null; }
    }

    /** Render the list of conversations into `listEl`; calls onOpen(id) on click. */
    function renderList(listEl, onOpen) {
        if (!listEl) return;
        listEl.innerHTML = '';
        const convs = model.listConversations();
        if (!convs.length) {
            // Must be an <li>; a <ul> may only contain <li> (WCAG list rule).
            const li = document.createElement('li');
            li.className = 'sidebar-empty';
            const msg = document.createElement('p');
            msg.className = 'state-msg state-empty';
            msg.textContent = t('solidchat.emptyList');
            const cta = document.createElement('button');
            cta.type = 'button';
            cta.className = 'state-cta';
            cta.textContent = t('solidchat.new');
            cta.addEventListener('click', () => document.getElementById?.('solidchat-new-btn')?.click());
            li.append(msg, cta);
            listEl.appendChild(li);
            return;
        }
        for (const c of convs) {
            const li = document.createElement('li');
            const item = document.createElement('button');
            item.className = 'solidchat-item';
            item.type = 'button';
            item.dataset.id = c.id;
            const title = document.createElement('span');
            title.className = 'solidchat-item-title';
            title.textContent = c.title || shortWebId(c.id);   // textContent: safe
            const role = document.createElement('span');
            role.className = 'solidchat-item-role';
            role.textContent = t(c.role === 'host' ? 'solidchat.role.hosting' : 'solidchat.role.joined');
            item.append(title, role);
            item.addEventListener('click', () => onOpen && onOpen(c.id));
            li.appendChild(item);
            listEl.appendChild(li);
        }
    }

    /** Render a message list into `feedEl`. Author + body via textContent. */
    function renderMessages(feedEl, msgs) {
        if (!feedEl) return;
        const me = getMyWebId();
        feedEl.innerHTML = '';
        for (const m of msgs || []) {
            const row = document.createElement('div');
            row.className = 'solidchat-msg' + (m.from_webid && m.from_webid === me ? ' mine' : '');
            row.dataset.mid = m.message_id || '';
            const author = document.createElement('span');
            author.className = 'solidchat-author';
            author.textContent = m.from_display_name || shortWebId(m.from_webid);   // safe
            const body = document.createElement('span');
            body.className = 'solidchat-body';
            body.textContent = m.content || '';                                     // safe (plaintext, not markdown)
            row.append(author, body);
            feedEl.appendChild(row);
        }
    }

    /**
     * Open a conversation: load its history into `feedEl`, then subscribe for
     * live updates, appending new messages as they arrive. Returns when the
     * initial load is done.
     */
    async function openConversation(id, feedEl) {
        _clearSub();
        _openId = id;
        const initial = await model.loadConversation(id, 7);
        if (_openId !== id) return;          // switched away during the load
        renderMessages(feedEl, initial);
        _unsub = model.subscribeConversation(id, (fresh) => {
            if (_openId !== id) return;
            for (const m of fresh) {
                if (feedEl.querySelector(`[data-mid="${cssEscape(m.message_id)}"]`)) continue;
                appendMessage(feedEl, m);
            }
        }, { intervalMs: 5000, days: 1 });
    }

    function appendMessage(feedEl, m) {
        const me = getMyWebId();
        const row = document.createElement('div');
        row.className = 'solidchat-msg' + (m.from_webid === me ? ' mine' : '');
        row.dataset.mid = m.message_id || '';
        const author = document.createElement('span');
        author.className = 'solidchat-author';
        author.textContent = m.from_display_name || shortWebId(m.from_webid);
        const body = document.createElement('span');
        body.className = 'solidchat-body';
        body.textContent = m.content || '';
        row.append(author, body);
        feedEl.appendChild(row);
    }

    function cssEscape(s) {
        return String(s || '').replace(/["\\\]]/g, '\\$&');
    }

    async function send(id, text, feedEl) {
        const ok = await model.sendMessage(id, text);
        if (ok) {
            // Optimistically show our own message; the poll will dedup by id.
            appendMessage(feedEl, { message_id: '', from_webid: getMyWebId(), content: String(text).trim() });
        }
        return ok;
    }

    async function host(title, participantWebIds) {
        const conv = await model.hostConversation({ title, participantWebIds });
        if (conv) showToast(t('solidchat.created'));
        return conv;
    }

    async function join(url, title) {
        const conv = await model.joinConversation(url, { title });
        if (conv) showToast(t('solidchat.joined'));
        return conv;
    }

    /**
     * Discover the chats a WebID hosts and render them into `listEl` as joinable
     * items. Titles/WebIDs are foreign data, rendered textContent
     * only. Clicking a result joins via the existing join() path.
     */
    async function discover(webId, listEl, onJoined) {
        if (!listEl) return;
        listEl.innerHTML = '';
        let results = [];
        try { results = await model.discoverChats(webId); } catch { results = []; }
        if (!results.length) {
            const li = document.createElement('li');
            li.className = 'solidchat-empty';
            li.textContent = t('solidchat.noChatsFound');
            listEl.appendChild(li);
            return;
        }
        for (const r of results) {
            const li = document.createElement('li');
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'solidchat-item';
            const titleEl = document.createElement('span');
            titleEl.className = 'solidchat-item-title';
            titleEl.textContent = r.title || shortWebId(r.container);   // textContent: safe
            item.appendChild(titleEl);
            item.addEventListener('click', async () => {
                const conv = await join(r.container, r.title || shortWebId(r.container));
                if (conv && onJoined) onJoined(conv);
            });
            li.appendChild(item);
            listEl.appendChild(li);
        }
    }

    /**
     * Fill a <datalist> with the user's contacts so the discover input offers
     * them by name. value = WebID (what gets inserted), the
     * label shows the contact's name. Foreign data set via value/label
     * properties, never innerHTML, so a hostile contact name cannot inject.
     */
    async function populateContacts(datalistEl) {
        if (!datalistEl) return;
        let contacts = [];
        try { contacts = await model.listContacts(); } catch { contacts = []; }
        datalistEl.innerHTML = '';
        for (const c of contacts) {
            if (!c || !c.webid) continue;
            const opt = document.createElement('option');
            opt.value = c.webid;                                 // inserted value (safe)
            opt.label = c.name || shortWebId(c.webid);           // shown hint (safe)
            datalistEl.appendChild(opt);
        }
    }

    /**
     * Render pending inbox invitations into `listEl`. Each row shows
     * the sender and chat title (foreign data, textContent only) with Accept and
     * Dismiss. Accept joins and calls onAccepted(conv); both clear the row. The
     * inbox is public-Append, so the `actor` cannot be trusted on its own: unless
     * inviteActorVerified holds (actor and container share an origin) the sender is
     * marked Unverified and the row carries solidchat-invite-unverified.
     */
    async function renderInvitations(listEl, onAccepted) {
        if (!listEl) return;
        listEl.innerHTML = '';
        let invites = [];
        try { invites = await model.listInvitations(); } catch { invites = []; }
        if (!invites.length) {
            const li = document.createElement('li');
            li.className = 'solidchat-empty';
            li.textContent = t('solidchat.noInvites');
            listEl.appendChild(li);
            return;
        }
        for (const inv of invites) {
            const li = document.createElement('li');
            li.className = 'solidchat-invite';
            const label = document.createElement('span');
            label.className = 'solidchat-invite-label';
            const verified = inviteActorVerified(inv.from, inv.container);
            let who = shortWebId(inv.from) || 'someone';
            if (!verified) {                                     // public-Append inbox: actor unproven
                who = `${who} (${t('voice.unverified')})`;
                li.classList.add('solidchat-invite-unverified');
            }
            label.textContent = t('solidchat.inviteFrom', { title: inv.title || shortWebId(inv.container), who });   // textContent: safe
            const accept = document.createElement('button');
            accept.type = 'button';
            accept.className = 'solidchat-invite-accept';
            accept.textContent = t('btn.accept');
            accept.addEventListener('click', async () => {
                const conv = await model.acceptInvitation(inv);
                li.remove();
                if (conv && onAccepted) onAccepted(conv);
            });
            const dismiss = document.createElement('button');
            dismiss.type = 'button';
            dismiss.className = 'solidchat-invite-dismiss';
            dismiss.textContent = t('btn.dismiss');
            dismiss.addEventListener('click', async () => {
                await model.dismissInvitation(inv);
                li.remove();
            });
            li.append(label, accept, dismiss);
            listEl.appendChild(li);
        }
    }

    function close() { _clearSub(); _openId = null; }

    return {
        renderList, renderMessages, openConversation, send, host, join, discover,
        populateContacts, renderInvitations, close, shortWebId,
    };
}

export { shortWebId };
