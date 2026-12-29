// Stream decrypted lazy files to disk through the controlling service worker
// over a MessageChannel (one block per pull), avoiding whole-file Blob buffering
// where showSaveFilePicker is unavailable.
import { isIos, isStandalone } from './install-prompt.js';

export function canStreamDownloadViaSW({ win = globalThis.window, nav = globalThis.navigator } = {}) {
    // iOS Home Screen standalone containers can trap or fail on subframe
    // attachment downloads; stay on the existing Blob fallback there.
    if (isIos(nav) && isStandalone(win, nav)) return false;
    if (typeof MessageChannel !== 'function') return false;
    return Boolean(nav?.serviceWorker?.controller && typeof nav.serviceWorker.controller.postMessage === 'function');
}

export async function streamDownloadViaSW(file, name, {
    doc = globalThis.document,
    win = globalThis.window,
    nav = globalThis.navigator,
    onProgress = () => {},
    handshakeTimeoutMs = 2000,
    startTimeoutMs = 15000,
} = {}) {
    if (!file || typeof file.stream !== 'function' || !Number.isSafeInteger(file.size) || file.size < 0
        || !doc?.body || typeof doc.createElement !== 'function'
        || !canStreamDownloadViaSW({ win, nav })) {
        return { ok: false, fallback: true };
    }

    const channel = new MessageChannel();
    const port = channel.port1;
    let phase = 'handshake'; // 'handshake' | 'waiting' | 'streaming' | 'done'
    let reader = null;
    let iframe = null;
    let pulling = false;
    let sent = 0;
    let shown = -1;
    let handshakeTimer = null;
    let startTimer = null;

    return new Promise((resolve, reject) => {
        let onPageHide = null;

        function cleanup({ cancelReader = false } = {}) {
            if (phase === 'done') return;
            phase = 'done';
            if (handshakeTimer !== null) { clearTimeout(handshakeTimer); handshakeTimer = null; }
            if (startTimer !== null) { clearTimeout(startTimer); startTimer = null; }
            if (onPageHide) win?.removeEventListener?.('pagehide', onPageHide);
            try { port.onmessage = null; } catch { /* Already closed. */ }
            try { port.close(); } catch { /* Already closed. */ }
            if (iframe) {
                try { iframe.remove?.(); } catch { /* Already detached. */ }
                iframe = null;
            }
            if (cancelReader && reader) {
                const activeReader = reader;
                reader = null;
                activeReader.cancel().catch(() => {});
            }
        }

        onPageHide = () => {
            if (phase === 'done') return;
            try { port.postMessage({ type: 'error', message: 'Page closed' }); } catch { /* Port closed. */ }
            cleanup({ cancelReader: true });
            resolve({ ok: false, cancelled: true });
        };

        async function handlePull() {
            if (phase === 'done' || pulling) return;
            pulling = true;
            try {
                if (!reader) reader = file.stream().getReader();
                let next;
                for (;;) {
                    next = await reader.read();
                    if (phase === 'done') return;
                    if (next.done) break;
                    const chunkLen = next.value?.byteLength ?? 0;
                    if (chunkLen > 0) break;
                }
                if (phase === 'done') return;
                if (next.done) {
                    try { port.postMessage({ type: 'end' }); } catch { /* Port closed. */ }
                    pulling = false;
                    return;
                }
                const view = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value);
                const bytes = view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
                    ? view
                    : view.slice();
                port.postMessage({ type: 'chunk', chunk: bytes }, [bytes.buffer]);
                sent += bytes.byteLength;
                const progress = file.size > 0 ? Math.min(100, Math.floor((sent * 100) / file.size)) : 100;
                if (progress !== shown) { shown = progress; onProgress(progress); }
                pulling = false;
            } catch (error) {
                if (phase === 'done') return;
                try { port.postMessage({ type: 'error', message: error?.message || 'Read failed' }); } catch { /* Port closed. */ }
                cleanup({ cancelReader: true });
                reject(error);
            }
        }

        port.onmessage = (event) => {
            const msg = event.data || {};
            if (msg.type === 'ready') {
                if (phase !== 'handshake') return;
                if (handshakeTimer !== null) { clearTimeout(handshakeTimer); handshakeTimer = null; }
                let readyUrl = null;
                try {
                    const baseHref = win?.location?.href || undefined;
                    readyUrl = typeof msg.url === 'string' && msg.url ? new URL(msg.url, baseHref) : null;
                } catch {
                    readyUrl = null;
                }
                const expectedOrigin = win?.location?.origin || null;
                if (!readyUrl || (expectedOrigin && readyUrl.origin !== expectedOrigin)) {
                    try { port.postMessage({ type: 'cancel' }); } catch { /* Port closed. */ }
                    cleanup();
                    resolve({ ok: false, fallback: true });
                    return;
                }
                phase = 'waiting';
                // A hidden iframe avoids replacing or navigating the app window.
                iframe = doc.createElement('iframe');
                iframe.hidden = true;
                iframe.tabIndex = -1;
                iframe.setAttribute?.('aria-hidden', 'true');
                iframe.src = readyUrl.href;
                doc.body.append(iframe);
                startTimer = setTimeout(() => {
                    if (phase !== 'waiting') return;
                    try { port.postMessage({ type: 'cancel' }); } catch { /* Port closed. */ }
                    cleanup();
                    resolve({ ok: false, fallback: true });
                }, startTimeoutMs);
                return;
            }
            if (msg.type === 'started') {
                if (phase !== 'waiting') return;
                if (startTimer !== null) { clearTimeout(startTimer); startTimer = null; }
                phase = 'streaming';
                return;
            }
            if (msg.type === 'pull') {
                if (phase !== 'waiting' && phase !== 'streaming') return;
                if (startTimer !== null) { clearTimeout(startTimer); startTimer = null; }
                phase = 'streaming';
                handlePull();
                return;
            }
            if (msg.type === 'done') {
                if (shown < 100) onProgress(100);
                cleanup();
                resolve({ ok: true, picked: false, streamed: true });
                return;
            }
            if (msg.type === 'cancel') {
                const wasStreaming = phase === 'streaming';
                cleanup({ cancelReader: true });
                resolve(wasStreaming ? { ok: false, cancelled: true } : { ok: false, fallback: true });
                return;
            }
            if (msg.type === 'expired' || msg.type === 'error') {
                if (phase === 'handshake' || phase === 'waiting') {
                    cleanup();
                    resolve({ ok: false, fallback: true });
                } else {
                    cleanup({ cancelReader: true });
                    reject(new Error(msg.message || 'Stream download failed'));
                }
            }
        };

        win?.addEventListener?.('pagehide', onPageHide);
        handshakeTimer = setTimeout(() => {
            if (phase !== 'handshake') return;
            cleanup();
            resolve({ ok: false, fallback: true });
        }, handshakeTimeoutMs);

        try {
            nav.serviceWorker.controller.postMessage({
                type: 'stream-download-register',
                name,
                mime: file.type || 'application/octet-stream',
                size: file.size,
            }, [channel.port2]);
        } catch {
            cleanup();
            resolve({ ok: false, fallback: true });
        }
    });
}
