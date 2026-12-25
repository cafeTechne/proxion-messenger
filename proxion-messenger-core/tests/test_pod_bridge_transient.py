"""Owner room deletion through the pod bridge survives one stale pod connection.

The pod (CSS on Node) closes idle keep-alive sockets; a request sent on one as
it closes fails with RemoteProtocolError before any response. Deletion's
unconditional writes (members.jsonld, the type index DELETE DATA) must be
replayed once on a fresh connection instead of answering the client 502."""
from __future__ import annotations

import json
from unittest.mock import Mock

import httpx
import pytest

from proxion_messenger_core.solid import SolidResolver
from proxion_messenger_core.solid_client import SolidClient

from test_pod_bridge import ROOT, WEBID, fetch, gw, make_ws, register  # noqa: F401  (gw is a fixture)

ROOM = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0"
MEMBERS = f"{ROOT}proxion/rooms/{ROOM}/members.jsonld"
INDEX = f"{ROOT}settings/publicTypeIndex.ttl"
CONTAINER = f"{ROOT}proxion/rooms/{ROOM}/"
DEREGISTER = (f"DELETE DATA {{\n  <{INDEX}#reg-1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> "
              f"<http://www.w3.org/ns/solid/terms#TypeRegistration> .\n"
              f"  <{INDEX}#reg-1> <http://www.w3.org/ns/solid/terms#instanceContainer> <{CONTAINER}> .\n}}\n")


class FlakyPod:
    """A pod whose first request to each URL lands on a socket it just closed."""

    def __init__(self, fail_first=()):
        self.fail_first = set(fail_first)
        self.seen = []

    def __call__(self, request):
        self.seen.append((request.method, str(request.url)))
        key = (request.method, str(request.url))
        if key in self.fail_first:
            self.fail_first.discard(key)
            raise httpx.RemoteProtocolError("Server disconnected without sending a response.")
        return httpx.Response(205)


@pytest.fixture
def flaky(gw):
    pod = FlakyPod()
    client = SolidClient(SolidResolver(ROOT), session=httpx.Client(transport=httpx.MockTransport(pod)))
    client._dynamic_headers = Mock(return_value={})
    gw._pod = client
    gw.own_pod_clients[WEBID] = (None, client)
    ws, did = make_ws()
    register(gw, ws, did)
    return gw, ws, pod


def _members_body():
    return json.dumps({"@context": {"px": "https://proxion.dev/vocab/v1#"}, "@type": "px:MemberList",
                       "px:roomId": ROOM, "px:members": [{"webid": WEBID, "role": "admin"}]})


def test_member_list_put_is_replayed_after_a_stale_connection(flaky):
    gw, ws, pod = flaky
    pod.fail_first = {("PUT", MEMBERS)}
    res = fetch(gw, ws, "PUT", MEMBERS, _members_body(), {"Content-Type": "application/json"})
    assert res["status"] == 205 and not res.get("error")
    assert pod.seen == [("PUT", MEMBERS), ("PUT", MEMBERS)]


def test_type_index_deregistration_is_replayed_after_a_stale_connection(flaky):
    gw, ws, pod = flaky
    pod.fail_first = {("PATCH", INDEX)}
    res = fetch(gw, ws, "PATCH", INDEX, DEREGISTER, {"Content-Type": "application/sparql-update"})
    assert res["status"] == 205 and not res.get("error")
    assert pod.seen == [("PATCH", INDEX), ("PATCH", INDEX)]


def test_unprotected_writes_elsewhere_still_report_upstream(flaky):
    """Only writes whose replay cannot undo another writer's change are retried."""
    gw, ws, pod = flaky
    url = ROOT + "proxion/joined-rooms.json"
    pod.fail_first = {("PUT", url)}
    res = fetch(gw, ws, "PUT", url, json.dumps([]), {"Content-Type": "application/json"})
    assert res["status"] == 502 and res["error"] == "upstream"
    assert pod.seen == [("PUT", url)]


def test_member_list_retry_is_bounded(flaky):
    gw, ws, pod = flaky

    def always(request):
        pod.seen.append((request.method, str(request.url)))
        raise httpx.RemoteProtocolError("offline")
    gw._pod._session = httpx.Client(transport=httpx.MockTransport(always))
    res = fetch(gw, ws, "PUT", MEMBERS, _members_body(), {"Content-Type": "application/json"})
    assert res["status"] == 502 and res["error"] == "upstream"
    assert len(pod.seen) == 2
