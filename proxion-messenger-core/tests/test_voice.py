"""Unit tests for voice.py — voice signaling stub."""

import pytest
import json
from unittest.mock import MagicMock, patch

from proxion_messenger_core.voice import VoiceInvite, signal_voice_invite


@pytest.fixture
def mock_cert():
    """Mock RelationshipCertificate."""
    return MagicMock()


@pytest.fixture
def mock_pod_client():
    """Mock SolidClient."""
    client = MagicMock()
    client._resolver = MagicMock()
    client._resolver.pod_base_url = "http://localhost:3001/alice/"
    return client


def test_voice_invite_structure():
    """Test VoiceInvite dataclass."""
    invite = VoiceInvite(
        session_id="session-123",
        caller_webid="http://localhost:3001/alice/profile/card#me",
        room_id=None,
        sdp_offer="v=0\n...",
        created_at="2026-04-11T10:00:00+00:00",
    )
    
    assert invite.session_id == "session-123"
    assert invite.caller_webid == "http://localhost:3001/alice/profile/card#me"
    assert invite.room_id is None
    assert "v=0" in invite.sdp_offer


def test_signal_voice_invite_dm_call(mock_cert, mock_pod_client):
    """signal_voice_invite() writes invite to pod for DM call (no room_id)."""
    with patch("proxion_messenger_core.messaging.compose") as mock_compose, \
         patch("proxion_messenger_core.messaging.send") as mock_send:

        mock_compose.return_value = MagicMock()
        invite = signal_voice_invite(
            mock_cert, mock_pod_client,
            sdp_offer="v=0\no=...",
            session_id="sess-001",
            caller_webid="did:key:alice",
            room_id=None,
        )

        assert invite.room_id is None
        assert invite.session_id == "sess-001"
        mock_compose.assert_called_once()
        mock_send.assert_called_once()


def test_signal_voice_invite_room_call(mock_cert, mock_pod_client):
    """signal_voice_invite() includes room_id for group calls."""
    with patch("proxion_messenger_core.messaging.compose") as mock_compose, \
         patch("proxion_messenger_core.messaging.send"):

        mock_compose.return_value = MagicMock()
        invite = signal_voice_invite(
            mock_cert, mock_pod_client,
            sdp_offer="v=0\no=...",
            session_id="sess-002",
            caller_webid="did:key:alice",
            room_id="room-xyz",
        )

        assert invite.room_id == "room-xyz"


def test_signal_voice_invite_preserves_session_id(mock_cert, mock_pod_client):
    """signal_voice_invite() uses the caller-supplied session_id, not a generated one."""
    with patch("proxion_messenger_core.messaging.compose") as mock_compose, \
         patch("proxion_messenger_core.messaging.send"):

        mock_compose.return_value = MagicMock()
        invite = signal_voice_invite(
            mock_cert, mock_pod_client,
            sdp_offer="v=0",
            session_id="my-fixed-session",
            caller_webid="did:key:alice",
        )

        assert invite.session_id == "my-fixed-session"


def test_signal_voice_invite_payload_excludes_room_id_for_dm():
    """signal_voice_invite() omits room_id from JSON when not a group call."""
    mock_cert = MagicMock()
    mock_client = MagicMock()

    with patch("proxion_messenger_core.messaging.compose") as mock_compose, \
         patch("proxion_messenger_core.messaging.send"):

        mock_compose.return_value = MagicMock()
        signal_voice_invite(
            mock_cert, mock_client,
            sdp_offer="v=0",
            session_id="sess-003",
            caller_webid="did:key:alice",
            room_id=None,
        )

        content = mock_compose.call_args[1]["content"]
        payload = json.loads(content)
        assert "room_id" not in payload


def test_signal_voice_invite_payload_includes_room_id_for_group():
    """signal_voice_invite() includes room_id in JSON for group calls."""
    mock_cert = MagicMock()
    mock_client = MagicMock()

    with patch("proxion_messenger_core.messaging.compose") as mock_compose, \
         patch("proxion_messenger_core.messaging.send"):

        mock_compose.return_value = MagicMock()
        signal_voice_invite(
            mock_cert, mock_client,
            sdp_offer="v=0",
            session_id="sess-004",
            caller_webid="did:key:alice",
            room_id="room-123",
        )

        content = mock_compose.call_args[1]["content"]
        payload = json.loads(content)
        assert payload.get("room_id") == "room-123"








        

def test_voice_answer_dataclass_fields():
    """Test VoiceAnswer dataclass."""
    from proxion_messenger_core.voice import VoiceAnswer
    ans = VoiceAnswer(session_id="s1", sdp_answer="a1")
    assert ans.session_id == "s1"
    assert ans.sdp_answer == "a1"

def test_ice_candidate_dataclass_fields():
    """Test IceCandidate dataclass."""
    from proxion_messenger_core.voice import IceCandidate
    can = IceCandidate(session_id="s1", candidate="c1", sdp_mid="0")
    assert can.session_id == "s1"
    assert can.candidate == "c1"
    assert can.sdp_mid == "0"

def test_signal_voice_answer_sends_message(mock_cert, mock_pod_client):
    """Test signal_voice_answer() sends correct JSON message."""
    from proxion_messenger_core.voice import signal_voice_answer
    with patch("proxion_messenger_core.messaging.compose") as mock_compose, \
         patch("proxion_messenger_core.messaging.send") as mock_send:
        
        signal_voice_answer(mock_cert, mock_pod_client, "s1", "a1")
        
        mock_compose.assert_called_once()
        content = mock_compose.call_args[1]["content"]
        payload = json.loads(content)
        assert payload["type"] == "voice_answer"
        assert payload["session_id"] == "s1"
        assert payload["sdp_answer"] == "a1"
        mock_send.assert_called_once()

def test_signal_ice_candidate_sends_message(mock_cert, mock_pod_client):
    """Test signal_ice_candidate() sends correct JSON message."""
    from proxion_messenger_core.voice import signal_ice_candidate
    with patch("proxion_messenger_core.messaging.compose") as mock_compose, \
         patch("proxion_messenger_core.messaging.send") as mock_send:
        
        signal_ice_candidate(mock_cert, mock_pod_client, "s1", "c1", sdp_mid="mid")
        
        mock_compose.assert_called_once()
        content = mock_compose.call_args[1]["content"]
        payload = json.loads(content)
        assert payload["type"] == "ice_candidate"
        assert payload["session_id"] == "s1"
        assert payload["candidate"] == "c1"
        assert payload["sdp_mid"] == "mid"
        mock_send.assert_called_once()
