"""Tests for local notification queue."""

from unittest.mock import AsyncMock

import pytest

from proxion_messenger_core.notifications import notify


@pytest.fixture
def mock_stash():
    """Create a mock stash with async methods."""
    stash = AsyncMock()
    stash.put = AsyncMock()
    stash.get = AsyncMock()
    stash.delete = AsyncMock()
    stash.list = AsyncMock(return_value=[])
    return stash


@pytest.mark.asyncio
async def test_notify_creates_record(mock_stash):
    """notify should create and persist a notification record."""
    event_type = "message"
    title = "New message"
    body = "Hello from Alice"
    data = {"room_id": "room-123"}
    
    rec = await notify(mock_stash, event_type, title, body, data)
    
    assert rec.id
    assert rec.event_type == event_type
    assert rec.title == title
    assert rec.body == body
    assert rec.data == data
    assert rec.read is False
    mock_stash.put.assert_called_once()


@pytest.mark.asyncio
async def test_notify_without_data(mock_stash):
    """notify should work with optional data field."""
    rec = await notify(mock_stash, "mention", "You were mentioned", "In room General")
    
    assert rec.data == {}
    mock_stash.put.assert_called_once()
