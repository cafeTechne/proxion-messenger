// Dedicated worker serving in-place OPFS stream sinks (see opfs-stream-sink.js).
import { createOpfsStreamHost } from './opfs-stream-sink.js';

const handle = createOpfsStreamHost();
let queue = Promise.resolve();

// Requests run one at a time so a block write and the next read never overlap.
self.onmessage = ({ data }) => {
    queue = queue.then(async () => {
        try {
            const result = await handle(data);
            const transfer = result?.bytes instanceof Uint8Array ? [result.bytes.buffer] : [];
            self.postMessage({ id: data?.id, ok: true, result }, transfer);
        } catch (error) {
            self.postMessage({ id: data?.id, ok: false, error: String(error?.message || error), name: error?.name || 'Error' });
        }
    });
};
