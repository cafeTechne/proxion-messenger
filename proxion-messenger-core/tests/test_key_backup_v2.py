"""Key backup v2 (docs/KEY_BACKUP.md): the Python side of the format.

The fixtures in tests/fixtures/key-backup-v2/ are made by web/key-backup.js
(web/scripts/gen-key-backup-fixtures.mjs), except python-code.json, which this
module writes when run as a script. web/key-backup.test.js opens all of them
too, so both sides agree on every byte. Argon2id runs at the real parameters.

    python tests/test_key_backup_v2.py     # rewrite python-code.json
"""
from __future__ import annotations

import json
import sys
import unicodedata
from pathlib import Path

import httpx
import pytest

from proxion_messenger_core import key_backup_v2 as kb
from proxion_messenger_core.persist import AgentState

FIXTURES = Path(__file__).parent / "fixtures" / "key-backup-v2"
VALID = ("code.json", "passphrase.json", "peers-64k.json", "python-code.json", "retired.json")
MESSAGE = "The key backup could not be opened"


def _load(name):
    return json.loads((FIXTURES / name).read_text("utf-8"))


def _rand_b64(n):
    import os
    return kb.b64u(os.urandom(n))


def _account(**extra):
    s = {"type": "browser-account", "webId": "https://alice.pod.example/profile/card#me",
         "podRoot": "https://alice.pod.example/", "epoch": 3,
         "keys": {k: _rand_b64(32) for k in kb.ACCOUNT_KEYS},
         "pubs": {k: _rand_b64(n) for k, n in kb.ACCOUNT_PUBS.items()}}
    s.update(extra)
    return s


@pytest.fixture
def argon2_calls(monkeypatch):
    calls = []
    real = kb._argon2

    def spy(*args):
        calls.append(args[2:])
        return real(*args)
    monkeypatch.setattr(kb, "_argon2", spy)
    return calls


def _opens_not(envelope, secret):
    with pytest.raises(kb.KeyBackupError) as info:
        kb.decrypt_backup(envelope, secret)
    assert str(info.value) == MESSAGE and info.value.code == "key-backup-unopenable"


# ── shared fixtures ──────────────────────────────────────────────────────────

@pytest.mark.parametrize("name", VALID)
def test_fixture_opens_with_every_form_of_its_secret(name):
    fx = _load(name)
    header, ct = kb.parse_envelope(fx["envelope"])
    assert len(ct) == fx["bucket"] + kb.TAG_BYTES
    for secret in [fx["secret"], *fx["alt_secrets"]]:
        assert kb.decrypt_backup(fx["envelope"], secret) == fx["plaintext"]
    if header.secret == "code":
        assert kb.normalise_code(fx["secret"]) is not None


def test_fixture_parameters():
    assert kb.parse_envelope(_load("code.json")["envelope"])[0].t == 3
    h = kb.parse_envelope(_load("passphrase.json")["envelope"])[0]
    assert (h.m, h.t, h.p, h.secret) == (65536, 4, 1, "passphrase")


def test_invalid_fixtures_fail_alike_and_only_a_secret_check_runs_the_kdf(argon2_calls):
    cases = _load("invalid.json")
    assert len(cases) >= 4
    for case in cases:
        argon2_calls.clear()
        _opens_not(case["envelope"], case["secret"])
        assert bool(argon2_calls) == case["kdf_runs"], case["name"]


def test_malformed_retired_xwing_sections_are_refused():
    cases = _load("retired-invalid.json")
    assert len(cases) == 6
    for case in cases:
        _opens_not(case["envelope"], case["secret"])


def test_retired_xwing_section_rules():
    ok = [_account(), {"type": kb.SECTION_RETIRED_XWING, "seeds": [_rand_b64(32) for _ in range(8)]}]
    assert kb._valid_sections(ok)
    assert not kb._valid_sections([_account(), {"type": kb.SECTION_RETIRED_XWING, "seeds": [_rand_b64(32)] * 9}])
    assert not kb._valid_sections([_account(), {"type": kb.SECTION_RETIRED_XWING, "seeds": [_rand_b64(33)]}])
    # Alone it is no account section.
    assert not kb._valid_sections([{"type": kb.SECTION_RETIRED_XWING, "seeds": [_rand_b64(32)]}])


