# Pod capacity, full-storage recovery, and cleanup

Status: completed_local. Stages 1, 2, and 3 are implemented and locally verified.

Architecture follow-up: new attachments should use pods for control metadata and
transfer file bytes between user devices. The [direct-transfer roadmap](DIRECT_FILE_TRANSFER_ROADMAP.md)
defines that planned replacement. The completed work below covers current pod
storage behavior and existing files; it does not implement direct file delivery.

## Outcome

Show what the provider actually reports about the signed-in pod's capacity,
explain storage refusals without reporting them as connectivity recovery, and
let an owner deliberately reclaim selected stored room files. Keep account,
session, destination, and file-version ownership explicit throughout.

## Initial findings

- Settings has a bounded read-only room-file inventory, not a whole-pod meter.
- Room messages and shared attachments use the room owner's pod. A member can
  encounter another owner's storage limit while their own pod still has space.
- The connection monitor counts every HTTP 5xx, including 507, as a network
  failure. A successful read can then trigger write replay without proving that
  storage is available.
- CSS quota enforcement uses HTTP 413 with quota-specific error text. A generic
  413 can instead mean a single upload is too large; do not equate all 413s with
  a full pod.
- Room write retention is best effort in IndexedDB, capped at 200 entries with
  oldest-entry eviction. Browser storage and remote pod storage are separate.
- Loaded message references are incomplete. An unrecognized file is not proof
  of an orphan. Transcript export does not include attachment bytes.

## 1. Capacity visibility

- [x] Discover the advertised Solid storage-description resource using the
  signed-in storage root. Never assume a provider's documented default is the
  account's actual quota or interpret missing metadata as unlimited storage.
- [x] Read bounded JSON-LD metadata for storageUsage and storageQuota. Handle
  expanded terms, supported local contexts, typed integer literals, zero,
  partial reports, invalid/conflicting values, refused access and unavailable
  metadata. Do not fetch remote JSON-LD contexts or crawl an entire pod.
- [x] Bind metadata to the requested storage and constrain discovery requests
  to the provider origin. Abort or ignore work after settings/account/session
  changes. Do not expose another account's stale measurements.
- [x] Add a refreshable Settings readout for provider-reported used, limit,
  remaining and warning level, with explicit unknown states and measurement
  source. Show a separate subtotal for the currently listed file page, labeled
  as partial room inventory rather than whole-pod usage.
- [x] Verify supported/unsupported providers, unknown/zero/full/over-limit
  values, bounded reads, cross-account results and UI refresh races.

## 2. Storage-full recovery

- [x] Distinguish explicit HTTP 507 and bounded provider quota refusals from
  network, authentication and ordinary payload-size failures.
- [x] Retain the affected destination, including a peer's or room owner's pod;
  do not falsely report that the signed-in user's pod is full.
- [x] Keep storage refusal sticky across successful reads and health probes.
  A HEAD response does not prove a failed write can now succeed. Avoid recovery
  callbacks, resend loops and room-queue polling while that destination remains
  blocked. Permit an explicit user retry after freeing space; resume only on
  evidence of successful writes or an explicit retry attempt.
- [x] Present a clear storage warning and path to storage settings. Preserve
  existing unsent-message and prepared-media retry ownership; never mark a
  refused write as sent. Reject room-queue overflow without deleting older
  pending writes, and expose retention failures to the calling send path.
- [x] Verify text, attachment, invitation and call-signaling refusal paths,
  shared-owner destinations, read-after-refusal, manual retry, reload and
  account-switch behavior. Use local servers and fixtures, never fill a real
  user's pod as a test.

## 3. Deliberate file cleanup

- [x] Extend the browser own-pod inventory with size ordering, version metadata and
  explicit per-file review. Never delete folders, room indexes, membership,
  identities, messages or access-control documents through this surface.
- [x] Explain that room members with an attachment link may depend on each
  file. Distinguish a verified loaded reference from references not fully
  checked. Do not label unknown references as unused.
- [x] Offer a bounded download of the selected stored file before removal.
  Explain that attachment chunk files are stored pieces, not a complete
  original-file backup, and transcript export is not an attachment backup.
- [x] Require an explicit confirmation naming the room/file and consequences.
  Bind consent to that exact listing, account, session, and strong ETag. Use
  conditional deletion and refuse changed or unversioned files. No bulk or
  background deletion, automatic retention policy, or orphan inference.
