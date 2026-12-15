"""Native room direct-file controls across real gateways: a control reaches
exactly one device of one room member, through the room's host when the two
members live on different gateways, and is never stored."""
import pytest

pytest.importorskip("websockets")
from test_room_multi_gateway import GW, Client, _room, _join, _absent, _loopback_federation  # noqa: F401

PROOF = {"alg": "Ed25519", "sig": "x"}


def _control(client, room_id, to, device=None, control="ctl", request_id="r1"):
    return client.cmd(cmd="room_direct_control", room_id=room_id, to_webid=to.did,
                      to_device_id=device or to.did, control=control, proof=PROOF, request_id=request_id)


@pytest.mark.asyncio
async def test_control_crosses_the_host_to_a_third_gateway(tmp_path):
    A, B, C = GW(tmp_path, "a"), GW(tmp_path, "b"), GW(tmp_path, "c")
    alice = await Client("Alice").connect(A)
    bob = await Client("Bob").connect(B)
    carol = await Client("Carol").connect(C)
    try:
        rid, link = await _room(alice)
        await _join(bob, link, rid)
        await _join(carol, link, rid)
        assert await bob.wait("room_member_joined", room_id=rid, webid=carol.did)

        await _control(bob, rid, carol, control="bob-to-carol")
        got = await carol.wait("room_direct_control", room_id=rid, control="bob-to-carol")
        assert got and got["from_webid"] == bob.did and got["from_device_id"] == bob.did and got["proof"] == PROOF
        assert (await bob.wait("room_direct_control_result", request_id="r1"))["delivered"] is True
        # Only the addressed member sees it.
        assert await _absent(lambda: alice.of("room_direct_control"))

        await _control(alice, rid, bob, control="host-to-bob", request_id="r2")
        assert await bob.wait("room_direct_control", from_webid=alice.did, control="host-to-bob")
        # Nothing was written anywhere.
        for g in (A, B, C):
            assert not any("bob-to-carol" in str(m.get("content")) for m in g.call(lambda g=g: g.gw._store.get_messages(rid)))
    finally:
        for c in (alice, bob, carol):
            await c.close()


@pytest.mark.asyncio
async def test_control_is_refused_outside_the_room_and_off_device(tmp_path):
    A = GW(tmp_path, "a")
    alice = await Client("Alice").connect(A)
    dave = await Client("Dave").connect(A)
    eve = await Client("Eve").connect(A)
    try:
        rid, link = await _room(alice)
        await _join(dave, link, rid)

        await _control(alice, rid, dave, control="ok")
        assert await dave.wait("room_direct_control", control="ok", from_webid=alice.did)
        assert (await alice.wait("room_direct_control_result", request_id="r1"))["delivered"] is True

        # A device the member does not have gets nothing.
        await _control(alice, rid, dave, device=eve.did, control="wrong-device", request_id="r2")
        assert (await alice.wait("room_direct_control_result", request_id="r2"))["delivered"] is False
        # A non-member can neither send nor receive.
        await _control(alice, rid, eve, control="to-outsider", request_id="r3")
        assert (await alice.wait("room_direct_control_result", request_id="r3"))["delivered"] is False
        await _control(eve, rid, dave, control="from-outsider", request_id="r4")
        assert (await eve.wait("room_direct_control_result", request_id="r4"))["delivered"] is False
        # Oversized controls are refused.
        await _control(alice, rid, dave, control="x" * 20000, request_id="r5")
        assert (await alice.wait("room_direct_control_result", request_id="r5"))["delivered"] is False
        assert await _absent(lambda: eve.of("room_direct_control") or dave.of("room_direct_control", control="wrong-device")
                             or dave.of("room_direct_control", control="from-outsider"))
    finally:
        for c in (alice, dave, eve):
            await c.close()
