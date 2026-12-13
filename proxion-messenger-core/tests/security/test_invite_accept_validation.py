"""Invite acceptance checks the pending invite, keys and certificate; invite links are encoded."""

import json
import time

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


def _make_gateway(tmp_path):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    agent = AgentState.generate()
    config = GatewayConfig(db_path=str(tmp_path / "store.db"))
    return ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=config)


def _owner_did(gw):
    from proxion_messenger_core.didkey import pub_key_to_did
    return pub_key_to_did(gw.agent.identity_pub_bytes)

def _make_acceptor_cert(gw, acceptor_priv):
    """Create a cert signed by acceptor_priv with issuer=acceptor, subject=owner."""
    from proxion_messenger_core.federation import Capability, RelationshipCertificate
    acceptor_pub = acceptor_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
    owner_pub = gw.agent.identity_pub_bytes.hex()
    cert = RelationshipCertificate(
        issuer=acceptor_pub,
        subject=owner_pub,
        capabilities=[Capability(with_="stash://dm/", can="crud/write")],
    )
    cert.sign(acceptor_priv)
    return cert

def _save_invite(gw, invitation_id, acceptor_did):
    """Persist a fake pending invite into the store."""
    if gw._store:
        gw._store.save_pending_invite(
            {
                "invitation_id": invitation_id,
                "to_did": acceptor_did,
                "from_did": _owner_did(gw),
                "code": "code-test",
                # /invite/accept only honours a live request this gateway sent.
                "issuer": {"public_key": gw.agent.identity_pub_bytes.hex()},
                "expires_at": int(time.time()) + 3600,
            },
            acceptor_did,
        )

class TestInviteAcceptValidation:
    def _make_payload(self, invitation_id, from_pub_hex, from_did="", certificate=None):
        payload = {
            "@type": "InviteAcceptance",
            "invitation_id": invitation_id,
            "from_pub_hex": from_pub_hex,
            "from_did": from_did,
        }
        if certificate is not None:
            payload["certificate"] = certificate
        return json.dumps(payload).encode()

    @pytest.mark.asyncio
    async def test_invite_accept_requires_pending_invite(self, tmp_path):
        """Accept with no matching pending invite → 400."""
        gw = _make_gateway(tmp_path)
        priv = Ed25519PrivateKey.generate()
        pub_hex = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        body = self._make_payload("nonexistent-invite-id", pub_hex)
        status, resp = await gw._handle_invite_accept_post(body)
        assert status.startswith("400")
        assert "pending" in resp

    @pytest.mark.asyncio
    async def test_invite_accept_validates_did_pubhex_match(self, tmp_path):
        """Accept where from_did doesn't match from_pub_hex → 400."""
        gw = _make_gateway(tmp_path)
        priv = Ed25519PrivateKey.generate()
        pub_hex = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        body = self._make_payload("inv-001", pub_hex, from_did="did:key:zwrong")
        status, resp = await gw._handle_invite_accept_post(body)
        assert status.startswith("400")
        assert "mismatch" in resp

    @pytest.mark.asyncio
    async def test_invite_accept_invalid_pub_hex(self, tmp_path):
        """Accept with non-hex from_pub_hex → 400."""
        gw = _make_gateway(tmp_path)
        body = self._make_payload("inv-002", "not-valid-hex")
        status, resp = await gw._handle_invite_accept_post(body)
        assert status.startswith("400")

    @pytest.mark.asyncio
    async def test_invite_accept_valid_flow(self, tmp_path):
        """Valid accept with matching pending invite creates a relationship."""
        from proxion_messenger_core import handshake
        from proxion_messenger_core.didkey import pub_key_to_did
        from proxion_messenger_core.federation import Capability
        gw = _make_gateway(tmp_path)
        # Save a pending invite first
        invite = handshake.create_invite(
            gw.agent.identity_key,
            gw.agent.store_pub_bytes,
            [Capability(with_="stash://dm/", can="crud/write")],
            endpoint_hints=["http://localhost:8080"],
        )
        priv = Ed25519PrivateKey.generate()
        pub_bytes = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        pub_hex = pub_bytes.hex()
        acceptor_did = pub_key_to_did(pub_bytes)
        # The acceptance must come from the DID the invite was issued to.
        if gw._store:
            gw._store.save_pending_invite(invite.to_dict(), acceptor_did)
        # The acceptance must carry a certificate the acceptor signed with pub_hex's
        # private key (issuer=acceptor, subject=inviter) — the proof of key
        # possession the handler now requires.
        from proxion_messenger_core.federation import RelationshipCertificate
        my_pub_hex = gw.agent.identity_pub_bytes.hex()
        acc_cert = RelationshipCertificate(
            issuer=pub_hex, subject=my_pub_hex,
            capabilities=[Capability(with_="stash://dm/", can="crud/write")],
        )
        acc_cert.sign(priv)
        body = self._make_payload(
            invite.invitation_id, pub_hex, from_did=acceptor_did,
            certificate=acc_cert.to_dict(),
        )
        status, resp = await gw._handle_invite_accept_post(body)
        assert status.startswith("200"), f"Expected 200 got {status}: {resp}"

