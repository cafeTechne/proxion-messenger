# Room end-to-end encryption

Rooms kept in a Solid pod (every room in the browser build, and desktop rooms
created with "Create it in my pod") are encrypted end to end unless the host turns
it off when creating the room. The host also chooses whether new members can read
earlier messages ("Share message history with new members").

## What the pod stores

In the room container, next to the Long Chat day files:

- `keys/current.json`: the current epoch number and history choice.
- `keys/<epoch>.json`: that epoch's 32-byte room key, wrapped once per member
  with the member's published MLKEM1024-P384 key (ML-KEM-1024 + P-384, 1665 B).

Both are signed by the host's published device signer. A member with Append on
the container cannot plant a key: a file that does not verify against the host's
signer is refused.

A message's `sioc:content` is `[proxion-room-e2e:v1]{epoch, iv, ct}`: AES-256-GCM
under a key derived from the epoch key, with the room, epoch, message ID and
sender bound as associated data, so a ciphertext cannot be moved to another
room, message or author. The message signature covers the ciphertext. Edits are
sealed the same way. File offers and attachment details travel in the message
text, so they are sealed too. Encrypted rooms write no plain per-message copies.

## Keys over time

- A new member gets the current key, or every earlier key when the room shares
  history.
- The host's client syncs keys whenever membership changes. When anyone who
  holds the current key is no longer a member, it creates a new epoch for the
  remaining members, so later messages are closed to them even if they keep
  read access to the pod. Keys also rotate a week after the last one.
- A member whose published key changes (a new device) gets a fresh wrap on the
  next sync.
- A host who starts over with new keys (no backup restored) leaves key files
  nobody accepts. The next sync of that room, from the device whose keys are
  published, starts a new epoch. Earlier messages stay closed.
- A device that has seen a room encrypted keeps treating it as encrypted. If the
  key files go missing or stop verifying, sending fails and waits; it never falls
  back to plain text.
- A message this device cannot open shows "Could not decrypt this message on
  this device."

## What stays visible to the pod host

Who is in the room (the access list already shows this), when each message was
written and roughly how long it is, the epoch numbers, and reaction and poll-vote
emoji. Poll questions and options are in the message text and are sealed.

## Proof

`room-e2e.test.js` (format, bindings, tamper and size limits),
`room-e2e-keys.test.js` (signed key files, forged files, no fallback, rotation on
removal, history choice, re-wrap for a new member key, weekly rotation),
`room-changes.test.js` (sealed edits), and `smoke_room_e2e.mjs`, which runs three
real accounts on a Community Solid Server: the day file holds no message text,
no plain copies are written, and after the host rotates the key without a member
that member still reads earlier messages but not new ones.

## Native gateway rooms

Rooms hosted on a gateway are encrypted the same way, with the same message
format, and the creator's choice is on by default. The keys travel as room
messages, so they reach members on other gateways and late joiners the same way
messages do (`native-room-keys.js`, `native-room-e2e.js`):

- `[proxion-room-keyreq:v1]` is posted by a member device. It carries the
  device's MLKEM1024-P384 key (1665 B), signed by the device's own did:key
  (`proxion-device-kem-v2`), and the delegation cert that ties a linked device
  to its account (`device_xwing.py`, `device-xwing.js`).
- `[proxion-room-keys:v1]` is posted by the owner's device, the device whose
  did:key created the room. It holds the epoch key wrapped to each verified
  member device, at most five to a message, and is signed by that device.

An agent using `proxion-mcp` with a saved identity takes part as a member
device in the same way (`agent_e2e.py`). It does not yet own encrypted rooms.

The owner wraps only to accounts in the room's member list, so a device the
gateway invents would have to show up there, where every member sees it. The
owner rotates the key when someone leaves, is kicked or banned, and every seven
days. Edits are sealed and bound to the message they change. The gateway
flags the room (`rooms.e2e`), skips slash commands, outgoing webhooks and unread
counts for key messages, and the client never mirrors these rooms to a pod in
plain text. Files, voice messages, scheduled messages and forwarding are off
in these rooms until they have a sealed form.

Every native device also publishes its MLKEM1024-P384 key in its gateway's device
roster. Contacts on other gateways know a native account by its gateway DID, so
the gateway's `/devices` answer starts the cert chain with the gateway's cert
for its owner. A roster can leave devices out, but it cannot add one or swap a
key.

`test_device_xwing.py`, `test_native_room_e2e_flag.py`, `device-xwing.test.js`
(including a key signed in Python and checked in JS), `native-room-keys.test.js`,
`native-room-e2e.test.js`, and `smoke_federation.mjs`, where a room on one
gateway is used from another and neither gateway's data directory or log holds
the text of its messages.
