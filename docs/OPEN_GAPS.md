# Open gaps

Work that local tests cannot close, or that still needs a design. Earlier
acceptance records, the remediation ledger and the application review are kept
under the git tag `docs-archive-2026-12-13`
(`git show docs-archive-2026-12-13:docs/remediation/GAP-06.md`, for example).

## GAP-01: deployed two-person journey

Record the deployed commit, assets and service worker, then run invite, approve,
chat, friend, DM, reload and restore with two people who each own their account.
No deployed-commit parity check or real two-account sign-off has been done.

## GAP-02: physical browsers

Firefox and Chromium on physical iOS, macOS and Linux devices: versions,
navigation, sleep and resume, permissions, updates and retained access. Headless
Linux Chromium and one Firefox run do not cover these.

## GAP-03: real networks and OS integration

Microphone and camera permission (allow, deny, late), hangup and redial, two real
networks, direct and relayed paths with their diagnostics, and notification
clicks from the OS. Fake capture and local peers do not prove these.

## GAP-06: device loss and recovery

The browser keeps keys, prepared media and decrypted history on the device that
created them. Pod room discovery is recoverable from the pod; DM keys and media
are not. A plaintext transcript export exists in the Privacy panel. Browser key
backup, custody transfer and restoring prepared sends need a versioned recovery
format and retention choices. Linked devices never receive file copies.

## GAP-07: translations

French, German, Spanish and Ukrainian have full key coverage. The other draft
locales lack about 200 keys each. Every locale still needs review by a native
speaker, and RTL needs a check in a real browser.

## GAP-09: dependency advisories and packaged desktop

npm is audited in CI. Python and Rust release dependencies need an advisory scan
of the exact release sets, and the desktop installer needs install, signed update,
rollback, keychain and permission checks on each platform.
