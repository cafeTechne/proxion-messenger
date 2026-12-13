"""Every event type the gateway sends is either known to the web client or
listed here as not meant for it.

The web client's dispatch (web/main.js and its modules) cannot run under
pytest, so this is a ratchet rather than a behaviour test: a new gateway event
the browser never looks at would otherwise be dropped silently. When this
fails, handle the event in the web client or, if only the CLI, MCP or admin
tools consume it, add it below. Remove names from the list as the web client
starts handling them.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "proxion-messenger-core" / "src" / "proxion_messenger_core"
WEB = ROOT / "web"
# Sent by the gateway, never referenced by the web client. Mostly responses to
# admin, security and recovery commands the browser does not send, and the
# sender-key / session protocol the web client does not implement.
NOT_FOR_WEB = {
    "attachment_key",
    "device_unregistered",
    "identity_restore",
    "pod_linked",
    "room_key_update",
    "send_dm_ack",
    "send_room_ack",
    "seq_num",
    "voice_channel_join_relayed", "voice_join", "voice_leave",
}

_TYPE = re.compile(r"[\"']type[\"']\s*:\s*[\"']([a-z_][a-z0-9_]*)[\"']")


def _emitted() -> set[str]:
    out: set[str] = set()
    for p in SRC.glob("*.py"):
        out |= set(_TYPE.findall(p.read_text(encoding="utf-8")))
    return out


def _web_source() -> str:
    return "".join(
        p.read_text(encoding="utf-8") for p in WEB.glob("*.js")
        if not p.name.endswith(".test.js") and not p.name.startswith("smoke")
    )


def _known_to_web(event: str, web: str) -> bool:
    # IndexedDB store labels (notably "receipts") are not event handlers.
    web = re.sub(r'\b(?:createObjectStore|objectStore|transaction)\(\s*([\"\'])[^\"\']*\1', '', web)
    return re.search(r"[\"'`]" + re.escape(event) + r"[\"'`]", web) is not None


def test_storage_names_do_not_count_as_event_handlers():
    assert not _known_to_web('receipts', "db.transaction('receipts').objectStore('receipts')")
    assert _known_to_web('receipts', 'switch(event.type) { case "receipts": break; }')


def test_every_gateway_event_is_handled_or_listed():
    web = _web_source()
    unhandled = sorted(t for t in _emitted() if not _known_to_web(t, web) and t not in NOT_FOR_WEB)
    assert not unhandled, (
        "gateway sends event types the web client never handles: "
        f"{unhandled}. Handle them in web/ or add them to NOT_FOR_WEB."
    )


def test_list_has_no_stale_entries():
    web, emitted = _web_source(), _emitted()
    stale = sorted(t for t in NOT_FOR_WEB if t not in emitted or _known_to_web(t, web))
    assert not stale, f"remove from NOT_FOR_WEB (no longer sent, or now handled): {stale}"
