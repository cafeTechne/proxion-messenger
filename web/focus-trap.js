// focus-trap.js — centralized modal a11y: focus restore + Tab-trapping.
//
// The app has ~20 modals, all toggled by flipping style.display between
// "flex" and "none" (a few, like #integrations-modal, are created on the
// fly). Rather than retrofit every open/close site, we observe the DOM: when
// a dialog becomes visible we (1) remember what had focus, (2) move focus to
// the first focusable control inside it, (3) trap Tab within it and (4) make
// the rest of the page inert. When it hides again we restore focus to wherever
// it was.
//
// Self-contained: installFocusTrap() wires a single MutationObserver and
// returns nothing. Idempotent — calling twice is a no-op after the first.

const FOCUSABLE = [
    'a[href]', 'button:not([disabled])', 'input:not([disabled])',
    'select:not([disabled])', 'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
].join(',');

// Matches every modal and non-modal dialog panel in the app: role=dialog is
// the canonical marker; the id suffix catches the handful created without it.
const MODAL_SEL = '[role="dialog"], [id$="-modal"]';

// Dialogs trap focus and make the rest of the app inert. Non-modal panels
// (slide-over drawers, popovers) carry aria-modal="false": they get focus
// entry, Escape and focus restoration without trapping Tab.
export function isModalDialog(el) {
    if (!el || typeof el.getAttribute !== 'function') return false;
    return el.getAttribute('aria-modal') !== 'false';
}

// Whether a control is actually rendered and reachable. Its own computed
// display is not enough: a checkbox inside a hidden <label> computes to
// display:inline-block, and counting it as the trap's first stop sent focus to
// <body> on open (a hidden element cannot take focus) so Tab never reached the
// dialog's buttons. Walk every ancestor for hidden / inert / display:none, and
// check visibility on the element itself (it inherits). A dialog stacked under
// another one is inert but still open, so modal checks pass inert:false.
// getStyle is injectable for tests (default: getComputedStyle).
export function isVisible(el, getStyle = (n) => getComputedStyle(n), { inert = true } = {}) {
    if (!el || (typeof el.isConnected === 'boolean' && !el.isConnected)) return false;
    for (let n = el; n && n.nodeType !== 9; n = n.parentElement) {
        if (n.hidden || (inert && n.inert)) return false;
        if (getStyle(n).display === 'none') return false;
    }
    const vis = getStyle(el).visibility;
    return vis !== 'hidden' && vis !== 'collapse';
}

function focusableWithin(modal) {
    return Array.from(modal.querySelectorAll(FOCUSABLE))
        .filter(el => isVisible(el) && el.getAttribute('aria-hidden') !== 'true');
}

// Where focus lands when a dialog opens: a visible control marked
// data-autofocus (a confirm's primary button, so Enter does the expected
// thing), else the first non-close focusable control, else the first control.
export function initialFocusTarget(items) {
    return items.find(el => el.hasAttribute('data-autofocus'))
        || items.find(el => !el.classList?.contains('modal__close'))
        || items[0]
        || null;
}

// ---- Inert background ----
//
// aria-modal alone is not honoured by every screen reader, and it does nothing
// for pointer users clicking through gaps in a scrim. While a dialog is open
// every region that does not hold the topmost dialog gets `inert` (a dialog
// stacked under another one included). Body-level toasts and live regions stay
// live so they are still announced and their buttons still work. Only nodes we
// marked are released, so something inert for another reason stays inert.

const KEEP_LIVE_SEL = '#toast-container, [aria-live], [role="status"], [role="alert"], [role="log"], script, style, template';
const INERT_MARK = 'data-trap-inert';
const inertNodes = new Set();

