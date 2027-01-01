# jco-node-wasmtime

Adds `jco:node@0.1.0` to a Wasmtime 51 embedding, for running components that use Node.js builtins, and `jco:wintertc/crypto@0.1.0`, for components that use `crypto.subtle` from jco-std's WinterTC APIs.
Like `wasmtime-wasi`, it is a library for an existing embedding, not a runtime of its own.

| Interface | Behavior | Refusal without a grant |
| --- | --- | --- |
| `console` | Routes writes to the guest's WASI stdout and stderr. Reports terminal status and color depth using the guest's streams and environment. | Traps with `ERR_JCO_CONSOLE_ADAPTER_REQUIRED`. |
| `crypto-kdf` | Provides PBKDF2, HKDF, and scrypt. | Returns a coded `ERR_JCO_UNSUPPORTED_NODE_API` error. |
| `zlib` | Provides the zlib, gzip, Brotli, and Zstandard codecs, one-shot and streaming, and CRC-32. | Returns a coded `ERR_JCO_ZLIB_ADAPTER_REQUIRED` error. |
| `jco:wintertc/crypto` | Provides Web Crypto: SHA-1 and SHA-2, HMAC, HKDF, PBKDF2, AES-GCM, ECDSA on P-256 and P-384, Ed25519, and X25519. Grant it as `Capability::WebCrypto`. | Returns a `NotSupportedError`. |

Grants are checked on each host call.
KDFs enforce Node argument ranges and the limits in `Limits::kdf`, which bound key length, PBKDF2 work, and scrypt memory and work.
A derivation that has started runs to completion, even if its guest is dropped.
A `KdfPool` bounds how many run at once, by default one pool for the process with half its cores and at most eight.
Give each tenant its own pool with `NodeCtx::with_kdf_pool` to keep one from holding up another.

Web Crypto keys stay in the host: the guest holds resources, and a key created as non-extractable is never returned.
`Limits::web_crypto` bounds how many keys an instance holds and how long a secret key is, and PBKDF2 is held to `Limits::kdf` and runs in the `KdfPool`.
Results match jco-std's Node.js host, except that an AES-GCM `iv` must be 12, 16, or 32 bytes.
The interface's functions are synchronous, so it also links into an embedding that runs WASI 0.3 components.

Compression enforces Node argument ranges and the limits in `Limits::zlib`, which bound what one call returns, how many streams an instance holds open, and the size of a stream's window and buffer.
It runs on Tokio's blocking threads, and a call that has started runs to completion.
Compressed bytes can differ from Node's, but each side decompresses the other's output.
`params` on an open deflate stream applies the new level but not the strategy, which only affects how well data compresses.

## Add to an embedding

Keep a `NodeCtx` in the store, implement `NodeView`, and add the interfaces to the linker.

```rust
use jco_node_wasmtime::{Capability, NodeCtx, NodeCtxView, NodeView, add_to_linker};
use wasmtime::component::ResourceTable;
use wasmtime_wasi::WasiCtx;

struct State {
    table: ResourceTable,
    wasi: WasiCtx,
    node: NodeCtx,
}

impl NodeView for State {
    fn node(&mut self) -> NodeCtxView<'_> {
        NodeCtxView { ctx: &mut self.node, wasi: &mut self.wasi, table: &mut self.table }
    }
}

add_to_linker(&mut linker)?;

let state = State {
    table: ResourceTable::new(),
    wasi: WasiCtx::builder().inherit_stdio().build(),
    node: NodeCtx::new([Capability::Console].into_iter().collect()),
};
```

`NodeCtx::default()` grants nothing, and `NodeCtx::with_limits` overrides the limits.
The functions are async, so instantiate and call components with Wasmtime's async methods.
Other imports are the embedder's to link: components built by Jco also need WASI and, unless built with `--disable http`, WASI HTTP, from `wasmtime-wasi` and `wasmtime-wasi-http`.

## Build and test

Use Rust 1.98 or newer, Node.js 24, pnpm, and a C compiler.
The conformance harness uses Unix file descriptors for guest sessions.
From the Jco repository root, install and build the JavaScript tooling.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@bytecodealliance/jco' run build:ts
cd crates/jco-node-wasmtime
npm ci --no-audit --no-fund
cargo test --locked
```

`test-jco-node-run` is the Cargo integration-test target for the conformance harness.
It starts Vitest, which componentizes the `node:console`, `node:crypto`, `node:zlib`, and Web Crypto fixtures and calls their exports in subprocesses with and without grants.
Run the harness on its own with `cargo test --locked --test test-jco-node-run`.
Set `JCO_DIR` to use a different built Jco checkout.
