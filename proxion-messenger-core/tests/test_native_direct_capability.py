"""Native contacts learn whether a peer's primary device takes direct file transfers."""
import asyncio
import json

import pytest

from test_native_media_custody import gateway, socket
from test_native_chunks_gateway import paired


@pytest.mark.asyncio
async def test_direct_capability_needs_both_primary_sessions_opted_in(tmp_path):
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
    assert result['supported'] and result['native_direct_v'] == 1 and result['peer_pub'] == pub
    caller.send.reset_mock()
    for bad in ({**data, 'native_direct_v': 2}, {**data, 'native_direct_v': True}, {**data, 'native_chunks_v': 1}):
        await gw._handle_native_media_capability(caller, bad)
    caller.send.assert_not_called()
    await gw._stop_native_media(); gw._store.close()


@pytest.mark.asyncio
async def test_direct_capability_crosses_gateways_with_a_signed_answer(tmp_path, monkeypatch):
    source, target = paired(tmp_path)
    caller = socket(source, 'did:key:alice'); receiver = socket(target, 'did:key:bob')
    pub = 'A' * 43
    source._session_meta[caller]['native_direct_v'] = 1
    source._store.save_dm_thread('thread', target._own_gateway_did(), owner_webid='did:key:alice')
    target._store.save_x25519_pub('did:key:bob', pub); target._session_meta[receiver]['native_media_pub'] = pub
    monkeypatch.setattr(source, '_resolve_peer_gateway', lambda _: 'https://peer.example')
    monkeypatch.setattr(source, '_is_owner_account', lambda *args: True)
    async def route(method, url, **kwargs):
        status, body = await target._handle_relay_post(kwargs['body'], client_ip='127.0.0.1')
        return int(status.split()[0]), {}, body.encode()
    monkeypatch.setattr('proxion_messenger_core.network.async_safe_request', route)
    data = {'cert_id': 'thread', 'request_id': 'direct-query', 'expected_pub': pub, 'native_direct_v': 1}
    for enabled in (False, True):
        target._session_meta[receiver]['native_direct_v'] = int(enabled)
        await source._handle_native_media_capability(caller, data)
        await asyncio.gather(*list(source._native_media_tasks.values()))
        result = json.loads(caller.send.call_args.args[0])
        assert result['supported'] is enabled and result['native_direct_v'] == 1
    await source._stop_native_media(); await target._stop_native_media()
    source._store.close(); target._store.close()
