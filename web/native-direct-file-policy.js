// Mode-scoped attachment route selection and byte-custody classification
// implementing R551-06, R551-07, and R551-08 (R557-03).
//
// Core invariants:
// 1. Browser-DM direct capability never implies room or native direct support.
// 2. Prepared encrypted sends and existing legacy pod/native history are preserved
//    untouched (never auto-converted, rewritten, or deleted).
// 3. Gateway byte custody (`native_media_commit`, `dm-outbox`) is NEVER relabeled
//    as direct recipient delivery.
// 4. Direct-mode refusals never silently fall back to uploading bytes to a pod.
import { DIRECT_FILE_BYTES } from './direct-file-protocol.js';
import { DIRECT_STREAM_MAX_BYTES } from './direct-file-stream.js';

export const ATTACHMENT_MODES = Object.freeze([
    'browser-dm',
    'browser-room',
    'native-dm',
    'native-room',
    'cross-mode-dm',
    'linked-device',
]);

export const NATIVE_CHUNK_MAX_BYTES = 25 * 1024 * 1024;

export function evaluateAttachmentRoute({
    mode,
    size,
    buildDirectMode = 'direct',
    historyEnabled = true,
    e2eReady = true,
    peerDirectVersion = 0,
    peerStreamVersion = 0,
    roomDirectEnabled = false,
    nativeMediaAvailable = false,
    nativeStreamBridgeReady = false,
    hasPreparedLegacyJob = false,
} = {}) {
    if (hasPreparedLegacyJob === true) {
        return Object.freeze({
            allowed: true,
            protocol: 'preserve-prepared',
            custody: 'prepared_job',
            fallbackToPod: false,
            reason: null,
        });
    }
    if (!ATTACHMENT_MODES.includes(mode)) {
        return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'unsupported' });
    }
    if (!Number.isSafeInteger(size) || size < 0) {
        return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'file_invalid' });
    }
    if (size > DIRECT_STREAM_MAX_BYTES) {
        return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'file_too_large' });
    }
    if (buildDirectMode !== 'direct') {
        return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'file_sends_paused' });
    }

    if (mode === 'browser-dm') {
        if (!historyEnabled) {
            return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'history_disabled' });
        }
        if (!e2eReady) {
            return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'unsupported' });
        }
        if (peerDirectVersion !== 1) {
            return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'unsupported_peer' });
        }
        if (size <= DIRECT_FILE_BYTES) {
            return Object.freeze({
                allowed: true, protocol: 'direct-dm-inline', custody: 'endpoint_direct', fallbackToPod: false, reason: null,
            });
        }
        if (peerStreamVersion !== 1) {
            return Object.freeze({
                allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'stream_unsupported_peer',
            });
        }
        return Object.freeze({
            allowed: true, protocol: 'direct-dm-stream', custody: 'endpoint_stream', fallbackToPod: false, reason: null,
        });
    }

    if (mode === 'browser-room') {
        if (!roomDirectEnabled) {
            return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'unsupported' });
        }
        return Object.freeze({
            allowed: true,
            protocol: size <= DIRECT_FILE_BYTES ? 'direct-room-inline' : 'direct-room-stream',
            custody: size <= DIRECT_FILE_BYTES ? 'endpoint_direct' : 'endpoint_stream',
            fallbackToPod: false,
            reason: null,
        });
    }

    if (mode === 'native-dm') {
        if (!historyEnabled) {
            return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'history_disabled' });
        }
        if (!e2eReady) {
            return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'unsupported' });
        }
        if (size > DIRECT_FILE_BYTES && peerDirectVersion === 1 && peerStreamVersion === 1) {
            if (!nativeStreamBridgeReady) {
                return Object.freeze({
                    allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'stream_sink_unavailable',
                });
            }
            return Object.freeze({
                allowed: true, protocol: 'direct-native-stream', custody: 'endpoint_stream', fallbackToPod: false, reason: null,
            });
        }
        if (peerDirectVersion === 1 && size <= DIRECT_FILE_BYTES) {
            return Object.freeze({
                allowed: true, protocol: 'direct-dm-inline', custody: 'endpoint_direct', fallbackToPod: false, reason: null,
            });
        }
        if (nativeMediaAvailable && size <= NATIVE_CHUNK_MAX_BYTES) {
            return Object.freeze({
                allowed: true, protocol: 'native-gateway-encrypted', custody: 'gateway_custody', fallbackToPod: false, reason: null,
            });
        }
        return Object.freeze({
            allowed: false,
            protocol: null,
            custody: 'none',
            fallbackToPod: false,
            reason: size > NATIVE_CHUNK_MAX_BYTES ? 'stream_unsupported_peer' : 'unsupported_peer',
        });
    }

    if (mode === 'cross-mode-dm') {
        if (!historyEnabled) {
            return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'history_disabled' });
        }
        if (!e2eReady || peerDirectVersion !== 1) {
            return Object.freeze({ allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'unsupported_peer' });
        }
        if (size <= DIRECT_FILE_BYTES) {
            return Object.freeze({
                allowed: true, protocol: 'direct-dm-inline', custody: 'endpoint_direct', fallbackToPod: false, reason: null,
            });
        }
        if (peerStreamVersion !== 1) {
            return Object.freeze({
                allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'stream_unsupported_peer',
            });
        }
        if (!nativeStreamBridgeReady) {
            return Object.freeze({
                allowed: false, protocol: null, custody: 'none', fallbackToPod: false, reason: 'stream_sink_unavailable',
            });
        }
        return Object.freeze({
            allowed: true, protocol: 'direct-native-stream', custody: 'endpoint_stream', fallbackToPod: false, reason: null,
        });
    }

    // `native-room` and `linked-device` do not inherit browser-DM direct capability (R551-06, R551-08).
    return Object.freeze({
        allowed: false,
        protocol: null,
        custody: 'metadata_only',
        fallbackToPod: false,
        reason: 'unsupported',
    });
}

/**
 * Classify delivery/custody status without ever conflating gateway custody or
 * single-member room receipts with complete recipient delivery (R551-03, R551-06).
 */
export function classifyDeliveryCustody({
    mode,
    gatewayCommitted = false,
    recipientReceiptVerified = false,
    roomDeliveredDevices = [],
} = {}) {
    if (mode === 'browser-room' || mode === 'native-room') {
        const count = Array.isArray(roomDeliveredDevices) ? new Set(roomDeliveredDevices).size : 0;
        return Object.freeze({
            state: count > 0 ? 'room_device_verified' : 'awaiting_member_downloads',
            recipientDelivered: false, // One member's receipt never implies whole-room delivery
            verifiedDeviceCount: count,
        });
    }
    if (recipientReceiptVerified === true) {
        return Object.freeze({
            state: 'recipient_verified',
            recipientDelivered: true,
            verifiedDeviceCount: 1,
        });
    }
    if (gatewayCommitted === true) {
        return Object.freeze({
            state: 'gateway_custody',
            recipientDelivered: false, // Gateway holding ciphertext is NOT recipient delivery
            verifiedDeviceCount: 0,
        });
    }
    return Object.freeze({
        state: 'pending',
        recipientDelivered: false,
        verifiedDeviceCount: 0,
    });
}
