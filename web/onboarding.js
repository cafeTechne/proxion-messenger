// onboarding.js — the first-run setup wizard (the #onboarding-modal step flow)
// and the pod-credential form it hosts.
//
// A factory: reassignable host state (the WebSocket) is read live via
// getSocket(); the few host helpers it needs (setPodBanner, showToast,
// showCopyModal) are injected. podWriteProfile is imported directly. The
// returned functions are destructured into same-named bindings in main.js, so
// the existing setupEventListeners wiring keeps working unchanged.
import { t } from './i18n.js';
import { escHtml, gatewayUrl } from './util.js';
import { icon } from './icons.js';
import { podWriteProfile } from './pod.js';
import { solidLogin } from './auth.js';
import { POD_BANNER_SNOOZE_KEY, POD_BANNER_SNOOZE_MS } from './status-banners.js';
import { inviteJoinCommand } from './rooms.js';
import { appStorage } from './sealed-local.js';

// The wizard's visible steps in order (step 3 was retired, so ids skip it).
export const OB_STEPS = [1, 2, 4, 5, 6];

// "Step N of M" for a step id, or null for an id outside the sequence.
export function obProgress(step) {
    const i = OB_STEPS.indexOf(Number(step));
    return i < 0 ? null : { n: i + 1, total: OB_STEPS.length };
}

// Set when the user skips the pod, holding the wizard step they are on, so a
// reload before the last step brings them back there. Cleared on finish.
export const OB_AFTER_SKIP_KEY = 'proxion_ob_after_skip';

// Which wizard step to reopen on a gateway with no pod connected, or null to
// leave the wizard closed. A finished wizard or a linked device (it holds a
// delegation cert from the account's primary) never sees it again.
export function obReopenStep(storage) {
    const get = (k) => { try { return storage.getItem(k); } catch { return null; } };
    if (get('proxion_wizard_done') || get('proxion_delegation_cert')) return null;
    if (!get('proxion_display_name')) return 1;
    if (!get('proxion_pod_setup_skipped')) return 4;
    const step = Number(get(OB_AFTER_SKIP_KEY));
    return step === 5 || step === 6 ? step : null;
}

