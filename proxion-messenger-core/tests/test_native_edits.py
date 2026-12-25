"""Caption custody cannot rewrite the file envelope or bypass original authorship."""
import pytest

from proxion_messenger_core._store import _sqlite
from proxion_messenger_core.local_store import LocalStore
from test_native_media_custody import payload


def file_parent(db, *, sender='alice', recipient='bob', incoming=False):
    row = db.accept_native_media(sender, 'file', recipient, recipient if incoming else 'thread', 'A' * 43, payload(), incoming=incoming)
    assert row
    with _sqlite.connect(str(db.db_path)) as conn:
        conn.execute('UPDATE native_media SET recipient_pub=? WHERE queue_id=?', ('A' * 43, row['queue_id']))
    assert db.commit_native_media(recipient, row['queue_id'], sender, 'file', row['envelope_digest'])
    if not incoming: db.save_dm_thread('thread', recipient, owner_webid=sender)
    return db.get_native_media(sender, 'file')


def edit(db, parent, action='action', sequence=1, **patch):
    body = payload(); body.pop('file')
    data = dict(sender=parent['from_webid'], action_id=action, recipient=parent['to_webid'],
        thread_id=parent['from_webid'] if parent['incoming'] else 'thread', media_digest='B' * 43,
        file_id=parent['message_id'], sequence=sequence, parent_header_digest=parent['header_digest'],
        header=body, recipient_pub='A' * 43, incoming=parent['incoming'])
    data.update(patch)
    return db.accept_native_edit(**data)


@pytest.fixture
def store(tmp_path):
    db = LocalStore(str(tmp_path / 'edits.db'))
    yield db
    db.close()


def test_caption_custody_is_exact_durable_separate_from_file_receipt_and_not_full_delivery(tmp_path):
    path = str(tmp_path / 'restart.db'); db = LocalStore(path)
    parent = file_parent(db); row = edit(db, parent)
    assert row['transport'] == 'edit' and row['native_parent_id'] == 'file' and row['native_sequence'] == 1
    assert row['custody_complete'] and not row['committed'] and not row['header_committed']
    assert 'file' not in row['event'] and row['event']['type'] == 'native_edit'
    assert edit(db, parent, display_name='changed') == row
    assert db.get_native_media('alice', 'file') == parent
    db.close(); db = LocalStore(path)
    try:
        assert edit(db, parent) == row
        args = ('bob', row['queue_id'], 'alice', 'action', row['envelope_digest'])
        assert db.commit_native_media_header(*args)
        assert db.get_native_media('alice', 'action')['event'] == row['event']
        assert db.commit_native_media(*args)
        complete = edit(db, parent)
        assert complete['committed'] and complete['event'] is None and complete['native_parent_id'] == 'file'
        assert db.get_native_media('alice', 'file') == parent
    finally:
        db.close()


@pytest.mark.parametrize('patch', [
    {'sender': 'foreign'}, {'recipient': 'foreign'}, {'thread_id': 'foreign'},
    {'file_id': 'missing'}, {'parent_header_digest': 'f' * 64}, {'action_id': 'file'},
    {'action_id': '../action'}, {'sequence': True}, {'sequence': 0}, {'sequence': 101},
    {'recipient_pub': 'not-a-key'}, {'recipient_pub': 'B' * 43}, {'media_digest': 'bad'}, {'incoming': True},
])
def test_invalid_foreign_or_unowned_references_cannot_admit_an_edit(store, patch):
    parent = file_parent(store)
    assert not edit(store, parent, **patch)
    assert store.get_native_media('alice', 'file') == parent
    with store._conn() as conn:
        assert conn.execute("SELECT COUNT(*) FROM native_media WHERE transport='edit'").fetchone()[0] == 0








@pytest.mark.parametrize('policy', ['sender block', 'recipient block', 'sender revoke', 'recipient revoke', 'delete'])
def test_policy_cleanup_covers_pending_caption_without_rewriting_completed_file_fact(store, policy):
    parent = file_parent(store); row = edit(store, parent)
    if policy == 'sender block': store.set_block('alice', 'bob', True)
    elif policy == 'recipient block': store.set_block('bob', 'alice', True)
    elif policy == 'sender revoke': store.mark_revoked('device:alice', 'alice')
    elif policy == 'recipient revoke': store.mark_revoked('device:bob', 'bob')
    else: store.delete_account_data('alice')
    assert not edit(store, parent, action='replacement')
    result = store.get_native_media('alice', row['message_id'])
    if policy == 'delete': assert result is None
    else:
        assert result['status'] == 'blocked' and result['event'] is None and not result['committed']
        assert store.get_native_media('alice', 'file')['committed']






def test_schema_71_upgrade_preserves_existing_opaque_file_and_receipt(tmp_path):
    path = str(tmp_path / 'v71.db'); db = LocalStore(path)
    parent = file_parent(db); pending = db.accept_native_media('alice', 'pending', 'bob', 'thread', 'A' * 43, payload()); db.close()
    with _sqlite.connect(path) as conn:
        conn.execute('DROP INDEX native_edit_order')
        conn.execute('ALTER TABLE native_media DROP COLUMN native_parent_id')
        conn.execute('ALTER TABLE native_media DROP COLUMN native_sequence')
        conn.execute('UPDATE schema_version SET version=71')
    upgraded = LocalStore(path)
    try:
        assert upgraded.get_native_media('alice', 'file') == parent
        assert upgraded.get_native_media('alice', 'pending') == {**pending, 'event': None}
        assert edit(upgraded, parent)
    finally:
        upgraded.close()


@pytest.mark.asyncio
async def test_staged_caption_rows_never_reach_an_unnegotiated_file_browser(tmp_path):
    from test_native_media_custody import gateway, socket
    gw = gateway(tmp_path, 'staged-caption')
    ws = socket(gw, 'did:key:bob')
    parent = file_parent(gw._store, sender='did:key:alice', recipient='did:key:bob')
    action = edit(gw._store, parent)
    await gw._deliver_native_media(action)
    ws.send.assert_not_called()
    assert gw._store.get_native_media('did:key:alice', action['message_id']) == action
    gw._store.close()


def test_schema_80_migration_purges_gateway_file_bytes(tmp_path):
    path = str(tmp_path / 'v79.db')
    db = LocalStore(path)
    parent = file_parent(db)
    action = edit(db, parent)
    db.save_message('file-1', 'room-1', 'room', 'did:key:alice', 'Alice', '📎 pic.png', '2026-01-01T00:00:00Z')
    db.save_message_file('file-1', 'room-1', 'pic.png', 'image/png', b'\x89PNG\r\n\x1a\nhello')
    db.close()
    with _sqlite.connect(path) as conn:
        conn.execute('CREATE TABLE IF NOT EXISTS native_media_parts (queue_id INTEGER NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(queue_id,seq))')
        conn.execute('INSERT INTO native_media_parts VALUES (?,?,?,?)', (parent['queue_id'], 0, b'secret file bytes', 'a' * 64))
        conn.execute('UPDATE schema_version SET version=79')
    upgraded = LocalStore(path)
    try:
        with _sqlite.connect(path) as conn:
            assert conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='native_media_parts'").fetchone() is None
            assert conn.execute('SELECT COUNT(*) FROM message_files').fetchone()[0] == 0
            row = conn.execute("SELECT event_json, byte_count FROM native_media WHERE message_id='file'").fetchone()
            assert row == (None, 0)
        assert upgraded.get_native_media('alice', action['message_id'])['event'] == action['event']
    finally:
        upgraded.close()
