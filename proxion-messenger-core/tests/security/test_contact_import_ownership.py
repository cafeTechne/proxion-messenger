"""Restored and imported relationship certificates must belong to the owner and be validly signed."""

import json
from unittest.mock import AsyncMock, MagicMock

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


def _make_gateway(tmp_path):
    from proxion_messenger_core.gateway import GatewayConfig, ProxionGateway
    from proxion_messenger_core.persist import AgentState
    agent = AgentState.generate()
    config = GatewayConfig(db_path=str(tmp_path / "store.db"))
    return ProxionGateway(agent=agent, dm_clients={}, room_memberships={}, config=config)

def _fake_ws(gw, webid: str):
    ws = MagicMock()
    ws.send = AsyncMock()
    gw._client_webids[ws] = webid
    return ws

def _owner_ws(gw):
    from proxion_messenger_core.didkey import pub_key_to_did
    owner_did = pub_key_to_did(gw.agent.identity_pub_bytes)
    return _fake_ws(gw, owner_did)


class TestRestoreContactsOwnershipValidation:
    def _signed_cert_dict(self, issuer_priv, subject_hex: str, cert_id: str = "cert-001",
                          subject_priv=None) -> dict:
        """Build a cert dict signed by *issuer_priv* (a real Ed25519 key).

        When *subject_priv* is given, also attach the subject's durable consent
        counter-signature so the cert is mutually signed (R113).
        """
        from proxion_messenger_core.federation import (
            Capability,
            RelationshipCertificate,
        )
        issuer_hex = issuer_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        cert = RelationshipCertificate(
            issuer=issuer_hex,
            subject=subject_hex,
            capabilities=[Capability(with_="stash://dm/", can="crud/write")],
            certificate_id=cert_id,
        )
        if subject_priv is not None:
            cert.attach_subject_consent(subject_priv)
        cert.sign(issuer_priv)
        return cert.to_dict()

    @pytest.mark.asyncio
    async def test_cert_with_owner_as_issuer_is_accepted(self, tmp_path):
        gw = _make_gateway(tmp_path)
        peer_priv = Ed25519PrivateKey.generate()
        peer_hex = peer_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        ws = _owner_ws(gw)
        cert = self._signed_cert_dict(gw.agent.identity_key, peer_hex)
        await gw._handle_restore_contacts(ws, {"certs": [cert]})
        if gw._store:
            saved = gw._store.list_relationships()
            assert any(r.get("certificate_id") == "cert-001" for r in saved)

    @pytest.mark.asyncio
    async def test_removed_contact_is_not_restored(self, tmp_path):
        """An old pod copy of a removed contact's cert must not re-arm it."""
        from proxion_messenger_core.didkey import pub_key_to_did
        gw = _make_gateway(tmp_path)
        gw._pod_client = lambda: object()
        peer_priv = Ed25519PrivateKey.generate()
        peer_raw = peer_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ws = _owner_ws(gw)
        cert = self._signed_cert_dict(gw.agent.identity_key, peer_raw.hex(), cert_id="cert-gone")
        await gw._handle_restore_contacts(ws, {"certs": [cert]})
        assert "cert-gone" in gw.dm_clients
        gw.dm_clients.pop("cert-gone")
        gw._revoke_contact_state("cert-gone", pub_key_to_did(peer_raw))
        await gw._handle_restore_contacts(ws, {"certs": [cert]})
        assert "cert-gone" not in gw.dm_clients
        assert gw._store.relationship_is_revoked("cert-gone")

    @pytest.mark.asyncio
    async def test_cert_with_owner_as_subject_mutually_signed_is_accepted(self, tmp_path):
        """Owner-as-subject is accepted only when the cert carries the owner's own
        durable subject consent signature (R113)."""
        gw = _make_gateway(tmp_path)
        owner_hex = gw.agent.identity_pub_bytes.hex()
        peer_priv = Ed25519PrivateKey.generate()
        ws = _owner_ws(gw)
        cert = self._signed_cert_dict(
            peer_priv, owner_hex, cert_id="cert-002", subject_priv=gw.agent.identity_key
        )
        await gw._handle_restore_contacts(ws, {"certs": [cert]})
        if gw._store:
            saved = gw._store.list_relationships()
            assert any(r.get("certificate_id") == "cert-002" for r in saved)

    @pytest.mark.asyncio
    async def test_cert_with_owner_as_subject_without_consent_is_rejected(self, tmp_path):
        """An attacker-issued cert naming the owner as subject with NO owner
        consent signature must be refused (the R113 residual)."""
        gw = _make_gateway(tmp_path)
        owner_hex = gw.agent.identity_pub_bytes.hex()
        peer_priv = Ed25519PrivateKey.generate()
        ws = _owner_ws(gw)
        cert = self._signed_cert_dict(peer_priv, owner_hex, cert_id="cert-no-consent")
        await gw._handle_restore_contacts(ws, {"certs": [cert]})
        if gw._store:
            saved = gw._store.list_relationships()
            assert not any(r.get("certificate_id") == "cert-no-consent" for r in saved)

    @pytest.mark.asyncio
    async def test_cert_with_owner_as_subject_forged_consent_is_rejected(self, tmp_path):
        """A subject consent signature made by a key other than the owner's must
        not authorize an owner-as-subject cert."""
        gw = _make_gateway(tmp_path)
        owner_hex = gw.agent.identity_pub_bytes.hex()
        peer_priv = Ed25519PrivateKey.generate()
        ws = _owner_ws(gw)
        # The attacker signs the "subject consent" with its OWN key, not the owner's.
        cert = self._signed_cert_dict(
            peer_priv, owner_hex, cert_id="cert-forged-consent", subject_priv=peer_priv
        )
        await gw._handle_restore_contacts(ws, {"certs": [cert]})
        if gw._store:
            saved = gw._store.list_relationships()
            assert not any(r.get("certificate_id") == "cert-forged-consent" for r in saved)

    @pytest.mark.asyncio
    async def test_third_party_cert_is_rejected(self, tmp_path):
        gw = _make_gateway(tmp_path)
        alice_priv = Ed25519PrivateKey.generate()
        bob_priv = Ed25519PrivateKey.generate()
        bob_hex = bob_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        ws = _owner_ws(gw)
        # Validly signed by Alice, but neither party is the gateway owner.
        cert = self._signed_cert_dict(alice_priv, bob_hex, cert_id="cert-foreign")
        await gw._handle_restore_contacts(ws, {"certs": [cert]})
        if gw._store:
            saved = gw._store.list_relationships()
            assert not any(r.get("certificate_id") == "cert-foreign" for r in saved)

    @pytest.mark.asyncio
    async def test_unsigned_owner_cert_is_rejected(self, tmp_path):
        """A cert naming the owner but with no/forged signature must not enter —
        the stored row is the authorization."""
        gw = _make_gateway(tmp_path)
        owner_hex = gw.agent.identity_pub_bytes.hex()
        peer_priv = Ed25519PrivateKey.generate()
        peer_hex = peer_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        ws = _owner_ws(gw)
        unsigned = {
            "certificate_id": "cert-unsigned",
            "issuer": owner_hex,
            "subject": peer_hex,
            "capabilities": [],
            "version": 1,
            "signature": None,
        }
        await gw._handle_restore_contacts(ws, {"certs": [unsigned]})
        if gw._store:
            saved = gw._store.list_relationships()
            assert not any(r.get("certificate_id") == "cert-unsigned" for r in saved)

    @pytest.mark.asyncio
    async def test_non_owner_session_is_rejected(self, tmp_path):
        """Only the gateway owner may restore contacts; a registered stranger
        (self-claimed DID) must be refused before any relationship is saved."""
        gw = _make_gateway(tmp_path)
        owner_hex = gw.agent.identity_pub_bytes.hex()
        peer_priv = Ed25519PrivateKey.generate()
        peer_hex = peer_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        # A different, non-owner registered session.
        stranger_priv = Ed25519PrivateKey.generate()
        from proxion_messenger_core.didkey import pub_key_to_did
        stranger_did = pub_key_to_did(
            stranger_priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        )
        ws = _fake_ws(gw, stranger_did)
        cert = self._signed_cert_dict(gw.agent.identity_key, peer_hex, cert_id="cert-stranger")
        await gw._handle_restore_contacts(ws, {"certs": [cert]})
        ws.send.assert_awaited()
        sent = json.loads(ws.send.await_args_list[0].args[0])
        assert sent.get("code") == "E_FORBIDDEN"
        if gw._store:
            saved = gw._store.list_relationships()
            assert not any(r.get("certificate_id") == "cert-stranger" for r in saved)

    @pytest.mark.asyncio
    async def test_malformed_cert_skipped_without_crash(self, tmp_path):
        gw = _make_gateway(tmp_path)
        ws = _owner_ws(gw)
        # Missing issuer/subject/certificate_id
        await gw._handle_restore_contacts(ws, {"certs": [{"broken": True}, {}, "not-a-dict"]})

