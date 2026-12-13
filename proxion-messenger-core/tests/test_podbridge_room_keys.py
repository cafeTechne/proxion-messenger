"""Room key files (web/room-e2e-keys.js) pass the pod bridge: the owner writes its
own rooms' keys with a conditional, owner-signed record; members only read them."""
from __future__ import annotations

import json
from types import SimpleNamespace

from proxion_messenger_core._gateway_podbridge import PodBridgeMixin
from proxion_messenger_core.podbridge import classify

OWN = "https://pod.example/alice/"
OWNER = OWN + "profile/card#me"
ROOM = "a1b2c3d4"
OWN_CONTAINER = f"{OWN}proxion/rooms/{ROOM}/"
JOINED = f"https://pod.example/bob/proxion/rooms/{ROOM}/"


def test_owner_reads_and_writes_its_room_keys():
    for name in ("current", "0", "17"):
        url = f"{OWN_CONTAINER}keys/{name}.json"
        for method in ("GET", "HEAD", "PUT"):
            decision = classify(method, url, OWN, {})
            assert decision.allow and decision.own and decision.kind == "room_keys"
        assert not classify("DELETE", url, OWN, {}).allow
    for bad in ("keys/", "keys/latest.json", "keys/-1.json", "keys/1.json.acl", "keys/0/x.json"):
        assert not classify("GET", OWN_CONTAINER + bad, OWN, {}).allow


def test_members_only_read_keys_of_joined_rooms():
    url = JOINED + "keys/current.json"
    decision = classify("GET", url, OWN, {JOINED: ROOM})
    assert decision.allow and decision.auth and decision.kind == "room_keys" and decision.room == ROOM
    assert classify("GET", JOINED + "keys/3.json", OWN, {JOINED: ROOM}).allow
    assert not classify("PUT", url, OWN, {JOINED: ROOM}).allow
    assert not classify("GET", url, OWN, {}).allow


def test_key_writes_must_be_owner_records_for_that_room():
    gw = SimpleNamespace(_pod_webid=OWNER)
    url = OWN_CONTAINER + "keys/current.json"
    decision = classify("PUT", url, OWN, {})
    good = {"v": 1, "room": OWN_CONTAINER, "owner": OWNER, "epoch": 0, "history": "from_join", "proof": "did:key:z|sig"}
    check = lambda doc: PodBridgeMixin._pb_validate_body(gw, None, decision, "PUT", json.dumps(doc).encode())
    assert check(good) == ""
    for bad in ({**good, "owner": "https://pod.example/eve/profile/card#me"}, {**good, "room": JOINED},
                {**good, "epoch": "0"}, {**good, "epoch": -1}, {k: v for k, v in good.items() if k != "proof"}, {**good, "v": 2}):
        assert check(bad) == "bad_body"
