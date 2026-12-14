import { describe, expect, it, vi } from 'vitest';
import { wrapPqChannel, pqProtocol } from './pq-channel.js';

// Two linked fake RTCDataChannels; `tap` can rewrite or drop raw messages.
function linkedPair({ tap = (from, data) => data } = {}) {
    const make = name => {
        const ch = new EventTarget();
        Object.assign(ch, { name, label: 'proxion-direct-file-v4:t:s', protocol: 'proxion-direct-file-v4+pq1', ordered: true,
            readyState: 'connecting', bufferedAmount: 0, sent: [], onopen: null, onmessage: null, onclose: null, onerror: null });
        ch.send = data => {
            if (ch.readyState !== 'open') throw Error('closed');
            ch.sent.push(data);
            const out = tap(name, data);
            if (out === null) return;
            queueMicrotask(() => { if (ch.peer.readyState === 'open') ch.peer.onmessage?.({ data: out }); });
        };
        ch.close = () => {
            if (ch.readyState === 'closed') return;
            ch.readyState = 'closed'; ch.onclose?.();
            if (ch.peer.readyState !== 'closed') { ch.peer.readyState = 'closed'; ch.peer.onclose?.(); }
        };
        return ch;
    };
    const a = make('sender'), b = make('recipient');
    a.peer = b; b.peer = a;
    const open = () => { for (const ch of [a, b]) { ch.readyState = 'open'; ch.onopen?.(); } };
    return { a, b, open };
}
const ready = ch => new Promise(resolve => { ch.onopen = resolve; });
const collect = ch => { const got = []; ch.onmessage = event => got.push(event.data); return got; };

describe('post-quantum data channel layer', () => {
    it('agrees keys inside the channel and delivers text and binary in order, sealed on the wire', async () => {
        const { a, b, open } = linkedPair();
        const sender = wrapPqChannel(a, { role: 'sender', binding: 'session-1' });
        const recipient = wrapPqChannel(b, { role: 'recipient', binding: 'session-1' });
        expect(sender.readyState).toBe('connecting');
        expect(() => sender.send('early')).toThrow('not open');
        const both = Promise.all([ready(sender), ready(recipient)]);
        open();
        await both;
        expect(sender.readyState).toBe('open');
        const got = collect(recipient), back = collect(sender);
        const secret = new Uint8Array(70000).fill(0x41);
        sender.send(secret.buffer); sender.send('end-of-file'); sender.send(new Uint8Array([1, 2, 3]).buffer);
        recipient.send('receipt');
        await vi.waitFor(() => expect(got.length).toBe(3));
        expect(new Uint8Array(got[0])).toEqual(secret);
        expect(got[1]).toBe('end-of-file');
        expect(new Uint8Array(got[2])).toEqual(new Uint8Array([1, 2, 3]));
        await vi.waitFor(() => expect(back).toEqual(['receipt']));
        // Nothing readable on the wire: the public key, ciphertext, then sealed frames only.
        const wire = new Uint8Array(a.sent[1]);
        expect(wire.length).toBe(4 + 1 + 70000 + 16);
        expect(wire.slice(5).filter(byte => byte === 0x41).length).toBeLessThan(1000);
        expect(b.sent[0].byteLength).toBe(4 + 1665);
        expect(a.sent[0].byteLength).toBe(4 + 1665);
    });

    it('closes on a tampered, replayed or reordered frame', async () => {
        for (const attack of ['tamper', 'replay', 'reorder']) {
            let held = null, frames = 0;
            const { a, b, open } = linkedPair({ tap: (from, data) => {
                if (from !== 'sender' || new DataView(data).getUint32(0) !== 0x50584531) return data;
                frames++;
                if (attack === 'tamper' && frames === 2) { const copy = new Uint8Array(data.slice(0)); copy[10] ^= 1; return copy.buffer; }
                if (attack === 'replay' && frames === 2) { held = data; return data; }
                if (attack === 'replay' && frames === 3) return held;
                if (attack === 'reorder' && frames === 1) { held = data; return null; }
                if (attack === 'reorder' && frames === 2) { const first = held; setTimeout(() => b.onmessage?.({ data: first }), 5); return data; }
                return data;
            } });
            const sender = wrapPqChannel(a, { role: 'sender', binding: 'x' });
            const recipient = wrapPqChannel(b, { role: 'recipient', binding: 'x' });
            const both = Promise.all([ready(sender), ready(recipient)]);
            open(); await both;
            const got = collect(recipient);
            const closed = new Promise(resolve => recipient.addEventListener('close', resolve));
            for (const text of ['one', 'two', 'three']) sender.send(text);
            const outcome = await Promise.race([closed.then(() => 'closed'), new Promise(r => setTimeout(() => r('hung'), 2000))]);
            expect({ attack, outcome, got }).toMatchObject({ attack, outcome: 'closed' });
            expect(recipient.readyState).toBe('closed');
            expect(got.length).toBeLessThan(3);
            if (attack === 'tamper') expect(got).toEqual(['one']);
        }
    });

    it('refuses a session whose binding differs and any frame before the handshake', async () => {
        const { a, b, open } = linkedPair();
        const sender = wrapPqChannel(a, { role: 'sender', binding: 'transfer-A' });
        const recipient = wrapPqChannel(b, { role: 'recipient', binding: 'transfer-B' });
        const both = Promise.all([ready(sender), ready(recipient)]);
        open(); await both;
        const closed = new Promise(resolve => recipient.addEventListener('close', resolve));
        sender.send('hello');
        await closed;

        const early = linkedPair();
        const r2 = wrapPqChannel(early.b, { role: 'recipient', binding: 'y' });
        const closed2 = new Promise(resolve => r2.addEventListener('close', resolve));
        early.open();
        early.a.send(new Uint8Array([0x50, 0x58, 0x45, 0x31, 0, 0, 0]).buffer); // a frame instead of the ciphertext
        await closed2;
        expect(r2.readyState).toBe('closed');
    });

    it('counts frames still being sealed as buffered and signals when they drain', async () => {
        const { a, b, open } = linkedPair();
        const sender = wrapPqChannel(a, { role: 'sender', binding: 'z' });
        const recipient = wrapPqChannel(b, { role: 'recipient', binding: 'z' });
        const both = Promise.all([ready(sender), ready(recipient)]);
        open(); await both;
        sender.bufferedAmountLowThreshold = 0;
        const low = new Promise(resolve => sender.addEventListener('bufferedamountlow', resolve));
        sender.send(new Uint8Array(65536).buffer);
        expect(sender.bufferedAmount).toBeGreaterThan(65536);
        await low;
        expect(sender.bufferedAmount).toBe(0);
    });

    it('marks the protocol', () => {
        expect(pqProtocol('proxion-direct-file-v4', true)).toBe('proxion-direct-file-v4+pq1');
        expect(pqProtocol('proxion-direct-file-v4', false)).toBe('proxion-direct-file-v4');
    });
});
