// edit.js — in-place message editing: the inline edit input, commit/cancel,
// and applying a server-confirmed message_edited event.
//
// A factory. Reassignable host state (socket, activeView, clientDid) is read
// live via getters. messageMap is host-owned shared state injected by reference
// (the renderer and dispatch also touch it). editingMsgId is cluster-owned and
// lives in `state` — main.js's Escape-key handler reads edit.state.editingMsgId.
// Returned functions are destructured into same-named bindings in main.js.
import { getLocale, t } from './i18n.js';
import { supportsFieldSizing } from './util.js';

// sealEdit(view, messageId, text) (optional): for a DM with a keyed peer,
// returns the E2E-sealed fields that replace the plaintext `content`; null when
// the view needs no sealing; throws when sealing failed, and then nothing is
// sent and onSealFailed() is called.
// send (optional): queues the command while offline (connection.js
// socketSendOrQueue) instead of dropping it into a closed socket.
export function createEdit({ getSocket, getActiveView, getClientDid, getMessageMap, sealEdit, sealRoomEdit = null, onSealFailed, send = null, saveEdit = null, canEdit = () => true, onEditFailed = () => {}, refreshEditedMessage = null, getScope = () => '' }) {
    const state = { editingMsgId: null };
    let epoch = 0;
    function capture() {
        const view = { ...getActiveView() }, scope = getScope(), socket = getSocket(), actor = getClientDid(), stamp = epoch;
        return { view, current: () => stamp === epoch && scope === getScope() && socket === getSocket()
            && actor === getClientDid() && view.id === getActiveView()?.id && view.type === getActiveView()?.type
            && (view.peerWebid || '') === (getActiveView()?.peerWebid || '') && canEdit() };
    }
    function reset() {
        if (state.editingMsgId && state._context?.current()) cancelEdit(state.editingMsgId);
        else {
            epoch++; state.editingMsgId = null; state._input = null;
            state._saving = null; state._origTextEl = null; state._context = null;
        }
    }

    // Grow the edit box with its content, up to about 40% of the viewport.
    // Where CSS field-sizing: content is supported, style.css does it.
    function _autoGrow(ta) {
        if (supportsFieldSizing()) return;
        ta.style.height = "auto";
        const cap = typeof window !== "undefined" && window.innerHeight ? Math.round(window.innerHeight * 0.4) : 320;
        ta.style.height = Math.min(ta.scrollHeight || 0, cap) + "px";
    }

    // When the editor that is going away has focus, hand focus back to the
    // composer (the usual place to continue after ArrowUp, edit, Enter).
    function _refocusComposerIf(inp) {
        if (typeof document.activeElement === "undefined" || document.activeElement !== inp) return;
        const c = document.getElementById("message-input");
        if (c && typeof c.focus === "function") c.focus();
    }

    function startEdit(msgId) {
        if (!canEdit()) return;
        const msgEl = document.getElementById(`msg-${msgId}`);
        if (!msgEl) return;
        if (state.editingMsgId && state.editingMsgId !== msgId) {
            cancelEdit(state.editingMsgId);
        }
        const textEl = msgEl.querySelector(".msg-text") || msgEl.querySelector(".poll-card");
        if (!textEl) return;
        epoch++;
        const original = getMessageMap()[msgId]?.content ?? textEl.innerText;
        state.editingMsgId = msgId;
        // Multi-line editor: Enter saves, Shift+Enter adds a newline, Escape
        // cancels. Enter that confirms an IME candidate is left to the IME.
        const inp = document.createElement("textarea");
        inp.className = "edit-input";
        inp.rows = 1;
        inp.value = original;
        inp.setAttribute("dir", "auto");
        inp.setAttribute("aria-label", t('msg.editLabel'));
        // Visible Save and Cancel under the editor, plus the key hint: the keys
        // were the only way out before, and a touch keyboard has no Escape.
        const actions = document.createElement("div");
        actions.className = "edit-actions";
        const hint = document.createElement("span");
        hint.className = "edit-hint";
        hint.textContent = t('msg.editHint');
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "edit-cancel-btn";
        cancelBtn.textContent = t('btn.cancel');
        cancelBtn.onclick = () => cancelEdit(msgId);
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "edit-confirm-btn";
        confirmBtn.textContent = t('btn.save');
        confirmBtn.setAttribute("aria-label", t('msg.saveEdit'));
        confirmBtn.onclick = () => commitEdit(msgId, inp.value);
        actions.appendChild(hint);
        actions.appendChild(cancelBtn);
        actions.appendChild(confirmBtn);
        inp.onkeydown = (e) => {
            // Keys typed here belong to the editor: the feed's list navigation
            // (arrows, Space, Enter open the message menu) must not see them.
            if (typeof e.stopPropagation === "function") e.stopPropagation();
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                commitEdit(msgId, inp.value);
            } else if (e.key === "Escape") {
                // Handled here (propagation is stopped above), so the
                // document-level Escape (dialogs, reply bar) does not also fire.
                e.preventDefault();
                cancelEdit(msgId);
            }
        };
        inp.oninput = () => _autoGrow(inp);
        state._origTextEl = textEl;
        state._original = original;
        state._context = capture();
        state._view = state._context.view;
        state._revision = getMessageMap()[msgId]?.revision_id || "";
        state._input = inp;
        state._saving = null;
        textEl.replaceWith(inp);
        inp.after(actions);
        _autoGrow(inp);
        inp.focus();
        if (typeof inp.setSelectionRange === "function") inp.setSelectionRange(inp.value.length, inp.value.length);
    }

    async function commitEdit(msgId, newContent) {
        const socket = getSocket(), activeView = getActiveView();
        if ((!socket && !send) || !activeView || !newContent.trim() || !canEdit()) return false;
        if (state._saving || (state.editingMsgId && state.editingMsgId !== msgId)) return false;
        const context = state._context || capture();
        if (!context.current()) return false;
        const view = context.view, input = state._input, token = {};
        const current = () => context.current() && state._saving === token;
        state._saving = token;
        if (input) input.disabled = true;
        try {
            if (saveEdit) {
                const pending = saveEdit(view, msgId, newContent.trim(), state._revision || '');
                if (pending) {
                    let result;
                    try { result = await pending; } catch { result = { ok: false }; }
                    if (!current()) return false;
                    if (!result?.ok || !result.message) { onEditFailed(result || { ok: false }); return false; }
                    cancelEdit(msgId);
                    handleMessageEdited({ message_id: msgId, new_content: result.message.content,
                        edited_at: result.message.edited_at, revision_id: result.message.revision_id });
                    return true;
                }
            }
            const local = view.local || view.type === 'local_room' || view.type === 'local_dm';
            let payload = local
                ? { cmd: 'edit_local_message', message_id: msgId, thread_id: view.id, content: newContent.trim(), from_webid: getClientDid() }
                : { cmd: 'edit_message', message_id: msgId, content: newContent.trim(),
                    ...(view.type === 'dm' ? { cert_id: view.id } : { room_id: view.id }) };
            if ((view.type === 'dm' || view.type === 'local_dm') && sealEdit) {
                let sealed;
                try { sealed = await sealEdit(view, msgId, payload.content); }
                catch { if (current()) onSealFailed?.(); return false; }
                if (!current()) return false;
                if (sealed) payload = { ...payload, ...sealed };
            }
            if (local && view.type !== 'local_dm' && sealRoomEdit) {
                try { payload = { ...payload, content: await sealRoomEdit(view, msgId, payload.content) }; }
                catch { if (current()) onSealFailed?.(); return false; }
            }
            if (!current()) return false;
            if (!send && socket.readyState !== 1) { onEditFailed({ reason: 'offline' }); return false; }
            const admitted = send ? send(payload) : socket.send(JSON.stringify(payload));
            if (admitted === false) { onEditFailed({ reason: 'offline' }); return false; }
            // Optimistic display follows successful send/queue admission only.
            state.editingMsgId = null;
            const msgEl = document.getElementById(`msg-${msgId}`);
            if (msgEl) {
                const inp = msgEl.querySelector('.edit-input');
                if (inp) {
                    _refocusComposerIf(inp);
                    const span = document.createElement('span');
                    span.className = 'msg-text'; span.setAttribute('dir', 'auto');
                    span.innerText = newContent.trim(); inp.replaceWith(span);
                    const moved = state._origTextEl?.querySelectorAll?.('.edited-badge, .read-receipt, .relay-pending-badge, .relay-delivered, .relay-read');
                    if (moved?.length) span.after(...moved);
                }
                msgEl.querySelector('.edit-actions')?.remove();
            }
            state._origTextEl = null; state._input = null; state._context = null;
            return true;
        } catch {
            if (current()) onEditFailed({ ok: false });
            return false;
        } finally {
            if (state._saving === token) { state._saving = null; if (input) input.disabled = false; }
        }
    }

    // Put the message text back as it was. `original` is only used when the
    // rendered element was not kept (it normally is, markdown intact).
    function cancelEdit(msgId, original) {
        epoch++;
        const msgEl = document.getElementById(`msg-${msgId}`);
        if (msgEl) {
            const inp = msgEl.querySelector(".edit-input");
            if (inp) {
                _refocusComposerIf(inp);
                let restore = state._origTextEl;
                if (!restore) {
                    restore = document.createElement("span");
                    restore.className = "msg-text";
                    restore.innerText = original ?? state._original ?? "";
                }
                const latest = getMessageMap()[msgId]?.content;
                if (latest != null && latest !== state._original) restore.innerText = latest;
                inp.replaceWith(restore);
            }
            msgEl.querySelector(".edit-actions")?.remove();
        }
        state._origTextEl = null;
        state.editingMsgId = null;
        state._input = null;
        state._context = null;
        state._saving = null;
        refreshEditedMessage?.(msgId);
    }

    function handleMessageEdited(event) {
        // The buffered copy first: a message paged out of the feed is drawn
        // from it again when the reader scrolls back.
        const messageMap = getMessageMap();
        if (messageMap[event.message_id]) {
            messageMap[event.message_id].content = event.new_content;
            messageMap[event.message_id].edited_at = event.edited_at;
            if (event.revision_id) messageMap[event.message_id].revision_id = event.revision_id;
        }
        if (state.editingMsgId === event.message_id) return;
        if (refreshEditedMessage?.(event.message_id)) return;
        const msgEl = document.getElementById(`msg-${event.message_id}`);
        if (!msgEl) return;
        let textEl = msgEl.querySelector(".msg-text");
        if (!textEl) {
            textEl = document.createElement("span");
            textEl.className = "msg-text";
            msgEl.appendChild(textEl);
        }
        textEl.innerText = event.new_content;
        let tag = msgEl.querySelector(".edited-tag");
        if (!tag) {
            tag = document.createElement("span");
            tag.className = "edited-tag";
            textEl.after(tag);
        }
        const editedTime = event.edited_at ? new Date(event.edited_at).toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" }) : "";
        tag.innerText = editedTime ? t('msg.editedAt', { time: editedTime }) : t('msg.edited');
    }

    return { startEdit, commitEdit, cancelEdit, handleMessageEdited, reset, state };
}
