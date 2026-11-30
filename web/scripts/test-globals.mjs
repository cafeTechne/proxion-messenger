// Browser-facing fixtures supply navigator explicitly. Node 22 adds a getter
// for its own navigator; keep this test boundary writable as it was on Node 20.
Object.defineProperty(globalThis, 'navigator', {
    value: undefined, writable: true, configurable: true,
});