def test_account_binding_on_a_fixture():
    fx = _load("code.json")
    web_id = fx["plaintext"]["sections"][0]["webId"]
    assert kb.account_section(kb.decrypt_backup(fx["envelope"], fx["secret"], expect_web_id=web_id))["webId"] == web_id
    with pytest.raises(kb.KeyBackupAccountMismatchError):
        kb.decrypt_backup(fx["envelope"], fx["secret"], expect_web_id="https://mallory.example/profile/card#me")


# ── format rules, mirrored from key-backup.test.js ───────────────────────────

def test_recovery_codes():
    assert len(kb.CODE_ALPHABET) == 30 and kb.CODE_LENGTH == 28 and kb.CODE_BITS > 137
    seen = set()
    for _ in range(500):
        formatted, normalised = kb.generate_recovery_code()
        assert len(formatted.split("-")) == 7 and normalised == formatted.replace("-", "")
        assert kb.normalise_code(formatted) == normalised
        seen.add(normalised)
    assert len(seen) == 500
    formatted, n = kb.generate_recovery_code()
    full_width = "".join(chr(ord(c) + 0xfee0) for c in formatted)
    for typed in (formatted.lower(), " " + formatted.replace("-", "  ") + "\n", formatted.replace("-", "\u2013"),
                  full_width, formatted.replace("-", "\u00b7"), "\ufeff" + n):
        assert kb.normalise_code(typed) == n, typed
    for bad in ("O", "0", "I", "1", "L", "U"):
        assert kb.normalise_code(bad + n[1:]) is None
    # Not separators in key-backup.js either (JavaScript's \s does not match them).
    assert kb.normalise_code(n[:4] + "\x1c" + n[4:]) is None
    assert kb.normalise_code(n[:4] + "\x85" + n[4:]) is None
    assert kb.normalise_code(n[1:]) is None and kb.normalise_code(n + "2") is None
    assert kb.normalise_code(None) is None and kb.normalise_code("x" * 10000) is None
    assert kb.format_code(n) == formatted


def test_round_trips_and_parameters():
    sections = [_account()]
    code, n = kb.generate_recovery_code()
    env = kb.encrypt_backup(sections, code, "code")
    assert json.loads(env).keys() == {"@type", "v", "hdr", "ct"}
    assert "alice" not in env
    assert kb.decrypt_backup(env, code.lower())["sections"] == sections
    composed = "caf\u00e9 \uff52\uff49\uff56\uff45\uff52 \u2460"
    env = kb.encrypt_backup(sections, composed, "passphrase")
    assert kb.parse_envelope(env)[0].t == 4
    assert kb.decrypt_backup(env, unicodedata.normalize("NFD", "caf\u00e9 river 1"))["sections"] == sections
    _opens_not(env, "cafe river 1")
    with pytest.raises(ValueError):
        kb.encrypt_backup(sections, "pw", "passphrase", params={"m": 65536, "t": 3, "p": 1})
    with pytest.raises(ValueError):
        kb.encrypt_backup(sections, "", "passphrase")
    with pytest.raises(ValueError):
        kb.encrypt_backup(sections, "not a code", "code")
    for bad in ([], [{"type": "other"}], [_account(), _account()], [_account(extra=1)],
                [_account(webId="not a url")], [_account(epoch=-1)],
                [_account(peers={"a": {"x25519": _rand_b64(32)}})]):
        with pytest.raises(ValueError):
            kb.encrypt_backup(bad, n, "code")


def test_derived_key_re_encrypts_with_a_fresh_iv(argon2_calls):
    code, _ = kb.generate_recovery_code()
    d = kb.derive_backup_key(code, "code")
    argon2_calls.clear()
    a = kb.encrypt_backup([_account()], derived=d)
    b = kb.encrypt_backup([_account(epoch=4)], derived=d)
    assert not argon2_calls
    ha, hb = kb.parse_envelope(a)[0], kb.parse_envelope(b)[0]
    assert ha.iv != hb.iv and ha.salt == hb.salt
    assert kb.account_section(kb.decrypt_backup(b, code))["epoch"] == 4


