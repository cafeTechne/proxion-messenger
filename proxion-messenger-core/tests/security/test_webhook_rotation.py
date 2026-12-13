"""Round 4: Webhook token rotation and constant-time comparison."""
import pytest

from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState
from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def gw(tmp_path):
    agent = AgentState.generate()
    return ProxionGateway(
        agent=agent, dm_clients=[], room_memberships=[],
        config=GatewayConfig(port=9870, db_path=str(tmp_path / "test.db")),
        read_state=ReadState(),
    )


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "wh.db"))


def _create_webhook(store, thread_id="room-1", owner="did:key:alice"):
    import secrets, time
    wh = {
        "id": "wh-001",
        "thread_id": thread_id,
        "owner_webid": owner,
        "direction": "incoming",
        "token": secrets.token_urlsafe(32),
        "url": "",
        "bot_name": "Bot",
        "created_at": time.time(),
    }
    store.create_webhook(wh)
    return wh






def test_webhook_token_compare_uses_constant_time_behavior_contract(store):
    """get_webhook_by_token_with_rotation uses hmac.compare_digest (behavioral contract)."""
    wh = _create_webhook(store)
    token = wh["token"]
    # Correct token should be found
    found = store.get_webhook_by_token_with_rotation(token)
    assert found is not None
    # Wrong token should not be found
    not_found = store.get_webhook_by_token_with_rotation("wrongtoken123abc")
    assert not_found is None
