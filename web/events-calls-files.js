// Call signalling and direct file-transfer events from the gateway, split out of main.js handleEvent.
export function createCallFileEvents(main) {
    return function handle(event) {
        const {
            dmFallbackName, fileTransfer, handlePeerDiscovered, resolvePeerName, showOsNotification, t,
            transport, voice,
        } = main;
        switch (event.type) {
            case "voice_invite":
                // Group channel: if we're in a voice channel, auto-answer offers
                // from channel peers instead of showing the 1:1 ringing banner.
                if (transport.mode !== 'web' && voice.state._inVoiceChannel && event.caller_webid) {
                    voice._addChannelParticipant(event.caller_webid);
                    voice.initWebRTCForPeer(event.caller_webid, event.session_id, false, event.sdp_offer,
                        { session_id: event.session_id, fp_sig: event.fp_sig, fp_signer: event.fp_signer, fp_cert: event.fp_cert })
                        .catch(console.warn);
                } else {
                    voice.showVoiceBanner(event);
                    const _caller = event.display_name || resolvePeerName(event.caller_webid)
                        || dmFallbackName(event.caller_webid);
                    showOsNotification(t('voice.incomingFrom', { name: _caller }), '');
                }
                break;
            case "voice_answer":
                // Group channel: route the answer to the per-peer connection.
                if (transport.mode !== 'web' && event.from_webid && voice.state.peerConnections[event.from_webid]) {
                    voice.handleGroupVoiceAnswer(event);
                } else {
                    voice.handleVoiceAnswer(event);
                }
                break;
            case "ice_candidate":
                // Group channel: route the candidate to the per-peer connection.
                if (transport.mode !== 'web' && event.from_webid && voice.state.peerConnections[event.from_webid]) {
                    voice.handleGroupIceCandidate(event);
                } else {
                    voice.handleIceCandidate(event);
                }
                break;
            case "voice_hangup":
                voice.handleVoiceHangup(event);
                break;
            case "voice_unavailable":
                voice.handleVoiceUnavailable(event);
                break;
            case "voice_signal":
                voice.handleVoiceSignalRelay(event);
                break;
            case "voice_peer_joined":
                voice.handleVoicePeerJoined(event);
                break;
            case "voice_peer_present":
                voice.handleVoicePeerPresent(event);
                break;
            case "voice_peer_left":
                voice.handleVoicePeerLeft(event);
                break;
            // Cross-gateway voice channel relay deliveries
            case "voice_channel_peer_joined":
                voice.handleVoicePeerJoined(event);
                break;
            case "voice_channel_peer_present":
                voice.handleVoicePeerPresent(event);
                break;
            case "voice_channel_state":
                voice.setVoiceChannelState(event.room_id, event.participants);
                break;
            // R39: chunked file transfer
            case "file_offer":    fileTransfer.handleFileOffer(event); break;
            case "file_accept":   fileTransfer.handleFileAccept(event); break;
            case "file_reject":   fileTransfer.handleFileReject(event); break;
            case "file_chunk":    fileTransfer.handleFileChunk(event); break;
            case "file_complete": fileTransfer.handleFileComplete(event); break;
            case "file_unreachable": fileTransfer.handleFileUnreachable(event); break;
            case "file_chunk_ack":   fileTransfer.handleFileChunkAck(event); break;
            case "file_send_failed": fileTransfer.handleFileSendFailed(event); break;
            case "file_received":    fileTransfer.handleFileReceived(event); break;
            case "peer_discovered":
                handlePeerDiscovered(event);
                break;
            default:
                return false;
        }
        return true;
    };
}
