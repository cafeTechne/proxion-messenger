"""Tests for ACP term allowlist validation and policy generation stability."""

from proxion_messenger_core.acp import _KNOWN_ACP_PREDICATES


class TestCoreTermsSourcedFromVocabPackages:
    def test_known_predicates_nonempty(self):
        """_KNOWN_ACP_PREDICATES must contain at least the core ACP terms."""
        assert "allow" in _KNOWN_ACP_PREDICATES
        assert "agent" in _KNOWN_ACP_PREDICATES
        assert "allOf" in _KNOWN_ACP_PREDICATES
        assert "policy" in _KNOWN_ACP_PREDICATES

    def test_known_predicates_includes_mode_terms(self):
        """ACL mode terms (Read/Write/Control) must be in the allowlist."""
        for term in ("Read", "Write", "Control", "Append"):
            assert term in _KNOWN_ACP_PREDICATES, f"Mode term {term!r} missing from allowlist"

    def test_known_predicates_is_frozenset(self):
        assert isinstance(_KNOWN_ACP_PREDICATES, frozenset)
