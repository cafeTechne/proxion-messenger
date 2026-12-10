import { describe, expect, it } from 'vitest';
import { DIRECT_FILE_BYTES } from './direct-file-protocol.js';
import { DIRECT_STREAM_MAX_BYTES } from './direct-file-stream.js';
import {
    evaluateAttachmentRoute, classifyDeliveryCustody, NATIVE_CHUNK_MAX_BYTES,
} from './native-direct-file-policy.js';

describe('native-direct-file-policy: mode boundaries, prepared jobs, and custody rules', () => {
    it('preserves prepared legacy encrypted sends untouched without converting or falling back to pods', () => {
        const decision = evaluateAttachmentRoute({
            mode: 'native-dm',
            size: 1024,
            buildDirectMode: 'paused',
            hasPreparedLegacyJob: true,
        });
        expect(decision).toEqual({
            allowed: true,
            protocol: 'preserve-prepared',
            custody: 'prepared_job',
            fallbackToPod: false,
            reason: null,
        });
    });

    it('isolates browser-dm, browser-room, native-dm, cross-mode-dm, and linked-device capabilities', () => {
        // Browser DM: <= 2 MiB inline, > 2 MiB up to 2 TiB requires peerStreamVersion=1, never falls back to pod
        expect(evaluateAttachmentRoute({
            mode: 'browser-dm', size: DIRECT_FILE_BYTES, peerDirectVersion: 1, peerStreamVersion: 0,
        })).toMatchObject({ allowed: true, protocol: 'direct-dm-inline', fallbackToPod: false });

        expect(evaluateAttachmentRoute({
            mode: 'browser-dm', size: DIRECT_FILE_BYTES + 1, peerDirectVersion: 1, peerStreamVersion: 0,
        })).toMatchObject({ allowed: false, reason: 'stream_unsupported_peer', fallbackToPod: false });

        expect(evaluateAttachmentRoute({
            mode: 'browser-dm', size: DIRECT_STREAM_MAX_BYTES, peerDirectVersion: 1, peerStreamVersion: 1,
        })).toMatchObject({ allowed: true, protocol: 'direct-dm-stream', fallbackToPod: false });

        // Browser-DM capability does NOT grant browser-room or linked-device support
        expect(evaluateAttachmentRoute({
            mode: 'browser-room', size: 1024, peerDirectVersion: 1, roomDirectEnabled: false,
        })).toMatchObject({ allowed: false, reason: 'unsupported', fallbackToPod: false });

        expect(evaluateAttachmentRoute({
            mode: 'browser-room', size: 50 * 1024 * 1024, roomDirectEnabled: true,
        })).toMatchObject({ allowed: true, protocol: 'direct-room-stream', fallbackToPod: false });

        expect(evaluateAttachmentRoute({
            mode: 'linked-device', size: 1024, peerDirectVersion: 1, peerStreamVersion: 1,
        })).toMatchObject({ allowed: false, custody: 'metadata_only', reason: 'unsupported', fallbackToPod: false });

        // Native / cross-mode > 2 MiB requires nativeStreamBridgeReady
        expect(evaluateAttachmentRoute({
            mode: 'cross-mode-dm', size: NATIVE_CHUNK_MAX_BYTES + 1,
            peerDirectVersion: 1, peerStreamVersion: 1, nativeStreamBridgeReady: false,
        })).toMatchObject({ allowed: false, reason: 'stream_sink_unavailable', fallbackToPod: false });

        expect(evaluateAttachmentRoute({
            mode: 'cross-mode-dm', size: DIRECT_STREAM_MAX_BYTES,
            peerDirectVersion: 1, peerStreamVersion: 1, nativeStreamBridgeReady: true,
        })).toMatchObject({ allowed: true, protocol: 'direct-native-stream', fallbackToPod: false });
    });

    it('never relabels gateway custody or single-member room receipts as recipient delivery', () => {
        expect(classifyDeliveryCustody({
            mode: 'native-dm', gatewayCommitted: true, recipientReceiptVerified: false,
        })).toEqual({
            state: 'gateway_custody',
            recipientDelivered: false,
            verifiedDeviceCount: 0,
        });

        expect(classifyDeliveryCustody({
            mode: 'native-dm', gatewayCommitted: true, recipientReceiptVerified: true,
        })).toEqual({
            state: 'recipient_verified',
            recipientDelivered: true,
            verifiedDeviceCount: 1,
        });

        expect(classifyDeliveryCustody({
            mode: 'browser-room',
            roomDeliveredDevices: ['https://pod.example/bob/profile/card#me#did:key:z6MkBob'],
        })).toEqual({
            state: 'room_device_verified',
            recipientDelivered: false,
            verifiedDeviceCount: 1,
        });
    });
});
