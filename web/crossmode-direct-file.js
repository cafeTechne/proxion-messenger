// Cross-mode native/WebID direct-file DM adapter (R551-06, R551-07, R551-08, R559-02).
// Connects a desktop/gateway WebID session (`crossmode.js`) to `createDirectFiles`
// and `createGatewayStreamBridge` (`stream_sink_*` / `stream_source_*`) so a native
// client and a browser WebID peer transfer both <= 2 MiB inline and > 2 MiB up to
// 2 TiB streaming files device-to-device without pod payload uploads, while keeping
// prepared legacy ratchet sends and gateway custody semantics intact.
import { peerPodRootFromWebId } from './webdm.js';
import { createDirectFileStore } from './direct-file-store.js';
import { createDirectFileDmTransport } from './direct-file-dm.js';
import { createDirectFiles } from './direct-files.js';
import { createDiskStreamSink } from './direct-file-stream.js';
import { evaluateAttachmentRoute } from './native-direct-file-policy.js';

export function createCrossModeDirectFiles({
    crossMode,
    streamBridge = null,
    getClientDid,
    getMyPub,
    cachedPeerPub,
    historyEnabled = () => true,
    sendEnabled = () => true,
    isPeerAllowed = () => true,
    e2e,
    history,
    store = createDirectFileStore(),
    onChange = () => {},
    onOffer = () => {},
    onMessage = () => {},
    PC = globalThis.RTCPeerConnection,
    rtcConfiguration,
    allowRelay = false,
    now = Date.now,
}) {
    function getContext() {
        const st = crossMode.state();
        const did = getClientDid?.();
        const pub = getMyPub?.();
        return {
            ready: Boolean(crossMode.isReady() && st.webid && did && pub),
            self: st.webid && did ? { webId: st.webid, deviceId: did } : null,
            pub,
            epoch: `${crossMode.generation()}:${st.webid || ''}`,
            historyEnabled: Boolean(historyEnabled()),
            sendEnabled: Boolean(sendEnabled()),
        };
    }

    async function resolvePeer(peerWebId) {
        if (!crossMode.isReady()) return { version: 0, reason: 'peer_unavailable' };
        const root = peerPodRootFromWebId(peerWebId);
        if (!root) return { version: 0, reason: 'unsupported_peer' };
        const signer = await crossMode.bridge.io.podFetchPeerSigner(root, { fresh: true }).catch(() => null);
        if (!signer) return { version: 0, reason: 'peer_unavailable' };
        if (signer.direct_file_v !== 1 || !await crossMode.fetchPeerPub(peerWebId)) {
            return { version: 0, reason: 'unsupported_peer' };
        }
        return {
            version: 1,
            resumeVersion: signer.direct_file_resume_v,
            availabilityVersion: signer.direct_file_availability_v,
            recoveryVersion: signer.direct_file_recovery_v,
            streamVersion: signer.direct_file_stream_v,
            pqVersion: signer.direct_file_pq_v,
            principal: { webId: peerWebId, deviceId: signer.signer },
            pub: cachedPeerPub?.(peerWebId) || null,
        };
    }

    const transport = createDirectFileDmTransport({
        getContext,
        store,
        e2e,
        dropDm: frame => crossMode.dropDm(frame),
        // Controls travel by pod drop, which carries the post-quantum handshake.
        pqHandshake: () => true,
        isPeerAllowed,
        resolvePeer,
        now,
    });
    crossMode.setControlHandlers?.(transport);

    async function openStreamSink({ offer }) {
        if (!streamBridge) throw Object.assign(Error('Native stream sink unavailable'), { code: 'stream_sink_unavailable' });
        const customSink = await streamBridge.openSink({
            transferId: offer.transferId,
            // The gateway saves under this name in its downloads folder and picks
            // a free name rather than replacing an existing file.
            fileName: offer.file.name,
            expectedSize: offer.file.size,
        });
        return createDiskStreamSink({ customSink, expectedSize: offer.file.size });
    }

    const service = createDirectFiles({
        getContext,
        store,
        transport,
        resolvePeer,
        history,
        isPeerAllowed,
        onChange,
        onOffer,
        onMessage,
        openStreamSink: streamBridge ? openStreamSink : null,
        PC,
        rtcConfiguration,
        allowRelay,
        now,
    });

    function signerCapabilities() {
        const supported = typeof PC === 'function' && Boolean(historyEnabled());
        return {
            directFileVersion: supported ? 1 : 0,
            directFileResumeVersion: 1,
            directFileAvailabilityVersion: 1,
            directFileRecoveryVersion: 1,
            directFileStreamVersion: streamBridge ? 1 : 0,
            directFilePqVersion: supported ? 1 : 0,
        };
    }

    async function sendAttachment(peerWebId, sourceOrBlob, metadata = {}, { hasPreparedLegacyJob = false, current } = {}) {
        if (hasPreparedLegacyJob) {
            return { ok: false, reason: 'preserve_prepared', route: evaluateAttachmentRoute({ hasPreparedLegacyJob: true }) };
        }
        const peer = await resolvePeer(peerWebId);
        const route = evaluateAttachmentRoute({
            mode: 'cross-mode-dm',
            size: sourceOrBlob?.size ?? -1,
            buildDirectMode: sendEnabled() ? 'direct' : 'paused',
            historyEnabled: Boolean(historyEnabled()),
            e2eReady: Boolean(getMyPub?.()),
            peerDirectVersion: peer?.version || 0,
            peerStreamVersion: peer?.streamVersion || 0,
            nativeStreamBridgeReady: Boolean(streamBridge),
        });
        if (!route.allowed) {
            return { ok: false, reason: peer?.reason === 'peer_unavailable' ? 'peer_unavailable' : route.reason, route };
        }
        return service.send(peerWebId, sourceOrBlob, metadata, { current });
    }

    async function sendNativeFile(peerWebId, { fileName, mimeType = 'application/octet-stream', spoiler = false } = {}, options = {}) {
        if (!streamBridge) return { ok: false, reason: 'stream_sink_unavailable' };
        const nativeSource = await streamBridge.openSource({ fileName, mimeType });
        const res = await sendAttachment(peerWebId, nativeSource, {
            name: nativeSource.name,
            mime: mimeType,
            spoiler,
        }, options);
        if (!res.ok) await nativeSource.close().catch(() => {});
        return { ...res, nativeSource: res.ok ? nativeSource : null };
    }

    async function start() {
        crossMode.setControlHandlers?.(transport);
        await transport.start();
        await service.start();
    }

    function stop() {
        service.stop();
        transport.stop();
        streamBridge?.reset?.('stopped');
    }

    return {
        signerCapabilities,
        controlHandlers: transport,
        service,
        transport,
        sendAttachment,
        sendNativeFile,
        start,
        stop,
    };
}
