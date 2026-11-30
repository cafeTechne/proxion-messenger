# Application review and prioritized backlog

2026-11-29, America/Detroit. Reviewed checkout `3cfba5193da587c6d39dd759c993371bcb79d5f5`; application code
matches product `f35944c`, cache **v358**. This change removes obsolete Markdown
and records findings. **No application bug is fixed by this review.**

## Main result

The existing automated journeys pass, but additional error-path checks found
real defects that those journeys do not cover. This report records **21 prioritized
findings** (8 P1, 12 P2, 1 P3) and **12 separate capability/evidence gaps**.
The most urgent work is truthful data deletion, scoped reset, robust startup,
working browser Settings boundaries, and gateway responsiveness/destination checks.
No production compromise or new cryptographic break is claimed.

P1 means meaningful data/privacy, availability, release-control or supported-core
impact. P2 covers recoverability, correctness and engineering inadequacies; P3
covers lower-immediacy lifecycle work. Priority is not a claim of universal exploitability.
Evidence labels distinguish actual application startup, component/browser probes,
source-confirmed gaps, dependency advisories and tests not run.

## Documentation cleanup

Removed **71 obsolete Markdown files**: old round plans/closeouts, duplicated MVP
status/checklists, superseded roadmaps, announcement drafts and obsolete EI0/MVP
notes. Retained **48 live references**, including READMEs/translations, contributor
and project guidance, architecture/protocol, configuration, operating/security
and localization docs. Dependency/vendor/artifact documentation was excluded.

[The cleanup inventory](DOCUMENTATION_CLEANUP.json) records every old path/hash,
the starting revision and retained files. Git history can recover an old file with
`git show 3cfba5193da587c6d39dd759c993371bcb79d5f5:<path>`. Machine-readable acceptance and historical plan
ledgers remain historical evidence; they are not the current work list. Removed
links in live docs now point to this review or identify their Git-history source.

## Findings

