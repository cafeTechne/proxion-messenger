# Running the gateway on a server

A gateway with a vault starts locked and needs a person to supply the secret
on every boot. There is no environment variable, key file or TPM credential
that carries it, on purpose: a server that can unlock itself can be unlocked
by whoever holds the disk. The design is in
[AT_REST_DESKTOP.md](AT_REST_DESKTOP.md); receiving while locked is in
[AT_REST_SPOOL.md](AT_REST_SPOOL.md). Unlock commands are POSIX only for
`--unlock-fd`; stdin and the terminal prompt also work on Windows.

## First run

Set `PROXION_REQUIRE_VAULT=1` so a fresh data folder creates a vault instead
of running unencrypted, and give the gateway a data folder:

```
export PROXION_DATA_DIR=/var/lib/proxion
export PROXION_REQUIRE_VAULT=1
python run_gateway.py
```

On a terminal it prints `PROXION_GATEWAY_LOCKED init <vault id>`, then asks
for a new passphrase twice. Without a terminal it reads command lines on
stdin. The passphrase goes in as base64url (no padding) of its UTF-8 bytes:

```
printf 'init-passphrase %s\n' \
  "$(printf %s 'correct horse battery staple' | base64 -w0 | tr '+/' '-_' | tr -d =)" \
  | python run_gateway.py
```

The first run ends with `PROXION_GATEWAY_READY`. If the data folder holds
files from an unvaulted gateway, the init command converts them first and
prints `PROXION_MIGRATING` and `PROXION_MIGRATED`.

## Later boots, at a terminal

```
python run_gateway.py
```

Start it in `tmux` or `screen` so the prompt survives a dropped SSH session.
Type the passphrase at `Gateway passphrase:`.

## Later boots, from a script

One line on stdin does it: `unlock-passphrase <base64url>`, in the same
encoding as above. With `--unlock-fd N` the launcher reads one such line from
descriptor N instead, so the secret never touches stdin:

```
python run_gateway.py --unlock-fd 3 3< <(printf 'unlock-passphrase %s\n' "$B64U")
```

`--unlock-fd` makes exactly one attempt. If it fails, the launcher falls back
to stdin or the terminal. With stdin on `/dev/null` that is end of input, and
the process exits.

## systemd: wait for the operator

The service starts at boot and sits locked, receiving sealed deliveries (see
below), until an operator sends the passphrase. The unlock channel is a named
pipe in the runtime directory. The unit opens it read-write for the gateway's
stdin, so the pipe never reports end of input and the service starts without
waiting for a writer.

`/etc/systemd/system/proxion-gateway.service`:

```
[Unit]
Description=Proxion gateway (unlocked by an operator after each boot)
After=network-online.target
Wants=network-online.target

[Service]
User=proxion
StateDirectory=proxion
RuntimeDirectory=proxion
RuntimeDirectoryMode=0750
Environment=PROXION_DATA_DIR=/var/lib/proxion
Environment=PROXION_REQUIRE_VAULT=1
ExecStartPre=/bin/rm -f /run/proxion/unlock
ExecStartPre=/usr/bin/mkfifo -m 0600 /run/proxion/unlock
ExecStart=/bin/sh -c 'exec 0<>/run/proxion/unlock; exec /opt/proxion/proxion-gateway'
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

`/usr/local/sbin/proxion-unlock` (mode 0700, run as root; root can write the
`proxion`-owned pipe):

```
#!/bin/sh
# proxion-unlock [init]
set -eu
verb=unlock-passphrase
[ "${1:-}" = init ] && verb=init-passphrase
pw=$(systemd-ask-password "Proxion gateway passphrase:")
if [ "$verb" = init-passphrase ] &&
   [ "$pw" != "$(systemd-ask-password 'Repeat the passphrase:')" ]; then
  echo "passphrases differ" >&2; exit 1
fi
printf '%s %s\n' "$verb" \
  "$(printf %s "$pw" | base64 -w0 | tr '+/' '-_' | tr -d =)" > /run/proxion/unlock
```

Use it over SSH after every boot or restart. `-t` gives `systemd-ask-password`
a terminal to prompt on:

```
systemctl enable --now proxion-gateway
ssh -t server sudo proxion-unlock init     # first run only
ssh -t server sudo proxion-unlock          # every later boot
journalctl -u proxion-gateway -f           # watch the status lines
```

A wrong passphrase shows `PROXION_UNLOCK_FAILED` in the journal. If the
service crashes and restarts it is locked again and needs the script again.
`systemctl stop` shuts it down cleanly from either state.

## Status lines

They go to stdout (the journal under systemd). None reveal a reason or a
secret.

| Line | Meaning |
| --- | --- |
| `PROXION_GATEWAY_LOCKED` | A vault exists. Send `unlock-passphrase`. |
| `PROXION_GATEWAY_LOCKED init <id>` | No vault yet. Send `init-passphrase`. |
| `PROXION_UNLOCK_FAILED` | The attempt did not open the vault. |
| `PROXION_MIGRATING`, `PROXION_MIGRATED` | An init is converting an unvaulted data folder. `PROXION_FDE_OFF` before `PROXION_MIGRATED` means full-disk encryption looks off. |
| `PROXION_GATEWAY_READY` | Unlocked and every port bound. |
| `PROXION_SPOOL_DRAINED <n>` | `n` deliveries received while locked were handed to the gateway. |
| `PROXION_GATEWAY_ERROR <code>` | Start refused, for example `needs_migration`: the folder has a vault and also unencrypted files nothing accounts for. Move them out. |

## Wrong secrets

After each failed attempt the next one is accepted only after 1, 2, 4 ...
seconds, doubling per consecutive failure up to 60. Lines already queued on
stdin cannot skip the wait. A success resets it. The delay does not survive a
restart, so it limits typing mistakes and scripted guessing through this
channel, not an attacker who holds a copy of `gateway-vault.json` (the slot
uses Argon2id for that).

## While locked

A locked gateway has no key, opens no database and writes no log file. If the
vault has a spool key, it also accepts peer deliveries and seals each to that
key (`spool/`); they are delivered after unlock. Conditions, from
[AT_REST_SPOOL.md](AT_REST_SPOOL.md):

- The vault has a spool key. It is made at the first unlock, so a new server
  starts receiving while locked from its second boot.
- The unlocked gateway would serve HTTP on `PROXION_HTTP_PORT` with a web
  folder.
- TLS is configured: `PROXION_SSL_CERT` and `PROXION_SSL_KEY`, or the
  auto-generated `tls/cert.pem` and `tls/key.pem` already exist in the data
  folder. With auto TLS on and no certificate yet there is no listener,
  because peers expect HTTPS there.
- `PROXION_LOCKED_SPOOL` is not `0`. Set it to `0` to refuse deliveries until
  unlock; senders keep retrying meanwhile.

Everything else answers `503` while locked, including the web UI.

## Not supported

- Putting the passphrase in an environment variable, `.env`, a unit file or a
  credential file. The launcher has no such option.
- `--unlock-fd` on Windows.
