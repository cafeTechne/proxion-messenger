// Pod / connectivity status banners — leaf DOM toggles plus the NAT-reachability
// warning. No socket coupling; each flips an element, fetches /connectivity to
// build a one-off guidance banner, or (setWebPodConnected) mirrors the Solid
// session into the pod dot/panel for the gateway-free web build.
//
// createStatusBanners() — no deps.

import { t } from './i18n.js';
import { escHtml, gatewayUrl } from './util.js';
import { icon } from './icons.js';
import { webIdHostLabel } from './web-account.js';

// ── Banner slot ─────────────────────────────────────────────────────────────
// Every page-level banner lives in #banner-slot, and only the most important
// active one is shown, so they never stack into a wall above the app. Callers
// keep toggling their banner exactly as before (style.display, the .visible
// class, or creating/removing the NAT banner); the slot watches for those
// changes and hides every active banner below the top one.
export const BANNER_PRIORITY = [
    ['conn-banner', (el) => !!el.style?.display && el.style.display !== 'none'],
    ['pod-storage-banner', (el) => !!el.classList?.contains('visible')],
    ['owner-claim-banner', (el) => !!el.classList?.contains('visible')],
    ['join-pending-banner', (el) => !!el.classList?.contains('visible')],
    ['nat-warning-banner', () => true],
    ['backup-nudge', (el) => !!el.classList?.contains('visible')],
    ['pod-connect-banner', (el) => !!el.style?.display && el.style.display !== 'none'],
];

// Re-evaluate which banner shows. Returns the id of the visible banner or null.
export function applyBannerPriority(doc = document) {
    let top = null;
    for (const [id, isActive] of BANNER_PRIORITY) {
        const el = doc.getElementById(id);
        if (!el || !el.classList) continue;
        const active = isActive(el);
        const suppress = active && top !== null;
        if (active && top === null) top = id;
        // Only touch the class when it changes: the slot observer watches class
        // mutations, and an unconditional add/remove would retrigger it forever.
        if (el.classList.contains('banner--suppressed') !== suppress) {
            el.classList.toggle('banner--suppressed', suppress);
        }
    }
    return top;
}

// Start watching #banner-slot. Idempotent; a no-op without the slot.
export function initBannerSlot(doc = document) {
    const slot = doc.getElementById?.('banner-slot');
    if (!slot || slot._bannerWatch || typeof MutationObserver === 'undefined') return;
    slot._bannerWatch = new MutationObserver(() => applyBannerPriority(doc));
    slot._bannerWatch.observe(slot, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'],
    });
    applyBannerPriority(doc);
}

// Choosing "Start now, no account needed" in onboarding snoozes the pod banner
// for a week, so it does not pop up the moment the user declined a pod.
export const POD_BANNER_SNOOZE_KEY = 'proxion_pod_banner_snooze_until';
export const POD_BANNER_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

function _podBannerSnoozed() {
    try {
        const until = parseInt(localStorage.getItem(POD_BANNER_SNOOZE_KEY) || '0', 10);
        return Date.now() < until;
    } catch { return false; }
}

