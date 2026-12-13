"""Tests for async outbox retry queue (OutboxRecord, enqueue, list_due, etc.)."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from proxion_messenger_core.outbox import enqueue


@pytest.fixture
def mock_stash():
    """Fixture for mocked StashClient."""
    stash = AsyncMock()
    stash.put = AsyncMock()
    stash.get = AsyncMock()
    stash.delete = AsyncMock()
    stash.list = AsyncMock(return_value=[])
    return stash


@pytest.mark.asyncio
async def test_enqueue_stores_record(mock_stash):
    """Test that enqueue creates and persists an OutboxRecord."""
    target_url = "https://bob.pod"
    payload = {"msg": "hello"}

    rec = await enqueue(mock_stash, target_url, payload)

    assert rec.id
    assert rec.target_url == target_url
    assert rec.payload == payload
    assert rec.attempt == 0
    assert rec.created_iso
    assert rec.next_retry_iso

    # Verify stash.put was called
    mock_stash.put.assert_called_once()
    args = mock_stash.put.call_args
    assert args[0][0] == f"outbox/{rec.id}.json"
