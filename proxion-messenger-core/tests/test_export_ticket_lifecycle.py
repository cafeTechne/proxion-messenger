"""Repeated ticket requests retain account/purpose/expiry and correlate replies."""
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from proxion_messenger_core.gateway import ProxionGateway


@pytest.mark.asyncio
async def test_repeated_tickets_prune_expired_triples_and_echo_request_ids():
    # Exercise the production handler without starting a network listener.
    gateway = SimpleNamespace(_client_webids={}, _EXPORT_TICKET_TTL=60,
                              _TICKET_PURPOSES={'export', 'import'},
                              _export_tickets={'expired': ('alice', time.monotonic() - 1, 'export'),
                                               'legacy': ('alice', time.monotonic() + 60)})
    class Socket:
        send = AsyncMock()
    socket = Socket()
    gateway._client_webids = {socket: 'alice'}
    for purpose in ['export', 'import', 'export']:
        await ProxionGateway._handle_export_ticket(gateway, socket, {'purpose': purpose, 'request_id': 'id-' + purpose})
        reply = json.loads(socket.send.call_args.args[0])
        assert reply['request_id'] == 'id-' + purpose
        assert gateway._export_tickets[reply['ticket']][::2] == ('alice', purpose)
    assert 'expired' not in gateway._export_tickets
    assert 'legacy' in gateway._export_tickets
