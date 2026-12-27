"""The member side of room E2E against the web client's own modules: an owner
running web/native-room-keys.js in node hands a Python member the key, and each
side reads what the other writes."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from proxion_messenger_core import room_e2e
from proxion_messenger_core.didkey import pub_key_to_did
from proxion_messenger_core.e2e_store import E2EStore
from proxion_messenger_core.persist import AgentState

WEB = Path(__file__).resolve().parents[2] / "web"
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")

# A web room owner on stdin/stdout: one JSON request per line.
OWNER = """
import { createNativeRoomKeys } from './native-room-keys.js';
import { unwrapRoomKey } from './room-e2e.js';
import { kem1024KeyPair } from './pq-kem.js';
import { mldsa87KeyPair, mldsa87Sign } from './pq-sign.js';
import { ed25519PubToDid } from './callsec.js';
import { createInterface } from 'node:readline';
const b64u = bytes => Buffer.from(bytes).toString('base64url');
const pq = process.argv[1] === 'pq' ? mldsa87KeyPair() : null;
const kp = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
const did = ed25519PubToDid(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
const seed = crypto.getRandomValues(new Uint8Array(32)), xwing = kem1024KeyPair(seed), m = new Map();
let sent = [];
const keys = createNativeRoomKeys({
    getDevice: () => did,
    getSigner: () => ({ privKey: kp.privateKey, signerDid: did }),
    myXwingPub: async () => b64u(xwing.publicKey),
    openWrap: (wrap, ctx) => unwrapRoomKey(wrap, { ...ctx, xwingSecret: seed }),
    send: (roomId, content) => { sent.push(content); },
    storage: { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) },
    getPqSigner: () => pq && { pub: b64u(pq.publicKey),
        sign: (bytes, ctx) => b64u(mldsa87Sign(pq.secretKey, bytes, new TextEncoder().encode(ctx))) },
});
for await (const line of createInterface({ input: process.stdin })) {
    const req = JSON.parse(line);
    const reply = { did };
    sent = [];
    if (req.cmd === 'create') await keys.create(req.room);
    if (req.cmd === 'receive') await keys.receive(req.room, { content: req.content, from_webid: req.sender }, { members: req.members });
    if (req.cmd === 'seal') reply.content = await keys.seal(req.room, req.message_id, did, req.text);
    if (req.cmd === 'open') reply.text = (await keys.open(req.room, { content: req.content, message_id: req.message_id, from_webid: req.sender })).text;
    reply.sent = sent;
    process.stdout.write(JSON.stringify(reply) + '\\n');
}
"""


class Owner:
    def __init__(self, pq):
        self.p = subprocess.Popen(["node", "--input-type=module", "-e", OWNER, "pq" if pq else "classic"],
                                  cwd=WEB, stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8")

    def __call__(self, **req):
        self.p.stdin.write(json.dumps(req) + "\n")
        self.p.stdin.flush()
        line = self.p.stdout.readline()
        assert line, "the node owner exited"
        return json.loads(line)


@pytest.fixture(params=["classic", "pq"])
def owner(request):
    o = Owner(request.param == "pq")
    yield o
    o.p.stdin.close()
    o.p.wait(timeout=30)


def _member(tmp_path):
    agent = AgentState.generate()
    agent.ensure_e2e_keys()
    did = pub_key_to_did(agent.identity_pub_bytes)
    store = E2EStore(tmp_path / "m.sqlite", agent.e2e_keys["state_key"])
    return room_e2e.MemberRoomKeys(store, agent.identity_key, did, agent.e2e_keys["kem_seed"])


ROOM = "room-Überraschung-🔒"


def test_joining_reading_and_writing_against_the_web_owner(owner, tmp_path):
    member = _member(tmp_path)
    created = owner(cmd="create", room=ROOM)
    for content in created["sent"]:
        assert member.receive(ROOM, content, created["did"]) is False    # no wrap for us yet
    assert member.status(ROOM)["e2e"] and not member.status(ROOM)["ready"]
    with pytest.raises(room_e2e.RoomKeyUnavailable):
        member.seal(ROOM, "m0", "x")

    reply = owner(cmd="receive", room=ROOM, content=member.keyreq_content(ROOM),
                  sender=member.did, members=[member.did])
    assert reply["sent"], "the web owner refused the Python key request"
    assert any(member.receive(ROOM, c, reply["did"]) for c in reply["sent"])
    assert member.status(ROOM)["ready"]

    theirs = owner(cmd="seal", room=ROOM, message_id="m1", text="héllo “from” the owner")
    assert member.open(ROOM, theirs["content"], "m1", theirs["did"]) == "héllo “from” the owner"
    assert member.open(ROOM, theirs["content"], "m2", theirs["did"]) is None      # bound to its id
    mine = member.seal(ROOM, "m3", "from the agent 🤖")
    assert owner(cmd="open", room=ROOM, content=mine, message_id="m3", sender=member.did)["text"] \
        == "from the agent 🤖"


def test_only_the_owners_signed_record_is_taken(owner, tmp_path, request):
    member = _member(tmp_path)
    owner(cmd="create", room=ROOM)
    reply = owner(cmd="receive", room=ROOM, content=member.keyreq_content(ROOM),
                  sender=member.did, members=[member.did])
    record = reply["sent"][-1]
    assert member.receive(ROOM, record, "did:key:zSomeoneElse") is False
    assert member.receive("another-room", record, reply["did"]) is False
    tampered = json.loads(record[len(room_e2e.KEYS_PREFIX):])
    tampered["epoch"] += 1
    assert member.receive(ROOM, room_e2e.KEYS_PREFIX + json.dumps(tampered), reply["did"]) is False
    assert member.receive(ROOM, record, reply["did"]) is True
    assert ("pq_sig" in tampered) == ("[pq]" in request.node.name)
    if "pq_sig" in tampered:                  # once pinned, the PQ signature is required
        stripped = json.loads(record[len(room_e2e.KEYS_PREFIX):])
        del stripped["pq_sig"], stripped["pq_pub"]
        assert member.receive(ROOM, room_e2e.KEYS_PREFIX + json.dumps(stripped), reply["did"]) is False
