"""Native contacts learn whether a peer's primary device takes direct file transfers."""
import asyncio
import json

import pytest

from test_native_media_custody import gateway, socket


def paired(tmp_path):
    source, target = gateway(tmp_path, 'source'), gateway(tmp_path, 'target')
    source_did = source._own_gateway_did()
    target._store.save_relationship({'certificate_id': 'relationship', 'subject': 'ab' * 32,
        'created_at': 0, 'expires_at': 2**31-1}, peer_did=source_did, owner_webid='did:key:bob')
    return source, target


@pytest.mark.asyncio
async def test_direct_capability_needs_opt_in_and_allows_same_gateway_peer(tmp_path):
    gw = gateway(tmp_path, 'direct-capability')
    caller, receiver = socket(gw, 'did:key:alice'), socket(gw, 'did:key:bob')
    pub = 'A' * 43
    gw._store.save_dm_thread('thread', 'did:key:bob', owner_webid='did:key:alice')
    gw._store.save_x25519_pub('did:key:bob', pub)
    gw._session_meta[receiver]['native_media_pub'] = pub
    data = {'cert_id': 'thread', 'request_id': 'direct-query', 'expected_pub': pub, 'native_direct_v': 1}
    await gw._handle_native_media_capability(caller, data)
    caller.send.assert_not_called()
    gw._session_meta[caller]['native_direct_v'] = 1
    await gw._handle_native_media_capability(caller, data)
    await asyncio.gather(*list(gw._native_media_tasks.values()))
    assert not json.loads(caller.send.call_args.args[0])['supported']
    gw._session_meta[receiver]['native_direct_v'] = 1
    await gw._handle_native_media_capability(caller, data)
    await asyncio.gather(*list(gw._native_media_tasks.values()))
    result = json.loads(caller.send.call_args.args[0])
    assert result['supported'] is True and result['native_direct_v'] == 1
    assert result['peer_device'] == 'did:key:bob' and result['same_gateway'] is True
    # Self-transfer on the same gateway is refused.
    gw._store.save_dm_thread('self-thread', 'did:key:alice', owner_webid='did:key:alice')
    gw._store.save_x25519_pub('did:key:alice', pub)
    gw._session_meta[caller]['native_media_pub'] = pub
    await gw._handle_native_media_capability(caller, {**data, 'cert_id': 'self-thread'})
    await asyncio.gather(*list(gw._native_media_tasks.values()))
    self_result = json.loads(caller.send.call_args.args[0])
    assert not self_result['supported'] and self_result['peer_device'] is None
    caller.send.reset_mock()
    for bad in ({**data, 'native_direct_v': 2}, {**data, 'native_direct_v': True}):
        await gw._handle_native_media_capability(caller, bad)
    caller.send.assert_not_called()
    await gw._stop_native_media(); gw._store.close()


ALICE = 'did:key:z6Mk' + 'a' * 44
BOB = 'did:key:z6Mk' + 'b' * 44


def relay_pair(tmp_path, monkeypatch):
    source, target = paired(tmp_path)
    target._store.save_relationship({'certificate_id': 'relationship', 'subject': 'ab' * 32,
        'created_at': 0, 'expires_at': 2**31-1}, peer_did=source._own_gateway_did(), owner_webid=BOB)
    caller = socket(source, ALICE); receiver = socket(target, BOB); other = socket(target, BOB)
    source._session_meta[caller]['native_direct_v'] = 1
    target._session_meta[receiver]['native_direct_v'] = 1
    source._store.save_dm_thread('thread', target._own_gateway_did(), owner_webid=ALICE)
    monkeypatch.setattr(source, '_resolve_peer_gateway', lambda _: 'https://peer.example')
    monkeypatch.setattr(source, '_is_owner_account', lambda *args: True)
    async def route(method, url, **kwargs):
        status, body = await target._handle_relay_post(kwargs['body'], client_ip='127.0.0.1')
        return int(status.split()[0]), {}, body.encode()
    monkeypatch.setattr('proxion_messenger_core.network.async_safe_request', route)
    return source, target, caller, receiver, other


def frame(**over):
    return {'content': 'c' * 200, 'e2e': True, 'nonce': 'n' * 16, 'msg_num': 3, 'pn': 0, 'ratchet_pub': 'r' * 43, **over}


async def control(source, caller, **over):
    data = {'cert_id': 'thread', 'message_id': 'evt-1', 'to_device_id': BOB, 'frame': frame(), **over}
    await source._handle_native_direct_control(caller, data)
    await asyncio.gather(*list(getattr(source, '_native_media_tasks', {}).values()))
    return json.loads(caller.send.call_args.args[0])


@pytest.mark.asyncio
async def test_sealed_control_reaches_only_the_named_device_and_is_not_stored(tmp_path, monkeypatch):
    source, target, caller, receiver, other = relay_pair(tmp_path, monkeypatch)
    def count(gw):
        with gw._store._conn() as conn:
            return conn.execute('select count(*) from messages').fetchone()[0]
    before = count(target)
    result = await control(source, caller)
    assert result == {'type': 'native_direct_control_result', 'v': 1, 'message_id': 'evt-1', 'delivered': True}
    event = json.loads(receiver.send.call_args.args[0])
    assert event['type'] == 'native_direct_control' and event['from_webid'] == source._own_gateway_did()
    assert event['from_device_id'] == ALICE and event['content'] == 'c' * 200 and event['msg_num'] == 3
    other.send.assert_not_called()   # not opted in
    assert count(target) == before and count(source) == 0
    await source._stop_native_media(); await target._stop_native_media()
    source._store.close(); target._store.close()