- [x] Keep failed, cancelled and conflicting removals visible and retryable.
  Refresh inventory and capacity after success; allow pending-send retry only
  through the recovery rules from stage 2.
- [x] Verify cancellation, known/unknown references, stale versions, forged
  paths, protected resources, changed accounts, network refusal, successful
  removal, download integrity and real browser confirmation/keyboard behavior.

## Validation and delivery

- Keep tests next to small storage modules and extend existing inventory and
  local Solid browser journeys for the connected UX.
- Run focused regressions per stage, then the frontend suite, lint, locale and
  static-web checks, required browser smoke groups and relevant live Solid
  tests. Update the service-worker shell and cache version for new assets.
- Maintain complete canonical/required locale keys and regenerate pseudo-locale.
- Record completed behavior and actual evidence below. Leave provider-specific
  live account limits, real-device evidence and complete backup/migration work
  explicitly separate. Do not expand this plan into a provider migration or
  automatic deletion project.

## References

- [Solid storage discovery](https://solidproject.org/TR/protocol#storage-resource)
- [Solid vocabulary](https://www.w3.org/ns/solid/terms)
- [CSS quota strategy](https://github.com/CommunitySolidServer/CommunitySolidServer/blob/main/src/storage/quota/QuotaStrategy.ts)
- [HTTP 507](https://www.rfc-editor.org/rfc/rfc4918.html#section-11.5)
- [Pivot default configuration](https://github.com/solid-contrib/pivot#example-usage)

## Execution notes

- Plan created before implementation. Existing tree was clean. Provider software
  defaults are not measurements of either user's live account.

- Implementation checkpoint: provider capacity discovery and settings are complete;
  explicit HTTP 507 and quota-specific HTTP 413 now pause destination writes;
  healthy reads do not trigger storage recovery. The pause survives reload and
  is scoped to the account. Room-queue overflow refuses a new entry instead of
  evicting already retained messages, with a visible retention warning.
- Cleanup checkpoint: the browser inventory supports ordering the current page,
  downloading exact stored bytes (16 MiB cap), cancelled/confirmed removals,
  strong-version checks and conditional DELETE. No unknown reference is treated
  as an orphan. The gateway bridge keeps its existing read-only inventory policy;
  its binary downloads, cleanup and undisclosed capacity metadata remain unavailable.
- Review fixes: keep the storage banner hidden until a refusal, wrap its controls
  at narrow widths, fence removal-success rendering after account changes, and
  release a storage pause before the individual room-message Retry action, drain
  other queued writes after that retry succeeds, and stop queue replay and
  acknowledgements when the account/session changes.
- Verification checkpoint: 3,584 frontend tests pass in normal and shuffled order
  (seed 93714, 70 optional skips). All 22 local WAC/ACP integration tests pass.
  The browser storage journey verifies both quota-specific 413 and 507, provider
  values, exact download bytes, Escape cancellation, changed-file refusal,
  confirmed removal, individual retry, retained writes across reload and explicit
  queue recovery. Local sign-out/account-switch and pseudo/RTL/reflow checks pass.

## Supported boundary

Capacity is read from the advertised same-origin JSON-LD storage description,
with expanded properties and supported local contexts bound to the storage root.
The metadata read is capped at 64 KiB; unsupported, absent, ambiguous or refused
metadata remains unknown. No account quota is inferred from a server default,
file listing, browser storage estimate or successful HEAD request.

The storage warning and paused automatic writes are implemented for the Solid
browser transport. The file inventory covers selected own room assets and legacy
files, not every app's data on the pod. Other apps' files and a larger provider
allocation must be managed with those apps or the provider. Conditional deletion
requires a strong ETag; unsupported/unversioned files stay read-only. Downloading
one stored chunk or exporting a transcript does not back up a complete attachment.
The actual solidcommunity.net account limits, physical-device behavior and full
key/media backup or provider migration are separate from this local implementation.

- Final acceptance: 3,584 frontend tests pass in normal and shuffled order (72 additional
  regressions, 70 optional skips); all 22 live Solid tests and all 48 required browser
  cases pass with no required skips. Lint, localization, contrast, spacing, type,
  inline-style, JS-color, authentication provenance and static build checks pass.
  Product commit: `a30cbef96f4087cca4a83f82d731e1bc7824e28f`. Evidence and file
  digests: storage acceptance (archived under the `docs-archive-2026-12-13` tag). Raw local
  logs, including the earlier fixture/layout failures, remain in
  `artifacts/pod-storage/`. No production pod was filled or modified.
