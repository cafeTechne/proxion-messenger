// A disk whose writes persist only when committed, like a browser
// FileSystemWritableFileStream: close/checkpoint/suspend commit, abort discards.
export function makeCommitDisk(size) {
    let disk = new Uint8Array(0);
    const writes = [];
    let gate = null;
    return {
        writes,
        get bytes() { return disk; },
        corrupt(offset) { disk[offset] ^= 0xff; },
        holdAt(offset) {
            let release, reached;
            const hit = new Promise(r => { reached = r; });
            gate = { offset, wait: new Promise(r => { release = r; }), reached };
            return { hit, release: () => release() };
        },
        open() {
            const pending = new Uint8Array(size);
            pending.set(disk);
            let high = disk.length, open = true;
            const commit = () => { if (open) disk = pending.slice(0, Math.max(high, disk.length)); };
            return {
                isOpfs: true,
                async write(offset, bytes) {
                    if (gate && offset === gate.offset) { const g = gate; gate = null; g.reached(); await g.wait; }
                    if (!open) return;
                    writes.push(offset);
                    pending.set(bytes, offset); high = Math.max(high, offset + bytes.byteLength);
                },
                async checkpoint() { commit(); },
                async suspend() { commit(); open = false; },
                async close() { commit(); open = false; },
                async abort() { open = false; },
                async committed() { return new Blob([disk]); },
            };
        },
    };
}

// Equality without a per-element diff, which is unusably slow at MiB sizes.
export const sameBytes = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
