// Cross-room desktop Solid room direct-transfer adapter (R551-02, R551-06, R560-02).
// Connects desktop Pod Rooms (`crossrooms.js` over `crossmode.bridge`) and
// `createGatewayStreamBridge` (`stream_sink_*` / `stream_source_*`) to
// `createRoomDirectFileIo` + `createRoomDirectFiles`, enabling desktop members of
// Solid Long Chat rooms to offer and download <= 2 MiB inline and > 2 MiB up to
// 2 TiB streaming files device-to-device without pod payload uploads.
import { pqPeers } from './pq-peers.js';
import { createRoomVoiceIo } from './room-voice-io.js';
import { createRoomDirectFileIo } from './room-direct-file-io.js';
import { createRoomDirectFiles } from './room-direct-files.js';
import { createDiskStreamSink } from './direct-file-stream.js';

export function createCrossRoomDirectFiles({
    crossMode,
    crossRooms,
    streamBridge = null,
    getSigner,
    getDisplayName = () => '',
    isBlocked = () => false,
    commitInlineFile,
    onChange = () => {},
    PC = globalThis.RTCPeerConnection,
    rtcConfiguration,
    allowRelay = false,
    now = Date.now,
    uuid,
}) {
    function getSession() {
        const st = crossMode.state();
        return {
            ready: Boolean(crossMode.isReady() && st.webid && st.pod_root),
            id: `${crossMode.generation()}:${st.webid || ''}:${st.pod_root || ''}`,
            webId: st.webid || null,
            root: st.pod_root || null,
        };
    }

    const voiceIo = createRoomVoiceIo({
        fetch: (url, opts) => crossMode.bridge.fetch(String(url).split('#')[0], opts),
        getSession,
        getSigner,
        fetchPeerSigner: root => crossMode.bridge.io.podFetchPeerSigner(root),
    });

    const roomIo = createRoomDirectFileIo({
        getSession,
        getSigner,
        lookupRoom: roomId => {
            const rec = crossRooms.room(roomId);
            return rec ? { roomId: rec.roomId, owner: rec.owner, container: rec.container } : null;
        },
        readRoster: room => voiceIo.readRoster(room),
        fetchPeerSigner: (root, opts) => crossMode.bridge.io.podFetchPeerSigner(root, opts),
        // Writes the offer as a Long Chat message, then reads it back: the offer
        // stands only once the room holds it, signed by this device, unchanged.
        writeChatMessage: async (containerUrl, content, ownerWebId, roomId) => {
            const messageId = uuid ? uuid() : crypto.randomUUID(), timestamp = new Date(now()).toISOString();
            const webId = crossMode.state().webid;
            const saved = await crossRooms.io.podWriteChatMessageAtResult(containerUrl, messageId,
                { content, timestamp, from_webid: webId, from_display_name: getDisplayName() || '', room_owner: ownerWebId });
            const day = await crossRooms.io.podReadChatDayAt(containerUrl, timestamp, roomId || '', ownerWebId).catch(() => []);
            const message = day.find(candidate => candidate.message_id === messageId);
            if (!saved?.ok && !message) return { ok: false };
            return { ok: Boolean(message?.sender_verified && message.from_webid === webId && message.content === content), message };
        },
        sendDrop: (peerRoot, signedEnvelope) => (crossMode.callIo || crossMode.bridge.io).podDropSignal(peerRoot, signedEnvelope),
        isBlocked,
        now,
    });

    async function openStreamSink({ offer }) {
        if (!streamBridge) throw Object.assign(Error('Native stream sink unavailable'), { code: 'stream_sink_unavailable' });
        const customSink = await streamBridge.openSink({
            transferId: offer.transferId,
            // The gateway saves under this name and never replaces an existing file.
            fileName: offer.file.name,
            expectedSize: offer.file.size,
        });
        return createDiskStreamSink({ customSink, expectedSize: offer.file.size });
    }

    const controller = createRoomDirectFiles({
        getSelf: roomIo.getSelf,
        getRoom: roomIo.getRoom,
        getLiveSigners: roomIo.getLiveSigners,
        isBlocked: roomIo.isBlocked,
        publishRoomOffer: roomIo.publishRoomOffer,
        sendPeerControl: roomIo.sendPeerControl,
        commitInlineFile,
        openStreamSink: streamBridge ? openStreamSink : null,
        pqPeer: principal => pqPeers.supports(principal),
        onChange,
        PC,
        rtcConfiguration,
        allowRelay,
        now,
        ...(uuid ? { uuid } : {}),
    });
    roomIo.bindController(controller);

    async function offerRoomFile(roomId, blobOrSource, metadata = {}) {
        let prep = await roomIo.prepareOffer(roomId);
        if (!prep.ok) {
            const rec = crossRooms.room(roomId);
            if (rec && rec.owner === crossMode.state().webid) {
                const desc = await crossRooms.io.podReadRoomDescriptor(roomId).catch(() => null);
                const members = Array.isArray(desc?.members) && desc.members.length ? desc.members : [{ webid: rec.owner }];
                if (await voiceIo.provision({ room_id: roomId, owner: rec.owner, members }).catch(() => false)) {
                    prep = await roomIo.prepareOffer(roomId);
                }
            }
        }
        if (!prep.ok) return prep;
        return controller.offerFile(roomId, blobOrSource, metadata);
    }

    async function offerNativeRoomFile(roomId, { fileName, mimeType = 'application/octet-stream', spoiler = false } = {}) {
        if (!streamBridge) return { ok: false, reason: 'stream_sink_unavailable' };
        const prep = await roomIo.prepareOffer(roomId);
        if (!prep.ok) return prep;
        const nativeSource = await streamBridge.openSource({ fileName, mimeType });
        const res = await controller.offerFile(roomId, nativeSource, {
            name: nativeSource.name,
            mime: mimeType,
            spoiler,
        });
        if (!res.ok) await nativeSource.close().catch(() => {});
        return { ...res, nativeSource: res.ok ? nativeSource : null };
    }

    async function downloadRoomOffer(offer, options = {}) {
        const prep = await roomIo.prepareDownload(offer, options);
        if (!prep.ok) return prep;
        return controller.requestDownload(offer, options);
    }

    async function ingestRoomMessages(roomId, messages = []) {
        let count = 0;
        for (const msg of messages) {
            if (await roomIo.ingestRoomMessage(roomId, msg)) count++;
        }
        return count;
    }

    function stop() {
        controller.stop();
        roomIo.reset();
        streamBridge?.reset?.('stopped');
    }

    return {
        io: roomIo,
        controller,
        offerRoomFile,
        offerNativeRoomFile,
        downloadRoomOffer,
        ingestRoomMessages,
        receivePeerDrop: raw => roomIo.receivePeerDrop(raw),
        stop,
    };
}
