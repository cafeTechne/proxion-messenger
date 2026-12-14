# Agents and MCP (`proxion-mcp`)

Proxion ships an MCP server (`proxion-mcp`) so automated agents can hold a `did:key` identity, connect to a gateway, join rooms, and exchange messages.

## Setup and running a gateway

1. Install the package with MCP and gateway extras:
   ```bash
   pip install -e "./proxion-messenger-core[gateway,test,mcp]"
   ```
2. Start a local gateway (pod-less by default):
   ```bash
   python run_gateway.py
   ```
3. Initialize a persistent agent identity (`agent.json`):
   ```bash
   proxion-mcp init
   ```
4. Launch the MCP server (stdio transport by default):
   ```bash
   proxion-mcp
   ```
   Configure `PROXION_GATEWAY_URL` (default `ws://127.0.0.1:7474` or `wss://127.0.0.1:8080`) and `PROXION_AGENT_STATE` if not using the default data directory.

## Encryption boundaries

- **Plaintext gateway rooms and DMs**: `proxion-mcp` authenticates to the gateway using its Ed25519 `did:key` identity and can read/send plaintext messages in non-E2E rooms and gateway-level DMs.
- **E2E rooms (`e2e: true`) and E2E DMs**: Browser and desktop clients encrypt room messages (`[proxion-room-e2e:v1]`) and DM envelopes (`e2e: true`) end-to-end. `proxion-mcp` does not hold room epoch keys or DM ratchet keys, so `read_history` returns ciphertext for those threads and `search_messages` skips them.
- **Sealed pod drops**: Call and room-file control signals written to Solid pod inboxes (`web/sealed-drop.js`) are sealed to the recipient's `MLKEM1024-P384` key and are not readable by the gateway or `proxion-mcp`.

## Available MCP tools

| Tool | Arguments | Purpose |
|---|---|---|
| `whoami` | none | Return the agent's `did:key`, display name, and WebID. |
| `list_rooms` | none | List rooms the agent belongs to (`e2e` indicates client encryption). |
| `list_direct_messages` | none | List direct-message threads (peer WebIDs / DIDs). |
| `create_room` | `name: str` | Create a room and return `room_id` and `code`. |
| `join_room` | `code: str` | Join a room using an invite/join code. |
| `send_room_message` | `room_id: str, text: str` | Send a plaintext message to a room. |
| `send_direct_message` | `contact_did: str, text: str` | Send a gateway-level DM (subject to contact/consent gating). |
| `read_history` | `thread_id: str, limit: int = 50` | Read recent messages from a room or DM thread. |
| `search_messages` | `query: str` | Search accessible plaintext messages. |
| `edit_message` | `thread_id: str, message_id: str, text: str` | Edit a message previously sent by this agent. |
| `delete_message` | `thread_id: str, message_id: str` | Delete a message previously sent by this agent. |
| `react_to_message` | `thread_id: str, message_id: str, emoji: str` | Add an emoji reaction to a message. |
| `get_room_members` | `room_id: str` | List members of a room the agent belongs to. |
