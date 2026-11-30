"""Positive connection and certificate checks against a disposable TLS fixture."""
import asyncio
import ssl
import httpx

import pytest

from proxion_messenger_core import network as net
from proxion_messenger_core.tls import ensure_self_signed_cert


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["safe_get", "safe_post", "async_safe_get", "async_safe_head", "async_safe_post_content", "async_safe_post_status", "async_safe_post", "async_safe_request"])
async def test_all_outbound_helpers_carry_the_original_tls_name(operation, monkeypatch):
    seen = []
    def respond(request):
        seen.append(request)
        return httpx.Response(200, content=b"ok")
    sync, asynchronous = httpx.Client, httpx.AsyncClient
    def client(**kwargs):
        assert kwargs["trust_env"] is False
        return sync(**kwargs, transport=httpx.MockTransport(respond))
    def async_client(**kwargs):
        assert kwargs["trust_env"] is False
        return asynchronous(**kwargs, transport=httpx.MockTransport(respond))
    monkeypatch.setattr(net.httpx, "Client", client)
    monkeypatch.setattr(net.httpx, "AsyncClient", async_client)
    monkeypatch.setattr(net, "_resolve_safe_ip", lambda url: "93.184.216.34")
    url = "https://peer.example:8443/check?x=1"
    fn = getattr(net, operation)
    args = ("GET", url) if operation == "async_safe_request" else (url, {}) if "post" in operation else (url,)
    if operation.startswith("async_"):
        await fn(*args)
    else:
        fn(*args)
    assert len(seen) == 1
    assert seen[0].url.host == "93.184.216.34"
    assert seen[0].headers["host"] == "peer.example:8443"
    assert seen[0].extensions["sni_hostname"] == "peer.example"


@pytest.mark.asyncio
async def test_pinned_https_keeps_host_sni_and_certificate_validation(tmp_path, monkeypatch):
    cert, key = ensure_self_signed_cert(tmp_path)
    server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_tls.load_cert_chain(cert, key)
    names, requests = [], []
    server_tls.set_servername_callback(lambda sock, name, context: names.append(name))

    async def serve(reader, writer):
        try:
            requests.append(await reader.readuntil(b"\r\n\r\n"))
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(serve, "127.0.0.1", 0, ssl=server_tls)
    port = server.sockets[0].getsockname()[1]
    client_tls = ssl.create_default_context(cafile=str(cert))
    monkeypatch.setattr(net, "_make_tls_context", lambda: client_tls)
    monkeypatch.setattr(net, "_resolve_safe_ip", lambda url: "127.0.0.1")
    try:
        assert await net.async_safe_get(f"https://localhost:{port}/ok", headers={"host": "wrong.example"}) == b"ok"
        assert names == ["localhost"]
        assert f"Host: localhost:{port}\r\n".encode() in requests[0]
        with pytest.raises(net.NetworkError, match="certificate verify failed"):
            await net.async_safe_get(f"https://certificate-mismatch.example:{port}/ok")
        assert len(requests) == 1
    finally:
        server.close()
        await server.wait_closed()
