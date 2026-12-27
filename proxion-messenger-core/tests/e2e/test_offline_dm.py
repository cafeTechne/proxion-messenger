"""An encrypted DM to an account that is offline on this gateway arrives whole
when it reconnects: history keeps the ciphertext but not the ratchet header."""
import asyncio

from proxion_messenger_core.gateway_client import GatewayClient
from proxion_messenger_core.persist import AgentState

HEADER = {"e2e": True, "nonce": "n", "msg_num": 0, "ratchet_pub": "R", "e2e_v": 2, "x25519_pub": "B" * 43}


async def _connect(url, agent):
    client = GatewayClient(url, agent)
    got = []

    async def collect(event):
        got.append(event)

    client.add_event_handler(collect)
    await client.connect()
    if not getattr(agent, "_registered_key", False):
        await client._raw_send({"cmd": "register", "did": client.did, "x25519_pub": "A" * 43})
    await asyncio.sleep(0.5)
    return client, got


async def _send(sender, target, message_id):
    return await sender._request("local_dm", "message", target_webid=target, content="CIPHERTEXT",
                                 message_id=message_id, **HEADER)


async def test_held_until_the_account_returns_and_delivered_once(live_gateway):
    url, store = live_gateway["url"], live_gateway["gateway"]._store
    alice, bob = AgentState.generate(), AgentState.generate()
    a, _ = await _connect(url, alice)
    b, _ = await _connect(url, bob)
    did = b.did
    store.save_device_e2e_key(did, did, "A" * 43)    # as a browser's register does
    await b.close()
    await asyncio.sleep(0.3)

    await _send(a, did, "offline-1")
    await _send(a, did, "offline-2")
    await _send(a, did, "offline-gone")
    store.delete_message("offline-gone")

    b, got = await _connect(url, bob)
    held = [e for e in got if str(e.get("message_id", "")).startswith("offline-")]
    assert [e["message_id"] for e in held] == ["offline-1", "offline-2"]
    assert held[0]["nonce"] == "n" and held[0]["ratchet_pub"] == "R" and held[0]["from_webid"] == a.did
    await b.close()
    b, got = await _connect(url, bob)
    assert not [e for e in got if str(e.get("message_id", "")).startswith("offline-")]
    await a.close()
    await b.close()


async def test_a_client_cannot_queue_an_event_of_its_own(live_gateway):
    store = live_gateway["gateway"]._store
    forged = {"_local_dm": {"type": "message", "from_webid": "did:key:zSomeoneElse"}}
    assert store.enqueue_device_fanout("forged", "did:key:zA", "did:key:zB", "did:key:zB", forged) is False
    assert not store.pending_device_fanout("did:key:zB", "did:key:zB")
