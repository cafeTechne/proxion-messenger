"""Tests for schema_reject security event telemetry (Round 5)."""
import pytest
from proxion_messenger_core.command_validation import validate_command_payload, SchemaError
from proxion_messenger_core.local_store import LocalStore


@pytest.fixture
def store(tmp_path):
    return LocalStore(str(tmp_path / "test.db"))


class TestSchemaRejectTelemetry:
    def test_schema_error_is_raised_for_invalid_payload(self):
        """Verify that SchemaError is raised for invalid payloads."""
        with pytest.raises(SchemaError):
            validate_command_payload("send_dm", {"cert_id": "x"})  # missing content

    def test_schema_error_includes_command_name(self):
        """Verify that SchemaError includes the command name."""
        with pytest.raises(SchemaError, match="send_dm"):
            validate_command_payload("send_dm", {"cert_id": "x"})
