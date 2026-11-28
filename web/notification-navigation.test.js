import { it, expect, vi, afterEach } from 'vitest';
import { createNotificationNavigation, consumeNotificationUrl } from './notification-navigation.js';
afterEach(() => vi.useRealTimers());
function fixture() {
    vi.useFakeTimers(); let account = null, listed = false;
    const options = { getAccount: () => account, findConversation: id => listed ? { id, type: 'dm' } : null,
        openConversation: vi.fn(), review: vi.fn(), onUnavailable: vi.fn(), accountTag: async value => value === 'alice' ? 'a'.repeat(64) : 'b'.repeat(64) };
    const controller = createNotificationNavigation(options);
    return { ...options, ...controller, account: value => { account = value; }, list: () => { listed = true; },
        intent: { id: 'one', thread_id: 'room', recipient_tag: 'a'.repeat(64), created_at: Date.now() } };
}
it('waits beyond the old ten-second window for actual account/sidebar readiness', async () => {
    const h = fixture(); h.receive(h.intent); await vi.advanceTimersByTimeAsync(20000);
    h.account('alice'); await vi.advanceTimersByTimeAsync(500); expect(h.openConversation).not.toHaveBeenCalled();
    h.list(); await vi.advanceTimersByTimeAsync(500); expect(h.openConversation).toHaveBeenCalledOnce();
    h.receive(h.intent); expect(h.openConversation).toHaveBeenCalledOnce();
});
it('refuses another account even when the same thread id is listed', async () => {
    const h = fixture(); h.account('bob'); h.list(); h.receive(h.intent); await vi.advanceTimersByTimeAsync(1);
    expect(h.onUnavailable).toHaveBeenCalledWith('account'); expect(h.openConversation).not.toHaveBeenCalled();
});
it('cancels a pending callback on account replacement or explicit teardown', async () => {
    const h = fixture(); h.account('alice'); h.receive(h.intent); await vi.advanceTimersByTimeAsync(500);
    h.account('bob'); h.list(); await vi.advanceTimersByTimeAsync(500);
    expect(h.onUnavailable).toHaveBeenCalledWith('account'); expect(h.openConversation).not.toHaveBeenCalled();
    h.receive({ ...h.intent, id: 'two' }); h.cancel(); await vi.advanceTimersByTimeAsync(500);
    expect(h.openConversation).not.toHaveBeenCalled();
});
it('expires missing threads explicitly and treats unbound legacy links as review only', async () => {
    const h = fixture(); h.account('alice'); h.receive(h.intent); await vi.advanceTimersByTimeAsync(300000);
    expect(h.onUnavailable).toHaveBeenCalledWith('expired'); expect(h.openConversation).not.toHaveBeenCalled();
    h.receive({ thread_id: 'room' }); expect(h.review).toHaveBeenCalledWith('legacy');
});
it('consumes handled or malformed URL intents without removing unrelated parameters', () => {
    const history = { state: {}, replaceState: vi.fn() };
    expect(consumeNotificationUrl({ href: 'https://app/chat/?thread=room&keep=yes#x' }, history)).toEqual({ kind: 'message', thread_id: 'room' });
    expect(history.replaceState.mock.calls[0][2]).toBe('https://app/chat/?keep=yes#x');
    expect(consumeNotificationUrl({ href: 'https://app/?notification=%7Bbad' }, history)).toEqual({});
});

it.each(['invite', 'missed_call'])('sends a bound %s without a thread to review, never to an invented conversation', async kind => {
    const h = fixture(); h.account('alice'); h.list(); h.receive({ ...h.intent, kind, thread_id: '' });
    await vi.advanceTimersByTimeAsync(1); expect(h.review).toHaveBeenCalledWith(kind); expect(h.openConversation).not.toHaveBeenCalled();
});

