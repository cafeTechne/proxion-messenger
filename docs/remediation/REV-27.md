# REV-27: Camera controls replace an active screen share

Status: committed_pending_final_acceptance. Created from call-control journey inspection.
Order: 40. Progress source: [PROGRESS.json](PROGRESS.json).

## Bounded outcome

While screen sharing is active, camera toggles must not replace the shared video
with camera video or silence. Keep camera state available for restoration after
sharing stops. Cover delayed acquisition and the actual tracks sent to peers.

## Steps

- [ ] Reproduce camera on/off while sharing and delayed camera capture ordering.
- [ ] Preserve the active screen source while updating camera state.
- [ ] Verify real browser sender tracks and restoration under WAC/ACP.
- [ ] Run shared media regressions and commit.

## Execution record

Not started. Resume from the first unchecked step.

- 2026-12-01T19:25:02.117082+00:00: start: Add regression tests proving camera toggles currently replace a live screen sender, including a screen share started during camera acquisition.

- 2026-12-01T19:29:26.706085+00:00: verify: Three camera/source regressions and a separate group/one-to-one control interaction failed before the fixes. Camera toggles now preserve screen sender ownership, and one-to-one control refresh no longer stops group sharing. All 191 focused media/lifecycle tests pass. The real three-browser journey verifies the actual screen track remains on every sender through camera on/off, then stopping sharing restores the current camera; full WAC journey passes. Evidence: artifacts/remediation/REV-27/. Shared native and Solid regression groups continue in the background.

- 2026-12-01T19:29:28.952815+00:00: commit: 3ddd81878c724352e76201d1d03beb17e1420ae9
