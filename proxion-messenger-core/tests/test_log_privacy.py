from __future__ import annotations

import json
import logging

import pytest

from proxion_messenger_core import log_privacy
from proxion_messenger_core.logging_config import _JsonFormatter

WEBID = "https://alice.solidcommunity.net/profile/card#me"
DID = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"


def test_redacts_identities_and_addresses_but_not_ordinary_text():
    line = f"from {WEBID} signer {DID} at 203.0.113.9 and 2001:db8::7 via wss://relay.example.org:443/ws"
    out = log_privacy.redact(line)
    for secret in (WEBID, DID, "203.0.113.9", "2001:db8::7", "relay.example.org"):
        assert secret not in out
    assert out.count("<url:") == 2 and "<did:" in out and out.count("<ip:") == 2
    keep = "retry 3 at 12:30:45, version 1.2.3, local http://127.0.0.1:8080/x and [::1], took 0.25s"
    assert log_privacy.redact(keep) == keep


def test_tags_match_within_a_run_and_differ_between_values():
    assert log_privacy.redact(DID) == log_privacy.redact(DID)
    assert log_privacy.redact(DID) != log_privacy.redact(DID[:-1] + "X")


def test_installed_factory_redacts_every_logger_and_exceptions(caplog):
    log_privacy.install()
    try:
        logger = logging.getLogger("proxion.test.privacy")
        with caplog.at_level(logging.INFO, logger="proxion.test.privacy"):
            logger.info("message from %s at %s", WEBID, "198.51.100.4")
            logging.getLogger("websockets.client").warning("connect to %s failed", "wss://pod.example.net/x")
        text = caplog.text
        assert WEBID not in text and "198.51.100.4" not in text and "pod.example.net" not in text
        try:
            raise ValueError(f"cannot reach {WEBID}")
        except ValueError:
            record = logging.getLogger("proxion.test.privacy").makeRecord(
                "proxion.test.privacy", logging.ERROR, __file__, 1, "failed", None, __import__("sys").exc_info())
        formatted = log_privacy.RedactingFormatter("%(message)s").format(record)
        assert WEBID not in formatted and "<url:" in formatted
    finally:
        log_privacy.uninstall()


def test_json_formatter_redacts_structured_fields():
    record = logging.LogRecord("proxion", logging.INFO, __file__, 1, "hello", None, None)
    record.webid = WEBID
    record.peer = DID
    obj = json.loads(_JsonFormatter().format(record))
    assert WEBID not in json.dumps(obj) and DID not in json.dumps(obj)


def test_opt_out_for_local_debugging(monkeypatch):
    monkeypatch.setenv("PROXION_LOG_IDENTIFIERS", "1")
    log_privacy.install()
    assert not log_privacy._installed
    assert log_privacy.enabled() is False


@pytest.mark.parametrize("module", ["_gateway_rooms", "_gateway_dm", "_gateway_files"])
def test_no_names_in_known_log_lines(module):
    import inspect
    import importlib

    source = inspect.getsource(importlib.import_module(f"proxion_messenger_core.{module}"))
    assert "Local room created: {room_name" not in source
    assert "Sent file {filename}" not in source