export function syncBackgroundInert(body, top) {
    if (!body || typeof body.querySelectorAll !== 'function') return;
    // Siblings of the top dialog and of each of its ancestors up to <body>:
    // that is everything except the dialog itself, even when it sits inside
    // #app (the meme dialog does).
    const want = new Set();
    for (let n = top; n && n !== body && n.parentElement; n = n.parentElement) {
        for (const sib of Array.from(n.parentElement.children)) {
            if (sib !== n && !sib.matches(KEEP_LIVE_SEL)) want.add(sib);
        }
    }
    for (const el of new Set([...inertNodes, ...body.querySelectorAll(`[${INERT_MARK}]`)])) {
        if (!want.has(el)) { el.inert = false; el.removeAttribute(INERT_MARK); inertNodes.delete(el); }
    }
    for (const el of want) {
        if (!el.inert) { el.inert = true; el.setAttribute(INERT_MARK, ''); inertNodes.add(el); }
    }
}

// ---- Focus trap and restore ----
//
// One entry per open dialog, in opening order, each with the element that had
// focus when it opened. Closing a dialog returns focus to its own opener (the
// button inside Settings that opened a confirm, say), so a stack of dialogs
// unwinds the way it was built.

const _stack = [];
let installed = false;
let _release = null;

function _focus(el) {
    if (el && typeof el.focus === 'function') {
        try { el.focus(); } catch { /* detached */ }
    }
}

function _isDisplayNone(el) {
    return !!(el.hidden || (el.style && el.style.display === 'none'));
}

// Close a dialog with focus moved out first: background live again, focus back
// on the opener, then hide. Hiding first would leave focus inside a hidden
// subtree for a moment, where browsers drop it to <body>.
export function closeDialog(modal) {
    if (!modal) return;
    if (_release) _release(modal);
    modal.style.display = 'none';
}

export function installFocusTrap() {
    if (installed || typeof document === 'undefined') return;
    installed = true;

    const top = () => (_stack.length ? _stack[_stack.length - 1].modal : null);
    const topModal = () => {
        for (let i = _stack.length - 1; i >= 0; i--) {
            if (isModalDialog(_stack[i].modal)) return _stack[i].modal;
        }
        return null;
    };

    function onKeydown(e) {
        const trapped = top();
        if (e.key !== 'Tab' || !trapped || !isModalDialog(trapped)) return;
        const items = focusableWithin(trapped);
        if (!items.length) { e.preventDefault(); return; }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        // If focus has escaped the modal entirely, pull it back in.
        if (!trapped.contains(active)) {
            e.preventDefault();
            first.focus();
            return;
        }
        if (e.shiftKey && active === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && active === last) {
            e.preventDefault();
            first.focus();
        }
    }
    document.addEventListener('keydown', onKeydown, true);

    function trap(modal) {
        if (top() === modal) return;
        const i = _stack.findIndex(e => e.modal === modal);
        if (i >= 0) _stack.splice(i, 1);
        _stack.push({ modal, opener: document.activeElement });
        syncBackgroundInert(document.body, topModal());
        // Controls may be replaced between the observer and the animation frame.
        requestAnimationFrame(() => {
            if (top() !== modal || !isVisible(modal, undefined, { inert: false })) return;
            const items = focusableWithin(modal);
            // A caller or user may already have chosen another live control.
            if (items.includes(document.activeElement)) return;
            const target = initialFocusTarget(items) || modal;
            if (target === modal && !modal.hasAttribute('tabindex')) modal.tabIndex = -1;
            _focus(target);
        });
    }

    function release(modal) {
        const i = _stack.findIndex(e => e.modal === modal);
        if (i < 0) return;
        const [{ opener }] = _stack.splice(i, 1);
        const wasTop = i === _stack.length;
        if (!wasTop) {
            // A dialog under the top one closed. If the dialog above was opened
            // from inside it, hand that dialog the older opener instead.
            const above = _stack[i];
            if (above && (!above.opener || modal.contains(above.opener))) above.opener = opener;
            syncBackgroundInert(document.body, topModal());
            return;
        }
        const next = top();
        // Order matters: un-inert first, an inert element cannot take focus.
        syncBackgroundInert(document.body, topModal());
        const active = document.activeElement;
        // Non-modal panels let focus move elsewhere before closing (clicking into
        // the composer or jumping to a message). Only restore focus when it is
        // still inside the closing panel or fell back to body.
        const shouldRestore = isModalDialog(modal) || !active || active === document.body || modal.contains(active);
        if (!shouldRestore) return;
        const usable = opener && opener !== document.body && document.contains(opener)
            && !modal.contains(opener) && (!next || !isModalDialog(next) || next.contains(opener));
        if (usable) _focus(opener);
        else if (next) _focus(focusableWithin(next)[0] || next);
        else if (modal.contains(active)) _focus(document.body);
    }
    _release = release;

    function sync(modal) {
        // Cheap check first: a closing dialog has an inline display:none, and
        // reading it does not force a style recalc before focus moves.
        if (_isDisplayNone(modal) || !isVisible(modal, undefined, { inert: false })) release(modal);
        else if (!_stack.some(entry => entry.modal === modal)) trap(modal);
    }

    const observer = new MutationObserver(mutations => {
        // Removing/hiding a wrapper also removes the ownership of its dialogs.
        // Release older entries first so nested dialogs inherit a usable opener.
        for (const { modal } of [..._stack]) {
            if (!isVisible(modal, undefined, { inert: false })) release(modal);
        }
        const candidates = new Set();
        const collect = node => {
            if (node.nodeType !== 1) return;
            if (node.matches?.(MODAL_SEL)) candidates.add(node);
            node.querySelectorAll?.(MODAL_SEL).forEach(modal => candidates.add(modal));
        };
        for (const m of mutations) {
            if (m.type === 'attributes') collect(m.target);
            if (m.type === 'childList') m.addedNodes.forEach(collect);
        }
        for (const modal of candidates) sync(modal);
    });

    observer.observe(document.body, {
        subtree: true, childList: true,
        attributes: true, attributeFilter: ['style', 'class', 'hidden'],
    });

    // Catch any modal already visible at install time.
    document.querySelectorAll(MODAL_SEL).forEach(el => { if (isVisible(el, undefined, { inert: false })) trap(el); });
}

