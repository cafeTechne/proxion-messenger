"""Offline message queue (Outbox) for persisting unsent messages.

Also includes async retry queue for failed federation deliveries.
"""
from __future__ import annotations

import json
import logging
import os
import uuid
from dataclasses import dataclass, asdict
from datetime import datetime, timezone
from typing import List, Optional, TYPE_CHECKING

from .messaging import Message

if TYPE_CHECKING:
    from .stash import StashClient

logger = logging.getLogger(__name__)

# Retry queue constants
BASE_DELAY = 10  # seconds
MAX_DELAY = 3600  # seconds (1 hour)
MAX_ATTEMPTS = 10


@dataclass
class OutboxItem:
    """A message waiting in the outbox."""
    item_id: str
    message: Message
    target_cert_id: Optional[str] = None
    room_id: Optional[str] = None


class Outbox:
    """Manages persistence and retrieval of unsent messages."""
    
    LABEL = "outbox"

    def __init__(self, storage_dir: str, sealer=None):
        self.storage_dir = storage_dir
        # A DataSealer seals every item; plaintext items are then refused, so
        # a planted file cannot make the gateway send a message.
        self._sealer = sealer
        os.makedirs(self.storage_dir, exist_ok=True)

    def enqueue(self, message: Message, target_cert_id: Optional[str] = None, room_id: Optional[str] = None):
        """Save a message to the outbox for later delivery."""
        item_id = message.message_id
        path = os.path.join(self.storage_dir, f"{item_id}.json")
        data = {
            "target_cert_id": target_cert_id,
            "room_id": room_id,
            "message": message.to_dict()
        }
        if self._sealer is not None:
            self._sealer.write(path, json.dumps(data).encode("utf-8"), self.LABEL)
        else:
            with open(path, "w") as f:
                json.dump(data, f)
        logger.info(f"Enqueued message {item_id} to outbox")

    def get_items(self) -> List[OutboxItem]:
        """List all pending items in the outbox."""
        items = []
        if not os.path.exists(self.storage_dir):
            return items
            
        for filename in os.listdir(self.storage_dir):
            if filename.endswith(".json"):
                path = os.path.join(self.storage_dir, filename)
                try:
                    if self._sealer is not None:
                        data = json.loads(self._sealer.read(path, self.LABEL))
                    else:
                        with open(path, "r") as f:
                            data = json.load(f)
                    items.append(OutboxItem(
                        item_id=filename[:-5],
                        message=Message.from_dict(data["message"]),
                        target_cert_id=data.get("target_cert_id"),
                        room_id=data.get("room_id")
                    ))
                except Exception as e:
                    logger.error(f"Failed to load outbox item {filename}: {e}")
        return items

    def remove(self, item_id: str):
        """Remove an item from the outbox."""
        path = os.path.join(self.storage_dir, f"{item_id}.json")
        if os.path.exists(path):
            try:
                os.remove(path)
            except OSError as e:
                logger.error(f"Failed to remove outbox item {item_id}: {e}")

    def clear(self):
        """Remove all items from the outbox."""
        for item in self.get_items():
            self.remove(item.item_id)


# ============================================================================
# Async retry queue for failed federation message delivery
# ============================================================================


@dataclass
class OutboxRecord:
    """A single outbound message awaiting delivery with retry metadata."""

    id: str
    target_url: str
    payload: dict
    attempt: int = 0
    next_retry_iso: str = ""
    created_iso: str = ""

    def __post_init__(self):
        """Initialize timestamps if not provided."""
        now = datetime.now(timezone.utc).isoformat()
        if not self.created_iso:
            self.created_iso = now
        if not self.next_retry_iso:
            self.next_retry_iso = now


async def enqueue(stash: StashClient, target_url: str, payload: dict) -> OutboxRecord:
    """Enqueue a new outbound message for retry.

    Parameters
    ----------
    stash : StashClient
        Stash client for persistence.
    target_url : str
        Destination URL for delivery.
    payload : dict
        Message payload.

    Returns
    -------
    OutboxRecord
        The created outbox record.
    """
    rec = OutboxRecord(
        id=str(uuid.uuid4()),
        target_url=target_url,
        payload=payload,
    )
    key = f"outbox/{rec.id}.json"
    await stash.put(key, json.dumps(asdict(rec)).encode())
    return rec
