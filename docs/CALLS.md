# Calls: voice, video, screen sharing

Proxion supports 1:1 voice and video calls and screen sharing, plus group voice
channels. This document describes how calls work and what makes them private.

## Solid browser room voice

Every Solid browser room has one drop-in voice channel for up to eight people.
Open the room and choose **Join voice**, then allow microphone access. Accepted
room members can join without becoming friends or placing individual calls.
Use the channel panel to mute, enable video, share a screen or leave. Camera and
screen capture require browser support and permission; concurrent video uses the
mesh quality limits described below. Screen sharing carries video without system
audio. Leave room voice before starting a one-to-one call.
If the browser blocks playback, choose **Enable sound** in the channel panel.

An older room gains the required resources when its owner opens it in the updated
browser app. After that, accepted members can use voice while the owner is offline.
Voice remains connected while navigating between conversations. Reloading or
closing the app ends that device's participation; a reload never automatically
enables its microphone. A disconnected peer expires after 20 seconds. Membership
is checked while connected, and losing room access or an authenticated session
ends local capture. An unreachable pod also ends the channel after its heartbeat
deadline. Rejoin explicitly after recovering access or connectivity.

Solid stores a signed owner roster, short-lived signed participant beacons and
session-bound signals. Its access policies restrict discovery to current room
members. The roster is owner-controlled; beacon writes grant no membership or
additional chat editing rights. Beacons are replaced conditionally so a delayed
heartbeat or leave cannot overwrite a newer device session. Each pair uses the
existing signed WebRTC fingerprint checks. Audio and video use direct WebRTC or
the configured TURN relay, separate from Solid storage.

