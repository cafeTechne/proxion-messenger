# Current capabilities and storage

This is the maintained feature boundary. Work that local tests cannot close is in
[open gaps](OPEN_GAPS.md). A locally tested path does not establish
deployment, provider, physical-device or packaged-release signoff.

All file transfers (WebID DMs, Solid rooms, native gateway DMs and native
gateway rooms) move bytes device to device over WebRTC data channels. Solid pods
and gateways carry only bounded control metadata, never file bytes; downloading
a direct file requires the sender or a room member who already has a copy to be
online. The exception is [sending through your pod](#files-through-your-pod).
See [DIRECT_FILE_PROTOCOL.md](DIRECT_FILE_PROTOCOL.md) for the wire
protocol, session bounds, post-quantum channel layer, recovery, retention and
the `PROXION_DIRECT_FILES=0` / `PROXION_ROOM_DIRECT_FILES=0` outgoing pause
switches.

| Feature | Solid browser rooms | WebID direct messages | Gateway rooms and native DMs |
| --- | --- | --- | --- |
| Sign-in and persistence | Solid account; pod memberships restored after reload | Solid account; encrypted protocol state and history also depend on this browser | Local identity and gateway storage; optional pod backing |
| Privacy | Pod access controls; authorized participants and apps can read room text | End-to-end encryption | Native DMs use end-to-end encryption; room text uses room access controls |
| Friends and messaging | Member/message menus can request friendship and open a DM | Friend requests and encrypted exchange | Gateway contacts and signed exchange |
| Edit, delete, reactions, pins, polls | Signed room operations supported | These operations remain unavailable for WebID DMs | Supported for compatible native conversations; cross-mode DMs have WebID limits |
| Attachments and voice notes | Direct device-to-device room offers (`<= 2 MiB` inline, `> 2 MiB` up to `2 TiB` streaming) with per-device receipts alongside read-only legacy pod files | Direct device-to-device transfers (`<= 2 MiB` inline cached, `> 2 MiB` up to `2 TiB` disk streaming when both peers advertise `direct_file_stream_v: 1`) | Direct device-to-device transfers for native DMs and native rooms (`<= 2 MiB` inline, `> 2 MiB` up to `2 TiB` disk streaming via `stream_source_*` / `stream_sink_*`); gateway file custody is removed |
| Scheduled/disappearing messages | Unavailable | Unavailable | Supported for compatible gateway conversations |
| Room administration | Owner approval, participant leave/removal and room closure | Not applicable | Broader gateway administration; pod room ownership transfer and bans remain unavailable |
| Calls | Drop-in room voice for up to eight browser participants, mute, camera and screen sharing where supported; one-to-one calls through DMs | Voice/video signaling with WebRTC media | Native and cross-mode one-to-one calls; native room voice. Solid room group voice currently requires browser mode |
| Local history and reset | Local reset covers Proxion accounts on this browser and preserves other apps | Some history, keys and pending files are device-bound | Gateway history and local browser caches are separate stores |
| Backup/import/export | Local DM transcript download; gateway backup and account transfer unavailable in browser mode | Readable transcript of retained text and file descriptions; browser key/media recovery remains open | Same local transcript; gateway identity recovery kit and account data transfer are separate operations |
| Pod capacity and cleanup | Provider-reported usage and quota where exposed; explicit full-storage recovery; conditional removal of selected own room files | Destination storage refusals block automatic writes until explicit retry | Room inventory remains read-only through the gateway bridge; capacity metadata may be unavailable |
| Notifications | Foreground/in-app | Foreground/in-app in browser mode | Optional closed-app delivery needs an acknowledged subscription, a running reachable gateway and working push/provider services |

### Files through your pod

In a browser direct message, **Send through my pod** works when the two devices
cannot connect, and the recipient does not need the sender online. The file (up to
512 MB) is encrypted in 4 MiB blocks, stored under `proxion/files/` in the
sender's pod with access for the recipient only, and deleted once they save it.
Uncollected files are removed after a week. Interrupted transfers start over.

### Large files by browser

Files above 2 MiB stream to disk (origin private file system) instead of chat
history. Results below come from local automation (`smoke_stream_reload.mjs`,
`smoke_room_share.mjs`); untested cells say so.

| | Chromium (Linux) | Firefox (Linux) | Safari (macOS) | Safari (iOS) |
| --- | --- | --- | --- | --- |
| Send and receive inline files (2 MiB and under) | Tested | Tested | Not tested | Not tested |
| Receive large files, written in place | Tested (512 MiB) | Tested (24 MiB) | Not tested | Not tested |
| Resume after the recipient reloads | Tested | Tested | Not tested | Not tested |
| Save a copy with progress (save picker) | Picker available, not automated | Falls back to a download link | Not tested | Not tested |
| Persistent storage | Asked when the first large download starts; a warning shows if refused | Asks the user; downloads do not wait for the answer | Not tested | Not tested |

Notification permission and a public origin establish prerequisites only. They
do not confirm subscription, background delivery or an available gateway.
Closing the browser-only app stops its supported notification path.

The browser MVP targets iOS, macOS and Linux. Local Chromium and Linux Firefox
automation cover fixtures; physical devices, solidcommunity.net and the live
Pages deployment remain separate signoff items. Screen capture, media devices
and real-network call traversal also depend on platform support and permissions.

### Calls on iOS Safari and the home-screen app

- Microphone and camera capture start only from a tap (Call, Join voice, Answer, Camera). Nothing requests media on load or from a timer.
- Capture needs HTTPS and `navigator.mediaDevices`. Where it is missing, joining a call shows an unsupported message instead of failing silently. A blocked permission shows a message naming the system setting.
- iOS ends the microphone track when the app is backgrounded and has no background WebRTC audio. On return to the foreground the client swaps a fresh track into the call; if iOS refuses without a tap, a message asks the user to leave and rejoin the call.
- Output device selection (`setSinkId`) is not offered. Audio plays through the system route chosen in iOS.
- The client sets no codec preferences, so Safari negotiates H.264 alongside VP8 and VP9.

Open a Solid room and choose **Join voice** to enter its channel. Room membership
is sufficient; a separate friend request is not required. An older room gains
voice resources when its owner opens it in the updated browser app. Joining
requires microphone permission. Leaving, confirmed access removal or session loss
stops capture. A reload preserves room membership and requires another explicit
voice join. Closing the browser ends the call. See [Calls](CALLS.md).

Store device data carefully. Reopening a room from its pod does not recreate
lost DM keys, unsent transfers, or every media file on a new device. Browser
key backup, full linked-device media fanout and device-loss recovery are not
promised by the room persistence path.

Settings > Privacy > Download DM transcript saves this account's retained DM
text and file descriptions as a plaintext JSON file, after explicit confirmation.
Keep the download private. It excludes attachment bytes, room history, private
keys, protocol state and prepared sends. The versioned transcript is readable
outside the app; it cannot restore an identity or messaging session and has no
import action. Exports exceeding 20,000 messages or 16 MiB of message data fail
without downloading a partial transcript. Disabling new history saves does not
remove previously retained messages from this download.


Settings > Pod & sync > Pod capacity reads the provider's advertised storage
metadata. Missing values remain unknown; a provider software default is not an
account measurement. Stored room files shows a partial page subtotal and can
order that page by size. The browser client can download a versioned stored file
(up to 16 MiB) and remove it after a separate confirmation. Chunks are individual
stored pieces, not complete attachment backups. Shared message references remain
in place, so deleting a needed piece can make an attachment unavailable to members.

An explicit storage refusal pauses writes to that destination, including a room
owner's or recipient's pod. Healthy reads and reload do not release the pause.
Use Retry writes after the owner frees space, or retry an individual message.
The room retry queue preserves existing entries when full and warns if another
message cannot be retained for reload recovery. Browser eviction or unavailable
browser storage can still prevent local recovery. The bounded implementation and
verification record are in [the storage plan](POD_STORAGE_PLAN.md).
