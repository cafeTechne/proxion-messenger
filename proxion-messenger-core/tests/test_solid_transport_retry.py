"""Bounded transport retries never replay unprotected mutations."""
from unittest.mock import Mock

import httpx
import pytest

from proxion_messenger_core.solid import SolidResolver
from proxion_messenger_core.solid_client import SolidClient, SolidError

URL = 'https://pod.example/alice/rooms/r/room.json'


def client(handler):
    c = SolidClient(SolidResolver('https://pod.example/alice/'), session=httpx.Client(transport=httpx.MockTransport(handler)))
    c._dynamic_headers = Mock(side_effect=lambda *a: {'DPoP': 'proof-' + str(c._dynamic_headers.call_count)})
    return c


@pytest.mark.parametrize('method,headers', [('GET', {}), ('HEAD', {}), ('PUT', {'If-Match': '"v1"'}), ('PUT', {'If-None-Match': '*'})])
def test_one_transport_retry_has_fresh_proof_and_preserves_preconditions(method, headers):
    seen = []
    def handle(request):
        seen.append(request)
        if len(seen) == 1:
            raise httpx.RemoteProtocolError('connection closed')
        return httpx.Response(200, content=b'{}')
    c = client(handle)
    assert c.request(method, URL, b'{}', headers)[0] == 200
    assert len(seen) == 2 and seen[0].headers['DPoP'] != seen[1].headers['DPoP']
    for key, value in headers.items():
        assert seen[0].headers[key] == seen[1].headers[key] == value


@pytest.mark.parametrize('method,headers', [('POST', {}), ('PATCH', {}), ('PUT', {}), ('PUT', {'If-Match': 'W/"weak"'}), ('PUT', {'If-Match': '*'})])
def test_unprotected_mutations_are_not_replayed(method, headers):
    calls = []
    def handle(request):
        calls.append(request)
        raise httpx.RemoteProtocolError('ambiguous delivery')
    with pytest.raises(SolidError):
        client(handle).request(method, URL, b'{}', headers)
    assert len(calls) == 1


def test_transport_retry_is_bounded():
    handle = Mock(side_effect=httpx.RemoteProtocolError('offline'))
    with pytest.raises(SolidError):
        client(handle).request('GET', URL)
    assert handle.call_count == 2


def test_conditional_retry_returns_conflict_if_the_first_write_already_committed():
    calls = []
    def handle(request):
        calls.append(request)
        if len(calls) == 1:
            raise httpx.RemoteProtocolError('write committed but reply lost')
        return httpx.Response(412)
    assert client(handle).request('PUT', URL, b'{}', {'If-Match': '"v1"'})[0] == 412
    assert len(calls) == 2


def test_transport_retry_and_auth_refresh_have_separate_bounded_budgets():
    calls = []
    def handle(request):
        calls.append(request)
        if len(calls) == 1:
            raise httpx.RemoteProtocolError('stale connection')
        return httpx.Response(401 if len(calls) == 2 else 200)
    c = client(handle); c._refresh_auth = Mock()
    assert c.request('GET', URL)[0] == 200
    assert len(calls) == 3 and c._refresh_auth.call_count == 1


def test_response_size_failure_is_not_retried():
    handle = Mock(return_value=httpx.Response(200, content=b'oversized'))
    with pytest.raises(SolidError):
        client(handle).request('GET', URL, max_bytes=1)
    assert handle.call_count == 1


INSERT = b'@prefix solid: <http://www.w3.org/ns/solid/terms#>.\n_:p a solid:InsertDeletePatch;\n  solid:inserts { <#m> <#c> "hi" }.'


def test_insert_only_n3_patch_is_replayed_once():
    seen = []
    def handle(request):
        seen.append(request)
        if len(seen) == 1:
            raise httpx.RemoteProtocolError('stale connection')
        return httpx.Response(205)
    assert client(handle).request('PATCH', URL, INSERT, {'Content-Type': 'text/n3'})[0] == 205
    assert len(seen) == 2 and seen[0].content == seen[1].content


@pytest.mark.parametrize('body,ctype', [
    (INSERT.replace(b'solid:inserts', b'solid:deletes { <#m> <#c> "x" };\n  solid:inserts'), 'text/n3'),
    (INSERT.replace(b'solid:inserts', b'solid:where { ?a <#c> ?b };\n  solid:inserts'), 'text/n3'),
    (INSERT, 'application/sparql-update'),
])
def test_patches_that_match_or_delete_are_not_replayed(body, ctype):
    calls = []
    def handle(request):
        calls.append(request)
        raise httpx.RemoteProtocolError('ambiguous delivery')
    with pytest.raises(SolidError):
        client(handle).request('PATCH', URL, body, {'Content-Type': ctype})
    assert len(calls) == 1


DATA_ONLY = [
    b'DELETE DATA {\n  <https://pod.example/i#r> <https://ns.example/p> <https://pod.example/c/> .\n}\n',
    b'insert data { <https://pod.example/i#r> <https://ns.example/p> <https://pod.example/c/> . }',
]


@pytest.mark.parametrize('body', DATA_ONLY)
def test_data_only_sparql_update_is_replayed_once(body):
    seen = []
    def handle(request):
        seen.append(request)
        if len(seen) == 1:
            raise httpx.RemoteProtocolError('stale connection')
        return httpx.Response(205)
    assert client(handle).request('PATCH', URL, body, {'Content-Type': 'application/sparql-update'})[0] == 205
    assert len(seen) == 2 and seen[0].content == seen[1].content == body


@pytest.mark.parametrize('body', [
    b'DELETE { <#a> <#b> ?o } INSERT { <#a> <#b> <#c> } WHERE { <#a> <#b> ?o }',
    b'DELETE DATA { <#a> <#b> <#c> } ; INSERT DATA { <#a> <#b> <#d> }',
    b'INSERT DATA { <#a> <#b> "text with } brace" }',
    b'DELETE WHERE { <#a> <#b> ?o }',
])
def test_sparql_updates_that_match_or_hold_literals_are_not_replayed(body):
    calls = []
    def handle(request):
        calls.append(request)
        raise httpx.RemoteProtocolError('ambiguous delivery')
    with pytest.raises(SolidError):
        client(handle).request('PATCH', URL, body, {'Content-Type': 'application/sparql-update'})
    assert len(calls) == 1


@pytest.mark.parametrize('method,replays', [('PUT', True), ('DELETE', True), ('POST', False), ('PATCH', False)])
def test_caller_declared_idempotent_write_is_replayed_once(method, replays):
    calls = []
    def handle(request):
        calls.append(request)
        if len(calls) == 1:
            raise httpx.RemoteProtocolError('stale connection')
        return httpx.Response(205)
    c = client(handle)
    if replays:
        assert c.request(method, URL, b'{}', {}, idempotent=True)[0] == 205
        assert len(calls) == 2
    else:
        with pytest.raises(SolidError):
            c.request(method, URL, b'{}', {}, idempotent=True)
        assert len(calls) == 1


def test_owned_session_expires_idle_connections_before_node_servers_do():
    c = SolidClient(SolidResolver('https://pod.example/alice/'))
    try:
        assert c._session._transport._pool._keepalive_expiry < 5.0
    finally:
        c.close()