@pytest.mark.asyncio
async def test_control_is_refused_for_bad_frames_offline_devices_and_blocks(tmp_path, monkeypatch):
    source, target, caller, receiver, _ = relay_pair(tmp_path, monkeypatch)
    for bad in ({'frame': frame(e2e=False)}, {'frame': frame(extra='x')}, {'frame': frame(content='c' * 70000)},
                {'frame': frame(msg_num=-1)}, {'to_device_id': 'did:web:x'}, {'message_id': 'bad id'}):
        assert (await control(source, caller, **bad))['delivered'] is False
    receiver.send.assert_not_called()
    assert (await control(source, caller, to_device_id='did:key:z6Mk' + 'c' * 44))['delivered'] is False
    target._session_meta[receiver]['native_direct_v'] = 0
    assert (await control(source, caller))['delivered'] is False
    target._session_meta[receiver]['native_direct_v'] = 1
    monkeypatch.setattr(target, '_is_blocked_for', lambda owner, peer: True)
    assert (await control(source, caller))['delivered'] is False
    receiver.send.assert_not_called()
    await source._stop_native_media(); await target._stop_native_media()
    source._store.close(); target._store.close()


@pytest.mark.asyncio
async def test_direct_capability_crosses_gateways_and_names_the_device(tmp_path, monkeypatch):
    source, target, caller, receiver, _ = relay_pair(tmp_path, monkeypatch)
    pub = 'A' * 43
    target._store.save_x25519_pub(BOB, pub); target._session_meta[receiver]['native_media_pub'] = pub
    data = {'cert_id': 'thread', 'request_id': 'direct-query', 'expected_pub': pub, 'native_direct_v': 1}
    for enabled in (False, True):
        target._session_meta[receiver]['native_direct_v'] = int(enabled)
        await source._handle_native_media_capability(caller, data)
        await asyncio.gather(*list(getattr(source, '_native_media_tasks', {}).values()))
        result = json.loads(caller.send.call_args.args[0])
        assert result['supported'] is enabled and result['native_direct_v'] == 1
        assert result['peer_device'] == (BOB if enabled else None)
        assert result['account'] == source._own_gateway_did()
    await source._stop_native_media(); await target._stop_native_media()
    source._store.close(); target._store.close()


@pytest.mark.asyncio
@pytest.mark.parametrize('direct', [None, 1])
async def test_direct_capability_registration(tmp_path, monkeypatch, direct):
    import base64
    from proxion_messenger_core.didkey import pub_key_to_did
    from proxion_messenger_core.persist import AgentState
    monkeypatch.setenv('PROXION_REQUIRE_AUTH', '1')
    gw = gateway(tmp_path, 'register'); client = AgentState.generate(); owner = pub_key_to_did(client.identity_pub_bytes)
    ws = socket(gw, owner, modern=False); ws.remote_address = ('127.0.0.1', 1234)
    await gw._handle_register(ws, {'did': owner, 'native_media_v': 1, 'native_direct_v': direct, 'x25519_pub': 'A' * 43})
    nonce = gw._pending_auth[ws]['nonce']
    sig = base64.urlsafe_b64encode(client.identity_key.sign(nonce.encode())).rstrip(b'=').decode()
    await gw._handle_auth_response(ws, {'signature': sig})
    registered = next(json.loads(call.args[0]) for call in ws.send.call_args_list
                      if json.loads(call.args[0]).get('type') == 'registered')
    assert registered.get('native_direct_v') == direct
    assert ('native_direct_account' in registered) is (direct == 1)
    gw._store.close()


@pytest.mark.asyncio
async def test_same_gateway_sealed_control_reaches_only_named_device_and_respects_blocks(tmp_path, monkeypatch):
    gw = gateway(tmp_path, 'same-gw-control')
    caller, receiver, other = socket(gw, ALICE), socket(gw, BOB), socket(gw, BOB)
    gw._session_meta[caller]['native_direct_v'] = 1
    gw._session_meta[receiver]['native_direct_v'] = 1
    gw._store.save_dm_thread('thread', BOB, owner_webid=ALICE)
    result = await control(gw, caller)
    assert result == {'type': 'native_direct_control_result', 'v': 1, 'message_id': 'evt-1', 'delivered': True}
    event = json.loads(receiver.send.call_args.args[0])
    assert event['type'] == 'native_direct_control' and event['from_webid'] == ALICE
    assert event['from_device_id'] == ALICE and event['content'] == 'c' * 200 and event['msg_num'] == 3
    other.send.assert_not_called()
    receiver.send.reset_mock()
    monkeypatch.setattr(gw, '_is_blocked_for', lambda owner, peer: True)
    assert (await control(gw, caller, message_id='evt-2'))['delivered'] is False
    receiver.send.assert_not_called()
    await gw._stop_native_media(); gw._store.close()
