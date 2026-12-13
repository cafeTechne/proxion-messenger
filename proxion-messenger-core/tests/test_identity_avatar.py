import pytest
from unittest.mock import MagicMock
from proxion_messenger_core.identity import IdentityCard, publish_identity
from proxion_messenger_core.solid_client import SolidClient

@pytest.fixture
def mock_client():
    client = MagicMock(spec=SolidClient)
    client._resolver = MagicMock()
    return client



def test_publish_identity_includes_avatar(mock_client):
    card = IdentityCard(display_name="Alice", avatar_url="stash://profile/avatar.png")
    publish_identity(mock_client, card)
    
    args, kwargs = mock_client.put.call_args
    import json
    data = json.loads(args[1].decode("utf-8"))
    assert data["avatar_url"] == "stash://profile/avatar.png"
