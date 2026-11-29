"""The actual gateway must await cancelled core loops before closing storage."""
import asyncio
import pytest
from proxion_messenger_core.gateway import ProxionGateway, GatewayConfig
from proxion_messenger_core.persist import AgentState
from proxion_messenger_core.readstate import ReadState

@pytest.mark.asyncio
@pytest.mark.parametrize('cleanup_ticks', [1, 3])
async def test_core_task_finalizers_finish_before_store_close(tmp_path, monkeypatch, cleanup_ticks):
    from proxion_messenger_core import config_verify, supply_chain, sdk_support_guard, provenance_verify
    for module, name in [(config_verify, 'check_signed_config_startup'), (supply_chain, 'check_runtime_integrity_startup'),
                         (sdk_support_guard, 'enforce_sdk_support_guard'), (provenance_verify, 'enforce_provenance_guard')]:
        monkeypatch.setattr(module, name, lambda *a, **k: None)
    monkeypatch.setattr(asyncio.get_running_loop(), 'add_signal_handler', lambda *a: None)
    gw = ProxionGateway(AgentState.generate(), {}, {}, GatewayConfig(host='127.0.0.1', port=0, db_path=str(tmp_path/'gateway.db')), ReadState())
    order = []
    store = gw._store
    class Storage:
        def __getattr__(self, name): return getattr(store, name)
        def close(self): order.append('closed'); store.close()
    gw._store = Storage()
    async def worker(_):
        try:
            await asyncio.Event().wait()
        finally:
            for _ in range(cleanup_ticks): await asyncio.sleep(0)
            order.append('finalized')
    gw._supervised = worker
    gw.on_listening = lambda: asyncio.get_running_loop().call_later(.02, gw._stop_event.set)
    await asyncio.wait_for(gw.run(), timeout=5)
    for _ in range(cleanup_ticks+2): await asyncio.sleep(0)
    assert order.count('finalized') >= 2
    assert order[-1] == 'closed', order
