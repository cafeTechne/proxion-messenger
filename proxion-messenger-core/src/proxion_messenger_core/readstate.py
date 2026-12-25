"""Read state tracking for message inbox management."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional, TYPE_CHECKING

if TYPE_CHECKING:  # annotation-only (from __future__ import annotations); imported locally where used
    from datetime import datetime


@dataclass
class ReadState:
    """Tracks the last-read message for each thread/room.
    
    Allows `poll_inbox` to return only unread messages without rescanning.
    
    Parameters
    ----------
    _marks : dict[str, str]
        Maps thread_id or room_id to last-read message_id.
    """
    _marks: dict[str, str] = field(default_factory=dict)
    _seen: set[str] = field(default_factory=set)
    _last_poll: Optional[str] = None
    
    def mark_read(self, thread_id: str, message_id: str) -> None:
        # ... existing ...
        self._marks[thread_id] = message_id

    def is_seen(self, message_id: str) -> bool:
        """Check if a message has been processed/broadcasted."""
        return message_id in self._seen

    def mark_seen(self, message_id: str) -> None:
        """Mark a message as processed/broadcasted."""
        self._seen.add(message_id)

    def get_last_poll_time(self) -> Optional[datetime]:
        """Get the last successful poll timestamp."""
        if not self._last_poll:
            return None
        from datetime import datetime
        return datetime.fromisoformat(self._last_poll)

    def set_last_poll_time(self, dt: datetime) -> None:
        """Set the last successful poll timestamp."""
        self._last_poll = dt.isoformat()

    def last_read(self, thread_id: str) -> Optional[str]:
        # ... existing ...
        return self._marks.get(thread_id)
    
    LABEL = "readstate"

    def save(self, path: Path, sealer=None) -> None:
        """Save read state to a JSON file (sealed when ``sealer`` is given)."""
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        data = {
            "marks": self._marks,
            "seen": list(self._seen),
            "last_poll": self._last_poll
        }
        if sealer is not None:
            sealer.write(path, json.dumps(data).encode("utf-8"), self.LABEL)
            return
        path.write_text(json.dumps(data, indent=2))

    @classmethod
    def load(cls, path: Path, sealer=None) -> ReadState:
        """Load read state from a JSON file. With ``sealer`` the file must be sealed."""
        path = Path(path)
        if not path.exists():
            return cls()

        if sealer is not None:
            data = json.loads(sealer.read(path, cls.LABEL))
        else:
            data = json.loads(path.read_text())
        if "marks" in data:
            return cls(
                _marks=data["marks"],
                _seen=set(data.get("seen", [])),
                _last_poll=data.get("last_poll")
            )
        # Compatibility with old format (just the marks dict)
        return cls(_marks=data)
