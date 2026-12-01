# FEAT-01: Group voice channels in Solid browser rooms

Status: completed_local. Created from the request for drop-in gaming voice in browser rooms.
Order: 37. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

One persistent voice channel per Solid browser room. Accepted members explicitly
join or leave without a friend request. Reuse WebRTC mesh audio, mute, camera and
screen controls. Start with eight concurrent participants and an explicit full
channel result. Membership and signaling travel through Solid; media travels
through WebRTC. Browser media permissions and network traversal still apply.

## Steps

- [x] Define signed room roster, expiring participant beacons and session-bound signaling.
- [x] Provision member-only WAC/ACP voice resources and reconcile access on approval, removal and closure.
- [x] Connect browser room discovery/signaling to the existing group media engine and controls.
- [x] Handle failed joins, stale peers, account changes, permission failures and leave without retaining capture.
- [x] Test protocol/lifecycle cases and real three-browser room joins, audio, mute, leave/rejoin and removal under WAC/ACP.
- [x] Run affected call/room regressions, update capability documentation and commit evidence.

## Acceptance

A member can join an existing room channel without a gateway or a separate
one-to-one call. Three browser accounts exchange audio through a mesh. Leaving,
revocation, session loss and failed joins release media. Old signals cannot attach
to a new channel session; non-members cannot join. Reload requires a fresh explicit
join and must not silently enable the microphone. Existing native and one-to-one
calls remain functional. Local fixtures do not establish physical/provider signoff.

## Checkpoint protocol

Save actions and evidence before advancing. Keep this new feature separate from
the previously closed MVP exclusions. No deployment or production messages are
part of this work. Preserve existing account, identity and message state.

## Execution record

Execution events below are the durable resume log. External provider and physical
device acceptance remain separate.

## Implementation and test findings

The owner publishes a signed roster at `rooms/{id}/voice.json` and grants accepted
members access to expiring, signed beacons in the chat's `voice/` container. Chat
permissions remain Read plus Append. Voice discovery never treats a beacon as
membership authority. Policy updates use the existing descriptor version checks;
roster and beacon replacements use HTTP preconditions. A heartbeat or leave cannot
replace a newer device session. The current account signer must still own its
publication before it can keep sending heartbeats.

Each peer pair uses a fresh session binding and one offerer chosen by binary WebID
order, independent of browser language. Signed negotiation rounds separate failed
connection rebuilds from delayed old offers, answers and ICE candidates. Early ICE
and offers received before local media readiness remain bounded and queued.
Heartbeats run every five seconds. A separate 20-second deadline releases capture
even when a join or discovery request is still pending. Session invalidation,
page shutdown, tab handoff, confirmed removal and leave also release capture.

The stronger browser test exposed two existing group-media gaps. Answerers created
an unnegotiated video sender; they now adopt the offer's sending transceivers.
RTP counters also passed while the media-element playback check timed out. Group
audio now uses an audio-only element independently of dormant video, with an
explicit Enable sound control when playback is blocked. Native group playback is
tested as well. A peer arriving during screen sender admission is included before
sharing is announced; a later joiner receives the active screen track.

Real local WAC and ACP checks verify owner-only roster writes, denied outsider
discovery/publication, accepted-member beacon writes and removal/closure. Both
three-browser journeys verify two remote audio streams actually playing, decoded
video, simulated ICE failure recovery, mute, screen sharing, join/leave/rejoin,
owner departure, removal and explicit rejoin after reload. The initial failures
remain in `artifacts/remediation/FEAT-01/`. A supplemental one-to-one smoke first
ran from the wrong directory; the corrected invocation passed without a product
change for that invocation error.

Policy references: [Solid resource writes](https://solidproject.org/TR/protocol#writing-resources),
[WAC](https://solidproject.org/TR/wac), [ACP](https://solidproject.org/TR/acp).

- 2026-12-01T17:49:58.056574+00:00: start: Implement member-scoped room discovery and signed, session-bound mesh signaling, then connect the existing group media engine and verify three browser accounts.

- 2026-12-01T18:03:55.560614+00:00: action: Three isolated browser members now exchange actual RTP audio, mute/unmute, leave/rejoin and lose voice on owner removal. Real WAC/ACP storage tests passed. Extend camera/screen/late-join/reload coverage, add lifecycle and routing regressions, and run the required shared-call/native and Solid suites.

- 2026-12-01T18:29:01.416748+00:00: action: WAC and ACP three-browser journeys now verify audible playback, explicit autoplay recovery, failed-peer reconnect with signed negotiation rounds, camera/screen decoding, late joins, owner leave/rejoin, removal and reload. Final frontend has 3403 passing tests and all 22 live Solid integration cases pass. Preserve the initial group video/playback failures and the corrected supplemental call invocation. Finish frozen-source browser follow-ups, static gates and the remaining native combined regression before final closeout.

- 2026-12-01T18:30:17.143734+00:00: verify: Implemented eight-person Solid browser room voice with membership-aware WAC/ACP policies, explicit joins, signed beacons/session and negotiation-round signals, early ICE buffering, bounded join/heartbeat expiry, device replacement and media cleanup. Full frontend: 3403 passed, 70 optional skips. All 22 live Solid integration tests passed. Three-browser WAC and ACP journeys pass actual audio playback/autoplay recovery, peer rebuild, decoded camera/screen video, late joins, mute, owner leave/rejoin, removal and reload without auto-capture. Native voice playback and one-to-one call follow-ups passed. Lint/i18n (1257 keys, 11 existing partial-draft warnings)/authn/whitespace passed. Added final explicit post-reload rejoin assertion for the committed-source follow-up. Required broad native combined phase remains running; do not mark final acceptance complete yet.

- 2026-12-01T18:30:26.636182+00:00: commit: 69328e10c4080f4658da4a90f089f9bbc2dfac47

- 2026-12-01T18:35:50.101259+00:00: final_acceptance: Local feature acceptance passed: 3403 frontend tests (70 optional skips), all 22 live Solid cases, and all 44 required browser cases have passing results after the recorded two group-media fixes. Both committed-source WAC/ACP three-browser journeys pass actual playback, reconnect, camera/screen/late join, removal and fresh explicit rejoin after reload. Shared native voice and one-to-one calls pass. Initial failures and source windows retained in docs/acceptance/room-voice-69328e1.json. External/provider/device signoff remains open.
