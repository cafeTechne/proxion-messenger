import asyncio
import threading
import time
import pytest
from proxion_messenger_core import network as net


@pytest.mark.asyncio
async def test_url_predicate_does_not_block_the_caller_loop():
    release, entered = threading.Event(), threading.Event()
    def predicate(url):
        entered.set(); release.wait(1)
        return url == 'https://peer.example'
    pending = asyncio.create_task(net.async_validate_url(predicate, 'https://peer.example'))
    try:
        while not entered.is_set(): await asyncio.sleep(0.001)
        assert not pending.done()
        assert await asyncio.wait_for(asyncio.sleep(0, result='responsive'), 0.1) == 'responsive'
    finally:
        release.set()
        assert await pending is True


@pytest.mark.asyncio
async def test_slow_dns_does_not_block_other_tasks(monkeypatch):
    release = threading.Event()
    def resolve(url):
        release.wait(1)
        return "93.184.216.34"
    monkeypatch.setattr(net, "_resolve_safe_ip", resolve)
    started = time.monotonic()
    pending = asyncio.create_task(net._async_resolve_safe_ip("https://peer.example"))
    try:
        await asyncio.sleep(0.02)
        assert time.monotonic() - started < 0.3
        assert not pending.done()
    finally:
        release.set()
        assert await pending == "93.184.216.34"


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_deadline_or_cancellation_keeps_running_dns_within_admission_limit(monkeypatch, cancel):
    release, entered = threading.Event(), threading.Event()
    calls = []
    def resolve(url):
        calls.append(url)
        entered.set()
        release.wait(1)
        return "93.184.216.34"
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(net, "_DNS_SLOTS", slots)
    monkeypatch.setattr(net, "_resolve_safe_ip", resolve)
    pending = asyncio.create_task(net._async_resolve_safe_ip("https://peer.example", 0.05))
    try:
        while not entered.is_set(): await asyncio.sleep(0.001)
        if cancel:
            pending.cancel()
            with pytest.raises(asyncio.CancelledError): await pending
        else:
            assert await pending is None
        assert await net._async_resolve_safe_ip("https://second.example", 0.05) is None
        assert calls == ["https://peer.example"]
    finally:
        release.set()
        for _ in range(100):
            if slots.acquire(blocking=False):
                slots.release()
                break
            await asyncio.sleep(0.002)
    assert await net._async_resolve_safe_ip("https://retry.example", 0.1) == "93.184.216.34"