export function createOnboarding({ getSocket, setPodBanner, showToast, showCopyModal, showConfirm }) {

    function openSettingsToPod() {
        document.getElementById("settings-btn").click();
        // Jump to the Pod & sync section (the nav button works on mobile too,
        // where the nav itself is hidden).
        document.querySelector('.settings-nav-item[data-settings-target="settings-sec-pod"]')?.click();
    }

    function obPodMode(mode) {
        const customInput = document.getElementById("ob-pod-css-url");
        if (mode === "docker") {
            // Pre-fill with the injected CSS URL if available, else local default
            const defaultCss = document.querySelector('meta[name="x-css-default-url"]')?.content || appStorage.getItem("proxion_css_default_url") || "";
            const url = defaultCss && !defaultCss.includes("localhost") && !defaultCss.includes("127.0.0.1")
                ? defaultCss
                : "http://localhost:3000";
            if (customInput && !customInput.value) customInput.value = url;
        }
    }

    function _setProgress(step) {
        const el = document.getElementById("ob-progress");
        if (!el) return;
        const p = obProgress(step);
        el.textContent = p ? t('onboarding.progress', { n: p.n, total: p.total }) : "";
    }

    function _setError(id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text || "";
    }

    function showOnboarding() {
        document.getElementById("onboarding-modal").style.display = "flex";
        const visible = OB_STEPS.find(n => {
            const el = document.getElementById(`ob-step-${n}`);
            return el && el.style.display !== "none";
        });
        _setProgress(visible || 1);
        const defaultCss = document.querySelector('meta[name="x-css-default-url"]')?.content || appStorage.getItem("proxion_css_default_url") || "";
        if (defaultCss && !defaultCss.includes("localhost") && !defaultCss.includes("127.0.0.1")) {
            // External CSS: pre-fill the custom URL input for easy sign-in
            const customInput = document.getElementById("ob-pod-css-url");
            if (customInput && !customInput.value) customInput.value = defaultCss;
        } else if (defaultCss) {
            // Localhost CSS (Docker self-hosted)
            obPodMode("docker");
        }
    }

    // Steps the user moved forward through, for Back. A returning user dropped
    // straight onto a step (opts.returning, or a fresh page load) has none.
    const _obHistory = [];
    function _currentStep() {
        return OB_STEPS.find(n => {
            const el = document.getElementById(`ob-step-${n}`);
            return el && el.style.display !== "none";
        }) || null;
    }
    function _syncBack(step) {
        const back = document.getElementById("ob-back-btn");
        // No Back from the last step: by then the pod or room choice is done.
        if (back) back.hidden = !_obHistory.length || step === OB_STEPS[OB_STEPS.length - 1];
    }
    function obBack() {
        const prev = _obHistory.pop();
        if (prev) obGoto(prev, { fromBack: true });
    }

    function obGoto(step, opts = {}) {
        const from = _currentStep();
        if (opts.returning) _obHistory.length = 0;
        else if (!opts.fromBack && from && from !== step && OB_STEPS.indexOf(step) > OB_STEPS.indexOf(from)) _obHistory.push(from);
        for (let i = 1; i <= 6; i++) {
            const el = document.getElementById(`ob-step-${i}`);
            if (el) el.style.display = "none";
        }
        const target = document.getElementById(`ob-step-${step}`);
        if (target) target.style.display = "block";
        if ((step === 5 || step === 6) && appStorage.getItem(OB_AFTER_SKIP_KEY)) {
            appStorage.setItem(OB_AFTER_SKIP_KEY, String(step));
        }
        _setProgress(step);
        _syncBack(step);
        _setError("ob-name-error", "");
        _setError("ob-join-error", "");
        if (step === 6) {
            const obAddr = document.getElementById("ob-my-addr");
            if (obAddr) {
                const addr = window.proxionAddress || appStorage.getItem("proxion_my_address") || "";
                obAddr.textContent = addr || t('onboarding.addressPending');
                // Without a pod nothing else asks for the address, so the
                // placeholder would stay up for good; the my_address reply fills it.
                const socket = getSocket();
                if (!addr && socket?.readyState === WebSocket.OPEN) {
                    socket.send(JSON.stringify({ cmd: "get_my_address" }));
                }
            }
        }
    }

    function obStep2() {
        const name = document.getElementById("ob-name").value.trim();
        if (!name) {
            _setError("ob-name-error", t('onboarding.nameRequired'));
            document.getElementById("ob-name").focus();
            return;
        }
        _setError("ob-name-error", "");
        appStorage.setItem("proxion_display_name", name);
        document.getElementById("username").innerText = name;
        const socket = getSocket();
        if (socket) socket.send(JSON.stringify({ cmd: "set_identity", display_name: name }));
        podWriteProfile({ displayName: name }).catch(() => {});
        // R84: skip the presence step in first-run (it asks a brand-new user with no
        // contacts to set a status before doing anything). Default to online; presence
        // can be changed any time from the profile.
        appStorage.setItem('proxion_status', 'online');
        if (socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ cmd: 'set_presence', status: 'online' }));
        }
        obGoto(4);
    }

    function finishOnboarding() {
        document.getElementById("onboarding-modal").style.display = "none";
        const socket = getSocket();
        if (socket && socket.readyState === WebSocket.OPEN)
            socket.send(JSON.stringify({ cmd: "set_presence", status: "online" }));
        // R18.1.2: enable autostart the first time setup completes
        if (window.__TAURI__?.core?.invoke && !appStorage.getItem('proxion_wizard_done')) {
            window.__TAURI__.core.invoke('plugin:autostart|enable').catch(() => {});
        }
        appStorage.setItem('proxion_wizard_done', '1');
        appStorage.removeItem(OB_AFTER_SKIP_KEY);
    }

    function obSkipPod() {
        const msg = t('onboarding.noPodConfirm');
        const proceed = () => {
            appStorage.setItem("proxion_pod_setup_skipped", "1");
            appStorage.removeItem("proxion_pod_banner_dismissed");
            // The user just declined a pod: snooze the "Connect a Solid Pod"
            // banner for a week instead of showing it straight away.
            appStorage.setItem(POD_BANNER_SNOOZE_KEY, String(Date.now() + POD_BANNER_SNOOZE_MS));
            setPodBanner(true);
            appStorage.setItem(OB_AFTER_SKIP_KEY, "5");
            obGoto(5);
        };
        // Styled in-app confirm (native window.confirm looked out of place at the
        // wizard's key decision point); fall back if the host didn't inject it.
        if (showConfirm) showConfirm(msg, proceed, null, { confirmLabel: t('confirm.skipPod.verb') });
        else if (window.confirm(msg)) proceed();
    }

    // R16: pod credential form logic
    let _obSelectedCssUrl = "";
    function obSelectProvider(cssUrl) {
        _obSelectedCssUrl = cssUrl;
        document.getElementById("ob-pod-providers").style.display = "none";
        const form = document.getElementById("ob-pod-cred-form");
        form.style.display = "block";
        const label = document.getElementById("ob-pod-provider-label");
        const urlInput = document.getElementById("ob-pod-css-url");
        const urlLabel = document.getElementById("ob-pod-css-url-label");
        if (cssUrl === "custom") {
            label.textContent = t('onboarding.enterCssManual');
            urlInput.style.display = "block";
            if (urlLabel) urlLabel.style.display = "block";
            urlInput.value = "";
        } else {
            label.textContent = t('onboarding.enterCssAccount', { url: cssUrl });
            urlInput.style.display = "none";
            if (urlLabel) urlLabel.style.display = "none";
            urlInput.value = cssUrl;
        }
        document.getElementById("ob-pod-email").value = "";
        document.getElementById("ob-pod-password").value = "";
        document.getElementById("ob-pod-status").textContent = "";
        const cont = document.getElementById("ob-pod-continue-btn");
        cont.disabled = true;
    }

    // The chosen pod server URL: the custom input when "My own server" was
    // picked, otherwise the selected provider. Trailing slash stripped.
    function _obCssUrl() {
        const raw = _obSelectedCssUrl === "custom"
            ? (document.getElementById("ob-pod-css-url")?.value || "")
            : _obSelectedCssUrl;
        return raw.trim().replace(/\/$/, "");
    }

    async function obPodTestConnection() {
        const cssUrl = _obCssUrl();
        const email = (document.getElementById("ob-pod-email")?.value || "").trim();
        const password = (document.getElementById("ob-pod-password")?.value || "");
        const statusEl = document.getElementById("ob-pod-status");
        const testBtn = document.getElementById("ob-pod-test-btn");
        const contBtn = document.getElementById("ob-pod-continue-btn");
        if (!cssUrl || !email || !password) {
            statusEl.textContent = t('onboarding.fillAllFields');
            statusEl.style.color = "var(--color-danger-soft)";
            return;
        }
        testBtn.textContent = t('onboarding.testing');
        testBtn.disabled = true;
        statusEl.textContent = "";
        try {
            // Same-origin when the gateway served the page, the sidecar's
            // loopback port in the desktop app (see gatewayUrl).
            const resp = await fetch(gatewayUrl("/setup/pod"), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ css_url: cssUrl, email, password }),
            });
            const data = await resp.json();
            if (data.status === "ok") {
                // The pod now exists (created if the email was new) and the gateway
                // is connected. The next step is a browser sign-in, which is what
                // powers the cross-app features, so say so and enable that button.
                statusEl.innerHTML = icon('check', { size: 14 }) + ' ' + escHtml(t('onboarding.podReadySignIn'));
                statusEl.style.color = "var(--color-success-soft)";
                contBtn.disabled = false;
                // R16.3.2: persist to OS keychain if running in Tauri
                if (window.__TAURI__?.core?.invoke) {
                    window.__TAURI__.core.invoke('store_pod_credentials', { cssUrl, email, password }).catch(() => {});
                }
            } else {
                statusEl.textContent = data.message || t('onboarding.connectionFailed');
                statusEl.style.color = "var(--color-danger-soft)";
            }
        } catch (e) {
            statusEl.textContent = t('onboarding.cantConnect');
            statusEl.style.color = "var(--color-danger-soft)";
        }
        testBtn.textContent = t('onboarding.testConnection');
        testBtn.disabled = false;
    }

    // Establish the BROWSER Solid session (OIDC) for the pod just set up. This is
    // the session pod.js uses, so it is what actually lights up cross-app chat and
    // Long Chat interop; the gateway connection alone does not. It redirects away
    // to the pod's sign-in page, so mark the wizard to resume at the room step when
    // the app reloads back logged in (handled in main.js's boot path).
    function obPodSignIn() {
        const cssUrl = _obCssUrl();
        if (!cssUrl) return;
        // Reassure before the OIDC redirect leaves the app; we resume at the room
        // step when the browser returns signed in.
        const _st = document.getElementById("ob-pod-status");
        if (_st) { _st.style.color = ""; _st.textContent = t('onboarding.redirecting'); }
        appStorage.setItem("proxion_ob_resume", "5");
        Promise.resolve(solidLogin(cssUrl)).catch(() => {
            appStorage.removeItem("proxion_ob_resume");
            const statusEl = document.getElementById("ob-pod-status");
            if (statusEl) {
                statusEl.textContent = t('onboarding.signInFailed');
                statusEl.style.color = "var(--color-danger-soft)";
            }
        });
    }

    function copyObInviteUrl() {
        const el = document.getElementById("ob-room-invite-url");
        const url = el?.textContent || "";
        if (!url) return;
        navigator.clipboard.writeText(url).then(() => showToast(t('onboarding.inviteCopied'))).catch(() => {
            showCopyModal(url);
        });
    }

    function obStep4Create() {
        window._obFromOnboarding = true;
        document.getElementById("room-create-form").style.display = "";
        document.getElementById("room-invite-result").style.display = "none";
        document.getElementById("room-name-input").value = "";
        document.getElementById("room-history-toggle").checked = false;
        document.getElementById("room-create-modal").style.display = "flex";
        setTimeout(() => document.getElementById("room-name-input").focus(), 50);
    }

    function obStep4Join() {
        const input = document.getElementById("ob-invite-code");
        let val = input.value.trim();
        if (!val) {
            _setError("ob-join-error", t('onboarding.inviteRequired'));
            if (input.focus) input.focus();
            return;
        }
        _setError("ob-join-error", "");
        const socket = getSocket();
        if (!socket) return;
        const cmd = inviteJoinCommand(val, window.location?.origin || "", window.proxionTransport?.mode);
        if (cmd.error) {
            _setError("ob-join-error", t(cmd.error));
            if (input.focus) input.focus();
            return;
        }
        socket.send(JSON.stringify(cmd));
        finishOnboarding();
    }

    return {
        openSettingsToPod, obPodMode, showOnboarding, obGoto, obStep2,
        finishOnboarding, obSkipPod, obSelectProvider, obPodTestConnection,
        obPodSignIn, copyObInviteUrl, obStep4Create, obStep4Join, obBack,
    };
}
