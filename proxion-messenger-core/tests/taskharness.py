"""Capture scheduled coroutines for assertions without abandoning ownership."""
from contextlib import contextmanager
from unittest.mock import MagicMock, patch


@contextmanager
def captured_coroutines():
    coroutines = []
    with patch("asyncio.create_task", side_effect=lambda coro: coroutines.append(coro) or MagicMock()):
        try:
            yield coroutines
        finally:
            for coro in coroutines:
                coro.close()
