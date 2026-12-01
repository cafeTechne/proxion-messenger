# GAP-06: Native media and local-history portability

Status: needs_design. Created from the application review at `46d3ea2`.
Order: 27. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Document retention/custody and browser recovery, then test storage eviction, device loss and restore without resetting prepared sends or ratchets.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

Native attachment bytes are retained on original primaries; linked devices may only have unavailable metadata. Device history, drafts and Saved snapshots are not automatically durable cross-device pod archives.

## Steps

- [ ] Re-read this record and the progress index; confirm the current working tree.
- [ ] Confirm the reported behavior using the least intrusive relevant check.
- [ ] Implement the bounded change, or record precisely which external evidence is missing.
- [ ] Run focused regression checks and record commands, outcomes and limitations.
- [ ] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Document retention/custody and browser recovery, then test storage eviction, device loss and restore without resetting prepared sends or ratchets.

## Checkpoint protocol

Record task ID, current action and evidence path before each substantive action.
Ordinary functional tests and defensive remediation are in scope. Do not repeat
security demonstrations that were withheld by platform safeguards. A platform
restriction is distinct from a failed application test; record it without trying
to bypass it, finish independent work, and keep unfinished acceptance explicit.
No deployment, production messages, identity resets, prepared-send deletion or
physical/provider signoff is inferred from a local passing test.

## Execution record

Execution events below are the durable resume log. Focused verification is not final system or external signoff.

- 2026-11-30T14:59:59.966223+00:00: start: Document the supported custody/retention contract and verify clearing history does not erase prepared-send or protocol state; keep full device-loss recovery open.

## Supported custody contract and remaining design

The browser MVP keeps keys, prepared media and some decrypted history on the
original browser/device. Pod room discovery is recoverable from the pod; this
does not recover lost DM keys or media. Linked metadata is not a second file copy.
Clearing displayed DM history removes its cached text/files but retains protocol
tombstones and separate prepared-media records. Full local reset intentionally
removes all Proxion local account data; it cannot be used as a recovery step.

A new regression checks the clear-history boundary with real IndexedDB stores.
Existing native draft, ratchet-state and receipt coverage checks interruption,
reopen and account/device ownership. These are not a complete device-loss restore.
Browser key backup, custody transfer, retained-source export and restoration of
prepared sends require a versioned recovery format and product retention choices.
This gap remains needs_design after the local boundary checks; no crypto state
was reset, exported or replaced to manufacture a successful recovery result.

- 2026-11-30T15:01:22.218554+00:00: verify: 61 focused history/native-draft/ratchet-state tests passed. Added a real IndexedDB regression showing local history clear preserves protocol tombstones and separate prepared media. Documented original-primary custody and loss boundaries. Full browser key/media backup and device-loss restore remain unimplemented and require a recovery-format/retention design; no parity is claimed. Evidence: artifacts/remediation/GAP-06/.

- 2026-11-30T15:01:24.729644+00:00: commit: a1aaf70f5f1b522117d57c3f59999157473d7785

- 2026-11-30T15:01:24.762473+00:00: defer: Browser key/media backup, portable custody and complete device-loss restore need a versioned recovery design. Existing cache-clear preservation is verified; this does not implement restore.

- 2026-12-01T01:06:38.904138+00:00: start: Inspect account-scoped browser history and key custody, then implement a portable transcript archive without claiming identity or ratchet recovery.

## Transcript portability and remaining recovery design

The Privacy panel now offers an explicitly confirmed plaintext JSON transcript.
Version 1 identifies the account, export time, included/excluded data and retained
message rows. Its read-only transaction visits only this account's message store.
It selects text and file descriptions, excluding attachment bytes and local asset
handles, verification flags, old edit versions, protocol references and outbox job
identifiers. Pending text is marked pending. Storage failure, account/session
change or the 20,000-message/16-MiB budget fails the whole download. An empty
successful read produces an empty transcript. There is no transcript import.

This completes a bounded readable-text escape path. It does not close media,
prepared-send or private-key recovery. The existing X25519/state keys are generated
non-extractable in `web/e2e.js`; wrapping a JSON history file cannot export them.
Existing installations must not silently regenerate keys to enable backup.

The remaining recovery format must separate these cases before implementation:

1. A transcript is an archive for reading. It never becomes authenticated message
   input, peer verification, protocol state or a send instruction.
