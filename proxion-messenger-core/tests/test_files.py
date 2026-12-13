"""Unit tests for files.py — file sharing."""

import pytest
import uuid
from unittest.mock import MagicMock, patch

from proxion_messenger_core.files import FileAttachment, send_file, _guess_mime_type


@pytest.fixture
def mock_pod_client():
    """Mock SolidClient."""
    client = MagicMock()
    client._resolver = MagicMock()
    client._resolver.pod_base_url = "http://localhost:3001/alice/"
    return client


@pytest.fixture
def mock_cert():
    """Mock RelationshipCertificate."""
    cert = MagicMock()
    cert.certificate_id = uuid.uuid4().hex
    return cert


def test_guess_mime_type_png():
    """Test MIME type detection for PNG."""
    assert _guess_mime_type("image.png") == "image/png"


def test_guess_mime_type_pdf():
    """Test MIME type detection for PDF."""
    assert _guess_mime_type("document.pdf") == "application/pdf"


def test_guess_mime_type_unknown():
    """Test MIME type falls back to octet-stream.

    Deliberately nonsense extension: real-but-obscure ones (e.g. ``.xyz``)
    are registered in some OS mime databases (Ubuntu maps it to chemical/x-xyz).
    """
    assert _guess_mime_type("unknown.zq3vx") == "application/octet-stream"


def test_send_file_puts_and_sends(mock_pod_client, mock_cert, tmp_path):
    """Test send_file() uploads file and sends metadata message."""
    # Create a temp file
    test_file = tmp_path / "test.png"
    test_content = b"\x89PNG\x0D\x0A\x1A\x0A"
    test_file.write_bytes(test_content)
    
    with patch("proxion_messenger_core.messaging.compose") as mock_compose, \
         patch("proxion_messenger_core.messaging.send") as mock_send:
        
        mock_msg = MagicMock()
        mock_compose.return_value = mock_msg
        
        attachment = send_file(
            mock_cert,
            mock_pod_client,
            str(test_file),
            mime_type="image/png",
        )
        
        assert attachment.filename == "test.png"
        assert attachment.mime_type == "image/png"
        assert attachment.size == len(test_content)
        assert attachment.stash_uri.startswith("stash://files/")
        
        # Verify PUT was called
        mock_pod_client.put.assert_called_once()
        put_args = mock_pod_client.put.call_args[0]
        assert put_args[1] == test_content


def test_send_file_auto_detects_mime_type(mock_pod_client, mock_cert, tmp_path):
    """Test send_file() auto-detects MIME type from extension."""
    test_file = tmp_path / "image.png"
    test_file.write_bytes(b"\x89PNG")
    
    with patch("proxion_messenger_core.messaging.compose"), \
         patch("proxion_messenger_core.messaging.send"):
        
        attachment = send_file(mock_cert, mock_pod_client, str(test_file))
        
        assert attachment.mime_type == "image/png"


def test_send_file_raises_on_missing_file(mock_pod_client, mock_cert):
    """Test send_file() raises FileNotFoundError for missing file."""
    with pytest.raises(FileNotFoundError):
        send_file(mock_cert, mock_pod_client, "/nonexistent/file.pdf")



def test_file_attachment_structure():
    """Test FileAttachment dataclass."""
    attachment = FileAttachment(
        filename="test.pdf",
        mime_type="application/pdf",
        size=1024,
        stash_uri="stash://files/abc123/test.pdf",
        message_stash_uri="stash://messages/msg-xyz",
    )
    
    assert attachment.filename == "test.pdf"
    assert attachment.size == 1024









def test_send_file_enforces_size_limit(mock_pod_client, mock_cert, tmp_path):
    """Test send_file() raises ValueError for files > 10MB."""
    test_file = tmp_path / "big.mp4"
    test_file.touch()
    
    with patch("os.path.getsize", return_value=11 * 1024 * 1024):
        with pytest.raises(ValueError, match="10MB limit"):
            send_file(mock_cert, mock_pod_client, str(test_file))

def test_send_file_enforces_mime_allowlist(mock_pod_client, mock_cert, tmp_path):
    """Test send_file() raises ValueError for disallowed MIME types."""
    test_file = tmp_path / "script.sh"
    test_file.write_bytes(b"echo hack")
    
    with pytest.raises(ValueError, match="Unsupported MIME"):
        send_file(mock_cert, mock_pod_client, str(test_file))