it('accepts a peer alias only when the current resolver binds it to an existing DM', async () => {
    vi.useFakeTimers(); const openConversation = vi.fn(), onUnavailable = vi.fn();
    const controller = createNotificationNavigation({ getAccount: () => 'alice', accountTag: async () => 'a'.repeat(64),
        findConversation: peer => ({ id: 'certificate', type: 'dm', peer_reference: peer }), openConversation, review: vi.fn(), onUnavailable });
    controller.receive({ id: 'alias', recipient_tag: 'a'.repeat(64), thread_id: 'did:key:bob', created_at: Date.now() });
    await vi.advanceTimersByTimeAsync(1); expect(openConversation).toHaveBeenCalledWith({ id: 'certificate', type: 'dm', peer_reference: 'did:key:bob' });
});

it('rechecks expiry when account-tag validation settles after the lifetime', async () => {
    vi.useFakeTimers(); let release;
    const openConversation = vi.fn(), onUnavailable = vi.fn();
    const nav = createNotificationNavigation({ getAccount: () => 'alice',
        accountTag: () => new Promise(resolve => { release = resolve; }),
        findConversation: id => ({ id, type: 'dm' }), openConversation, review: vi.fn(), onUnavailable });
    nav.receive({ id: 'delayed-expiry', recipient_tag: 'a'.repeat(64), thread_id: 'room', created_at: Date.now() });
    await vi.advanceTimersByTimeAsync(300001); release('a'.repeat(64)); await vi.advanceTimersByTimeAsync(0);
    expect(openConversation).not.toHaveBeenCalled(); expect(onUnavailable).toHaveBeenCalledWith('expired');
});
it('reports a refused destination instead of silently consuming it as success', async () => {
    vi.useFakeTimers(); const onUnavailable = vi.fn();
    const nav = createNotificationNavigation({ getAccount: () => 'alice', accountTag: async () => 'a'.repeat(64),
        findConversation: id => ({ id, type: 'dm' }), openConversation: () => false, review: vi.fn(), onUnavailable });
    nav.receive({ id: 'refused', recipient_tag: 'a'.repeat(64), thread_id: 'room', created_at: Date.now() });
    await vi.advanceTimersByTimeAsync(0); expect(onUnavailable).toHaveBeenCalledWith('unavailable');
});
it('rejects an alias without a real destination id', async () => {
    vi.useFakeTimers(); const openConversation = vi.fn(), onUnavailable = vi.fn();
    const nav = createNotificationNavigation({ getAccount: () => 'alice', accountTag: async () => 'a'.repeat(64),
        findConversation: peer => ({ id: '', type: 'dm', peer_reference: peer }), openConversation, review: vi.fn(), onUnavailable });
    nav.receive({ id: 'empty-alias', recipient_tag: 'a'.repeat(64), thread_id: 'peer', created_at: Date.now() });
    await vi.advanceTimersByTimeAsync(0); expect(openConversation).not.toHaveBeenCalled(); expect(onUnavailable).toHaveBeenCalledWith('unavailable');
});

it('keeps a valid URL intent when history rewriting is blocked', () => {
    const history = { replaceState() { throw Error('denied'); } };
    expect(() => consumeNotificationUrl({ href: 'https://app/?thread=room&keep=1#x' }, history)).not.toThrow();
    expect(consumeNotificationUrl({ href: 'https://app/?thread=room' }, history)).toEqual({ kind: 'message', thread_id: 'room' });
});
it('allows a pending notification click again after explicit cancellation', async () => {
    const h = fixture(); h.receive(h.intent); h.cancel(); h.account('alice'); h.list(); h.receive(h.intent);
    await vi.advanceTimersByTimeAsync(1); expect(h.openConversation).toHaveBeenCalledOnce();
});
it('allows a refused destination to be retried while preserving success deduplication', async () => {
    const h = fixture(); h.account('alice'); h.list(); h.openConversation.mockReturnValueOnce(false);
    h.receive(h.intent); await vi.advanceTimersByTimeAsync(1);
    h.receive(h.intent); await vi.advanceTimersByTimeAsync(1);
    expect(h.openConversation).toHaveBeenCalledTimes(2);
    h.receive(h.intent); await vi.advanceTimersByTimeAsync(1); expect(h.openConversation).toHaveBeenCalledTimes(2);
});