def test_buckets():
    peers = {f"https://peer{i}.example/profile/card#me": {"x25519": _rand_b64(32), "xwing": _rand_b64(1665),
                                                          "verified": i % 2 == 0} for i in range(20)}
    assert kb.bucket_for([_account()]) == 16384
    assert kb.bucket_for([_account(peers=peers)]) == 65536
    big = {f"https://peer{i}.example/": {"x25519": _rand_b64(32), "xwing": _rand_b64(1665), "verified": True}
           for i in range(2000)}
    with pytest.raises(ValueError):
        kb.encrypt_backup([_account(peers=big)], kb.generate_recovery_code()[1], "code")


def test_header_and_envelope_strictness(argon2_calls):
    fx = _load("code.json")
    env = json.loads(fx["envelope"])
    text = kb.unb64u_strict(env["hdr"]).decode()
    h = json.loads(text)

    def with_hdr(t):
        return json.dumps({**env, "hdr": kb.b64u(t.encode())})
    bad = [
        json.dumps({**h, "kdf": {**h["kdf"], "m": "65536"}}, separators=(",", ":")),
        json.dumps({**h, "kdf": {**h["kdf"], "m": 65536.5}}, separators=(",", ":")),
        text.replace('"m":65536', '"m":65536.0'),
        text.replace('"m":65536', '"m":4194304'),
        text.replace('"t":3', '"t":1000'),
        text.replace('"p":1', '"p":2'),
        text.replace('"p":1', '"p":true'),
        json.dumps(h, indent=1),
        text.replace('{"v":2', '{"v":2,"v":2'),
        text + " " * 600,
        text.replace('"secret":"code"', '"secret":"pin"'),
    ]
    for t in bad:
        _opens_not(with_hdr(t), fx["secret"])
    _opens_not(json.dumps({**env, "ct": _rand_b64(16384 + 17)}), fx["secret"])
    _opens_not(json.dumps({**env, "v": "2"}), fx["secret"])
    _opens_not(json.dumps([env]), fx["secret"])
    _opens_not(fx["envelope"].replace('"v":2', '"v":NaN'), fx["secret"])
    _opens_not(b"\xff" + fx["envelope"].encode(), fx["secret"])
    _opens_not(env, fx["secret"])            # an object, not the file text
    assert not argon2_calls
    # JSON.parse reads 2.0 as 2, so the envelope's v may be written that way.
    assert kb.decrypt_backup(fx["envelope"].replace('"v":2', '"v":2.0'), fx["secret"]) == fx["plaintext"]


def test_base64url_is_canonical():
    assert kb.unb64u_strict("AAAA") == b"\0\0\0"
    for bad in ("AAA=", "AA+A", "A", "AB", "AAA$"):
        assert kb.unb64u_strict(bad) is None
    assert kb.unb64u_strict("AAE") == b"\0\1"
    assert kb.unb64u_strict("AAF") is None          # nonzero unused bits


# ── the desktop agent ────────────────────────────────────────────────────────

def test_desktop_agent_round_trip():
    agent = AgentState.generate()
    env = kb.export_agent(agent, "a long passphrase")
    assert kb.parse_envelope(env)[0].secret == "passphrase"
    opened = kb.decrypt_backup(env, "a long passphrase")
    section = opened["sections"][0]
    assert section["type"] == "desktop-agent" and set(section["keys"]) == {"ed25519_seed", "x25519_store"}
    assert set(section["pubs"]) == {"ed25519", "x25519_store", "mldsa87", "pq_seal"}
    restored = kb.import_agent(env, "a long passphrase")
    assert restored.identity_pub_bytes == agent.identity_pub_bytes
    assert restored.store_pub_bytes == agent.store_pub_bytes
    code, _ = kb.generate_recovery_code()
    assert kb.import_agent(kb.export_agent(agent, code, "code"), code.lower()).identity_pub_bytes == agent.identity_pub_bytes
    _opens_not(env, "wrong")


def test_desktop_import_refuses_browser_backups_and_mismatched_pubs():
    fx = _load("code.json")
    with pytest.raises(kb.KeyBackupError):
        kb.import_agent(fx["envelope"], fx["secret"])
    agent = AgentState.generate()
    section = kb.desktop_section(agent)
    section["pubs"]["ed25519"] = kb.b64u(AgentState.generate().identity_pub_bytes)
    env = kb.encrypt_backup([section], "pw-pw-pw", "passphrase")
    with pytest.raises(kb.KeyBackupError):
        kb.import_agent(env, "pw-pw-pw")
    with pytest.raises(ValueError):
        kb.encrypt_backup([section, _account()], "pw-pw-pw", "passphrase")


