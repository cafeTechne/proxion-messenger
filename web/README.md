# Proxion web client

The single-page app for Proxion uses vanilla JavaScript ES modules. The gateway serves this directory as-is and the desktop app bundles
it. `scripts/build-web.mjs` makes the gateway-less "Proxion Web" build published
to GitHub Pages, which talks to Solid pods directly.

## Running it

Start a gateway from the repository root and open the address it prints:

```bash
pip install -e "./proxion-messenger-core[gateway]"
python run_gateway.py            # Web UI : https://127.0.0.1:8080 (self-signed cert)
```

The page reads the gateway's WebSocket URL from the `x-gateway-url` meta tag the
gateway injects, falling back to `ws://127.0.0.1:7474` (the desktop app's
gateway).

## Layout

- `main.js` is the composition root: it owns the WebSocket dispatch and wires
  the feature modules (`connection.js`, `rendering.js`, `view.js`, `voice.js`,
  `pod.js`, and the rest).
- `e2e.js` runs the Double Ratchet for direct messages in the browser;
  `e2e-secondary.js` seals DM edits, reactions and files on the same session.
  The gateway only ever stores and relays ciphertext for a keyed DM peer. The
  scheme is specified in [docs/E2E_ENCRYPTION.md](../docs/E2E_ENCRYPTION.md).
- `callsec.js` signs and checks the DTLS fingerprint of calls
  ([docs/SECURITY-MODEL.md](../docs/SECURITY-MODEL.md#calls)).
- `locales/` holds the UI strings; see [locales/README.md](locales/README.md).
- `sw.js` is the service worker. Bump its cache name after changing shell assets.

## Tests

```bash
npm ci
npm run check:authn      # served authentication bundle matches locked sources
npm test                 # vitest unit tests
npm run check:i18n       # referenced keys exist, no markup in strings
npm run check:contrast   # WCAG contrast of the palette
npm run check:spacing    # padding, margin and gap on the --space-* scale
npm run check:type       # font sizes, line heights, weights on the type scale
npm run check:inline-styles  # markup and scripts use classes, not style=""
npm run smoke:ci         # browser smokes against real gateways
node scripts/run-smokes.mjs pod-required  # real-pod rooms and OIDC invite links (required in CI)
```

After a dependency change, run `npm ci` and `npm run build:authn`, then commit
`solid-authn.bundle.js` and `solid-authn.provenance.json` with the lockfile.
The entry point is `vendor-src/solid-authn.js`; esbuild generates the browser
module. CI rebuilds it in memory and compares its bytes and source hashes.
The static assembler also checks the bundle, entry-point and lockfile hashes
before copying assets. Provenance and development sources are excluded from
the published output.

Deleting a pod room first saves a closed descriptor, revokes participant read and
append access, then removes its discovery registration. The owner retains the
closed record and private chat history. Cleanup failures keep the room available
to its owner for retry; browser and desktop hosts also resume cleanup on reload.
Version 1 active descriptors remain readable. Version 2 signs the closed state,
and conditional ACL writes bind access grants to the current descriptor version.

Room discovery, saved memberships, join prompts, and registration replies are
bound to the connected account and pod session. Switching accounts clears the
old pod rooms and previews, and delayed work cannot restore them into the new
session. A reconnect also invalidates unfinished work from the previous session.

Owners see a persistent notice when a room request cannot finish. Requests retry
automatically, and **Retry now** starts another attempt. Account-scoped recovery
metadata restores the notice after reload. If the decision succeeded but inbox
cleanup failed, retries finish cleanup without repeating the decision. Unprocessed
requests still require the owner's approval.

Each smoke starts its own gateways or throwaway Solid server. `npm run smoke:all`
adds the full pod and visual groups. The `pod-required` group checks room creation,
approval, reload, browser/desktop sharing, and invite links through sign-in. CI
provisions CSS 7.3.0 for this group; local runs use npx unless
`PROXION_CSS_EXECUTABLE` names an installed server binary.

Unavailable prerequisites are reported as skipped, never passed. Direct optional
pod smokes exit 77 when skipped; the group runner summarizes these separately.
`pod-required` and `PROXION_SMOKE_REQUIRED=1` fail when a prerequisite is missing.
