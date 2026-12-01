# Application remediation progress

One plan per review finding or gap. The [progress ledger](PROGRESS.json) is the
resume point. Read its active task, inspect git status and that task's execution
record before taking any new action. Each implementation is validated and
committed before the next task starts. A stopped or restricted action stays
identified; completed work is not replayed automatically.

| Order | Item | Current state |
| --- | --- | --- |
| 1 | [REV-03: Malformed saved preferences can prevent application startup](REV-03.md) | completed_local |
| 2 | [REV-04: Clear DM history reports success after a failed clear](REV-04.md) | completed_local |
| 3 | [REV-05: Reset all local data wipes unrelated same-origin storage](REV-05.md) | completed_local |
| 4 | [REV-01: Browser backup and recovery controls call unavailable gateway endpoints](REV-01.md) | completed_local |
| 5 | [REV-02: Import Data escapes browser feature gating](REV-02.md) | completed_local |
| 6 | [REV-06: Denied preference storage can interrupt message rendering](REV-06.md) | completed_local |
| 7 | [REV-07: Failed tab takeover leaves Use here permanently disabled](REV-07.md) | completed_local |
| 8 | [REV-08: Required prompts accept empty submissions](REV-08.md) | completed_local |
| 9 | [REV-09: Reentrant confirmation replacement can orphan a caller](REV-09.md) | completed_local |
| 10 | [REV-10: Push reachability host classification is inaccurate](REV-10.md) | completed_local |
| 11 | [REV-11: GIF favorites keep database upgrades blocked](REV-11.md) | completed_local |
| 12 | [REV-12: npm check:solid-sdk points to a nonexistent file](REV-12.md) | completed_local |
| 13 | [REV-13: Visible profile and pairing states still bypass translations](REV-13.md) | completed_local |
| 14 | [REV-14: Pages deployment is independent of successful application CI](REV-14.md) | completed_local |
| 15 | [REV-15: The served authentication bundle is not tied to the audited lockfile by a build gate](REV-15.md) | completed_local |
| 16 | [REV-16: HTTPS outbound destination validation is not enforced at connection time](REV-16.md) | completed_local |
| 17 | [REV-17: Outbound address policy omits multicast ranges](REV-17.md) | completed_local |
| 18 | [REV-18: Async outbound helpers perform blocking DNS work on the event loop](REV-18.md) | completed_local |
| 19 | [REV-19: POST helpers buffer responses without the GET/request body caps](REV-19.md) | completed_local |
| 20 | [REV-20: Locked dependencies have unresolved advisory entries](REV-20.md) | completed_local |
| 21 | [REV-21: Public capability wording still exceeds the verified browser surface](REV-21.md) | completed_local |
| 22 | [GAP-01: Deployed revision and actual two-person journey](GAP-01.md) | needs_external_evidence |
| 23 | [GAP-02: Physical Firefox on iOS, macOS and Linux](GAP-02.md) | needs_external_evidence |
| 24 | [GAP-03: Real networks and OS integration](GAP-03.md) | needs_external_evidence |
| 25 | [GAP-04: WebID DM action parity](GAP-04.md) | completed_local |
| 26 | [GAP-05: Room administration and voice parity](GAP-05.md) | completed_local |
| 27 | [GAP-06: Native media and local-history portability](GAP-06.md) | needs_design |
| 28 | [GAP-07: Draft language completeness and human review](GAP-07.md) | needs_external_evidence |
| 29 | [GAP-08: Unclean asynchronous teardown](GAP-08.md) | completed_local |
| 30 | [GAP-09: Python/Rust advisories and packaged desktop](GAP-09.md) | needs_external_evidence |
| 31 | [GAP-10: Historical empty ACP inbox resource](GAP-10.md) | completed_local |
| 32 | [GAP-11: Static OIDC configuration](GAP-11.md) | completed_local |
| 33 | [GAP-12: Monolithic host and incomplete proof of absence](GAP-12.md) | completed_local |
| 34 | [REV-22: Retained inbox entries can hide later deliveries](REV-22.md) | completed_local |
| 35 | [REV-23: Presence publication state survives account changes](REV-23.md) | completed_local |
| 36 | [REV-24: Late member responses replace the active room roster](REV-24.md) | completed_local |
| 37 | [FEAT-01: Group voice channels in Solid browser rooms](FEAT-01.md) | completed_local |
| 38 | [REV-25: Old voice polls block a new session](REV-25.md) | completed_local |
| 39 | [REV-26: Cached peer sessions discard a returning caller](REV-26.md) | completed_local |
| 40 | [REV-27: Camera controls replace screen sharing](REV-27.md) | completed_local |
| 41 | [REV-28: Camera accessible name differs from its label](REV-28.md) | completed_local |
| 42 | [REV-29: Compact chat feed cannot scroll with the keyboard](REV-29.md) | completed_local |
| 43 | [REV-30: Preview survives a conversation change](REV-30.md) | completed_local |
| 44 | [REV-31: Unavailable saved devices block capture](REV-31.md) | completed_local |
| 45 | [REV-32: Cancelled contact lookup completion](REV-32.md) | completed_local |
| 46 | [REV-33: Stale contact replies and acknowledgements](REV-33.md) | completed_local |

