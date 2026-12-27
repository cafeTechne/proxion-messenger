"""One Python DM party for web/e2e-agent.test.js: a JSON request per line on
stdin, a JSON reply per line on stdout."""
import json
import sys

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from proxion_messenger_core import dm_ratchet
from proxion_messenger_core.pq_kem import kem1024_keypair
from proxion_messenger_core.room_e2e import b64u

identity, kem_seed = X25519PrivateKey.generate(), bytes(range(32))
session = None

sys.stdin.reconfigure(encoding='utf-8')  # Node writes UTF-8, whatever the console uses
for line in sys.stdin:
    req = json.loads(line)
    try:
        if req["cmd"] == "keys":
            reply = {"pub": b64u(identity.public_key().public_bytes_raw()),
                     "xwing": b64u(kem1024_keypair(kem_seed)[0])}
        elif req["cmd"] == "reset":
            session, reply = None, {}
        elif req["cmd"] == "encrypt":
            session, reply = dm_ratchet.encrypt(session, req["text"], peer_pub=req["peer_pub"],
                                                peer_xwing=req.get("peer_xwing"))
        else:
            session, text = dm_ratchet.decrypt(session, req["wire"], identity=identity, kem_seed=kem_seed,
                                               peer_pub=req["peer_pub"], peer_requires_pq=True)
            reply = {"text": text, "pq": session.get("pq") == 1}
    except Exception as exc:
        reply = {"error": f"{type(exc).__name__}: {exc}"}
    print(json.dumps(reply), flush=True)
