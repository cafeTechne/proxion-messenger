"""Unit tests for identity.py."""

import pytest
from unittest.mock import MagicMock
import json

from proxion_messenger_core.identity import publish_identity, IdentityCard


@pytest.fixture
def mock_solid_client():
    """Mock SolidClient."""
    client = MagicMock()
    client.put = MagicMock()
    client.get = MagicMock()
    return client


def test_publish_identity(mock_solid_client):
    """Test publish_identity writes to Pod."""
    card = IdentityCard(
        display_name="Alice",
        avatar_url="https://example.com/alice.jpg",
        bio="Test user"
    )
    
    publish_identity(mock_solid_client, card)
    
    # Verify put was called
    assert mock_solid_client.put.called
    call_args = mock_solid_client.put.call_args
    
    # Check path and content
    path = call_args[0][0]
    content = call_args[0][1]
    
    assert "identity" in path
    assert isinstance(content, bytes)
    
    data = json.loads(content.decode("utf-8"))
    assert data["display_name"] == "Alice"
    assert data["bio"] == "Test user"








def test_publish_identity_minimal(mock_solid_client):
    """Test publish_identity with minimal fields."""
    card = IdentityCard(display_name="Bob")
    
    publish_identity(mock_solid_client, card)
    
    assert mock_solid_client.put.called
    content = mock_solid_client.put.call_args[0][1]
    data = json.loads(content.decode("utf-8"))
    
    assert data["display_name"] == "Bob"
    assert data["avatar_url"] is None


def test_identity_card_has_did_field():
    """Test IdentityCard has did field and defaults to None."""
    card = IdentityCard(display_name="Alice")
    
    assert hasattr(card, "did")
    assert card.did is None
    
    card_with_did = IdentityCard(display_name="Bob", did="did:key:z6Mk...")
    assert card_with_did.did == "did:key:z6Mk..."
