// Keyboard-aware layout. On phones the on-screen keyboard shrinks the visual
// viewport but not the layout viewport, so a bottom-pinned composer ends up
// behind it. Publish the covered height as --keyboard-inset (and the visible
// height as --vv-height) on the root so style.css can lift the chat layout.

// Ignore small deltas (browser toolbar show/hide) so only a keyboard counts.
const KEYBOARD_MIN_PX = 80;

export function computeInset(layoutHeight, vv) {
    if (!vv) return 0;
    const covered = layoutHeight - vv.height - (vv.offsetTop || 0);
    return covered >= KEYBOARD_MIN_PX ? Math.round(covered) : 0;
}

export function installViewportInsets({
    win = typeof window !== 'undefined' ? window : null,
    doc = typeof document !== 'undefined' ? document : null,
} = {}) {
    const vv = win && win.visualViewport;
    if (!vv || !doc || !doc.documentElement) return () => {};
    const root = doc.documentElement;
    const apply = () => {
        const inset = computeInset(win.innerHeight, vv);
        root.style.setProperty('--keyboard-inset', `${inset}px`);
        root.style.setProperty('--vv-height', `${Math.round(vv.height)}px`);
        if (inset > 0) {
            const thread = doc.getElementById('message-feed');
            if (thread && doc.activeElement && doc.activeElement.id === 'message-input') {
                thread.scrollTop = thread.scrollHeight;
            }
        }
    };
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
    apply();
    return () => {
        vv.removeEventListener('resize', apply);
        vv.removeEventListener('scroll', apply);
        root.style.removeProperty('--keyboard-inset');
        root.style.removeProperty('--vv-height');
    };
}
