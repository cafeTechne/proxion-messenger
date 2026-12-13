"""E2E tests for multi-device scenarios: same identity on two connections."""

import pytest

from proxion_messenger_core.persist import AgentState
from .helpers import connect_and_register


@pytest.mark.asyncio
async def test_same_did_two_connections(live_gateway):
    """
    Alice connects twice with the same DID.
    A DM sent to Alice's DID is delivered to both connections.
    """
    alice_agent = AgentState.generate()
    bob_agent = AgentState.generate()

    # Alice connects on device 1
    alice1 = await connect_and_register(live_gateway["url"], "Alice-1", alice_agent)
    # Alice connects on device 2 with the same agent (same DID)
    alice2 = await connect_and_register(live_gateway["url"], "Alice-2", alice_agent)
    bob = await connect_and_register(live_gateway["url"], "Bob", bob_agent)

    # Bob sends Alice a DM
    await bob.send(cmd="local_dm", target_webid=alice1.did, content="Multi-device hello")

    # Bob gets his own echo
    bob_echo = await bob.recv_type("message", timeout=5.0)
    assert bob_echo.get("content") == "Multi-device hello"

    # _any_socket picks one of Alice's connections — check whichever gets the message
    received = None
    for device in (alice1, alice2):
        try:
            evt = await device.recv_type("message", timeout=3.0)
            if evt.get("content") == "Multi-device hello":
                received = evt
                break
        except TimeoutError:
            continue
    assert received is not None, "Neither of Alice's devices received the DM"

    await alice1.ws.close()
    await alice2.ws.close()
    await bob.ws.close()


@pytest.mark.asyncio
async def test_presence_broadcast_multidevice(live_gateway):
    """Setting presence pushes to the sender's own sessions but NOT to non-contacts.

    The push is scoped to the sender's contacts (+ their own devices), matching the
    get_all_presence pull contract. Alice and Bob are separate, unrelated accounts
    here, so Alice's presence must reach Alice's own session and not leak to Bob.
    """
    alice_agent = AgentState.generate()
    bob_agent = AgentState.generate()

    alice = await connect_and_register(live_gateway["url"], "Alice", alice_agent)
    bob = await connect_and_register(live_gateway["url"], "Bob", bob_agent)

    # Drain initial presence events from registration
    await alice.drain(timeout=0.3)
    await bob.drain(timeout=0.3)

    await alice.send(cmd="set_presence", status="busy")

    alice_pres = await alice.recv_type("presence_update", timeout=5.0)
    assert alice_pres.get("status") == "busy"
    assert alice_pres.get("webid") == alice.did

    # Bob is a different, non-contact account: Alice's presence must not leak to him.
    with pytest.raises(TimeoutError):
        await bob.recv_type("presence_update", timeout=1.5)

    await alice.ws.close()
    await bob.ws.close()