Local acceptance passed on `06c4bf3`: 3,251 frontend tests, 4,971 backend tests
with zero warnings, and all 41 required browser cases. Optional unit/integration
skips remain separate. Linux Firefox and three startup/gating cases also passed.
See the [acceptance record](../acceptance/remediation-06c4bf3.json).

The [follow-up record](../acceptance/remediation-followup-7fe5a2b.json) covers
conditional join recovery, readable DM transcript downloads and compatible native
dependency patches. It records 3,284 frontend tests, 4,971 backend tests and 16
additional live-pod integration cases. All 41 required browser cases have passing
results after two focused follow-ups; the initial failures remain in the evidence.
The HTTPS Firefox journey also passed with the production app CSP. This is
cumulative verification across the recorded checkpoints, with physical/provider
and native release acceptance still separate.

GAP-07 also completes 579 missing strings across French, German and Spanish.
Together with Ukrainian, these four enforce full canonical-key coverage while
remaining drafts. Eleven other draft locales still lack 200 keys each; native
language review remains open for all draft translations.
See the [locale verification record](../acceptance/locales-2b1bfb93.json).

The [functional follow-up record](../acceptance/functional-followup-833d1a6.json)
closes retained-inbox starvation, presence publication after account/pod changes,
and stale room roster handling. It adds 44 unit cases, four live integration
cases and one required gateway browser case. The full frontend suite passed
3,337 tests; all 20 live Solid integration cases passed and now run in required
CI. All 42 required browser cases have passing results across the recorded
checkpoints, including the WAC room-profile follow-up. The initial failure stays
in the evidence. Current Firefox HTTPS sign-in, invite copy, posting and room
reload also passed. The backend was unchanged; its prior acceptance is linked
rather than counted as a new run. That checkpoint closed thirty bounded items
locally, with six external/design gaps still open.

The requested [browser room voice feature](FEAT-01.md) adds one drop-in channel
per Solid room for up to eight people, with mute, camera and screen sharing where
supported. The [feature acceptance record](../acceptance/room-voice-69328e1.json)
records 3,403 frontend tests, 22 live Solid cases and passing results for all 44
required browser cases across the documented checkpoints. Both committed-source
WAC/ACP journeys verify audio actually playing, decoded video, reconnect, access
removal and explicit rejoin after reload. The initial media failures remain in the
evidence. That feature checkpoint closed thirty-one bounded items locally; the
same six gaps remained open.

The [voice and UI follow-up record](../acceptance/voice-ux-followup-93f5d0b.json)
closes two rejoin failures, camera/screen interference, the camera accessible name
and compact chat keyboard scrolling. Nine new unit regressions bring the frontend
to 3,412 passing tests; 22 live Solid cases and all 44 required browser cases have
passing results across the recorded checkpoints. Final WAC/ACP journeys cover
capture errors, failed-join cleanup and retry, simultaneous room text and voice,
screen/camera source restoration, removal and reload. Both permission models also
pass full-page accessibility and control/composer checks at four widths, with real
keyboard interaction. Current Firefox HTTPS sign-in/reload, general keyboard and
axe journeys pass. Initial product and fixture failures remain in the evidence.
That checkpoint closed thirty-six bounded items locally, with the same six gaps open.

The [preview extraction record](../acceptance/preview-extraction-5b697be.json)
closes stale preview capture after navigation and missing saved-device capture.
Preview lifecycle and shared device recovery now have importable modules with
direct behavior tests. The frontend passes 3,454 tests, including 42 new cases;
22 live Solid tests and all 45 current required browser cases have passing results
across the recorded checkpoints. The new required case boots the real static app
offline with production CSP, HTTP cache disabled and both extracted modules cached.
Final-source audio-only, preview and in-call camera recovery, WAC/ACP room voice,
keyboard/accessibility and Firefox sign-in/reload pass. Initial product, fixture
and environment failures remain in the evidence. That checkpoint closed thirty-eight
bounded items locally; the same six external/design gaps remained open. The record also
identifies the next contact, event-dispatch and gateway service seams to test.

The [contact entry record](../acceptance/contact-entry-f661d7f.json) closes late
contact lookup actions, duplicate submission and uncorrelated discovery/request
replies. Submission and discovery now have imported controllers with direct tests.
The frontend passes 3,512 tests in normal and shuffled order, adding 58 cases;
the backend passes 4,990 tests with zero warnings, adding 19 cases. All 22 live Solid
tests and all 46 required browser cases pass. The new required browser journey
holds actual gateway replies across cancellation/reopen, refusal/retry and
out-of-order delivery, then completes peer acceptance. Ordinary legacy replies
retain their wire shape; ambiguous untagged replies after cancellation require
a new connection. Full evidence and initial failures are retained. Forty bounded
items are locally complete, with the same six external/design gaps still open.

`completed_local` closes the bounded item. GAP-04/05 preserve the original MVP
exclusions; FEAT-01 adds browser room voice. GAP-10 adds diagnostics; its historical
cause remains unknown.
Six items remain open: deployed/provider and physical OS/network evidence
(GAP-01/02/03), browser key/media recovery design (GAP-06), native-language review
and partial draft translations (GAP-07), and native release dependency/binary
acceptance (GAP-09). Native publication is gated while Rust records are unresolved.
No production sign-in, deployment, message, identity reset or physical signoff was
performed. The earlier candidate and cleanup failure remain in raw evidence.
