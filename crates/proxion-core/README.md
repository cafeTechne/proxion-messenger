# proxion-core

The Rust security core shared by the desktop app and, through Python bindings
(next step), the gateway. It implements the formats the gateway already writes,
byte for byte:

- `pq_kem`: the MLKEM1024-P384 hybrid KEM (keys from a 32-byte seed).
- `vault`: the `device2` and transfer KEKs, DEK subkeys, PXS1 sealed data and
  name-bound sealed files.
- `envelope`: the PXE1 relay envelope (seal, open, the strict outer parse)
  and the per-contact admission tag.
- `descriptor`: signed inbound key descriptors (version 2) and the ML-DSA-87
  key binding (version 2).

The formats are specified in [docs/RELAY_ENVELOPE.md](../../docs/RELAY_ENVELOPE.md)
and [docs/AT_REST_DESKTOP.md](../../docs/AT_REST_DESKTOP.md). The Python modules in
`proxion-messenger-core` are the reference; the vectors in
`proxion-messenger-core/tests/vectors/` are shared by both.

Cryptography comes from [aws-lc-rs](https://github.com/aws/aws-lc-rs) (AWS-LC),
through its stable API only. ML-DSA-87 signs with the empty context; the
domain is the prefix of each signed message. Secret buffers are wiped on drop.
Every failure to open an envelope or sealed file is one opaque error.

## Tests

```
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
```

`cargo test` reproduces the shared vectors and runs seeded mutation loops over
every parser. The cross-check against the Python reference, in both
directions:

```
cargo build --release --example compat
cd ../../proxion-messenger-core
PROXION_RUST_COMPAT=../crates/proxion-core/target/release/examples/compat \
  pytest -q tests/test_rust_core_compat.py
```

## Building

A C compiler is enough on Linux and macOS; AWS-LC is built from the bundled
source. On Windows x86-64 the crate uses AWS-LC's prebuilt NASM objects, so
NASM is optional. CMake is used only as a fallback.

### FIPS module

`--features fips` builds against the FIPS 140-3 validated AWS-LC module
(`aws-lc-fips-sys`) instead, for aws-lc-rs and for the two functions in
`src/ffi.rs`. It needs CMake and Go. It is not the default build yet; CI
builds and tests it on Linux (the `rust-core-fips` job):

```
cargo test --locked --features fips
```