2. Identity recovery needs a reviewed custody path established before device loss.
   Existing non-extractable browser keys have no downloadable private-key path.
   Signing back into Solid recovers pod access, not those private keys.
3. Session recovery must avoid copying or rewinding a live ratchet onto a second
   device. A reviewed device-link/new-session flow must establish ownership and
   handle consumed-message state before any messaging resumes.
4. Media recovery must inventory original retained bytes separately from linked
   metadata, encrypt the archive under a specified recovery key, and verify every
   file before reporting a complete restore. Missing bytes remain missing.
5. Prepared sends need explicit reconciliation with delivery state. A restored
   archive must not automatically resend text or transfer jobs.

Acceptance still requires storage eviction/device loss, wrong-account and
interrupted restore, duplicate restore and continued send/receive tests against
the chosen custody design. A local transcript download cannot satisfy these.

- 2026-12-01T01:08:03.340992+00:00: action: Add a versioned, read-only JSON transcript for this account: retained DM text and file descriptions only. Fail on storage/size/account changes; never read keys, native file bytes, drafts or protocol stores. Require explicit plaintext confirmation and preserve existing gateway backup gates.

- 2026-12-01T01:11:56.669603+00:00: action: Transcript unit checks pass. Validate the complete frontend suite, required gateway/browser journeys including actual JSON downloads, static assembly, locale and asset gates. The first sandboxed i18n subprocess returned EPERM; the unrestricted gate passed with the existing draft warnings.

- 2026-12-01T01:17:35.145404+00:00: action: User deferred physical checks and requested maximum local confidence. Keep the product changes fixed while running all required local Solid WAC/ACP/session journeys, the complete backend suite and existing gateway/native tiers. Manual provider/device acceptance stays pending.

- 2026-12-01T01:18:45.695694+00:00: action: The actual transcript download passed in local Linux Firefox. Extend the signed-in Solid smoke to support Firefox as well, then verify its OIDC, room creation/reload and download journey. Product JavaScript remains fixed during the broader regression runs.

- 2026-12-01T01:20:03.742842+00:00: action: Supplemental Firefox signed-in smoke reached the app but timed out waiting for the Solid consent screen. Record sanitized page-location/UI diagnostics and distinguish a Firefox fixture problem from an application sign-in failure before claiming this journey passed.

- 2026-12-01T01:21:13.544378+00:00: action: Firefox reached the provider password screen correctly; the cookie-seeded fixture assumed consent would appear directly. Use the disposable provider account login form in Firefox and retain the original failures as test-fixture evidence.

- 2026-12-01T01:22:15.364378+00:00: action: Firefox real-form OIDC and room creation passed. Its BiDi driver cannot grant clipboard-read permission; verify the actual clipboard write resolves with the exact invite link instead, retaining OS clipboard readback as external evidence. Continue room reload and transcript checks.

- 2026-12-01T01:24:24.869849+00:00: action: Firefox completed login, posting, reload and download, but reported SameSite cookie warnings from the HTTP-only provider fixture. Add an isolated HTTPS provider option and keep the production CSP for Firefox instead of suppressing these diagnostics.

- 2026-12-01T01:28:58.932529+00:00: verify: Read-only account-scoped transcript implemented and documented with explicit plaintext acknowledgement, size limits, field allowlist and context checks. 3267 frontend tests passed (64 optional skips); 4971 backend tests passed (15 optional skips). All 15 UI and 7 cross-gateway journeys passed. Actual downloads passed in Chromium gateway/browser modes and Linux Firefox; Firefox real-form HTTPS Solid sign-in, room post/reload and download passed with production CSP and no page/console errors. Broader native/pod checks are still running; a separate WAC rejoin attempt failed while persisting its pending marker after RemoteProtocolError and is retained for GAP-01 follow-up. Full key/media/device-loss recovery stays open. Evidence: artifacts/remediation/GAP-06/.

- 2026-12-01T01:29:13.185783+00:00: commit: f649415e3d3f699bfd8aa983278e64ddab92ff43

- 2026-12-01T01:29:13.218368+00:00: defer: Readable transcript portability is committed and verified. Identity, ratchet/session, attachment-byte and prepared-send recovery remain unimplemented under the documented custody design. A transcript has no restore/import authority.