This channel is available in browser mode. Gateway-native voice channels use
their existing gateway protocol; opening a Solid room in gateway mode does not
join its browser group channel. Automated local WAC/ACP journeys cover three
browser accounts, RTP audio, decoded camera/screen video, mute, late joins,
removal and reload. Physical devices and real-network traversal remain recorded
in [GAP-02](OPEN_GAPS.md#gap-02) and [GAP-03](OPEN_GAPS.md#gap-03).

## How the media flows

Calls use WebRTC. The two devices connect peer to peer and exchange audio and video
directly. The gateway relays only the signaling (the SDP offer/answer and ICE
candidates that let the peers find each other); it never carries the media. When a
direct path is blocked by NAT, a TURN relay forwards the packets, but those packets
are already encrypted, so the relay sees ciphertext, not your call.

## Connecting through restrictive networks

To connect peer to peer, each device has to discover an address the other can reach.
On ordinary home networks this works with STUN: a server tells each device the public
address its packets come from. A STUN server learns that address and when the device
connects. Proxion uses the public STUN servers of Cloudflare and Nextcloud by
default, and Settings > Calls can turn them off. Some networks (symmetric NAT, and many corporate or mobile/CGNAT firewalls)
allow no direct path at all. There the call needs a TURN relay: a server both sides can
reach that forwards the encrypted packets between them (the media stays end-to-end
encrypted, so a relay only ever carries ciphertext).

Proxion tries, in order:
1. **STUN and built-in TURN** from the user's own infrastructure: the gateway's STUN
   responder (`PROXION_STUN_PORT`, see [CONFIGURATION.md](CONFIGURATION.md)), its
   built-in first-party TURN relay when enabled (`PROXION_TURN_ENABLED=1`, configured
   with `PROXION_TURN_ADVERTISED_IP`, `PROXION_TURN_PORTS`, `PROXION_TURN_KBPS`,
   `PROXION_TURN_PPS`, and `PROXION_TURN_GLOBAL_KBPS`), and the host of any relay the
   user added (TURN servers answer STUN too). The public STUN
   servers are on unless turned off in Settings > Calls. Without
   any STUN, devices on the same network or with a public address still connect directly;
   others need a relay.
2. **A free default public TURN relay** (off by default; users can opt in via Settings >
   Calls when no first-party relay is configured). Proxion does not run this relay; see
   the runbook below.
3. **A relay the user added** in Settings > Calls (their provider's TURN, or their own),
   and any relay a self-hosted gateway configures with `TURN_URL` + `TURN_SECRET` (coturn
   shared secret; `docker-compose.full.yml` bundles one, see [SELF_HOSTING.md](SELF_HOSTING.md)).

Settings > Calls also has **Test call connectivity**: it gathers ICE candidates and reports
whether the network is reachable and whether a relay is available, so a user can diagnose a
restrictive network before (or after) a call fails, and fix it by adding a relay.

### Maintainer runbook: the default public relay broke

The default public relay in step 2 is a **free, best-effort, third-party service** (like
the optional public STUN servers). It will eventually change endpoints, rate-limit, or shut down;
when it does, users behind restrictive NAT stop being able to connect calls.

- **Where it lives:** one constant, `DEFAULT_TURN`, in
  [`web/connectivity.js`](../web/connectivity.js). That file has the full inline runbook.
  Nothing else hard-codes a relay; everything reads `DEFAULT_TURN`.
- **How to tell it is the cause:** on a restrictive network, Settings > Calls > "Test call
  connectivity" reports "host only" instead of the "relay" verdict, even with the default
  relay enabled.
- **How to fix:** replace `DEFAULT_TURN` with another free/paid provider (Cloudflare TURN,
  Twilio, Xirsys, metered.ca) or a self-hosted coturn, then ship a release. Verify with the
  self-test (it should report the "relay" verdict on a restrictive network).
- **Meanwhile,** affected users can add their own relay in Settings > Calls without waiting
  for a release.

When a call still cannot find any path and no relay is reachable, it does not fail
silently: the caller is told the network is blocking a direct connection and a relay is
needed, which is the actual fix rather than a dead end.

## Encryption

WebRTC media is encrypted end to end by DTLS-SRTP. The peers derive the media keys
during the DTLS handshake that runs directly between them, so no server in the path,
the gateway or a TURN relay, ever holds the keys or sees plaintext audio or video.

### Signals stored on a pod

Calls between Solid accounts are signaled through each contact's pod call inbox,
and room voice and room file controls travel the same way. Every signal is sealed
to the recipient's MLKEM1024-P384 key (ML-KEM-1024 with P-384, 1665 B) before it is written, and
bound to the recipient's WebID (`web/sealed-drop.js`). The pod host sees a blob,
its size and its time, but not the SDP, the ICE candidates or the IP addresses
inside them, and not who sent it. A contact whose PQ KEM key cannot be fetched is
not called rather than sent a readable signal. The signature checks below still
run on the opened signal. `smoke_cross_mode_call.mjs` records every write into a
call inbox from both builds and fails if any is not sealed.

## Authentication: defeating a tampered gateway

Encryption alone does not stop a malicious relay from sitting in the middle of the
handshake by swapping the DTLS fingerprint in the SDP it forwards. Proxion closes
that: each device signs the DTLS fingerprint from its own SDP with its Ed25519
identity key, and the other device verifies that signature against the contact's known
identity (their `did:key`) and checks that the signed fingerprint matches the one in
the SDP it actually received.

- If the signature is valid and binds to the identity you know the contact by, the call
  shows **Verified**, and you have cryptographic proof the media channel is with them.
- If the signer cannot be bound to that contact (for example an older client with no
  proof), the call shows **Unverified**. It still connects and is still DTLS-SRTP
  encrypted; you simply do not have the extra identity proof.
- If the signer IS your contact but the fingerprint signature does not check out, that
  is the fingerprint of a tampered media channel. The call is **refused**.

Binding across gateways. A call is signed by the browser's own key, while a federated
contact is known to you by their gateway identity (federation relationships are keyed
gateway to gateway). Proxion bridges the two: your gateway issues a short-lived
certificate binding your browser's signing key to its gateway identity, and the call
carries it, so the far side can tie the signature to the contact it already trusts and
show **Verified** even across gateways. A device linked to your account is bridged the
same way. When no such proof is present, the call is allowed but shown Unverified rather
than refused, so a legitimate call is never blocked; only a proven fingerprint swap or a
certificate that fails to chain is refused. The media is end-to-end encrypted regardless.

Downgrade protection. Once a contact is known to bind their calls, because we have already
accepted a bound (Verified) call from them, or because their relationship advertises it, a
later call from them that arrives with no binding proof is treated as a downgrade (a
stripped or withheld certificate) and refused, not quietly allowed. A contact we cannot
confirm is capable is still allowed as Unverified, so peers on older clients are never
blocked. This matters most when a gateway is shared or hosted rather than one you run
yourself; see [SECURITY-MODEL.md](SECURITY-MODEL.md#calls) for the threat boundary.

## Privacy of capture

- The camera and screen are never captured without an explicit action from you, and
  the browser's own permission prompt gates every capture.
- A self-view shows exactly what your camera is sending, and the screen picker shows
  what you are about to share.
- While your camera or screen is live, the call widget shows an indicator, so you
  always know what is being sent.
- Nothing is recorded. Media streams exist only for the duration of the call.

## Group calls

Group calls run as a mesh: each participant holds a direct peer connection to every
other, so there is no media server and the same DTLS-SRTP encryption and fingerprint
authentication apply to every pair. Camera and screen sharing work in a group; one
camera fans out to each peer.

Because mesh video bandwidth grows with the number of concurrent senders, the call
separates two limits. Audio is cheap and scales to a dozen or so participants. Video is
bounded not by call size but by how many people share at once: turning your camera on
past that cap is declined with a message, and audio is unaffected. Each video sender's
bitrate also scales down automatically as the call grows. The active speaker is
spotlighted so a larger call stays legible.

There is no media server and no recording: calls are peer to peer, which is what keeps
the media out of any middle box. Larger video rooms than a mesh can carry would need a
selective forwarding server, which would put media through a server and is deliberately
not part of Proxion.
