"""Tests for seq_num integrity: gap detection and continuity checking."""
from proxion_messenger_core.messaging import Message


def _make_msg(seq: int) -> Message:
    return Message(
        message_id=f"msg-{seq}",
        cert_id="cert-abc",
        from_pub_hex="a" * 64,
        content=f"hello {seq}",
        timestamp=1_000_000 + seq,
        signature="sig",
        seq_num=seq,
    )




class TestMessageSeqNumField:
    def test_seq_num_default_zero(self):
        msg = Message(
            message_id="x",
            cert_id="cert-abc",
            from_pub_hex="a" * 64,
            content="hi",
            timestamp=1,
            signature="s",
        )
        assert msg.seq_num == 0

    def test_seq_num_in_to_dict_when_nonzero(self):
        msg = _make_msg(3)
        d = msg.to_dict()
        assert d["seq_num"] == 3

    def test_seq_num_absent_in_to_dict_when_zero(self):
        msg = _make_msg(0)
        d = msg.to_dict()
        assert "seq_num" not in d

    def test_from_dict_roundtrip(self):
        msg = _make_msg(42)
        recovered = Message.from_dict(msg.to_dict())
        assert recovered.seq_num == 42

    def test_from_dict_missing_seq_num_defaults_zero(self):
        d = {
            "message_id": "m1",
            "cert_id": "cert-abc",
            "from_pub_hex": "a" * 64,
            "content": "hi",
            "timestamp": 1,
            "signature": "s",
        }
        msg = Message.from_dict(d)
        assert msg.seq_num == 0

    def test_seq_num_not_in_canonical_bytes(self):
        # Changing seq_num must NOT change the canonical bytes (signature stability)
        common = dict(message_id="m-same", cert_id="cert-abc", from_pub_hex="a" * 64, content="hi", timestamp=1, signature="s")
        msg_a = Message(**common, seq_num=1)
        msg_b = Message(**common, seq_num=99)
        assert msg_a.canonical_bytes() == msg_b.canonical_bytes()
