"""Keep identities and network addresses out of gateway logs.

Logs end up in files, crash reports and support threads, and a seized machine
hands them over. Every record is rewritten when it is created: URLs (which
include WebIDs and pod paths), ``did:key`` identifiers and non-loopback IP
addresses become short tags such as ``<did:3fa2c91b>``. Tags come from an HMAC
with a random per-process key, so lines about the same identity still match
within one run, but a tag cannot be checked against a list of known identities.

Set ``PROXION_LOG_IDENTIFIERS=1`` to log identifiers unchanged while debugging
on your own machine.
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import logging
import os
import re

_KEY = os.urandom(32)
_URL = re.compile(r"\b(?:https?|wss?)://[^\s'\"<>()\[\]{},]+", re.IGNORECASE)
_DID = re.compile(r"\bdid:key:z[1-9A-HJ-NP-Za-km-z]{16,}")
_IPV4 = re.compile(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])")
_IPV6 = re.compile(r"(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])")
_LOOPBACK_URL = re.compile(r"^(?:https?|wss?)://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:/|$)", re.IGNORECASE)
_installed = False
_previous_factory = None


def _tag(kind: str, value: str) -> str:
    return f"<{kind}:{hmac.new(_KEY, value.encode('utf-8', 'replace'), hashlib.sha256).hexdigest()[:8]}>"


def _ip(match: re.Match) -> str:
    text = match.group(0)
    try:
        address = ipaddress.ip_address(text)
    except ValueError:
        return text  # not an address (a time, a version number, a hex run)
    return text if address.is_loopback or address.is_unspecified else _tag("ip", text)


def _url(match: re.Match) -> str:
    text = match.group(0)
    return text if _LOOPBACK_URL.match(text) else _tag("url", text)


def redact(text: str) -> str:
    """Replace URLs, DIDs and non-loopback IP addresses in ``text`` with tags."""
    if not isinstance(text, str) or not text:
        return text
    text = _URL.sub(_url, text)
    text = _DID.sub(lambda m: _tag("did", m.group(0)), text)
    text = _IPV4.sub(_ip, text)
    return _IPV6.sub(_ip, text)


def redact_value(value):
    """Redact a structured log field (strings only; other values pass through)."""
    return redact(value) if isinstance(value, str) else value


def enabled() -> bool:
    return os.environ.get("PROXION_LOG_IDENTIFIERS", "") != "1"


class RedactingFormatter(logging.Formatter):
    """A plain formatter whose exception and stack text is redacted too."""

    def formatException(self, ei) -> str:  # noqa: N802 (logging API name)
        text = super().formatException(ei)
        return redact(text) if enabled() else text

    def formatStack(self, stack_info: str) -> str:  # noqa: N802 (logging API name)
        text = super().formatStack(stack_info)
        return redact(text) if enabled() else text


def install() -> None:
    """Redact every log record's message at creation (idempotent)."""
    global _installed, _previous_factory
    if _installed or not enabled():
        return
    previous = _previous_factory = logging.getLogRecordFactory()

    def factory(*args, **kwargs):
        record = previous(*args, **kwargs)
        try:
            message = record.getMessage()
        except Exception:  # a malformed format string: leave it for logging to report
            return record
        record.msg = redact(message)
        record.args = None
        return record

    logging.setLogRecordFactory(factory)
    _installed = True


def uninstall() -> None:
    """Restore the record factory that ``install`` replaced (tests)."""
    global _installed, _previous_factory
    if _installed and _previous_factory is not None:
        logging.setLogRecordFactory(_previous_factory)
    _installed, _previous_factory = False, None
