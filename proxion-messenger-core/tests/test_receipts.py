"""Tests for read receipts module."""

from __future__ import annotations

import json
import pytest
from unittest.mock import MagicMock

from proxion_messenger_core.receipts import mark_message_read


@pytest.fixture
def mock_pod_client():
    """Mock SolidClient."""
    return MagicMock()


def test_mark_message_read_puts_json(mock_pod_client):
    """mark_message_read PUTs JSON with correct path and fields."""
    receipt = mark_message_read(
        mock_pod_client,
        message_id="msg123",
        thread_id="dm:cert456",
        reader_webid="bob@pod.com",
    )
    
    # Verify PUT was called
    mock_pod_client.put.assert_called_once()
    call_args = mock_pod_client.put.call_args
    
    # Check path
    path = call_args[0][0]
    assert path == "stash://receipts/dm:cert456/msg123.json"
    
    # Check JSON content
    content = call_args[0][1]
    data = json.loads(content.decode("utf-8"))
    assert data["message_id"] == "msg123"
    assert data["thread_id"] == "dm:cert456"
    assert data["reader_webid"] == "bob@pod.com"
    assert "read_at" in data
