import asyncio
import httpx
import pytest
from proxion_messenger_core import network as net


class SyncBody(httpx.SyncByteStream):
    closed = False
    def __iter__(self):
        yield b"1234"
        yield b"5678"
    def close(self): self.closed = True


class AsyncBody(httpx.AsyncByteStream):
    closed = False
    reads = 0
    slow = False
    async def __aiter__(self):
        self.reads += 1
        if self.slow: await asyncio.sleep(1)
        yield b"1234"
        yield b"5678"
    async def aclose(self): self.closed = True


@pytest.fixture
def transport(monkeypatch):
    bodies = []
    sync, asynchronous = httpx.Client, httpx.AsyncClient
    monkeypatch.setattr(net, "_resolve_safe_ip", lambda url: "93.184.216.34")
    def respond(request): return httpx.Response(200, stream=bodies.pop(0))
    monkeypatch.setattr(net.httpx, "Client", lambda **kw: sync(**kw, transport=httpx.MockTransport(respond)))
    monkeypatch.setattr(net.httpx, "AsyncClient", lambda **kw: asynchronous(**kw, transport=httpx.MockTransport(respond)))
    return bodies


def test_sync_content_stops_at_limit_and_closes(transport):
    body = SyncBody(); transport.append(body)
    with pytest.raises(net.NetworkError, match="exceeds"):
        net.safe_post("https://peer.example", {}, max_bytes=5)
    assert body.closed


@pytest.mark.asyncio
async def test_async_content_stops_at_limit_and_closes(transport):
    body = AsyncBody(); transport.append(body)
    with pytest.raises(net.NetworkError, match="exceeds"):
        await net.async_safe_post_content("https://peer.example", {}, max_bytes=5)
    assert body.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", [net.async_safe_post_status, net.async_safe_post])
async def test_status_only_never_consumes_the_body(transport, operation):
    body = AsyncBody(); transport.append(body)
    assert await operation("https://peer.example", {}) in (200, True)
    assert body.reads == 0
    assert body.closed


@pytest.mark.asyncio
async def test_total_deadline_cancels_a_slow_body_and_closes(transport):
    body = AsyncBody(); body.slow = True; transport.append(body)
    with pytest.raises(net.NetworkError):
        await net.async_safe_post_content("https://peer.example", {}, timeout=0.1)
    assert body.closed
