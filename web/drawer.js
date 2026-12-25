// Escape handling for the phone sidebar drawer. Pure so it can be unit tested.
// Returns true when it closed the drawer (the caller stops further handling).
export function closeDrawer({ sidebar, toggle, close, narrow }) {
    if (!narrow || !sidebar || !sidebar.classList.contains('active')) return false;
    close();
    if (toggle && typeof toggle.focus === 'function') toggle.focus();
    return true;
}
