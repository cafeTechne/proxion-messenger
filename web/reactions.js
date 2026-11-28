// reactions.js — emoji reactions and the emoji picker.
//
// A factory. Reassignable host state (socket, activeView, selfWebId) is read
// live via getters. messageReactions is host-owned shared state (the message
// loader in main.js also populates it) so it is injected by reference through
// getMessageReactions() and mutated in place — it is never reassigned wholesale.
// lastEmojiMsgId is owned entirely by this cluster, so it lives in `state`.
// The returned functions are destructured into same-named bindings in main.js.
import { podWriteReactions, podWriteReactionAction, podWriteReactionActionAt } from './pod.js';
import { t, tn } from './i18n.js';
import { pollVoteChange } from './polls.js';
import { icon } from './icons.js';

// resolveName(webid) -> display name or "" (the same resolver the typing
// indicator uses); it names the reactors in each pill's tooltip.
//
// DM reactions to a keyed peer are E2E-sealed (e2e-secondary.js):
// sealReaction(view, messageId, emoji) returns the fields to send (an opaque
// token in `emoji` plus the sealed header), null when no sealing applies, or
// throws (nothing is sent, onSealFailed() is called). wireEmoji(messageId,
// emoji) names our own reaction for remove_reaction (its token, if sealed).
// send (optional): queues reactions while offline (connection.js
// socketSendOrQueue) so they go out on reconnect instead of being dropped.
export function createReactions({ getSocket = () => null, getActiveView, getSelfWebId, getMessageReactions, getRoomEmojiMap, getMessageTs, getRemoteRoom, resolveName, sealReaction, wireEmoji, onSealFailed, send = null, canReact = () => true, onUnavailable = () => {}, saveReaction = null, getPodReactions = () => null, onSaveFailed = () => {}, getSessionId = getSelfWebId, canVotePoll = canReact, saveVote = null, getPollState = () => null, onVoteFailed = () => {}, getViewRevision = () => 0 }) {
    const state = { lastEmojiMsgId: null };
    const pending = new Map();
    let epoch = 0, pickerEpoch = 0;
    function capture(permission = canReact) {
        const view = { ...getActiveView() }, session = getSessionId(), actor = getSelfWebId();
        const socket = getSocket(), revision = getViewRevision(), stamp = epoch;
        return { view, session, current: () => stamp === epoch && session === getSessionId()
            && actor === getSelfWebId() && socket === getSocket() && revision === getViewRevision()
            && view.id === getActiveView()?.id && view.type === getActiveView()?.type
            && (view.peerWebid || view.peerDid || '') === (getActiveView()?.peerWebid || getActiveView()?.peerDid || '') && permission() };
    }
    function closePicker() {
        pickerEpoch++;
        const picker = document.getElementById('emoji-picker');
        if (picker) picker.style.display = 'none';
        state.lastEmojiMsgId = null; state._pickerView = null; state._pickerContext = null;
    }
    function reset() { epoch++; closePicker(); state._emojiOpener = null; failedVotes.clear(); }

    function _savePodReaction(view, mid, emoji, add) {
        if (!saveReaction) return null;
        const operation = capture(), session = operation.session;
        const key = JSON.stringify([session, view.type, view.id, mid, emoji, add]);
        if (pending.has(key)) return pending.get(key);
        let saving;
        try { saving = saveReaction(view, mid, emoji, add); }
        catch { saving = Promise.resolve({ ok: false }); }
        if (!saving) return null;
        const task = Promise.resolve(saving).catch(() => ({ ok: false })).then(result => {
            const current = getActiveView();
            if (!result?.ok && result?.reason !== 'account_changed' && operation.current() && current?.id === view.id && current?.type === view.type) onSaveFailed(result);
            return result;
        }).finally(() => { if (pending.get(key) === task) pending.delete(key); });
        pending.set(key, task);
        return task;
    }

    const pendingVotes = new Map(), failedVotes = new Map();
    const voteKey = (view, mid, session = getSessionId()) => JSON.stringify([session, view?.type, view?.id, mid]);
    function _savePodVote(view, mid, choice, expectedRevision = null) {
        if (!saveVote) return null;
        const operation = capture(canVotePoll), session = operation.session, key = voteKey(view, mid, session);
        if (pendingVotes.has(key)) return pendingVotes.get(key);
        const revision = expectedRevision || getPollState(mid)?.poll_revision;
        let saving;
        try { saving = revision ? saveVote(view, mid, choice, revision) : saveVote(view, mid, choice); }
        catch { saving = Promise.resolve({ ok: false }); }
        if (!saving) return null;
        const current = operation.current;
        const task = Promise.resolve(saving).catch(() => ({ ok: false })).then(result => {
            if (result?.ok) failedVotes.delete(key);
            else if (current() && result?.reason !== 'account_changed') {
                if (!['poll_changed', 'deleted', 'invalid_poll'].includes(result?.reason)) failedVotes.set(key, { choice, revision: result?.pollRevision || revision });
                else failedVotes.delete(key);
                onVoteFailed(result);
            }
            return result;
        }).finally(() => {
            if (pendingVotes.get(key) === task) pendingVotes.delete(key);
            if (current()) renderReactions(mid);
        });
        pendingVotes.set(key, task);
        renderReactions(mid);
        return task;
    }

    function _canAct() {
        if (canReact()) return true;
        onUnavailable();
        return false;
    }

    // R60A: a reaction key like ":name:" refers to the room's custom emoji.
    // Returns the map entry or null. Safe by construction: the key must match
    // the strict name charset AND exist in the server-validated room map.
    function _customEntryFor(key) {
        const m = /^:([a-z0-9_]{2,32}):$/.exec(key || '');
        if (!m) return null;
        const map = getRoomEmojiMap?.() || {};
        return map[m[1]] || null;
    }

    function handleReactionEvent(event, action) {
        const { message_id, emoji, from_webid } = event;
        const messageReactions = getMessageReactions();
        if (!messageReactions[message_id]) messageReactions[message_id] = {};
        if (!messageReactions[message_id][emoji]) messageReactions[message_id][emoji] = [];

        if (action === "add") {
            if (!messageReactions[message_id][emoji].includes(from_webid)) {
                messageReactions[message_id][emoji].push(from_webid);
            }
        } else {
            messageReactions[message_id][emoji] = messageReactions[message_id][emoji].filter(w => w !== from_webid);
        }
        // D3: animate the pill that was just added (not on initial message render).
        renderReactions(message_id, action === "add" ? emoji : null);
        // Pod: persist reaction state (only the acting user writes to their own pod)
        const activeView = getActiveView();
        if (!event.pod_change && activeView && activeView.type === 'local_room') {
            podWriteReactions(activeView.id, message_id, messageReactions[message_id] || {}).catch(() => {});
            // R101: also mirror this reaction into the Long Chat day file as a
            // schema:LikeAction so other Solid apps see it. Needs the message's
            // timestamp to build its pod IRI; a no-op if we do not have it.
            const ts = getMessageTs?.(message_id);
            if (ts) {
                // A joined room lives on the owner's pod; write the LikeAction into
                // their container so participants actually see it (the self-pod
                // wrapper would mirror it into the reactor's own pod, unseen).
                const _rr = getRemoteRoom?.(activeView.id);
                (_rr ? podWriteReactionActionAt(_rr.container, message_id, ts, emoji, from_webid, action === 'add')
                     : podWriteReactionAction(activeView.id, message_id, ts, emoji, from_webid, action === 'add'))
                    .catch(() => {});
            }
        }
    }

    // Comma list of who reacted ("You, Alice, Bob"), at most 10 names.
    function reactorNames(webids) {
        const self = getSelfWebId();
        const names = (webids || []).map(w => (w && w === self) ? t('reaction.you')
            : ((resolveName && resolveName(w)) || String(w || "").slice(0, 16)));
        if (names.length > 10) {
            return t('reaction.namesMore', { names: names.slice(0, 10).join(", "), count: names.length - 10 });
        }
        return names.join(", ");
    }

    function renderReactions(mid, animateEmoji) {
        const container = document.getElementById(`reactions-${mid}`);
        if (!container) return;
        const messageReactions = getMessageReactions();
        const selfWebId = getSelfWebId();
        const interactive = canReact();
        const podState = getPodReactions(mid);
        if (podState !== null) messageReactions[mid] = podState;
        const reacts = messageReactions[mid] || {};
        container.innerHTML = "";
        // A poll's votes are shown on its own option buttons, not as pills.
        const pollKeys = _renderPollCounts(container, reacts, selfWebId, mid);
        let shown = 0;
        Object.keys(reacts).forEach(emoji => {
            const count = reacts[emoji].length;
            if (count === 0 || pollKeys.has(emoji)) return;
            const alreadyReacted = !!(selfWebId && reacts[emoji].includes(selfWebId));
            const span = document.createElement("span");
            span.className = "reaction" + (alreadyReacted ? " active" : "") +
                (emoji === animateEmoji ? " reaction-anim" : "");
            // A11y: expose each pill as a toggle button whose aria-pressed reflects
            // whether the CURRENT user has reacted with this emoji, and make it
            // keyboard-focusable. (Guarded for the DOM stubs used in unit tests.)
            if (typeof span.setAttribute === "function") {
                span.setAttribute("role", interactive ? "button" : "img");
                if (interactive) span.setAttribute("aria-pressed", alreadyReacted ? "true" : "false");
                const label = t('reaction.by', { emoji, names: reactorNames(reacts[emoji]) });
                span.setAttribute("aria-label", label);
                span.title = label;
            }
            span.tabIndex = interactive ? 0 : -1;
            // R60A: ":name:" keys render the room's custom emoji image (safe:
            // createElement + server-validated map, no innerHTML). Members
            // whose map lacks the name see the literal key — still readable.
            const _custom = _customEntryFor(emoji);
            if (_custom) {
                const img = document.createElement("img");
                img.className = "custom-emoji";
                img.src = `data:${_custom.mime};base64,${_custom.data_b64}`;
                img.alt = emoji;
                span.appendChild(img);
                span.appendChild(document.createTextNode(` ${count}`));
            } else {
                span.innerText = `${emoji} ${count}`;
            }
            const toggle = () => alreadyReacted ? removeReaction(emoji, mid) : addEmoji(emoji, mid);
            if (interactive) span.onclick = toggle;
            // Keyboard: Enter / Space activate the pill like a button.
            if (interactive && typeof span.addEventListener === "function") {
                span.addEventListener("keydown", (e) => {
                    if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
                        e.preventDefault();
                        toggle();
                    }
                });
            }
            container.appendChild(span);
            shown++;
        });
        // A small "add reaction" pill at the end of a non-empty row opens the
        // same picker as the hover bar's react button.
        if (shown > 0 && interactive) {
            const add = document.createElement("button");
            add.className = "reaction reaction-add";
            if (typeof add.setAttribute === "function") {
                add.setAttribute("type", "button");
                add.setAttribute("aria-label", t('reaction.add'));
            }
            add.title = t('reaction.add');
            add.innerHTML = icon('face-smile', { size: 14 }) + '<span aria-hidden="true">+</span>';
            add.onclick = (e) => {
                if (e && typeof e.stopPropagation === "function") e.stopPropagation();
                const r = typeof add.getBoundingClientRect === "function" ? add.getBoundingClientRect() : { left: 0, top: 0 };
                togglePicker(mid, r.left, r.top);
            };
            container.appendChild(add);
        }
    }

    // Fills in the poll card next to `container` (if any): per-option count,
    // a proportional bar, aria-pressed for your own vote, and the total.
    // Returns the set of emoji keys that are poll options.
    function _renderPollCounts(container, reacts, selfWebId, mid) {
        const card = typeof container.parentElement?.querySelector === "function"
            ? container.parentElement.querySelector(".poll-card") : null;
        if (!card) return new Set();
        const btns = [...card.querySelectorAll(".poll-opt[data-emoji]")];
        const counts = btns.map(b => (reacts[b.dataset.emoji] || []).length);
        const total = counts.reduce((a, b) => a + b, 0);
        const supported = canVotePoll(), saving = pendingVotes.has(voteKey(getActiveView?.(), mid));
        const voting = supported && !saving;
        card.setAttribute?.('aria-busy', String(saving));
        card.querySelector('.poll-retry')?.remove?.();
        const failed = failedVotes.get(voteKey(getActiveView?.(), mid));
        if (failed && !saving && supported) {
            const retry = document.createElement('button');
            retry.type = 'button'; retry.className = 'poll-retry link-btn'; retry.textContent = t('poll.retryVote');
            const view = { ...getActiveView() }, session = getSessionId();
            retry.onclick = () => {
                if (session === getSessionId() && getActiveView()?.id === view.id && getActiveView()?.type === view.type) return _savePodVote(view, mid, failed.choice, failed.revision);
            };
            card.querySelector('.poll-foot')?.appendChild?.(retry);
        }
        btns.forEach((b, i) => {
            b.disabled = !voting;
            b.setAttribute("aria-disabled", String(!voting));
            const voters = reacts[b.dataset.emoji] || [];
            b.setAttribute("aria-pressed", selfWebId && voters.includes(selfWebId) ? "true" : "false");
            b.querySelector(".poll-opt-count").textContent = counts[i] ? String(counts[i]) : "";
            b.querySelector(".poll-opt-bar").style.width = total ? `${Math.round(100 * counts[i] / total)}%` : "0";
            const names = voters.length ? reactorNames(voters) : "";
            b.title = voting ? names : t(saving ? 'poll.saving' : 'poll.unavailable') + (names ? ' · ' + names : '');
        });
        const hint = card.querySelector(".poll-hint");
        if (hint) hint.textContent = saving ? t('poll.saving') : supported
            ? (total ? tn('poll.votes', total) : t(getPollState(mid)?.poll_votes_reset ? 'poll.changed' : 'poll.voteHint'))
            : (total ? tn('poll.votes', total) + ' · ' : '') + t('poll.unavailable');
        return new Set(btns.map(b => b.dataset.emoji));
    }

    // One vote per person: moves or clears your keycap reaction.
    function votePoll(msgId, emoji) {
        if (!canVotePoll()) { onUnavailable(); return; }
        if (!msgId || !emoji) return;
        const reacts = getMessageReactions()[msgId] || {};
        const view = getActiveView();
        if (!view) return;
        if (!pendingVotes.has(voteKey(view, msgId))) failedVotes.delete(voteKey(view, msgId));
        const saving = _savePodVote({ ...view }, msgId, (reacts[emoji] || []).includes(getSelfWebId()) ? '' : emoji);
        if (saving) return saving;
        const { add, remove } = pollVoteChange(reacts, emoji, getSelfWebId());
        remove.forEach(e => removeReaction(e, msgId));
        if (add) addEmoji(add, msgId);
    }

    function togglePicker(msgId, x, y) {
        if (!_canAct()) return;
        const picker = document.getElementById("emoji-picker");
        if (state.lastEmojiMsgId === msgId && picker.style.display === "grid") {
            closePicker();
            return;
        }
        const stamp = ++pickerEpoch, operation = capture();
        state._pickerContext = operation;
        state.lastEmojiMsgId = msgId;
        state._pickerView = { ...getActiveView() };
        state._pickerSession = getSessionId();
        // R60A: rebuild the active room's custom emoji entries on each open.
        if (typeof picker.querySelectorAll === "function") {
            picker.querySelectorAll(".custom-entry").forEach(el => el.remove());
            const map = getRoomEmojiMap?.() || {};
            for (const name of Object.keys(map).sort().reverse()) {   // prepend keeps a→z
                const b = document.createElement("button");
                b.className = "custom-entry";
                b.setAttribute("role", "menuitem");
                b.setAttribute("aria-label", ":" + name + ":");
                const img = document.createElement("img");
                img.className = "custom-emoji";
                img.src = `data:${map[name].mime};base64,${map[name].data_b64}`;
                img.alt = "";
                b.appendChild(img);
                b.addEventListener("click", () => addEmoji(":" + name + ":", msgId));
                picker.prepend(b);
            }
        }
        picker.style.display = "grid";
        // Clamp to viewport so picker never clips off-screen on mobile
        const pw = picker.offsetWidth || 160;
        const ph = picker.offsetHeight || 120;
        const clampedLeft = Math.max(8, Math.min(x, window.innerWidth - pw - 8));
        const clampedTop = Math.max(8, y - ph - 8);
        picker.style.right = "auto";
        picker.style.bottom = "auto";
        picker.style.left = `${clampedLeft}px`;
        picker.style.top = `${clampedTop}px`;
        // Keyboard: remember the opener to restore focus to, move focus into the
        // grid, and wire arrow-key navigation + Escape once.
        state._emojiOpener = (typeof document !== "undefined" && document.activeElement) || null;
        if (!picker._kbdWired && typeof picker.addEventListener === "function") {
            picker._kbdWired = true;
            picker.addEventListener("keydown", (e) => {
                const btns = [...picker.querySelectorAll("button")];
                const i = btns.indexOf(document.activeElement);
                const COLS = 4;
                let next = -1;
                if (e.key === "ArrowRight") next = i + 1;
                else if (e.key === "ArrowLeft") next = i - 1;
                else if (e.key === "ArrowDown") next = i + COLS;
                else if (e.key === "ArrowUp") next = i - COLS;
                else if (e.key === "Home") next = 0;
                else if (e.key === "End") next = btns.length - 1;
                else if (e.key === "Escape") {
                    e.preventDefault();
                    closePicker();
                    const opener = state._emojiOpener;
                    if (opener && document.contains(opener)) { try { opener.focus(); } catch { /* gone */ } }
                    return;
                } else return;
                if (next >= 0 && next < btns.length) { e.preventDefault(); btns[next].focus(); }
            });
        }
        if (typeof requestAnimationFrame !== "undefined" && typeof picker.querySelector === "function") {
            requestAnimationFrame(() => { if (stamp === pickerEpoch && operation.current() && picker.style.display === "grid") picker.querySelector("button")?.focus(); });
        }
    }

    function addEmoji(emoji, msgId = null) {
        if (!_canAct()) return;
        const mid = msgId || state.lastEmojiMsgId;
        const picker = document.getElementById("emoji-picker");
        const _pickerWasOpen = picker.style.display !== "none";
        const pickerContext = state._pickerContext;
        closePicker();
        if (_pickerWasOpen && pickerContext && !pickerContext.current()) return;
        // Return focus to the message the picker was opened from (keyboard flow).
        if (_pickerWasOpen && state._emojiOpener && document.contains(state._emojiOpener)) {
            try { state._emojiOpener.focus(); } catch { /* gone */ }
        }

        const activeView = getActiveView();
        // Guard like removeReaction — the thread may have closed while the picker
        // was open; without this activeView.type below throws.
        if (!activeView || !mid) return;
        const operation = capture();
        const saved = _savePodReaction({ ...activeView }, mid, emoji, true);
        if (saved) return saved;
        const payload = {
            cmd: "add_reaction",
            message_id: mid,
            emoji: emoji
        };
        const isDm = activeView.type === "dm" || activeView.type === "local_dm";
        if (isDm) payload.cert_id = activeView.id;
        else payload.room_id = activeView.id;

        if (isDm && sealReaction) {
            return Promise.resolve().then(() => operation.current() ? sealReaction(operation.view, mid, emoji, { current: operation.current }) : null)
                .then((sealed) => _safeSend(sealed ? { ...payload, ...sealed } : payload, operation.current))
                .catch(() => { if (operation.current()) onSealFailed?.(); });
        }
        _safeSend(payload);
    }

    // With a queueing send, hand it over (it waits for the connection).
    // Otherwise only send on an OPEN socket: a raw .send() on a CONNECTING
    // socket throws InvalidStateError and on CLOSING/CLOSED it is discarded.
    function _safeSend(payload, current = () => true) {
        if (!current()) return false;
        try {
            if (send) {
                if (send(payload) === false) throw Error('send_refused');
            } else {
                const socket = getSocket();
                if (!socket || socket.readyState !== 1) throw Error('offline');
                socket.send(JSON.stringify(payload));
            }
            return true;
        } catch { if (current()) onSaveFailed({ reason: 'offline' }); return false; }
    }

    function removeReaction(emoji, msgId) {
        if (!_canAct()) return;
        const activeView = getActiveView();
        if (!activeView) return;
        const saved = _savePodReaction({ ...activeView }, msgId, emoji, false);
        if (saved) return saved;
        const payload = { cmd: "remove_reaction", message_id: msgId, emoji: emoji };
        if (activeView.type === "dm" || activeView.type === "local_dm") {
            payload.cert_id = activeView.id;
            if (wireEmoji) payload.emoji = wireEmoji(msgId, emoji);
        }
        else
            payload.room_id = activeView.id;
        _safeSend(payload);
    }

    return { handleReactionEvent, renderReactions, togglePicker, addEmoji, removeReaction, votePoll, closePicker, reset, state };
}