class TestImportDataOwnership:
    def _make_rel_dict(self, issuer_priv, subject_hex, cert_id="cert-import-001",
                       subject_priv=None):
        """Build an export row carrying a genuine issuer-signed certificate.

        When *subject_priv* is given the cert is also subject-counter-signed
        (mutually signed) so an owner-as-subject import is authorized (R113).
        """
        from proxion_messenger_core.federation import (
            Capability,
            RelationshipCertificate,
        )
        issuer_hex = issuer_priv.public_key().public_bytes(
            Encoding.Raw, PublicFormat.Raw
        ).hex()
        cert = RelationshipCertificate(
            issuer=issuer_hex,
            subject=subject_hex,
            capabilities=[Capability(with_="stash://dm/", can="crud/write")],
            certificate_id=cert_id,
        )
        if subject_priv is not None:
            cert.attach_subject_consent(subject_priv)
        cert.sign(issuer_priv)
        return {
            "certificate_id": cert_id,
            "peer_pub_hex": subject_hex,
            "peer_did": "did:key:zpeer",
            "cert_json": json.dumps(cert.to_dict()),
            "created_at": cert.created_at,
            "expires_at": cert.expires_at,
        }

    def test_import_data_rejects_third_party_rels(self, tmp_path):
        """Import skips relationships where neither party is the owner."""
        from proxion_messenger_core.local_store import LocalStore
        store = LocalStore(str(tmp_path / "store.db"))
        alice = Ed25519PrivateKey.generate()
        bob = Ed25519PrivateKey.generate()
        bob_hex = bob.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        owner = Ed25519PrivateKey.generate()
        owner_hex = owner.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        # Signature-valid cert between alice (issuer) and bob (subject); the
        # importing owner is neither party, so it must be skipped.
        third_party_rel = self._make_rel_dict(alice, bob_hex, "cert-foreign")
        counts = store.import_data({"relationships": [third_party_rel]}, owner_pub_hex=owner_hex)
        assert counts["relationships"] == 0
        saved = store.list_relationships()
        assert not any(r.get("certificate_id") == "cert-foreign" for r in saved)

    def test_import_data_accepts_own_rels(self, tmp_path):
        """Import accepts a signature-valid cert where the owner is a party."""
        from proxion_messenger_core.local_store import LocalStore
        store = LocalStore(str(tmp_path / "store.db"))
        owner = Ed25519PrivateKey.generate()
        owner_hex = owner.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        peer = Ed25519PrivateKey.generate()
        peer_hex = peer.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        own_rel = self._make_rel_dict(owner, peer_hex, "cert-own-001")
        counts = store.import_data({"relationships": [own_rel]}, owner_pub_hex=owner_hex)
        assert counts["relationships"] == 1

    def test_import_data_rejects_forged_signature(self, tmp_path):
        """A relationship whose cert signature does not verify is skipped."""
        from proxion_messenger_core.didkey import pub_key_to_did
        from proxion_messenger_core.local_store import LocalStore
        store = LocalStore(str(tmp_path / "store.db"))
        owner = Ed25519PrivateKey.generate()
        owner_hex = owner.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        peer = Ed25519PrivateKey.generate()
        peer_hex = peer.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        rel = self._make_rel_dict(owner, peer_hex, "cert-forged")
        # Tamper with the signature so verification fails.
        cert = json.loads(rel["cert_json"])
        sig = bytearray(bytes.fromhex(cert["signature"]))
        sig[0] ^= 0xFF
        cert["signature"] = bytes(sig).hex()
        rel["cert_json"] = json.dumps(cert)
        counts = store.import_data({"relationships": [rel]}, owner_pub_hex=owner_hex)
        assert counts["relationships"] == 0
        peer_did = pub_key_to_did(bytes.fromhex(peer_hex))
        assert store.get_relationship_by_did(peer_did) is None

    def test_import_data_owner_as_subject_requires_consent(self, tmp_path):
        """R113: an issuer-only cert naming the importing owner as SUBJECT is
        refused (the attack path), so no relationship row is created."""
        from proxion_messenger_core.didkey import pub_key_to_did
        from proxion_messenger_core.local_store import LocalStore
        store = LocalStore(str(tmp_path / "store.db"))
        attacker = Ed25519PrivateKey.generate()
        attacker_hex = attacker.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        owner = Ed25519PrivateKey.generate()
        owner_hex = owner.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        # Attacker issues, owner is subject, NO owner consent signature.
        hostile = self._make_rel_dict(attacker, owner_hex, "cert-owner-subject-bad")
        counts = store.import_data({"relationships": [hostile]}, owner_pub_hex=owner_hex)
        assert counts["relationships"] == 0
        attacker_did = pub_key_to_did(bytes.fromhex(attacker_hex))
        assert store.get_relationship_by_did(attacker_did) is None

    def test_import_data_owner_as_subject_with_consent_accepted(self, tmp_path):
        """A mutually-signed cert naming the owner as subject imports (the genuine
        pod-handshake outcome)."""
        from proxion_messenger_core.didkey import pub_key_to_did
        from proxion_messenger_core.local_store import LocalStore
        store = LocalStore(str(tmp_path / "store.db"))
        peer = Ed25519PrivateKey.generate()
        peer_hex = peer.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        owner = Ed25519PrivateKey.generate()
        owner_hex = owner.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        # Peer issues, owner is subject, and the owner counter-signed consent.
        rel = self._make_rel_dict(
            peer, owner_hex, "cert-owner-subject-ok", subject_priv=owner
        )
        counts = store.import_data({"relationships": [rel]}, owner_pub_hex=owner_hex)
        assert counts["relationships"] == 1
        peer_did = pub_key_to_did(bytes.fromhex(peer_hex))
        assert store.get_relationship_by_did(peer_did) is not None

    def test_import_data_no_owner_still_verifies_signature(self, tmp_path):
        """Without owner_pub_hex the owner-party filter is skipped, but the
        certificate signature is still verified before import."""
        from proxion_messenger_core.local_store import LocalStore
        store = LocalStore(str(tmp_path / "store.db"))
        alice = Ed25519PrivateKey.generate()
        bob = Ed25519PrivateKey.generate()
        bob_hex = bob.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        rel = self._make_rel_dict(alice, bob_hex, "cert-noowner")
        counts = store.import_data({"relationships": [rel]})  # no owner_pub_hex
        assert counts["relationships"] == 1
