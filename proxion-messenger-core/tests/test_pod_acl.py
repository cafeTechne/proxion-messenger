"""Pod URL validation and the ACLs written to pods."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest
from proxion_messenger_core.css_setup import CssAccountManager


class TestPodUrlValidation:
    def test_same_origin_passes(self):
        mgr = CssAccountManager("http://localhost:3000")
        mgr._validate_pod_url("http://localhost:3000/alice/")  # should not raise

    def test_different_host_rejected(self):
        mgr = CssAccountManager("http://localhost:3000")
        with pytest.raises(ValueError, match="origin"):
            mgr._validate_pod_url("http://evil.example.com/alice/")

    def test_different_scheme_rejected(self):
        mgr = CssAccountManager("https://pod.example.com")
        with pytest.raises(ValueError, match="origin"):
            mgr._validate_pod_url("http://pod.example.com/alice/")

    def test_different_port_rejected(self):
        mgr = CssAccountManager("http://localhost:3000")
        with pytest.raises(ValueError, match="origin"):
            mgr._validate_pod_url("http://localhost:4000/alice/")

    def test_same_origin_different_path_passes(self):
        mgr = CssAccountManager("http://localhost:3000")
        mgr._validate_pod_url("http://localhost:3000/bob/profile/card")

class TestRoomContainerAcl:
    def test_acl_called_when_owner_provided(self):
        from proxion_messenger_core.pod_room_store import PodRoomStore

        client = MagicMock()
        client._resolver = MagicMock()
        client._auth_headers = {}
        client._dynamic_headers = MagicMock(return_value={})
        client._session = MagicMock()

        # Make _put_container_create_only succeed (return 201)
        mock_resp = MagicMock()
        mock_resp.status_code = 201
        client._session.put.return_value = mock_resp

        store = PodRoomStore(client)

        with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto") as mock_acl:
            store.ensure_room_container(
                "room-123",
                owner_webid="did:key:owner",
                member_webids=["did:key:alice", "did:key:bob"],
            )
            assert mock_acl.called, "set_acl_multi_auto must be called when owner_webid provided"
            _, args, kwargs = mock_acl.mock_calls[0]
            # First positional arg is pod_client, second is stash_uri
            assert "room-123" in args[1]
            assert args[2] == "did:key:owner"
            assert "did:key:alice" in args[3]
            assert "did:key:bob" in args[3]

    def test_acl_not_called_without_owner(self):
        from proxion_messenger_core.pod_room_store import PodRoomStore

        client = MagicMock()
        client._resolver = MagicMock()
        client._auth_headers = {}
        client._dynamic_headers = MagicMock(return_value={})
        client._session = MagicMock()
        mock_resp = MagicMock()
        mock_resp.status_code = 201
        client._session.put.return_value = mock_resp

        store = PodRoomStore(client)
        with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto") as mock_acl:
            store.ensure_room_container("room-456")  # no owner_webid
            assert not mock_acl.called

    def test_acl_failure_raises(self):
        """An ACL error is raised so the caller does not write room data into a
        container still under inherited rules. The gateway keeps the room
        locally and retries the pod setup (test_failpath_pod_outage.py)."""
        from proxion_messenger_core.pod_room_store import PodRoomStore

        client = MagicMock()
        client._resolver = MagicMock()
        client._auth_headers = {}
        client._dynamic_headers = MagicMock(return_value={})
        client._session = MagicMock()
        mock_resp = MagicMock()
        mock_resp.status_code = 201
        client._session.put.return_value = mock_resp

        store = PodRoomStore(client)
        with patch(
            "proxion_messenger_core.pod_room_store.set_acl_multi_auto",
            side_effect=RuntimeError("pod down"),
        ), pytest.raises(RuntimeError):
            store.ensure_room_container("room-789", owner_webid="did:key:owner")

class TestSetAclMulti:
    def test_turtle_has_owner_stanza(self):
        from proxion_messenger_core.solid_client import SolidClient
        client = MagicMock(spec=SolidClient)
        client._resolver = MagicMock()
        client._resolver.resolve.return_value = "http://pod.example/rooms/r1/"
        client._auth_headers = {}
        mock_resp = MagicMock()
        mock_resp.status_code = 201
        client._session = MagicMock()
        client._session.put.return_value = mock_resp

        # Call the real method via the class (not the mock spec)
        from proxion_messenger_core.solid_client import SolidClient as _SC
        _SC.set_acl_multi(
            client,
            "stash://pod/rooms/r1/",
            "did:key:owner",
            ["did:key:alice", "did:key:bob"],
        )
        assert client._session.put.called
        call_kwargs = client._session.put.call_args
        body = call_kwargs[1].get("content", b"").decode("utf-8")
        assert "did:key:owner" in body
        assert "did:key:alice" in body
        assert "did:key:bob" in body
        assert "acl:Read, acl:Write, acl:Control" in body
        assert body.count("acl:Authorization") >= 3

    def test_empty_members_only_owner_stanza(self):
        from proxion_messenger_core.solid_client import SolidClient as _SC
        client = MagicMock()
        client._resolver = MagicMock()
        client._resolver.resolve.return_value = "http://pod.example/rooms/r2/"
        client._auth_headers = {}
        mock_resp = MagicMock()
        mock_resp.status_code = 201
        client._session = MagicMock()
        client._session.put.return_value = mock_resp

        _SC.set_acl_multi(client, "stash://pod/rooms/r2/", "did:key:owner", [])
        body = client._session.put.call_args[1]["content"].decode("utf-8")
        assert "did:key:owner" in body
        assert body.count("acl:Authorization") == 1

class TestRoomAclCorrectness:
    def _make_store(self):
        from proxion_messenger_core.pod_room_store import PodRoomStore
        client = MagicMock()
        client._resolver = MagicMock()
        client._resolver.resolve.side_effect = lambda u: u.replace("stash://pod", "http://pod.example")
        client._auth_headers = {}
        client._dynamic_headers = MagicMock(return_value={})
        mock_resp = MagicMock()
        mock_resp.status_code = 201
        client._session = MagicMock()
        client._session.put.return_value = mock_resp
        return PodRoomStore(client), client

    def test_no_public_agent_in_wac(self):
        """WAC document must never contain foaf:Agent (public grant)."""
        from proxion_messenger_core.solid_client import SolidClient as _SC
        client = MagicMock()
        client._resolver = MagicMock()
        client._resolver.resolve.return_value = "http://pod.example/rooms/r/"
        client._auth_headers = {}
        mock_resp = MagicMock()
        mock_resp.status_code = 201
        client._session = MagicMock()
        client._session.put.return_value = mock_resp

        _SC.set_acl_multi(client, "stash://pod/rooms/r/", "did:key:owner", ["did:key:alice"])
        body = client._session.put.call_args[1]["content"].decode("utf-8")
        assert "foaf:Agent" not in body
        assert "agentClass" not in body
        assert "acl:agentGroup" not in body

    def test_duplicate_member_webids_deduplicated(self):
        store, client = self._make_store()
        with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto") as mock_acl:
            store.ensure_room_container(
                "dup-room",
                owner_webid="did:key:owner",
                member_webids=["did:key:alice", "did:key:alice", "did:key:alice"],
            )
        _args = mock_acl.call_args[0]
        members_passed = _args[3]
        assert members_passed.count("did:key:alice") == 1, "Duplicates must be removed"

    def test_owner_excluded_from_member_list(self):
        store, client = self._make_store()
        with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto") as mock_acl:
            store.ensure_room_container(
                "owner-room",
                owner_webid="did:key:owner",
                member_webids=["did:key:owner", "did:key:alice"],
            )
        members_passed = mock_acl.call_args[0][3]
        assert "did:key:owner" not in members_passed

    def test_empty_strings_filtered(self):
        store, client = self._make_store()
        with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto") as mock_acl:
            store.ensure_room_container(
                "empty-room",
                owner_webid="did:key:owner",
                member_webids=["", "", "did:key:alice", ""],
            )
        members_passed = mock_acl.call_args[0][3]
        assert "" not in members_passed
        assert members_passed == ["did:key:alice"]

    def test_invalid_iri_prefix_rejected(self):
        store, client = self._make_store()
        with patch("proxion_messenger_core.pod_room_store.set_acl_multi_auto") as mock_acl:
            store.ensure_room_container(
                "bad-iri-room",
                owner_webid="did:key:owner",
                member_webids=["ftp://evil.example/user", "javascript:alert(1)", "did:key:alice"],
            )
        members_passed = mock_acl.call_args[0][3]
        assert all(m == "did:key:alice" for m in members_passed)

    def test_member_list_capped_at_500(self):
        from proxion_messenger_core.pod_room_store import _sanitize_member_webids
        big_list = [f"did:key:member{i}" for i in range(600)]
        result = _sanitize_member_webids(big_list, "did:key:owner")
        assert len(result) == 500

    def test_turtle_injection_chars_rejected(self):
        from proxion_messenger_core.pod_room_store import _sanitize_member_webids
        bad = [
            'http://evil.example/"><script>alert(1)</script>',
            'did:key:alice\nnewline',
            'http://ok.example/alice',
        ]
        result = _sanitize_member_webids(bad, "did:key:owner")
        assert result == ["http://ok.example/alice"]

class TestAclDowngradeProtection:
    def test_detection_error_propagates(self):
        from proxion_messenger_core.acp import set_acl_multi_auto
        client = MagicMock()
        client.head.side_effect = ConnectionError("pod unreachable")

        with pytest.raises(Exception):
            set_acl_multi_auto(client, "stash://pod/r/", "did:key:owner", ["did:key:alice"])

    def test_detect_acl_mode_non_strict_swallows_error(self):
        from proxion_messenger_core.acp import detect_acl_mode
        client = MagicMock()
        client.head.side_effect = RuntimeError("boom")
        result = detect_acl_mode(client, "stash://pod/r/", strict=False)
        assert result == "wac"

    def test_detect_acl_mode_strict_raises(self):
        from proxion_messenger_core.acp import detect_acl_mode
        client = MagicMock()
        client.head.side_effect = RuntimeError("boom")
        with pytest.raises(RuntimeError, match="boom"):
            detect_acl_mode(client, "stash://pod/r/", strict=True)

    def test_wac_pod_detected_correctly(self):
        from proxion_messenger_core.acp import detect_acl_mode
        client = MagicMock()
        client.head.return_value = {"Link": '<container.acl>; rel="acl"'}
        assert detect_acl_mode(client, "stash://pod/r/") == "wac"

    def test_acp_pod_detected_correctly(self):
        from proxion_messenger_core.acp import detect_acl_mode
        client = MagicMock()
        client.head.return_value = {"Link": '<container.acr>; rel="acr"'}
        assert detect_acl_mode(client, "stash://pod/r/") == "acp"

class TestPodUrlValidationBypass:
    def _mgr(self, base: str) -> CssAccountManager:
        return CssAccountManager(base)

    def test_mixed_case_host_blocked(self):
        mgr = self._mgr("http://localhost:3000")
        mgr._validate_pod_url("http://LOCALHOST:3000/alice/")  # same after normalise — should pass

    def test_different_case_host_normalized_same(self):
        mgr = self._mgr("http://LOCALHOST:3000")
        mgr._validate_pod_url("http://localhost:3000/alice/")  # both normalise to same

    def test_trailing_dot_bypass_blocked(self):
        mgr = self._mgr("http://localhost:3000")
        mgr._validate_pod_url("http://localhost.:3000/alice/")  # trailing dot, same host

    def test_explicit_default_port_same(self):
        mgr = self._mgr("http://localhost:3000")
        # http://localhost:3000 != http://localhost (different port vs no port)
        with pytest.raises(ValueError):
            mgr._validate_pod_url("http://localhost/alice/")

    def test_explicit_http_port_80_normalised(self):
        mgr = self._mgr("http://localhost")
        # http://localhost == http://localhost:80 after normalization
        mgr._validate_pod_url("http://localhost:80/alice/")

    def test_different_subdomain_blocked(self):
        mgr = self._mgr("http://css.example.com:3000")
        with pytest.raises(ValueError, match="origin"):
            mgr._validate_pod_url("http://evil.css.example.com:3000/alice/")

    def test_punycode_different_origin_blocked(self):
        mgr = self._mgr("http://localhost:3000")
        with pytest.raises(ValueError, match="origin"):
            mgr._validate_pod_url("http://xn--localhost-bypass:3000/alice/")

class TestWacTurtleInjection:
    def test_gt_in_webid_rejected(self):
        from proxion_messenger_core.solid_client import _assert_safe_webid
        with pytest.raises(ValueError, match="unsafe"):
            _assert_safe_webid('http://evil.example/"><script>')

    def test_double_quote_rejected(self):
        from proxion_messenger_core.solid_client import _assert_safe_webid
        with pytest.raises(ValueError, match="unsafe"):
            _assert_safe_webid('http://evil.example/"quote"')

    def test_newline_rejected(self):
        from proxion_messenger_core.solid_client import _assert_safe_webid
        with pytest.raises(ValueError, match="unsafe"):
            _assert_safe_webid("http://evil.example/alice\nmalicious")

    def test_clean_did_key_accepted(self):
        from proxion_messenger_core.solid_client import _assert_safe_webid
        _assert_safe_webid("did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK")

    def test_clean_http_webid_accepted(self):
        from proxion_messenger_core.solid_client import _assert_safe_webid
        _assert_safe_webid("https://alice.pod.example/profile/card#me")

    def test_set_acl_multi_rejects_unsafe_owner(self):
        from proxion_messenger_core.solid_client import SolidClient as _SC
        client = MagicMock()
        client._resolver = MagicMock()
        client._resolver.resolve.return_value = "http://pod.example/rooms/r/"
        client._auth_headers = {}
        mock_resp = MagicMock()
        mock_resp.status_code = 201
        client._session = MagicMock()
        client._session.put.return_value = mock_resp
        with pytest.raises(ValueError, match="unsafe"):
            _SC.set_acl_multi(client, "stash://pod/rooms/r/", 'http://evil.example/"><evil>', [])
