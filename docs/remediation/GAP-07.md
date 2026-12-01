# GAP-07: Draft language completeness and human review

Status: needs_external_evidence. Created from the application review at `46d3ea2`.
Order: 28. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

Complete key/placeholder coverage where promised and obtain human review. Exercise RTL and dynamic UI in a real browser.

## Evidence and starting points

- Review gap record and relevant application/runtime evidence.

The review initially found 177 missing keys in each of 14 draft locales, later 193 including the transcript controls. French, German, Spanish and Ukrainian now have key parity, including the seven room-voice controls added in FEAT-01. The other 11 draft locales still lack 200 keys each. Native-language review remains open; dynamic hardcoded text is a separate finding.

## Steps

- [x] Re-read this record and the progress index; confirm the current working tree.
- [x] Confirm the reported behavior using the least intrusive relevant check.
- [x] Implement the bounded change, or record precisely which external evidence is missing.
- [x] Run focused regression checks and record commands, outcomes and limitations.
- [x] Update the review/ledger and commit this task before starting the next item.

## Acceptance

Complete key/placeholder coverage where promised and obtain human review. Exercise RTL and dynamic UI in a real browser.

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

- 2026-11-30T15:01:24.794626+00:00: start: Inventory draft-language coverage, validate interpolation placeholders, retain English fallback and preserve explicit native-review requirements.

## Coverage and review boundary

[LOCALE_COVERAGE.json](LOCALE_COVERAGE.json) records exact missing keys against
the canonical hash. Ukrainian, French, German and Spanish have full key coverage;
each of the other 11 draft locales falls back to English for 200 keys. Do not fill these with
copied English and label them translated. The checker now rejects placeholder
changes for all existing translations and missing keys for complete-key locales.
The real Firefox journey in REV-20 exercised Ukrainian selection/reload and
plural labels; the final pseudo/RTL smoke remains part of batch acceptance.

A native reviewer must still review dynamic prompts, permission/recovery copy,
plurals and RTL layouts and record language, revision, reviewer and corrections.
No native-language approval is inferred from key or browser test success.

## Completed draft-key coverage

French, German and Spanish each gained 193 translated strings, 579 in total.
`completeKeys: true` now makes a missing canonical key fail CI for these three as
well as Ukrainian. All four retain `draft: true`; automated coverage does not
change their native-review status.

Runtime checks cover regional language preferences, zero/one/multiple vote forms,
request-count interpolation, isolated names and saved selection on initialization.
The required browser locale smoke now uses the real picker and reload, verifies
translated transcript privacy text and acknowledgement, and measures the dialog
and its confirmation button at 1280 and 360 pixels. Existing pseudo-locale,
text-spacing/reflow and Arabic RTL checks remain in that smoke.

- 2026-11-30T15:02:58.946798+00:00: verify: 21 locale/placeholder/Ukrainian tests passed; i18n passed with 14 explicit draft coverage warnings. Ukrainian complete-key policy is enforced and all existing translations preserve placeholders. Recorded each missing key and native-review field. English fallback remains intentional; native human review and 14 partial language translations are not declared complete. Evidence: artifacts/remediation/GAP-07/.

- 2026-11-30T15:03:02.351161+00:00: commit: c9d134cb8e6188e7b2032fe944ce24bc4edfeea8

- 2026-11-30T15:03:02.394018+00:00: external: Native-language review is not available here. Ukrainian automated parity passes; 14 draft locales still intentionally use English fallback for the recorded 187 untranslated keys each.

- 2026-12-01T01:54:46.816145+00:00: start: Complete the missing French, German and Spanish interface strings, preserving placeholders and draft review status. Enforce complete-key coverage for these locales and verify dynamic/RTL layout checks before committing.

- 2026-12-01T02:03:41.419291+00:00: action: French, German and Spanish now each include all 193 missing translations. Keep draft=true, enforce completeKeys=true, add runtime checks for regional selection/plurals/interpolation and extend the existing browser locale smoke to exercise the real picker, privacy dialog and narrow layouts.

- 2026-12-01T02:08:15.313751+00:00: verify: Filled 579 missing interface strings: 193 each in French, German and Spanish. All three retain draft=true and now enforce completeKeys=true alongside Ukrainian. All placeholders pass the canonical checker; 11 remaining partial drafts emit explicit 193-key warnings. 48 focused runtime/cache/locale tests and the full frontend suite passed (3293 passed, 64 optional skips). The required browser locale smoke passed 45 checks covering the real picker and reload, translated privacy acknowledgement, internal dialog/button bounds at 1280/360 pixels, pseudo reflow/text spacing and Arabic RTL. Lint, static assembly, bundle provenance and whitespace passed. Initial unit fixtures shared parsed objects which the loader mutates; fresh cloned JSON responses fixed the test fixture. Native review and the other 11 partial translations remain open. Evidence: artifacts/remediation/GAP-07/complete-drafts/.

- 2026-12-01T02:08:19.035347+00:00: commit: 2b1bfb93abde574f02eef8c9f054dfef7ec3c733

- 2026-12-01T02:08:19.066208+00:00: external: French, German, Spanish and Ukrainian enforce full canonical-key/placeholder coverage and remain drafts. Eleven other draft locales still fall back to English for 193 keys each. Native-language review remains unrecorded; key coverage and local browser checks do not establish native approval.

Verification record: [locale completion](../acceptance/locales-2b1bfb93.json). The other draft translations and native review remain open.