// ---- Escape: close only the topmost dialog ----
//
// Escape used to hide every visible dialog at once, which dismissed Settings
// under a stacked confirm, the required sign-in/onboarding gates, and skipped
// cancel callbacks (confirm onCancel, attachment promise). closeTopmostDialog
// closes just the top one through its own cancel control.
//
// getStyle is injectable for tests (default: getComputedStyle).

function shownWithin(el, stopAt, getStyle) {
    for (let n = el; n && n !== stopAt; n = n.parentElement) {
        if (n.hidden || getStyle(n).display === 'none') return false;
    }
    const visibility = getStyle(el).visibility;
    return el.isConnected !== false && visibility !== 'hidden' && visibility !== 'collapse';
}

function stackingOrder(el, root, getStyle) {
    const order = [];
    for (let n = el; n && n !== root && n.nodeType !== 9; n = n.parentElement) {
        const z = parseInt(getStyle(n).zIndex, 10);
        if (!Number.isNaN(z)) order.push(z);
    }
    order.reverse();
    return order.length ? order : [0];
}

function compareStacking(a, b) {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const diff = (a[i] ?? 0) - (b[i] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

export function topmostDialog(root = document, getStyle = (el) => getComputedStyle(el)) {
    let top = null;
    let topOrder = null;
    for (const el of root.querySelectorAll(MODAL_SEL)) {
        if (!shownWithin(el, null, getStyle)) continue;
        const order = stackingOrder(el, root, getStyle);
        // Higher stacking order wins; ties go to the later element in DOM order.
        if (!topOrder || compareStacking(order, topOrder) >= 0) { top = el; topOrder = order; }
    }
    return top;
}

// Returns the dialog it closed, or null if none was closed (no dialog open, or
// the topmost one is a required gate marked data-modal-persistent).
export function closeTopmostDialog(root = document, getStyle = (el) => getComputedStyle(el)) {
    const top = topmostDialog(root, getStyle);
    if (!top || top.hasAttribute('data-modal-persistent')) return null;
    const cancel = Array.from(top.querySelectorAll('[data-modal-cancel]'))
        .find((b) => !b.disabled && !b.inert && shownWithin(b, top, getStyle));
    if (cancel) cancel.click();
    else closeDialog(top);
    return top;
}
