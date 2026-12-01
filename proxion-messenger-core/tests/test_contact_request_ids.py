import json
from unittest.mock import AsyncMock, MagicMock, patch
import pytest
from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState

@pytest.fixture
def gateway():
    agent = MagicMock(spec=AgentState)
    agent.identity_pub_bytes = b'\x01' * 32
    agent.identity_key = MagicMock()
    agent.identity_key.private_bytes.return_value = b'\x42' * 32
    return ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=GatewayConfig(port=9991), read_state=ReadState())

@pytest.mark.asyncio
@pytest.mark.parametrize('address,result', [('', None), ('did:key:peer@https://peer.example', None), ('did:key:peer@https://peer.example', {'did': 'did:key:peer', 'gateway_http_url': 'https://peer.example'})])
async def test_discovery_replies_echo_request_id(gateway, address, result):
    ws = AsyncMock()
    with patch.object(gateway, '_discover_peer_gateway', new=AsyncMock(return_value=result)):
        await gateway._handle_discover_peer(ws, {'address': address, 'request_id': 'lookup-id'})
    response = json.loads(ws.send.call_args.args[0])
    assert response.get('request_id') == 'lookup-id'
    assert response.get('cmd') == 'discover_peer'

@pytest.mark.asyncio
async def test_friend_request_refusal_echoes_request_id(gateway):
    ws = AsyncMock()
    await gateway._handle_send_friend_request(ws, {'target_address': 'invalid', 'request_id': 'request-id'})
    response = json.loads(ws.send.call_args.args[0])
    assert response.get('request_id') == 'request-id'
    assert response.get('cmd') == 'send_friend_request'

@pytest.mark.parametrize('value', [None, '', 12, [], {}, 'x' * 201])
def test_invalid_request_ids_are_not_echoed(value):
    from proxion_messenger_core.command_validation import contact_request_correlation
    assert contact_request_correlation('discover_peer', {'request_id': value}) == {}

@pytest.mark.parametrize('cmd', ['other', None, []])
def test_unrelated_commands_are_not_changed(cmd):
    from proxion_messenger_core.command_validation import contact_request_correlation
    assert contact_request_correlation(cmd, {'request_id': 'id'}) == {}

@pytest.mark.asyncio
async def test_ordinary_legacy_discovery_reply_is_unchanged(gateway):
    ws = AsyncMock()
    await gateway._handle_discover_peer(ws, {'address': ''})
    assert json.loads(ws.send.call_args.args[0]) == {'type': 'error', 'code': 'missing_address', 'message': 'address required'}

@pytest.mark.asyncio
async def test_global_rate_refusal_echoes_request_id(gateway):
    ws = AsyncMock()
    with patch.object(gateway, '_check_ws_rate_limit', return_value=False):
        await gateway.process_command(ws, {'cmd': 'discover_peer', 'address': 'peer', 'request_id': 'rate-id'})
    response = json.loads(ws.send.call_args.args[0])
    assert response['code'] == 'E_RATE'
    assert response['request_id'] == 'rate-id'
    assert response['cmd'] == 'discover_peer'

@pytest.mark.asyncio
async def test_unregistered_refusal_echoes_request_id(gateway):
    ws = AsyncMock()
    await gateway.process_command(ws, {'cmd': 'discover_peer', 'address': 'peer', 'request_id': 'auth-id'})
    response = json.loads(ws.send.call_args.args[0])
    assert response['message'] == 'Not registered'
    assert response['request_id'] == 'auth-id'

@pytest.mark.asyncio
async def test_schema_refusal_echoes_request_id(gateway):
    from proxion_messenger_core.command_validation import SchemaError
    ws = AsyncMock()
    gateway._client_webids[ws] = 'actor'
    with patch('proxion_messenger_core.gateway.validate_command_payload', side_effect=SchemaError('fixture')):
        await gateway.process_command(ws, {'cmd': 'discover_peer', 'address': 'peer', 'request_id': 'schema-id'})
    response = json.loads(ws.send.call_args.args[0])
    assert response['code'] == 'E_SCHEMA'
    assert response['request_id'] == 'schema-id'

@pytest.mark.asyncio
async def test_internal_refusal_echoes_request_id(gateway):
    ws = AsyncMock()
    gateway._client_webids[ws] = 'actor'
    decision = MagicMock(allow=True)
    with patch('proxion_messenger_core.gateway.get_policy') as policy, patch.object(gateway, '_handle_discover_peer', side_effect=ValueError('fixture')):
        policy.return_value.evaluate_ws_command.return_value = decision
        await gateway.process_command(ws, {'cmd': 'discover_peer', 'address': 'peer', 'request_id': 'internal-id'})
    response = json.loads(ws.send.call_args.args[0])
    assert response['code'] == 'E_INTERNAL'
    assert response['request_id'] == 'internal-id'

@pytest.mark.asyncio
async def test_friend_request_success_echoes_id_without_changing_federation_payload(gateway):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from proxion_messenger_core.didkey import pub_key_to_did
    key = Ed25519PrivateKey.generate()
    gateway.agent.identity_key = key
    gateway.agent.identity_pub_bytes = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    gateway.agent.store_pub_bytes = b'\x02' * 32
    target = pub_key_to_did(Ed25519PrivateKey.generate().public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    ws = AsyncMock()
    with patch('proxion_messenger_core.gateway.async_validate_url', new=AsyncMock(return_value=True)), patch('proxion_messenger_core.network.async_safe_post', new=AsyncMock(return_value=True)) as post:
        await gateway._handle_send_friend_request(ws, {'target_address': target + '@https://peer.example', 'request_id': 'sent-id'})
    response = json.loads(ws.send.call_args.args[0])
    assert response['type'] == 'friend_request_sent'
    assert response['request_id'] == 'sent-id'
    assert 'request_id' not in post.call_args.args[1]