export function createStatusBanners({ getScope = () => '' } = {}) {
    let natPending = null, natEpoch = 0, natDismissed = false;
    const dismissed = () => {
        if (natDismissed) return true;
        try { return !!sessionStorage.getItem("proxion_nat_dismissed"); } catch { return false; }
    };
    function dismissNat(banner) {
        natDismissed = true; banner.remove();
        try { sessionStorage.setItem("proxion_nat_dismissed", "1"); } catch { /* this session still remembers dismissal */ }
    }
    function resetConnectivityWarnings() {
        natEpoch++; natPending = null;
        document.getElementById("nat-warning-banner")?.remove();
    }
    initBannerSlot();

    // R16.4.2: pod status dot in the settings modal header
    function _updateSettingsPodDot(state) {
        const dot = document.getElementById('settings-pod-status-dot');
        if (!dot) return;
        if (state === 'connected') {
            dot.style.color = 'var(--color-success-soft)';
            dot.textContent = t('pod.dot.connected');
        } else if (state === 'unreachable') {
            dot.style.color = 'var(--color-warning-soft)';
            dot.textContent = t('pod.dot.unreachable');
        } else {
            dot.style.color = 'var(--slate-600)';
            dot.textContent = t('pod.dot.none');
        }
    }

    function setPodSyncIndicator(show) {
        const el = document.getElementById("pod-sync-indicator");
        if (el) el.style.display = show ? "" : "none";
    }

    function setPodBanner(show) {
        const el = document.getElementById("pod-connect-banner");
        if (el) el.style.display = show && !_podBannerSnoozed() ? "flex" : "none";
    }

    // Web build (gateway-free): there is no gateway pod_status event, so the
    // pod-connected state is derived straight from the Solid session. This drives
    // the same settings dot, panel, and WebID label the gateway pod_status path
    // uses, persists the flag the settings modal reads on open, and clears the
    // gateway "Connecting…" placeholder the web build must never present. Pass the
    // session WebID when connected.
    function setWebPodConnected(connected, webId) {
        _updateSettingsPodDot(connected ? 'connected' : 'none');
        // The pod-connect banner points at the gateway onboarding, which the web
        // build has no use for, so it stays hidden in both states.
        setPodBanner(false);
        const connDiv = document.getElementById('settings-pod-connected');
        const discDiv = document.getElementById('settings-pod-disconnected');
        if (connDiv) connDiv.style.display = connected ? 'block' : 'none';
        if (discDiv) discDiv.style.display = connected ? 'none' : 'block';
        try {
            if (connected) {
                localStorage.setItem('proxion_pod_connected', '1');
                if (webId) localStorage.setItem('proxion_pod_webid', webId);
            } else {
                localStorage.removeItem('proxion_pod_connected');
            }
        } catch { /* private mode */ }
        const nameEl = document.getElementById('username');
        if (connected) {
            const webidEl = document.getElementById('settings-pod-webid');
            if (webidEl && webId) webidEl.textContent = webId;
            let dn = null;
            try { dn = localStorage.getItem('proxion_display_name'); } catch { /* private mode */ }
            if (nameEl) nameEl.textContent = dn || webIdHostLabel(webId);
        } else if (nameEl) {
            nameEl.textContent = t('conn.offline');
        }
    }

    function _showNatWarning() {
        if (document.getElementById("nat-warning-banner")) return;
        if (dismissed()) return;
        const scope = getScope(), url = gatewayUrl("/connectivity");
        if (natPending && natPending.scope === scope && natPending.url === url) return natPending.promise;
        const request = { scope, url, epoch: natEpoch, promise: null };
        natPending = request;
        const current = () => scope === getScope() && request.epoch === natEpoch && !dismissed()
            && !document.getElementById("nat-warning-banner");
        // Fetch connectivity details to give actionable, user-friendly guidance
        let response;
        try { response = Promise.resolve(fetch(url)); } catch (error) { response = Promise.reject(error); }
        request.promise = response.then(r => {
            if (r.ok === false) throw new Error('connectivity_unavailable');
            return r.json();
        }).then(c => {
            if (!current()) return;
            // Reachable directly OR via the sealed relay fallback → no warning.
            if (c.public_url_set || c.relay_fallback_active) return;
            const banner = document.createElement("div");
            banner.id = "nat-warning-banner";
            // Normal-flow block in the banner slot above the app: it pushes the
            // app down rather than overlaying the sidebar header (position:fixed
            // used to cover the logo and nothing repositioned around it).
            banner.className = "banner banner--warning";
            banner.setAttribute?.("role", "status");
            const port = c.local_port || 8080;
            const localIp = c.local_ip || "192.168.x.x";
            const triedUpnp = c.upnp_mapped === false;
            let guide;
            if (triedUpnp) {
                // Vetted t()+static-markup composition (PLAN_ROUND_56 G3): the
                // markup skeleton lives HERE, never inside a locale value. Text
                // fragments come from t(); dynamic server values (port/ip) are
                // escaped before being wrapped in the styled <code> spans.
                const code = (x) => `<code class="banner-code">${escHtml(String(x))}</code>`;
                const envLine = `PROXION_PUBLIC_URL=http://YOUR_EXTERNAL_IP:${port}`;
                guide = `<strong>${t('nat.title')}</strong>
                    ${t('nat.subtitle')}
                    <details class="banner-details">
                      <summary><strong>${t('nat.howToFix')}</strong></summary>
                      <div class="banner-details__body">
                        <strong>${t('nat.opt1Title')}</strong> ${t('nat.opt1Note')}<br>
                        ${t('nat.opt1Body', { port: code(port), ip: code(localIp), env: code(envLine) })}
                        &nbsp;<a href="https://portforward.com" target="_blank" rel="noopener" class="link-inherit">portforward.com</a> ${t('nat.opt1Guides')}<br><br>
                        <strong>${t('nat.opt2Title')}</strong> ${t('nat.opt2Note')}<br>
                        ${t('nat.opt2Run')} ${code('cloudflared tunnel --url http://localhost:' + port)}<br>
                        ${t('nat.opt2Copy', { url: code('https://xxxx.trycloudflare.com'), env: code('PROXION_PUBLIC_URL') })}
                      </div>
                    </details>`;
            } else {
                guide = t('nat.simpleGuide');
            }
            // Same layout as the other banners: text from the start edge, the
            // close button at the end.
            banner.innerHTML = `<span class="banner__text">${guide}</span>
                <button type="button" class="banner__close" aria-label="${t('common.dismiss')}" title="${t('common.dismiss')}">${icon('x-mark', { size: 14 })}</button>`;
            banner.querySelector("button").onclick = () => {
                dismissNat(banner);
            };
            (document.getElementById("banner-slot") || document.body).prepend(banner);
        }).catch(() => {
            if (!current()) return;
            // Fallback: minimal banner if /connectivity unreachable
            const banner = document.createElement("div");
            banner.id = "nat-warning-banner";
            banner.className = "banner banner--warning";
            banner.setAttribute?.("role", "status");
            banner.innerHTML = `<span class="banner__text">${t('nat.fallback', { env: '<code>PROXION_PUBLIC_URL</code>', file: '<code>.env</code>' })}</span><button type="button" class="banner__close" aria-label="${t('common.dismiss')}" title="${t('common.dismiss')}">${icon('x-mark', { size: 14 })}</button>`;
            // No inline onclick: the gateway CSP (script-src 'self') blocks it.
            banner.querySelector("button").onclick = () => dismissNat(banner);
            (document.getElementById("banner-slot") || document.body).prepend(banner);
        }).finally(() => { if (natPending === request) natPending = null; });
        return request.promise;
    }

    return { resetConnectivityWarnings, _updateSettingsPodDot, setPodSyncIndicator, setPodBanner, setWebPodConnected, _showNatWarning };
}