def _gateway(tmp_path, name):
    from gwharness import free_port, start_gateway
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.readstate import ReadState
    ws_port, http_port = free_port(), free_port()
    (tmp_path / name).mkdir()
    cfg = GatewayConfig(host="127.0.0.1", port=ws_port, http_port=http_port,
                        public_url=f"ws://127.0.0.1:{ws_port}", db_path=str(tmp_path / name / "proxion.db"))
    agent = AgentState.generate()
    gw = ProxionGateway(agent, {}, {}, cfg, ReadState())
    start_gateway(gw, ws_port, http_port)
    return gw, agent, f"http://127.0.0.1:{http_port}"


def test_gateway_backup_v2_export_and_restore(tmp_path, monkeypatch):
    for k in ("PROXION_CSS_URL", "PROXION_CSS_EMAIL", "PROXION_CSS_PASSWORD",
              "PROXION_ADMIN_API_TOKEN", "PROXION_API_TOKEN"):
        monkeypatch.setenv(k, "")
    gw_a, agent_a, http_a = _gateway(tmp_path, "a")
    o = {"Origin": http_a}
    assert httpx.get(f"{http_a}/backup?format=v2", headers=o).status_code == 400
    r = httpx.get(f"{http_a}/backup?format=v2&secret=code", headers={**o, "x-proxion-passphrase": "not a code"})
    assert r.status_code == 400 and r.json()["error"] == "invalid_recovery_code"
    # v1 stays the default.
    v1 = httpx.get(f"{http_a}/backup", headers={**o, "x-proxion-passphrase": "pp-1234567890"})
    assert v1.status_code == 200 and v1.json()["@type"] == "ProxionBackup"

    code, _ = kb.generate_recovery_code()
    r = httpx.get(f"{http_a}/backup?format=v2&secret=code", headers={**o, "x-proxion-passphrase": code})
    assert r.status_code == 200, r.text
    assert "no-store" in r.headers.get("cache-control", "")
    assert kb.parse_envelope(r.text)[0].secret == "code"

    gw_b, agent_b, http_b = _gateway(tmp_path, "b")
    ob = {"Origin": http_b, "Content-Type": "application/json"}
    # (The backup endpoints allow 5 calls a minute per address and gateway.)
    assert httpx.get(f"{http_b}/backup?format=v3", headers={"Origin": http_b, "x-proxion-passphrase": "pw"}).status_code == 400
    bad = httpx.post(f"{http_b}/restore", content=r.content, headers={**ob, "x-proxion-passphrase": "wrong"})
    assert bad.status_code == 400 and bad.json() == {"error": "backup_unopenable"}
    ok = httpx.post(f"{http_b}/restore", content=r.content, headers={**ob, "x-proxion-passphrase": code.lower()})
    assert ok.status_code == 200, ok.text
    assert gw_b.agent.identity_pub_bytes == agent_a.identity_pub_bytes
    assert gw_b.agent.store_pub_bytes == agent_a.store_pub_bytes
    assert gw_b._own_gateway_did() == gw_a._own_gateway_did()
    # v1 kits still restore.
    v1_ok = httpx.post(f"{http_b}/restore", content=v1.content, headers={**ob, "x-proxion-passphrase": "pp-1234567890"})
    assert v1_ok.status_code == 200, v1_ok.text


def _write_python_fixture():
    """python-code.json: a browser-account backup made here, opened by vitest."""
    code, _ = kb.generate_recovery_code()
    plain = {"v": 2, "sections": [_account(epoch=7), {"type": "later-addition", "n": [1, 2, 3]}]}
    out = {"secret": code, "alt_secrets": [code.replace("-", " ").lower()], "plaintext": plain, "bucket": 16384,
           "envelope": kb.encrypt_backup(plain["sections"], code, "code")}
    (FIXTURES / "python-code.json").write_text(json.dumps(out, indent=1) + "\n", "utf-8")


if __name__ == "__main__":
    sys.exit(_write_python_fixture())
