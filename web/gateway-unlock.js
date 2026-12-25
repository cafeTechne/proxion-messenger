// Desktop app: open the gateway's encrypted data after the App Lock opens.
//
// The gateway sidecar starts locked. Once the App Lock is open this derives
// the App Lock KEK (applock-vault.js deriveGatewayKek) and hands it to the
// app's `unlock_gateway` command, which mixes in the device secret from the OS
// keychain and writes the unlock line to the sidecar. The socket must not
// connect before the gateway reports ready (`whenReady`).
//
// Relocking the App Lock does not relock the gateway: messages keep arriving,
// and a gateway that only ran while the screen was open would tell anyone
// watching the network when this device is in use.
import { b64u } from './applock-vault.js';

const ERROR_KEYS = Object.freeze({
    keychain_unavailable: 'gateway.error.keychainUnavailable',
    device_secret_missing: 'gateway.error.deviceSecretMissing',
    unlock_failed: 'gateway.error.unlockFailed',
});

/** The locale key describing a gateway state ({ phase, error }), or null when nothing needs saying. */
export function gatewayStateMessage({ phase, error } = {}) {
    if (error) return Object.hasOwn(ERROR_KEYS, error) ? ERROR_KEYS[error] : 'gateway.error.other';
    switch (phase) {
        case 'starting': case 'locked': case 'locked_init': case 'unlocking': return 'gateway.unlocking';
        case 'migrating': return 'gateway.migrating';
        case 'stopped': return 'gateway.stopped';
        default: return null;
    }
}

export function createGatewayUnlock({ tauri = globalThis.window?.__TAURI__, appLock, onState = () => {} } = {}) {
    const invoke = tauri?.core?.invoke, listen = tauri?.event?.listen;
    let state = { phase: 'starting', error: null, fdeOff: false, spoolTampered: null };
    let readyResolve = null;
    let readyPromise = null;
    let busy = null;

    const publish = () => { try { onState({ ...state }); } catch { /* UI */ } };
    const set = patch => {
        state = { ...state, ...patch };
        if (state.phase === 'ready') { state.error = null; readyResolve?.(); }
        publish();
    };

    async function unlockNow() {
        if (state.phase === 'ready') return 'ready';
        let kek = null;
        try {
            kek = await appLock.gatewayKek();
            const text = b64u(kek);
            const result = await invoke('unlock_gateway', { appLockKek: text });
            if (result === 'ready') set({ phase: 'ready' });
            else set({ error: null });
            return result;
        } catch (err) {
            set({ error: typeof err === 'string' ? err : 'other' });
            return 'failed';
        } finally {
            kek?.fill(0);
        }
    }

    return {
        available: () => typeof invoke === 'function',
        state: () => ({ ...state }),
        /** Subscribes to the app's gateway events and reads the current state. */
        async start() {
            if (typeof invoke !== 'function') return;
            if (typeof listen === 'function') {
                await listen('gateway-status', ({ payload }) => {
                    const phase = String(payload?.phase || '');
                    if (!phase) return;
                    set({ phase, fdeOff: !!payload?.fdeOff, spoolTampered: Number.isInteger(payload?.spoolTampered) ? payload.spoolTampered : null, ...(phase === 'unlocking' || phase === 'migrating' ? { error: null } : {}) });
                });
                await listen('gateway-unlock-error', ({ payload }) => set({ error: String(payload || 'other') }));
            }
            try {
                const now = await invoke('gateway_status');
                if (now?.phase) set({ phase: String(now.phase), fdeOff: !!now.fdeOff, spoolTampered: Number.isInteger(now.spoolTampered) ? now.spoolTampered : null });
            } catch { /* older app: events only */ }
        },
        /** Sends the App Lock KEK. Resolves "ready", "pending" or "failed"; never rejects. */
        unlock() {
            if (typeof invoke !== 'function') return Promise.resolve('ready');
            if (!busy) busy = unlockNow().finally(() => { busy = null; });
            return busy;
        },
        /** Tries again after the App Lock reopens, when the gateway is still locked. */
        retryIfLocked() {
            if (typeof invoke !== 'function' || state.phase === 'ready') return Promise.resolve(state.phase);
            if (!appLock.state().unlocked) return Promise.resolve(state.phase);
            return this.unlock();
        },
        /** Resolves once the gateway listens (immediately outside the desktop app). */
        whenReady() {
            if (typeof invoke !== 'function' || state.phase === 'ready') return Promise.resolve();
            if (!readyPromise) readyPromise = new Promise(resolve => { readyResolve = resolve; });
            return readyPromise;
        },
    };
}
