# REV-28: The camera button name differs from its visible label

Status: committed_pending_final_acceptance. Created from the active three-browser UI probe.
Order: 41. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

The group camera button's accessible name includes its visible translated label,
so speech and assistive-technology users can identify the control. Keep its title
and pressed state. Test the live voice panel at desktop, tablet and phone widths.

## Steps

- [ ] Reproduce the accessible-name failure with the active voice UI.
- [ ] Align the accessible name and visible translated label.
- [ ] Verify keyboard interaction, pointer reachability and composer visibility at four widths.
- [ ] Keep the new journey in required WAC/ACP smokes and commit results.

## Execution record

Not started. Resume from the first unchecked step.

- 2026-12-01T19:29:57.481437+00:00: start: Persist the active voice accessibility/viewport/keyboard probe as a required browser journey and reproduce its camera label-content-name mismatch.

- 2026-12-01T19:34:24.756002+00:00: verify: The active voice panel failed axe label-content-name-mismatch before the fix. Its camera accessible name now uses the same translated Video key as the visible label, retaining its title and pressed state. The new required voice UI journey passes axe, pointer hit testing, composer visibility and real keyboard navigation at 1280/768/390/320 pixels. A first pointer check ran during the off-canvas sidebar transition; the test now awaits finite drawer animations and preserves its initial diagnostics. The complete room media journey continues; final WAC/ACP acceptance will include the next chat-feed keyboard fix. Evidence: artifacts/remediation/REV-28/.

- 2026-12-01T19:34:27.180572+00:00: commit: d12e6f94b21b7a35b30329eabc080c640c3f701a