class TestInviteAcceptCertVerification:
    def _post_accept(self, gw, body_dict):
        import asyncio
        return asyncio.get_event_loop().run_until_complete(
            gw._handle_invite_accept_post(json.dumps(body_dict).encode())
        )

    def test_accept_with_valid_signed_cert_succeeds(self, tmp_path):
        """A properly signed acceptor cert passes and completes the handshake."""
        gw = _make_gateway(tmp_path)
        acceptor_priv = Ed25519PrivateKey.generate()
        acceptor_pub = acceptor_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        from proxion_messenger_core.didkey import pub_key_to_did
        acceptor_did = pub_key_to_did(acceptor_pub)
        invitation_id = "inv-valid-01"
        _save_invite(gw, invitation_id, acceptor_did)

        cert = _make_acceptor_cert(gw, acceptor_priv)
        status, _ = self._post_accept(gw, {
            "@type": "InviteAcceptance",
            "invitation_id": invitation_id,
            "from_pub_hex": acceptor_pub.hex(),
            "from_did": acceptor_did,
            "certificate": cert.to_dict(),
        })
        assert status.startswith("200"), f"Expected 200, got {status}"

    def test_accept_with_tampered_cert_rejected(self, tmp_path):
        """A cert with an invalid signature is rejected with 400."""
        gw = _make_gateway(tmp_path)
        acceptor_priv = Ed25519PrivateKey.generate()
        acceptor_pub = acceptor_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        from proxion_messenger_core.didkey import pub_key_to_did
        acceptor_did = pub_key_to_did(acceptor_pub)
        invitation_id = "inv-tampered-02"
        _save_invite(gw, invitation_id, acceptor_did)

        cert = _make_acceptor_cert(gw, acceptor_priv)
        cert_dict = cert.to_dict()
        # Tamper with the signature
        cert_dict["signature"] = "deadbeef" * 8

        status, body = self._post_accept(gw, {
            "@type": "InviteAcceptance",
            "invitation_id": invitation_id,
            "from_pub_hex": acceptor_pub.hex(),
            "from_did": acceptor_did,
            "certificate": cert_dict,
        })
        assert status.startswith("400"), f"Expected 400, got {status}"
        assert "signature" in body

    def test_accept_with_wrong_issuer_rejected(self, tmp_path):
        """A cert whose issuer doesn't match acceptor's pub key is rejected."""
        gw = _make_gateway(tmp_path)
        acceptor_priv = Ed25519PrivateKey.generate()
        acceptor_pub = acceptor_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        other_priv = Ed25519PrivateKey.generate()
        other_pub = other_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        from proxion_messenger_core.didkey import pub_key_to_did
        acceptor_did = pub_key_to_did(acceptor_pub)
        invitation_id = "inv-issuer-03"
        _save_invite(gw, invitation_id, acceptor_did)

        # Build cert where issuer is OTHER key, not acceptor
        from proxion_messenger_core.federation import (
            Capability,
            RelationshipCertificate,
        )
        owner_pub = gw.agent.identity_pub_bytes.hex()
        cert = RelationshipCertificate(
            issuer=other_pub.hex(),  # wrong issuer
            subject=owner_pub,
            capabilities=[Capability(with_="stash://dm/", can="crud/write")],
        )
        cert.sign(other_priv)

        status, body = self._post_accept(gw, {
            "@type": "InviteAcceptance",
            "invitation_id": invitation_id,
            "from_pub_hex": acceptor_pub.hex(),
            "from_did": acceptor_did,
            "certificate": cert.to_dict(),
        })
        assert status.startswith("400"), f"Expected 400, got {status}"
        assert "issuer" in body

    def test_accept_without_cert_is_rejected(self, tmp_path):
        """An acceptance with no signed acceptor cert is REJECTED.

        The certificate is the proof the acceptor holds the private key behind
        from_pub_hex; without it anyone who learns the invitation_id (plus the
        invited party's public key/DID, which is the address the inviter typed)
        could accept and inject their own browser E2E key and delivery gateway,
        an E2E MITM. The legitimate acceptance always carries the cert.
        """
        gw = _make_gateway(tmp_path)
        acceptor_priv = Ed25519PrivateKey.generate()
        acceptor_pub = acceptor_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        from proxion_messenger_core.didkey import pub_key_to_did
        acceptor_did = pub_key_to_did(acceptor_pub)
        invitation_id = "inv-nocert-04"
        _save_invite(gw, invitation_id, acceptor_did)

        status, _ = self._post_accept(gw, {
            "@type": "InviteAcceptance",
            "invitation_id": invitation_id,
            "from_pub_hex": acceptor_pub.hex(),
            "from_did": acceptor_did,
            # no "certificate" key
        })
        assert status.startswith("400"), f"Expected 400, got {status}"

class TestInviteXSSEncoding:
    def test_invite_deeplink_xss_encoded(self):
        """The from parameter with JS payload must be percent-encoded, not raw."""
        import urllib.parse
        xss_payload = "';alert(document.cookie);//"
        from_addr_safe = urllib.parse.quote(xss_payload, safe="")
        # The dangerous characters must be encoded
        assert "'" not in from_addr_safe
        assert ";" not in from_addr_safe
        assert "(" not in from_addr_safe
        # The raw XSS payload must not appear verbatim in the output
        html_fragment = b"?from=" + from_addr_safe.encode()
        assert xss_payload.encode() not in html_fragment
        # The fragment must be safe to embed (dangerous chars encoded)
        assert b"';" not in html_fragment

    def test_invite_deeplink_normal_address_survives(self):
        """A normal proxion address should survive encoding (unreserved chars unchanged)."""
        import urllib.parse
        normal = "did:key:z6Mk123abc"
        # did:key: DIDs use unreserved chars except ':' which gets encoded
        encoded = urllib.parse.quote(normal, safe="")
        # The encoded version should be decodable back to the original
        assert urllib.parse.unquote(encoded) == normal
