from __future__ import annotations

from proxion_messenger_core.podbridge import classify

OWN = "https://pod.example/alice/"
ROOM = "a1b2c3d4"
CONTAINER = f"https://pod.example/bob/proxion/rooms/{ROOM}/"
ROOMS = {CONTAINER: ROOM}
ROSTER = f"https://pod.example/bob/rooms/{ROOM}/voice.json"


def test_joined_room_roster_is_readable_with_credentials():
    decision = classify("GET", ROSTER, OWN, ROOMS)
    assert decision.allow and decision.auth and decision.kind == "room_roster" and decision.room == ROOM
    assert classify("HEAD", ROSTER, OWN, ROOMS).allow


def test_roster_is_read_only_and_only_for_joined_rooms():
    assert not classify("PUT", ROSTER, OWN, ROOMS).allow
    assert not classify("DELETE", ROSTER, OWN, ROOMS).allow
    assert not classify("GET", ROSTER, OWN, {}).allow
    other = "https://pod.example/bob/rooms/zzzzzzzz/voice.json"
    assert not classify("GET", other, OWN, ROOMS).allow
    assert not classify("GET", f"https://pod.example/bob/rooms/{ROOM}/secret.json", OWN, ROOMS).allow
    assert not classify("GET", f"https://pod.example/mallory/rooms/{ROOM}/voice.json", OWN, ROOMS).allow
