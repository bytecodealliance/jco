# jco-node-wasmtime

A Wasmtime 48 host for components that import `jco:node@0.1.0`.
Use it in a standalone Wasmtime application or as a native wasmCloud host plugin.

| Interface | Host behavior | Refusal without a grant |
| --- | --- | --- |
| `console` | Routes writes to the guest's WASI stdout and stderr. Reports terminal status and color depth using the guest's streams and environment. | Traps with `ERR_JCO_CONSOLE_ADAPTER_REQUIRED`. |
| `crypto-kdf` | Provides PBKDF2, HKDF, and scrypt. | Returns a coded `ERR_JCO_UNSUPPORTED_NODE_API` error. |

Grants are checked on each host call.
KDFs enforce Node argument ranges and host limits on key length and work.
The host limits PBKDF2 work and scrypt memory and work through `Limits::kdf`.
A process-wide semaphore bounds active derivations to the number of available cores.
A derivation that has started runs to completion if its guest is dropped.

## Embed in Wasmtime

Add `jco-node-wasmtime`, `wasmtime`, `wasmtime-wasi`, and `wasmtime-wasi-tls` to the application.
Use version 48 for the three Wasmtime crates.

```rust
use jco_node_wasmtime::{Capability, InstanceTemplate, NodeCtx, add_to_linker};
use wasmtime::{Engine, Store, component::Linker};
use wasmtime_wasi::WasiCtx;
use wasmtime_wasi_tls::WasiTlsCtxBuilder;

jco_node_wasmtime::init_crypto();
let engine = Engine::default();
let mut linker = Linker::new(&engine);
let mut config = InstanceTemplate::default();
config.grants.grant(Capability::Console);
wasmtime_wasi::p2::add_to_linker_async(&mut linker)?;
add_to_linker(&mut linker, NodeCtx::view)?;

let wasi = WasiCtx::builder().inherit_stdout().inherit_stderr().build();
let state = NodeCtx::new(&config, wasi, WasiTlsCtxBuilder::new().build());
let mut store = Store::new(&engine, state);
let instance = linker.instantiate_async(&mut store, &component).await?;
```

An application with its own Rustls provider can omit `init_crypto()`.
Create a `NodeCtx` for each store, or expose the same resource table and context through `NodeView` in a larger store.
Set the console environment and KDF limits in `InstanceTemplate`.
A component that imports additional WASI interfaces, such as WASI HTTP, needs their host implementations on the same linker.

## Register with wasmCloud

Register `JcoNode` as a `wash_runtime::plugin::HostPlugin` under `PLUGIN_ID`.
A workload can name its grants in `hostInterfaces`.

```yaml
hostInterfaces:
  - namespace: jco
    package: node
    interfaces: [console, crypto-kdf]
    version: 0.1.0
    config:
      deny: crypto-kdf
```

Use a comma-separated `deny` list to keep interfaces linked while refusing calls.
`deny: '*'` refuses all Node host calls, and a deny entry takes precedence over any grant.
Use `JcoNode::with_limits` to configure instance limits.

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
It starts Vitest, which componentizes the Jco console fixture and calls its exports in subprocesses with and without the console grant.
Run the harness on its own with `cargo test --locked --test test-jco-node-run`.
Set `JCO_DIR` to use a different built Jco checkout.
