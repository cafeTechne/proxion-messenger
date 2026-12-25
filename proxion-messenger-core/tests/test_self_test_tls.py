"""run_gateway.py --self-test-tls: release builds must carry hybrid PQ TLS."""
import importlib.util
import ssl
import sys
import types
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture
def launcher(monkeypatch):
    # Keep the repo's .env out of this process's environment.
    stub = types.ModuleType("dotenv")
    stub.load_dotenv = lambda *a, **k: False
    monkeypatch.setitem(sys.modules, "dotenv", stub)
    spec = importlib.util.spec_from_file_location("_run_gateway_tls_test", REPO / "run_gateway.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.mark.parametrize("available,code,marker", [(True, 0, "TLS_HYBRID_OK"),
                                                   (False, 1, "TLS_HYBRID_MISSING")])
def test_self_test_tls(launcher, monkeypatch, capsys, available, code, marker):
    from proxion_messenger_core import network
    monkeypatch.setattr(network, "hybrid_tls_available", lambda: available)
    assert launcher._self_test_tls() == code
    lines = capsys.readouterr().out.splitlines()
    assert lines[0] == ssl.OPENSSL_VERSION
    assert lines[-1] == marker
    assert ("TLS_HYBRID_OK" in lines) is available
