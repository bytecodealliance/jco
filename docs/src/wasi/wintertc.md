# WinterTC APIs for WASI 0.3 components

`@bytecodealliance/jco-std` provides polyfills for the [WinterTC Minimum Common API][ecma-429]
(ECMA-429), for JavaScript engines in WASI 0.3 components that don't have these APIs built in, such
as QuickJS in `jco componentize --backend quickjs`. ECMAScript itself, and anything only an engine
can provide, is the engine's job.

The polyfills are ES module exports for now (they don't install globals). They call WASI directly,
so they work with any toolchain that follows the types `jco guest-types` generates.

> [!NOTE]
> The WinterTC implementation is under active development. Module paths, the `jco:wintertc`
> interfaces and the component sizes below may still change.

## Using it

Import what you need:

```ts
import { TextDecoder } from '@bytecodealliance/jco-std/wintertc';

export function decode(bytes: Uint8Array): string {
    return new TextDecoder('windows-1252').decode(bytes);
}
```

Declare a world that has the WASI interfaces and the `jco:wintertc` interfaces your code uses (the
[table below](#whats-available) lists them). The `jco:wintertc` WIT ships with the package, in
`node_modules/@bytecodealliance/jco-std/wit/wintertc-0.1.0/`; copy it into your `wit/deps/`, next to
the WASI 0.3 packages:

```wit
package example:app;

world app {
  include wasi:cli/imports@0.3.0;
  import jco:wintertc/encoding@0.1.0;
  export decode: func(bytes: list<u8>) -> string;
}
```

Build, compose and run:

```sh
jco componentize app.js --backend quickjs --wit wit --world-name app -o app.wasm
WASM=node_modules/@bytecodealliance/jco-std/wasm
wac plug app.wasm --plug $WASM/wintertc-encoding.wasm -o app.composed.wasm
wasmtime run -S p3=y -W component-model-async=y --invoke 'decode([128, 65])' app.composed.wasm
```

`jco componentize` keeps every import of the modules it loads, and the package's index loads all of
them. So if your world doesn't import every `jco:wintertc` interface, either pass `--bundle`, which
drops the modules you don't use, or import from the modules you need, such as
`@bytecodealliance/jco-std/wintertc/base64`. The other modules are `abort`, `console`, `crypto`,
`dom-exception`, `encoding`, `events`, `messaging`, `microtask`, `navigator`, `performance`,
`random`, `report-error`, `subtle-crypto` and `timers`. Only `encoding` (`jco:wintertc/encoding`)
and `crypto` and `subtle-crypto` (`jco:wintertc/crypto`) have such imports. `TextDecoder` always needs
its import, even if you only decode UTF-8.

> [!NOTE]
> Module top-level code runs while the component is built, when imports can't be called. You can
> create a `TextDecoder` for any encoding there, but only decode UTF-8 with it. Likewise, create
> events, event targets and abort controllers there if you like, but don't start timers or read
> `performance`: a clock read during the build isn't valid when the component runs. Call `crypto`
> methods only once the component runs, too: they all need `wasi:random` or the host's
> `jco:wintertc/crypto`.

Most APIs are compiled into your component. Non-UTF-8 text decoding calls a separate component
through the `jco:wintertc/encoding` interface, which you compose with yours. It is in the package's
`wasm/` directory and imports only WASI 0.3 interfaces (`wasi:cli`, `wasi:clocks` and `wasi:random`)
that hosts provide, so composing it adds no new requirements. A host can also provide the interface
itself.

### Web Crypto comes from the host

Code inside a component can't keep key material from the rest of the component, and can't promise
constant-time arithmetic, so the package contains no cryptography. `SubtleCrypto` and `CryptoKey`
check and convert their arguments as the Web Crypto specification says, and call
`jco:wintertc/crypto`, which the host has to provide. Keys are resources of that interface: the host
creates them and keeps their material, and a component that doesn't export a key never has its
bytes. Key material passes through the component only in `importKey()` and `exportKey()`, and in
`wrapKey()` and `unwrapKey()`, which export and import.

`jco-std` has an implementation for Node.js, on `node:crypto`:
`@bytecodealliance/jco-std/wintertc/host/node/crypto`. `jco transpile` and `jco run` map the
interface to it unless you map it yourself:

```sh
jco run app.wasm
jco transpile app.wasm -o out --map 'jco:wintertc/crypto@0.1.0=./my-crypto.js'
```

A Wasmtime embedding gets the interface from the [`jco-node-wasmtime`][jco-node-wasmtime] crate,
which adds it to a linker and gives the same results. Other hosts need their own implementation of
`wit/wintertc-0.1.0/crypto.wit`; the `wasmtime` command has none. If you only need `crypto.getRandomValues()` or `crypto.randomUUID()`, import them
as functions from `@bytecodealliance/jco-std/wintertc/random` instead, which needs only
`wasi:random`.

If you forget one, instantiation fails with an unsatisfied import:

```text
Error: failed to run main module `app.wasm`

Caused by:
    0: component imports instance `jco:wintertc/encoding@0.1.0`, but a matching implementation was not found in the linker
```

## What's available

"Yes" means jco-std provides it. Where a row needs more than `wasi:cli/imports@0.3.0` (clocks,
random, stdout and stderr), the notes say what to import and compose.

| Interface or member                                                                                                                                                                                           | Available | Notes                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AbortController`, `AbortSignal`                                                                                                                                                                              | Yes       |                                                                                                                                                                                    |
| `Event`, `EventTarget`, `CustomEvent`, `ErrorEvent`                                                                                                                                                           | Yes       |                                                                                                                                                                                    |
| `PromiseRejectionEvent`                                                                                                                                                                                       | Yes       | Never fired: detecting unhandled rejections needs the engine                                                                                                                       |
| `DOMException`                                                                                                                                                                                                | Yes       |                                                                                                                                                                                    |
| `MessageChannel`, `MessagePort`, `MessageEvent`                                                                                                                                                               | Yes       | `postMessage()` throws on componentize-qjs, which has no `structuredClone`; see [below](#differences-from-the-standards)                                                           |
| `structuredClone()`                                                                                                                                                                                           | No        | A faithful polyfill needs engine internals: copying every built-in type's internal state, and detecting values that can't be cloned. It has to come from the engine                |
| `TextEncoder`, `TextDecoder`                                                                                                                                                                                  | Yes       | Compose with `wintertc-encoding.wasm` (only non-UTF-8 decoding calls it)                                                                                                           |
| `performance`, `Performance`                                                                                                                                                                                  | Yes       |                                                                                                                                                                                    |
| `crypto`, `Crypto`, `SubtleCrypto`, `CryptoKey`                                                                                                                                                               | Yes       | Needs `jco:wintertc/crypto` from the host; see [above](#web-crypto-comes-from-the-host)                                                                                            |
| `console`                                                                                                                                                                                                     | Yes       | Commands await `flushOutput()` before returning; see [below](#differences-from-the-standards)                                                                                      |
| `setTimeout()`, `setInterval()`, `clearTimeout()`, `clearInterval()`                                                                                                                                          | Yes       | String handlers aren't supported                                                                                                                                                   |
| `queueMicrotask()`, `reportError()`                                                                                                                                                                           | Yes       | Errors are reported to `errorTarget()` and stderr, as there is no global object                                                                                                    |
| `atob()`, `btoa()`                                                                                                                                                                                            | Yes       |                                                                                                                                                                                    |
| `navigator.userAgent`                                                                                                                                                                                         | Yes       |                                                                                                                                                                                    |
| `globalThis`                                                                                                                                                                                                  | No        | Part of ECMAScript, so the engine's job                                                                                                                                            |
| `self`, `onerror`, `onunhandledrejection`, `onrejectionhandled`                                                                                                                                               | No        | The polyfills are module exports and install nothing on the global object yet. `onunhandledrejection` and `onrejectionhandled` also need the engine to report unhandled rejections |
| `WebAssembly` (`Module`, `Instance`, `Memory`, `Table`, `Global`, `Tag`, `Exception`, the error classes, `compile()`, `instantiate()`, `validate()`, `JSTag`, `compileStreaming()`, `instantiateStreaming()`) | No        | Polyfilling it would mean shipping a WebAssembly engine inside the component. It has to come from the engine                                                                       |

## Differences from the standards

- **`flushOutput()` (non-standard):** exported next to `console`, it resolves once all `console`
  output written so far has reached the host. It exists because WASI 0.3 stdout and stderr are
  asynchronous streams, so the synchronous `console` methods can only queue output, and a host may
  stop a command as soon as its `wasi:cli/run` export returns (`wasmtime run` does), dropping
  output it hasn't read yet. Await it before `run` returns. HTTP handlers under `wasmtime serve`
  don't need it: the host keeps running pending work after the handler returns.
- **`errorTarget()` (non-standard):** HTML fires an `error` event at the global object for each
  reported exception, and the polyfills install nothing there. `errorTarget()` returns the
  `EventTarget` that receives those events instead (from `reportError()`, event listeners,
  microtasks, timers and message handlers); `preventDefault()` suppresses the console output.
- **`postMessage()` needs `structuredClone()`:** a `MessagePort` copies each message with the
  engine's global `structuredClone()`, which can't be polyfilled faithfully. componentize-qjs (as of
  0.6) doesn't have it, so there `postMessage()` always throws a `DataCloneError` `DOMException` and
  no message is ever delivered. The classes can still be constructed, and `MessageEvent` works. On
  engines that have `structuredClone()`, messages are delivered and `ArrayBuffer`s can be
  transferred; transferring a `MessagePort` isn't supported.
- **`Event.timeStamp`** is the time of the event's first dispatch (or of the first read, if earlier),
  not of its creation, so that events can be created at module scope.
- **Web Crypto algorithms and limits are the host's.** The polyfill asks for SHA-1 and SHA-2,
  HMAC, HKDF, PBKDF2, AES-GCM, ECDSA on P-256 and P-384, Ed25519 and X25519, with keys in the `raw`
  and `jwk` formats. A host may limit what it accepts, such as the length of an AES-GCM `iv`; what
  it refuses rejects with `OperationError` or `NotSupportedError`.
- **`disposeCryptoKey()` (non-standard):** a key's material lives in the host and is otherwise
  freed only when the key is garbage collected, which may be late or never.
  `disposeCryptoKey(key)` frees it right away, for components that create many short-lived keys.
- **State held by composed components:** a `TextDecoder` in the middle of a `{ stream: true }`
  sequence keeps state in the encoding component until the sequence ends. If the decoder is dropped
  first, its state is freed when it is garbage collected, on engines that have
  `FinalizationRegistry`; otherwise it stays for the life of the component instance.

Each module's source documents its remaining deviations.

## Implementation notes

The separately composed parts are pure algorithms that need large, well-tested implementations, such
as every WHATWG text encoding. They are currently written in Rust, using established crates, built
for the `wasm32-wasip3` target, and live in jco's Cargo workspace as `crates/jco-wintertc-*`. The
`jco:wintertc/encoding` interface is plain records and numbers, so the implementation behind it can
change without changing the JavaScript side. Cryptography is not one of these parts: it is the
host's (see [above](#web-crypto-comes-from-the-host)).

### Sizes and licences

Composition copies these components into your binary, so their licences travel with it. Measured
from a release build for `wasm32-wasip3`, not further optimized:

| Component                | Size    | Gzipped | Crates linked in (licences)                                                                      |
| ------------------------ | ------- | ------- | ------------------------------------------------------------------------------------------------ |
| `wintertc-encoding.wasm` | 235 KiB | 152 KiB | `encoding_rs` ((Apache-2.0 OR MIT) AND BSD-3-Clause), `cfg-if`, `scopeguard` (MIT OR Apache-2.0) |

Every component also links Rust's standard library (MIT OR Apache-2.0) and `wit-bindgen`'s runtime
(Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT). The components' own code is under jco's
licence, Apache-2.0 WITH LLVM-exception.

### Building and testing

Building the components needs [rustup][rustup], which installs the Rust toolchain and the
`wasm32-wasip3` target that the repository's `rust-toolchain.toml` names. With
[`wasm-tools`][wasm-tools] on the `PATH`, the build also checks that each component imports only
WASI 0.3. The package's `prepack` builds them, so the published package includes them. From
`packages/jco-std`:

```sh
node scripts/build-wintertc-components.mjs           # all components, into wasm/
node scripts/build-wintertc-components.mjs encoding  # one component
pnpm run test:wintertc                               # unit tests and WPT
```

The tests run inside real componentize-qjs components, composed with these components. They run
under wasmtime, except those that use Web Crypto, which run in Node.js with `jco run` and the
package's Node.js implementation of `jco:wintertc/crypto`.

[jco-node-wasmtime]: https://github.com/bytecodealliance/jco/tree/main/crates/jco-node-wasmtime
[ecma-429]: https://ecma-international.org/publications-and-standards/standards/ecma-429/
[wasm-tools]: https://github.com/bytecodealliance/wasm-tools
[rustup]: https://rustup.rs
