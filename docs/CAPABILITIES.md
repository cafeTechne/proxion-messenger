# Current capabilities and storage

This is the maintained feature boundary. The [application review](APPLICATION_REVIEW.md)
records the earlier baseline; [remediation progress](remediation/PROGRESS.json)
records fixes and outstanding acceptance. A locally tested path does not establish
deployment, provider, physical-device or packaged-release signoff.

The planned attachment architecture uses pods for control metadata and transfers
file bytes between authorized devices. See the [direct-transfer roadmap](DIRECT_FILE_TRANSFER_ROADMAP.md)
for protocol, availability, migration and acceptance work. The table below records
current behavior; browser attachments still use pod-hosted chunks today. The
[protocol foundations](DIRECT_FILE_PROTOCOL.md) include local source/control
separation. The [session controller](DIRECT_FILE_SESSION.md) now handles bounded
data-channel transfers and local storage/receipt retry in Chromium and Firefox
probes. The [protected DM adapter](DIRECT_FILE_DM.md) also passes a signed-in Solid
transport journey. An opt-in [composer prototype](DIRECT_FILE_UI.md) now supports
offers, transfer cards, files, voice notes, GIFs and forwarding through those
modules. Normal file sends continue to use the current routes below while
source-retention and migration work remains open.

The prototype also has [local recovery](DIRECT_FILE_RECOVERY.md): verified history
reuse, exact-file reselection, explicit transfer-cache cleanup and durable received
progress. Complete verified downloads can finish saving after reload without
retransmission. Partial bytes stay visibly unfinished and can be discarded with
confirmation. The recipient can explicitly resume the missing tail after both
endpoints reload, using fresh authenticated connection identities and the original
accepted session. Explicit journal compaction preserves completed authority and
prepared sends. Source owners can publish short-lived verified availability. A
completed original can be recovered from its original recipient after explicit
per-request permission, including missing-tail recovery after both endpoints
reload. The original message and delivery record stay fixed. Room/native routing
and physical-device/network acceptance retain their separate gates.

| Feature | Solid browser rooms | WebID direct messages | Gateway rooms and native DMs |
| --- | --- | --- | --- |
| Sign-in and persistence | Solid account; pod memberships restored after reload | Solid account; encrypted protocol state and history also depend on this browser | Local identity and gateway storage; optional pod backing |
| Privacy | Pod access controls; authorized participants and apps can read room text | End-to-end encryption | Native DMs use end-to-end encryption; room text uses room access controls |
| Friends and messaging | Member/message menus can request friendship and open a DM | Friend requests and encrypted exchange | Gateway contacts and signed exchange |
| Edit, delete, reactions, pins, polls | Signed room operations supported | These operations remain unavailable for WebID DMs | Supported for compatible native conversations; cross-mode DMs have WebID limits |
| Attachments and voice notes | Shared pod files and private copies | Encrypted transfers; native media depends on original primary-device custody | Transfer behavior depends on peer mode and linked-device support |
| Scheduled/disappearing messages | Unavailable | Unavailable | Supported for compatible gateway conversations |
| Room administration | Owner approval, participant leave/removal and room closure | Not applicable | Broader gateway administration; pod room ownership transfer and bans remain unavailable |
| Calls | Drop-in room voice for up to eight browser participants, mute, camera and screen sharing where supported; one-to-one calls through DMs | Voice/video signaling with WebRTC media | Native and cross-mode one-to-one calls; native room voice. Solid room group voice currently requires browser mode |
| Local history and reset | Local reset covers Proxion accounts on this browser and preserves other apps | Some history, keys and pending files are device-bound | Gateway history and local browser caches are separate stores |
| Backup/import/export | Local DM transcript download; gateway backup and account transfer unavailable in browser mode | Readable transcript of retained text and file descriptions; browser key/media recovery remains open | Same local transcript; gateway identity recovery kit and account data transfer are separate operations |
| Pod capacity and cleanup | Provider-reported usage and quota where exposed; explicit full-storage recovery; conditional removal of selected own room files | Destination storage refusals block automatic writes until explicit retry | Room inventory remains read-only through the gateway bridge; capacity metadata may be unavailable |
| Notifications | Foreground/in-app | Foreground/in-app in browser mode | Optional closed-app delivery needs an acknowledged subscription, a running reachable gateway and working push/provider services |

Notification permission and a public origin establish prerequisites only. They
do not confirm subscription, background delivery or an available gateway.
Closing the browser-only app stops its supported notification path.

The browser MVP targets iOS, macOS and Linux. Local Chromium and Linux Firefox
automation cover fixtures; physical devices, solidcommunity.net and the live
Pages deployment remain separate signoff items. Screen capture, media devices
and real-network call traversal also depend on platform support and permissions.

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