| ID | Priority | Evidence class | Finding |
| --- | --- | --- | --- |
| [REV-01](#rev-01) | P1 | functional bug | Browser backup and recovery controls call unavailable gateway endpoints |
| [REV-02](#rev-02) | P2 | functional bug | Import Data escapes browser feature gating |
| [REV-03](#rev-03) | P1 | functional bug | Malformed saved preferences can prevent application startup |
| [REV-04](#rev-04) | P1 | functional bug | Clear DM history reports success after a failed clear |
| [REV-05](#rev-05) | P1 | functional bug | Reset all local data wipes unrelated same-origin storage |
| [REV-06](#rev-06) | P2 | functional bug | Denied preference storage can interrupt message rendering |
| [REV-07](#rev-07) | P2 | functional bug | Failed tab takeover leaves Use here permanently disabled |
| [REV-08](#rev-08) | P2 | functional bug | Required prompts accept empty submissions |
| [REV-09](#rev-09) | P2 | functional bug | Reentrant confirmation replacement can orphan a caller |
| [REV-10](#rev-10) | P2 | functional bug | Push reachability host classification is inaccurate |
| [REV-11](#rev-11) | P3 | functional bug | GIF favorites keep database upgrades blocked |
| [REV-12](#rev-12) | P2 | developer workflow bug | npm check:solid-sdk points to a nonexistent file |
| [REV-13](#rev-13) | P2 | localization inadequacy | Visible profile and pairing states still bypass translations |
| [REV-14](#rev-14) | P1 | release engineering gap | Pages deployment is independent of successful application CI |
| [REV-15](#rev-15) | P2 | dependency traceability gap | The served authentication bundle is not tied to the audited lockfile by a build gate |
| [REV-16](#rev-16) | P1 | defensive boundary gap | HTTPS outbound destination validation is not enforced at connection time |
| [REV-17](#rev-17) | P2 | defensive boundary gap | Outbound address policy omits multicast ranges |
| [REV-18](#rev-18) | P1 | availability bug | Async outbound helpers perform blocking DNS work on the event loop |
| [REV-19](#rev-19) | P2 | resource bounding gap | POST helpers buffer responses without the GET/request body caps |
| [REV-20](#rev-20) | P1 | dependency advisories | Locked dependencies have unresolved advisory entries |
| [REV-21](#rev-21) | P2 | documentation inadequacy | Public capability wording still exceeds the verified browser surface |

### REV-01

**Browser backup and recovery controls call unavailable gateway endpoints** (P1; functional bug; Browser MVP).

Observed: Applying browser transport gating to the real page leaves Backup, Verify and Restore exposed. Their implementation calls /backup or /restore; the static browser deployment has neither endpoint.

Impact: A browser user is offered a recovery kit that cannot be produced or restored through this UI. This is particularly important because device-local history/key custody is not a complete pod backup.

Source: [web/transport.js:147](../web/transport.js#L147), [web/index.html:808](../web/index.html#L808), [web/recovery.js:106](../web/recovery.js#L106). Evidence: `ui-probes.json: settings-gates; handler/source review` in the review archive.

Recommended work: Choose a supported browser recovery design. Until implemented, gate gateway-only controls and explain the actual recovery/storage boundary without promising a downloadable kit.

Acceptance: Authenticated browser Settings must offer only working operations. Gateway backup/verify/restore must continue working; browser local-data recovery needs its own end-to-end acceptance.

### REV-02

**Import Data escapes browser feature gating** (P2; functional bug; Browser MVP).

Observed: The gate targets import-data-label, but the real markup now uses import-data-btn. The existing unit fixtures repeat the obsolete label.

Impact: Browser users can start a gateway-only import flow and reach an offline/unavailable failure instead of a usable operation.

Source: [web/transport.js:152](../web/transport.js#L152), [web/index.html:803](../web/index.html#L803), [web/main.js:9307](../web/main.js#L9307). Evidence: `ui-probes.json: settings-gates` in the review archive.

Recommended work: Update gating against actual markup and validate gated identifiers using the real page. Decide whether to hide the entire gateway data-transfer group.

Acceptance: Browser Import Data is unavailable unless implemented; gateway import remains keyboard accessible. A browser test must inspect actual Settings DOM rather than a hand-made label fixture.

### REV-03

**Malformed saved preferences can prevent application startup** (P1; functional bug; Browser and gateway UI).

Observed: A clean page has no uncaught errors. Malformed muted-thread JSON produces an uncaught parse error; an object stored for hidden DMs produces a non-iterable Set error. Both occur during main initialization.

Impact: The application can remain unusable across reloads because the malformed preference remains stored. Recovery must not require wiping identity keys or private history.

Source: [web/main.js:544](../web/main.js#L544), [web/main.js:2125](../web/main.js#L2125). Evidence: `ui-probes.json: boot-preference-control / boot-preference-proxion_muted_threads / boot-preference-proxion_hidden_dms` in the review archive.

Recommended work: Introduce bounded, type-checked preference readers with safe defaults and a recoverable notice. Repair only the corrupt preference, preserving account data and identity.

Acceptance: Reload with invalid JSON, null, objects, oversized lists and denied preference reads. Core navigation/sign-in remains available and unrelated history/keys remain intact.

### REV-04

**Clear DM history reports success after a failed clear** (P1; functional bug; Privacy and device storage).

Observed: The actual history clear function swallows a transaction failure and resolves normally while the saved record remains. The Settings handler always displays historyCleared afterward.

Impact: A privacy-sensitive operation claims that local data was removed when it was not.

Source: [web/dmhistory.js:396](../web/dmhistory.js#L396), [web/main.js:2239](../web/main.js#L2239). Evidence: `ui-probes.json: clear-history-false-success` in the review archive.

Recommended work: Return a confirmed transaction outcome, treat abort/error as failure, and only show success after commit. Keep the action retryable and distinguish local cache from remote data.

Acceptance: Inject open failure, transaction error/abort and normal success. Failure never displays a success toast; success verifies the intended stores are empty without deleting protocol recovery state.

### REV-05

**Reset all local data wipes unrelated same-origin storage** (P1; functional bug; Privacy and destructive actions).

Observed: The unchanged reset function was executed in an isolated context with session/UI hooks stubbed. It removed an unrelated preference and an unrelated IndexedDB database because it clears all origin storage and enumerates every database.

Impact: Other applications or data sharing the same origin can lose data. The hosted project uses an origin that can contain multiple paths/applications.

Source: [web/main.js:9231](../web/main.js#L9231). Evidence: `ui-probes.json: origin-wide-reset` in the review archive.

Recommended work: Define and enforce Proxion-owned key/database namespaces. State whether the operation covers one account or all Proxion accounts, and preserve unrelated origin data.

Acceptance: Seed unrelated app keys/databases plus two Proxion accounts. Reset affects exactly the documented Proxion scope and reports failed deletions honestly.

### REV-06

**Denied preference storage can interrupt message rendering** (P2; functional bug; Conversation UI).

Observed: With a controlled preference read failure, the real renderer throws before the message is visible. Additional seen-marker reads/writes are also unguarded.

Impact: A preference-storage problem can suppress incoming message display rather than showing the message with a safe fallback.

Source: [web/rendering.js:740](../web/rendering.js#L740), [web/rendering.js:632](../web/rendering.js#L632). Evidence: `ui-probes.json: storage-read-render` in the review archive.

Recommended work: Separate optional display/read-marker preferences from essential rendering and handle storage failures without abandoning the row.

Acceptance: Fault preference reads/writes while receiving, changing threads and restoring history. Text still renders; durable-send and encryption failure behavior remains explicit.

### REV-07

**Failed tab takeover leaves Use here permanently disabled** (P2; functional bug; Tab ownership UI).

Observed: When the takeover callback returns false, the button stays disabled with the switching label. A second click cannot retry. The host also ignores the takeover result.

Impact: A recoverable lock/takeover refusal becomes a dead end without useful feedback.

Source: [web/tablock.js:267](../web/tablock.js#L267), [web/main.js:9765](../web/main.js#L9765). Evidence: `ui-probes.json: tab-takeover-refusal` in the review archive.

Recommended work: Handle false/rejected results in the host and notice, restore the action when appropriate, and preserve the one-active-tab invariant.

Acceptance: Refused/failed lock acquisition shows a retryable notice; successful takeover still waits for handoff and never runs two ratchets concurrently.

### REV-08

**Required prompts accept empty submissions** (P2; functional bug; Shared dialogs).

Observed: The real required input is invalid, but requestSubmit resolves the prompt with an empty string. The form is novalidate and the submit handler does not check validity.

Impact: Required-field affordances do not enforce the behavior they advertise. Callers may silently cancel or handle invalid values inconsistently.

Source: [web/dialogs.js:121](../web/dialogs.js#L121). Evidence: `ui-probes.json: required-prompt` in the review archive.

Recommended work: Validate in the shared submit path, preserve the prompt on invalid input, and expose an accessible field error. Keep Cancel distinct from an empty value.

Acceptance: Required empty prompts remain open with focus/error feedback; valid submission and explicit cancellation each settle once.

### REV-09

**Reentrant confirmation replacement can orphan a caller** (P2; functional bug; Shared dialog ownership).

Observed: If the displaced confirmation's cancellation callback opens another confirmation, an outer replacement can overwrite that new owner without settling it. The nested caller is neither confirmed nor cancelled.

Impact: A pending promise or cleanup action can remain unresolved. This is a confirmed component lifecycle defect; not every host flow is proven to reach it.

Source: [web/dialogs.js:34](../web/dialogs.js#L34). Evidence: `ui-probes.json: reentrant-confirmation` in the review archive.

Recommended work: Make replacement reentrancy-safe and define which request wins. Settle every displaced owner exactly once without clearing a newer owner's handlers.

Acceptance: Exercise replacement during onCancel/onConfirm, nested prompts and captured stale handlers. No owner remains pending after its dialog is replaced.

### REV-10

**Push reachability host classification is inaccurate** (P2; functional bug; Gateway notification status).

Observed: Ordinary public DNS names beginning with fc/fd are treated as private, while part of the IPv6 link-local range is missed. The reported push status is consequently wrong.

Impact: Users may be told that a public gateway cannot receive background delivery, or receive incorrect reachability guidance. This classifier is not itself proof of a network-access bypass.

Source: [web/push.js:16](../web/push.js#L16). Evidence: `ui-probes.json: push-host-classification` in the review archive.

Recommended work: Use URL-aware literal IP classification and exact private-host suffix rules; keep notification permission, registration and reachability as separate states.

Acceptance: Public hostnames beginning with these letters remain public; full literal private/link-local ranges are classified correctly; browser foreground-only wording remains accurate.

### REV-11

**GIF favorites keep database upgrades blocked** (P3; functional bug; Device storage lifecycle).

Observed: After saving a favorite, a version-change request for its real database is blocked because the cached connection does not close on versionchange.

Impact: Future schema upgrades or same-origin maintenance can remain blocked by an otherwise idle tab. This is a lifecycle defect, not a reproduced current loss of favorite data.

Source: [web/gifs.js:27](../web/gifs.js#L27). Evidence: `ui-probes.json: gif-database-upgrade` in the review archive.

Recommended work: Retire cached GIF connections on version change and handle blocked opens explicitly, with retry behavior and account ownership preserved.

Acceptance: An upgrade/delete completes with an old connection open; a later favorite operation reopens the correct account database.

### REV-12

**npm check:solid-sdk points to a nonexistent file** (P2; developer workflow bug; Build/test workflow).

Observed: The npm command fails with MODULE_NOT_FOUND under web/scripts. The checker exists under the root scripts directory and passes when run using that path.

Impact: The documented local gate fails even though the separate CI invocation uses the correct path.

Source: [web/package.json:10](../web/package.json#L10), [scripts/check_solid_sdk_versions.mjs:1](../scripts/check_solid_sdk_versions.mjs#L1). Evidence: `sdk-npm-command.log; sdk-policy-actual.log` in the review archive.

Recommended work: Correct the npm script and test public build/test commands from their documented working directories.

Acceptance: npm run check:solid-sdk from web succeeds and emits the same policy report as CI.

### REV-13

**Visible profile and pairing states still bypass translations** (P2; localization inadequacy; Localization).

Observed: Profile presence renders the raw protocol status, and several pairing progress labels are literal English strings instead of translation keys. JSON key parity cannot detect these strings.

Impact: A selected non-English language still presents English in visible interaction states.

Source: [web/profile.js:78](../web/profile.js#L78), [web/pairing.js:51](../web/pairing.js#L51). Evidence: `Source inspection; i18n.log` in the review archive.

Recommended work: Move user-facing labels to existing/new translation keys and review dynamic text, not just data-i18n attributes or JSON completeness.

Acceptance: Select Ukrainian and an RTL locale, exercise profile presence and applicable pairing states, and confirm translated labels and layout while preserving wire status values.

### REV-14

**Pages deployment is independent of successful application CI** (P1; release engineering gap; Release workflow).

Observed: The Pages workflow builds and deploys directly on a matching main push. It does not depend on completion of the separate unit/browser CI workflow. Repository-side environment protection settings were not inspected.

Impact: The repository workflow can publish code while its application checks fail or are still running unless external protections intervene.

Source: [.github/workflows/pages.yml:30](../.github/workflows/pages.yml#L30), [.github/workflows/ci.yml:1](../.github/workflows/ci.yml#L1). Evidence: `Workflow source inspection` in the review archive.

Recommended work: Deploy the exact verified revision/artifact after required checks succeed. Preserve rollback and any configured approvals; record deployed source identity.

Acceptance: A deliberately failing check prevents deployment; the deployed revision and worker/assets match the tested revision. Evaluate actual environment protections rather than assuming their absence.

### REV-15

**The served authentication bundle is not tied to the audited lockfile by a build gate** (P2; dependency traceability gap; Browser authentication/build).

Observed: The application imports a checked-in authentication bundle. The static build copies it; dependency policy examines declarations. The reviewed build workflows do not regenerate or verify that bundle against the lockfile.

Impact: Updating or auditing npm dependencies alone does not establish what authentication code the deployed browser is running. No specific bundled vulnerability is proven by this mismatch.

Source: [web/auth.js:1](../web/auth.js#L1), [web/scripts/build-web.mjs:81](../web/scripts/build-web.mjs#L81), [scripts/check_solid_sdk_versions.mjs:1](../scripts/check_solid_sdk_versions.mjs#L1). Evidence: `Source/build inspection; package-lock.json; no bundle regeneration command found in the reviewed workflows` in the review archive.

Recommended work: Provide a reproducible bundle build with pinned inputs and a freshness/hash check; include shipped vendor assets in advisory/SBOM review.

Acceptance: A dependency change regenerates the served bundle reproducibly, and CI fails if the checked-in artifact is stale or cannot be traced to its inputs.

### REV-16

**HTTPS outbound destination validation is not enforced at connection time** (P1; defensive boundary gap; Gateway outbound networking).

Observed: A local fixture demonstrated that the address approved during validation can differ from the HTTPS connection destination, while certificate and hostname verification remain enabled. The HTTPS helper retains the hostname instead of binding the connection to the approved address.

Impact: The stated destination/IP protection is incomplete. This establishes a local boundary failure, not a demonstrated exploit against any production network.

Source: [proxion-messenger-core/src/proxion_messenger_core/network.py:73](../proxion-messenger-core/src/proxion_messenger_core/network.py#L73), [proxion-messenger-core/src/proxion_messenger_core/network.py:122](../proxion-messenger-core/src/proxion_messenger_core/network.py#L122). Evidence: `network-probes.json: https-dns-pinning; controlled local validation only` in the review archive.

Recommended work: Bind HTTPS connections to the approved destination while preserving original Host, SNI and certificate verification. Review every outbound helper and redirect path consistently.

Acceptance: Controlled destination-change, mixed-address and redirect tests reject unapproved destinations without weakening TLS verification. Keep technical demonstration material in local evidence rather than the work-list report.

### REV-17

**Outbound address policy omits multicast ranges** (P2; defensive boundary gap; Gateway outbound networking).

Observed: The resolver accepts multicast literals under the normal policy because the checked address properties omit multicast classification.

Impact: The public-unicast destination boundary is less restrictive than intended. A successful connection to a sensitive service is not established.

Source: [proxion-messenger-core/src/proxion_messenger_core/network.py:73](../proxion-messenger-core/src/proxion_messenger_core/network.py#L73). Evidence: `network-probes.json: multicast-filter` in the review archive.

Recommended work: Specify the allowed address policy explicitly and test non-unicast special-use ranges; keep any development override separate and conspicuous.

Acceptance: The policy rejects disallowed multicast/special-use destinations across both IP families while permitting intended public peers and the explicit local development fixture mode.

### REV-18

**Async outbound helpers perform blocking DNS work on the event loop** (P1; availability bug; Gateway responsiveness).

Observed: A controlled slow resolver delayed an independent event-loop task by about 200 ms. Async helper paths call the synchronous resolver directly.

Impact: Slow DNS can stall unrelated message/call handling on the same gateway event loop. The probe establishes scheduling delay, not a measured production outage.

Source: [proxion-messenger-core/src/proxion_messenger_core/network.py:73](../proxion-messenger-core/src/proxion_messenger_core/network.py#L73), [proxion-messenger-core/src/proxion_messenger_core/network.py:262](../proxion-messenger-core/src/proxion_messenger_core/network.py#L262). Evidence: `network-probes.json: event-loop-dns` in the review archive.

Recommended work: Move resolution to a bounded async/thread path with explicit deadlines, cancellation and concurrency limits while preserving destination checks.

Acceptance: During slow/failed resolution, independent message and call tasks continue within their latency budget; cancellation does not leak unbounded resolver work.

### REV-19

**POST helpers buffer responses without the GET/request body caps** (P2; resource bounding gap; Gateway outbound networking).

Observed: A small local POST response test returned 2 MiB successfully. Status-only helpers also use APIs that consume response bodies. Unlike other helpers, these paths do not expose or enforce a response byte limit.

Impact: Peer or provider responses can consume disproportionate memory/time. The review did not attempt resource exhaustion.

Source: [proxion-messenger-core/src/proxion_messenger_core/network.py:295](../proxion-messenger-core/src/proxion_messenger_core/network.py#L295), [proxion-messenger-core/src/proxion_messenger_core/network.py:337](../proxion-messenger-core/src/proxion_messenger_core/network.py#L337), [proxion-messenger-core/src/proxion_messenger_core/network.py:378](../proxion-messenger-core/src/proxion_messenger_core/network.py#L378). Evidence: `network-probes.json: post-body-cap; helper source inspection` in the review archive.

Recommended work: Stream and bound POST responses, avoid reading bodies for status-only operations, and use appropriate total deadlines.

Acceptance: Oversized and slow responses stop within configured budgets, release connections, and return a usable retry/failure outcome.

### REV-20

**Locked dependencies have unresolved advisory entries** (P1; dependency advisories; Developer tooling and dependency maintenance).

Observed: The full npm audit reports 25 affected dependency entries: 2 critical, 16 high, 6 moderate, 1 low. Production-only audit reports four entries: three moderate and one low, with no high/critical production entries in that scan. The critical entries are development/test tooling.

Impact: The toolchain needs advisory triage. Counts are not distinct exploited bugs, and conditional developer-tool advisories do not establish compromise of the shipped browser app.

Source: [web/package.json:81](../web/package.json#L81), [web/package-lock.json:1](../web/package-lock.json#L1). Evidence: `npm-audit.json; npm-audit-production.json; official advisory references in report` in the review archive.

Recommended work: Triage exact affected APIs and execution conditions; update compatible versions, lock and rebuild shipped artifacts, then rerun functional gates. Do not blindly apply force fixes or suggested SDK downgrades.

Acceptance: Document each advisory's applicability and resolution. No unresolved applicable critical/high toolchain issue remains without an explicit decision; the audited dependency graph must match shipped bundles.

The current lockfile contains Vitest 3.2.4 and Tinypool 1.1.1. Official advisories
identify conditional developer-tool risks, rather than proving a public Proxion
runtime exploit: [Vitest](https://github.com/advisories/GHSA-5xrq-8626-4rwp),
[Tinypool](https://github.com/advisories/GHSA-5gmw-xhrv-c9v3). The production graph
includes uuid 11.1.0; its advisory concerns specific UUID methods with external
buffers, so application reachability still needs verification.
[uuid advisory](https://github.com/advisories/GHSA-w5hq-g745-h8pq).
Audit totals are affected dependency entries, not independent exploit counts.

### REV-21

**Public capability wording still exceeds the verified browser surface** (P2; documentation inadequacy; README and translated public documentation).

Observed: The README promises notifications reaching users when the app is closed, while browser-mode UI explicitly describes foreground-only notification support. Some translated descriptions also describe broad desktop capabilities without the browser boundary.

Impact: A browser user can reasonably expect a feature that this release does not provide.

Source: [README.md:96](../README.md#L96), [web/push.js:45](../web/push.js#L45). Evidence: `README/source comparison; supported-surface inventory` in the review archive.

Recommended work: Use one maintained capability/storage matrix and align public copy and draft translations with browser, gateway and optional-service distinctions.

Acceptance: Every public claim maps to a supported mode and concrete evidence; background delivery is never implied solely by permission or a public origin.

## Supported surface at the review baseline

For the maintained mode/storage boundary after remediation, see
[current capabilities](CAPABILITIES.md). The table below is historical review evidence.

This matrix separates current implementation from missing parity. Current
membership/approval/friend/DM happy paths pass local automated tests; that does
not erase the Settings and error-path findings above.

| Area | Current evidence / implementation | Remaining boundary or work |
| --- | --- | --- |
| Browser sign-in and room invite funnel | Local CSS OIDC, owner approval, automatic membership/sidebar, reload and returning-session journeys pass | Actual solidcommunity.net authentication and deployed two-person flow remain unverified |
| Friends and DM entry | Browser member/message entry, requests and encrypted exchange have automated coverage | Provider/device evidence and broken Settings recovery boundaries remain open |
| Text and history | Room data is pod-backed where configured; DM plaintext/history is device-dependent | Default local data is not a complete portable archive |
| Edit/delete/reactions/pins | Gateway/native and signed pod-room operations have existing supported paths | General WebID DM action parity is gated; do not offer gateway-only commands |
| Files/voice/Forward | Required tests cover bytes, private copies, hashes, playback, restarts and lost acknowledgements | Native media is primary-device custody; linked metadata is not full media fanout |
| Polls/scheduling/disappearing | Existing gateway paths; signed pod-room polls | Several pod/WebID modes are deliberately gated |
| Calls | Signed local/cross-mode calls and capture-failure automation pass | Physical capture, real network traversal and platform API support still require evidence |
| Room administration | Owner approval, close, member leave/removal and ACL reconciliation tested | Broader pod-room bans/ownership transfer and room voice remain capability decisions |
| Offline sends and takeover | Durable preparation/retry, session and tab journeys pass | Refused takeover UI is not retryable; storage-failure coverage is incomplete |
| Data controls | Gateway tickets/transfer and local history exist | Browser backup/import gates, false clear success and origin-wide reset require fixes |
| Notifications | Foreground/in-app delivery and account-bound navigation tested | Browser background delivery is not a supported equivalent of gateway push |
| Localization/accessibility | Standard a11y, keyboard, pseudo/RTL, contrast, typography and spacing checks pass | Draft translations, hardcoded dynamic text and physical assistive-technology evidence remain |
| Hosting/release | Static build succeeds; gateway and desktop sources/configurations exist | Deployment does not itself wait for CI; shipped bundle provenance and device/provider signoff remain open |

## Capability and verification gaps

These are not 12 additional reproduced bugs. They are product decisions,
missing evidence or unresolved observations that must stay separate from fixes.

### GAP-01: Deployed revision and actual two-person journey

**Release evidence.** No deployed commit parity or real two-account/provider signoff was performed. The public app URL is user-supplied; no production messages or deployment changes were made.

Next step: Record the deployed SHA/assets/worker, then invite, approve, chat, friend, DM, reload and restore with each participant owning once.

### GAP-02: Physical Firefox on iOS, macOS and Linux

**Selected platforms.** Headless Linux Chromium and one Firefox journey do not certify the selected physical browser/OS combinations.

Next step: Record actual versions and navigation, sleep/resume, permissions, update behavior and retained access on the selected devices.

### GAP-03: Real networks and OS integration

**Calls and notifications.** Fake capture and local peer journeys do not prove real microphone/camera indicators, remote NAT/TURN paths, incoming call delivery or trusted OS notification clicks.

Next step: Verify allow/deny/late permission, hangup/redial, two real networks, direct/relay diagnostics and foreground notification activation.

### GAP-04: WebID DM action parity

**Capability decision.** Editing, delete-for-everyone, reactions, pins, scheduling and disappearing behavior are gated or lack an equivalent WebID DM protocol. This is a missing capability, not proof that an exposed supported action is broken.

Next step: Decide which capabilities the MVP promises; keep unsupported controls accurately gated before implementing a new protocol.

### GAP-05: Room administration and voice parity

**Capability decision.** Pod-room scheduling/disappearing and room voice are gated; broader bans/ownership transfer are not general pod-room features.

Next step: Choose explicit MVP scope and implement only required parity with authorization and cross-device acceptance.

### GAP-06: Native media and local-history portability

**Data durability.** Native attachment bytes are retained on original primaries; linked devices may only have unavailable metadata. Device history, drafts and Saved snapshots are not automatically durable cross-device pod archives.

Next step: Document retention/custody and browser recovery, then test storage eviction, device loss and restore without resetting prepared sends or ratchets.

### GAP-07: Draft language completeness and human review

**Localization.** The current checker warns about 177 missing keys in each of 14 draft locales. Ukrainian has key parity but still needs native-language review; dynamic hardcoded text is a separate finding.

Next step: Complete key/placeholder coverage where promised and obtain human review. Exercise RTL and dynamic UI in a real browser.

### GAP-08: Unclean asynchronous teardown

**Test reliability.** The fresh backend run passes with 223 warnings, including unawaited coroutines and unraisable HTTP-server cleanup exceptions. Production failure is not established by those test warnings.

Next step: Attribute warnings to fixtures versus production task ownership; await cleanup and add a regression budget for new unraisable/unawaited warnings.

### GAP-09: Python/Rust advisories and packaged desktop

**Dependency/platform evidence.** npm was audited. No complete Python/Rust advisory scan or physical installer/updater acceptance was performed. Cargo.lock exists and CI uses locked cargo commands; absence of an advisory scan does not establish a vulnerability.

Next step: Audit the actual release dependency sets and binaries separately; verify install, update signature, rollback, keychain and platform permissions if desktop is to be supported.

### GAP-10: Historical empty ACP inbox resource

**Open observation.** The older failed blocked-DM cleanup case remains unexplained. The related failed-delete retry gaps were repaired in f35944c, and this review's fresh ACP run passes; neither establishes the historical cause.

Next step: On recurrence, capture redacted request/status/resource metadata and precise revision. Keep malformed/unreadable content intact until a safe ownership/retry policy is demonstrated.

### GAP-11: Static OIDC configuration

**Hosting portability.** The checked-in client identifier document names the project's canonical GitHub Pages host. Both app/ and app/index.html redirect URIs are present, so that suspected mismatch was dismissed. Other static hosts require a matching client document/configuration.

Next step: Document and test per-host client ID/redirect configuration if arbitrary static hosting is claimed.

### GAP-12: Monolithic host and incomplete proof of absence

**Assurance and maintainability.** main.js remains 10,277 lines and gateway.py 4,813 lines despite helper extraction. Shared host state and hand-written DOM fixtures leave integration gaps. This review is broad but is not line-by-line proof that every possible bug or cryptographic flaw is absent.

Next step: Prioritize reproduced findings, then extract bounded integration seams and strengthen actual-page error-path tests. Keep independent protocol/cryptographic review distinct from unit-test counts.

## Verification

Fresh checks against unchanged application inputs:

| Check | Result |
| --- | --- |
| Frontend | 3212 passed; 64 optional skips |
| Backend | 4948 passed; 15 optional skips; 223 warnings |
| Required Chromium browser cases | 41/41 passed their first invocations; zero required skips |
| Native reference/transfer/combined tiers | All three completion markers present |
| Firefox supplement | One Linux Firefox control journey passed |
| Lint, i18n, cold paths, whitespace, static build | Passed; i18n has 14 draft-locale warnings |
| Contrast, spacing, typography, inline styles, JS colors | Passed |
| Actual root Solid SDK checker | Passed |
| Public npm check:solid-sdk command | Failed; REV-12 |
| npm dependency audit | Full: 25 affected entries; production-only: 4; REV-20 |
| Python pip check | Not available in this disposable interpreter; pip module absent, not a demonstrated project conflict |
| Production deployment, physical devices, real provider, Python/Rust advisory review | Not completed |

The UI probes used real application modules, real DOM/IndexedDB and disposable
browser contexts. Startup probes loaded the real page; other component probes
are identified as such. Network observations used controlled local fixtures;
they do not establish a production intrusion. No user credentials, production
messages, provider state or deployment were changed.

One initial Saved-race probe was inconclusive because its request-event wrapper
changed normal transaction semantics; it is **not a confirmed finding**. A first
GIF-upgrade probe used the wrong database name; the corrected real-database probe
confirmed REV-11. Root/index.html OIDC redirects both appear in clientid.jsonld,
so that suspected redirect mismatch was dismissed. Broad mode overrides remain
an explicit development feature, not classified here as a security bypass.
Passing ordinary test counts are not proof that all settings/error paths work;
these targeted findings demonstrate the difference.

## Recommended work order

1. **Protect data and restore basic usability:** REV-03, REV-04 and REV-05;
   resolve the browser recovery promise in REV-01 and remove the dead import
   entry in REV-02. Add real-page acceptance for these paths.
2. **Address defensive and release gaps:** REV-16, REV-18, REV-19, REV-17,
   REV-20, REV-15 and REV-14. Keep any security validation narrowly defensive;
   treat dependency advisories according to actual runtime/tooling reachability.
3. **Finish recovery and UI consistency:** REV-06 through REV-13 and REV-21.
   Preserve conversation/account ownership and make failures actionable.
4. **Make MVP support decisions and collect missing evidence:** GAP-01 through
   GAP-12. Resolve required capabilities before accepting a release; do not
   count a missing physical/provider result as a passing test.

For each fix, record the finding ID, minimal failing case, implemented change,
focused validation, and fresh acceptance on the final application revision.
Avoid more numbered verification rounds that imply hundreds of new fixes.
Close findings on evidence, not on a checked planning box. Keep changes bounded;
module extraction should follow regression coverage rather than replace it.

## Evidence and maintenance

[Structured review](APPLICATION_REVIEW.json) contains all IDs, source anchors,
recommended changes, acceptance criteria, capability gaps and verification data.
Raw evidence archive: `artifacts/application-review-3cfba51.tar.gz` (243199 bytes), SHA-256
`a2fd14a1de9194183b343bdd57eda472d89a8323018a9ec3bf2bbb2cee77971d`. It is ignored by Git and must be retained separately. The archive
contains fresh standard logs, targeted observation summaries and local probe
materials; this report intentionally focuses on defensive outcomes and remediation.

Application source was not repaired or deployed by this review. All 21 findings
and 12 gaps start **open**. Update these IDs in place as work is completed so this
remains one current report rather than another pile of historical status files.

## Remediation plans

Separate plans and the current resume point are in [remediation](remediation/README.md).
The review evidence above is the original baseline; execution status is tracked separately.
