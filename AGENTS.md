# Working on Proxion

Notes for anyone changing this repo, human or automated. [CONTRIBUTING.md](CONTRIBUTING.md)
has the full setup and gate list; this page is the short version plus the rules
that are easy to miss.

## Layout

- `web/`: the client. Vanilla JS ES modules, no framework, no build step.
  `main.js` composes it; gateway events are handled in `events-*.js`, startup
  wiring in `setup-*.js`. Each module has a `*.test.js` beside it.
- `proxion-messenger-core/`: the Python gateway and library. Routing lives in
  `gateway.py`, SQLite in `local_store.py`, pod I/O in `solid_client.py`.
- `tauri-app/`: the Tauri 2 desktop shell, which runs the gateway as a sidecar.
- `docs/`: protocol and design references. Start with `ARCHITECTURE.md`,
  `E2E_ENCRYPTION.md` and `CRYPTO_INVENTORY.md`.

## Setup

```bash
pip install -e "./proxion-messenger-core[gateway,test,mcp]"
cd web && npm ci
```

The gateway runs without a Solid pod by default. Keep `PROXION_CSS_URL`,
`PROXION_CSS_EMAIL` and `PROXION_CSS_PASSWORD` empty in test runs so nothing
touches a real pod.

## Gates

Run what matches the change before opening a PR:

| Changed | Run |
|---|---|
| `web/` | `npm test`, `npm run lint` (from `web/`) |
| UI strings | `npm run check:i18n`; follow `web/locales/README.md` |
| DM, E2E, calls, dialogs, federation | `npm run smoke:ci` (unit tests never cross a gateway) |
| `proxion-messenger-core/` | `pytest -m "not integration"`, `ruff check src tests` |
| `tauri-app/` | `cargo test --bin proxion-app` in `tauri-app/src-tauri` (needs a placeholder `sidecar/proxion-gateway-<target-triple>` file, as in CI) |

Browser smokes need Chromium: set `PROXION_CHROME` to its executable.

## Rules that are easy to miss

- **Service worker cache.** When a batch changes files in the cached app shell,
  bump `proxion-shell-vN` in `web/sw.js` once and update `web/sw-cache.test.js`
  to match. New runtime modules must be added to the cached shell.
- **Live gateways in Python tests** go through `tests/gwharness.py`
  (`start_gateway`), never a hand-rolled thread and event loop. Let the OS pick
  ports (pass `0`) instead of reserving one with `free_port()` and binding later.
- **No em dashes** in docs, UI strings, comments or commit messages.
- **Commits** are a short subject saying what changed, plus a line or two of
  why only when the diff does not make it obvious.
- **Fix causes, not timeouts.** A flaky smoke usually hides a real race; slow it
  down (`taskset -c 0 node smoke_x.mjs`) to reproduce it.
- **No new dependencies** without a reason in the PR description.
- **No central services**: no telemetry, no hosted directory, no SFU.

## Agents as users

Proxion also runs as an MCP server so agents can hold their own identity and
chat: see [docs/AGENTS_AND_MCP.md](docs/AGENTS_AND_MCP.md).
