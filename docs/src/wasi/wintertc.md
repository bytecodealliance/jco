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
import { console, flushOutput, URL } from '@bytecodealliance/jco-std/wintertc';

export const run = {
    async run(): Promise<void> {
        console.log(new URL('../b', 'https://example.com/a/').href);
        await flushOutput();
    },
};
```

Declare a world that has the WASI interfaces and the `jco:wintertc` interfaces your code uses (the
[table below](#whats-available) lists them). The `jco:wintertc` WIT ships with the package, in
`node_modules/@bytecodealliance/jco-std/wit/wintertc-0.1.0/`; copy it into your `wit/deps/`:

```wit
package example:app;

world app {
  include wasi:cli/imports@0.3.0;
  import jco:wintertc/url@0.1.0;
  export wasi:cli/run@0.3.0;
}
```

Build, compose and run:

```sh
jco componentize app.js --backend quickjs --wit wit --world-name app -o app.wasm
WASM=node_modules/@bytecodealliance/jco-std/wasm
wac plug app.wasm --plug $WASM/wintertc-url.wasm -o app.composed.wasm
wasmtime run -S p3=y -W component-model-async=y app.composed.wasm
```

Most APIs are compiled into your component. A few (`URL`, `URLPattern`, compression, non-UTF-8
text decoding and Web Crypto) call a separate component through a `jco:wintertc` interface, which
you compose with yours. The components are in the package's `wasm/` directory. They import only
WASI 0.3 interfaces (`wasi:cli`, `wasi:clocks` and `wasi:random`) that hosts provide, so composing
them adds no new requirements. Any host can also provide the `jco:wintertc` interfaces itself.

If you forget one, instantiation fails with an unsatisfied import:

```text
Error: failed to run main module `app.wasm`

Caused by:
    0: component imports instance `jco:wintertc/url@0.1.0`, but a matching implementation was not found in the linker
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
| `MessageChannel`, `MessagePort`, `MessageEvent`                                                                                                                                                               | Yes       | `postMessage()` needs the engine's `structuredClone`; without it, it throws `DataCloneError`                                                                                       |
| `structuredClone()`                                                                                                                                                                                           | No        | A faithful polyfill needs engine internals: copying every built-in type's internal state, and detecting values that can't be cloned. It has to come from the engine                |
| `Headers`                                                                                                                                                                                                     | Yes       |                                                                                                                                                                                    |
| `Request`, `Response`                                                                                                                                                                                         | Yes       | Compose with `wintertc-url.wasm` and `wintertc-encoding.wasm`                                                                                                                      |
| `fetch()`                                                                                                                                                                                                     | Yes       | Import `wasi:http/client@0.3.0`; compose with `wintertc-url.wasm` and `wintertc-encoding.wasm`                                                                                     |
| `FormData`, `Blob`, `File`                                                                                                                                                                                    | Yes       | Compose with `wintertc-encoding.wasm`                                                                                                                                              |
| `TextEncoder`, `TextDecoder`, `TextEncoderStream`, `TextDecoderStream`                                                                                                                                        | Yes       | Compose with `wintertc-encoding.wasm` (only non-UTF-8 decoding calls it)                                                                                                           |
| `CompressionStream`, `DecompressionStream`                                                                                                                                                                    | Yes       | Compose with `wintertc-compression.wasm`                                                                                                                                           |
| `ReadableStream`, `WritableStream`, `TransformStream`, their readers, writers and controllers, `ByteLengthQueuingStrategy`, `CountQueuingStrategy`                                                            | Yes       |                                                                                                                                                                                    |
| `URL`                                                                                                                                                                                                         | Yes       | Compose with `wintertc-url.wasm`                                                                                                                                                   |
| `URLSearchParams`                                                                                                                                                                                             | Yes       |                                                                                                                                                                                    |
| `URLPattern`                                                                                                                                                                                                  | Yes       | Compose with `wintertc-urlpattern.wasm`                                                                                                                                            |
| `crypto`, `Crypto`, `SubtleCrypto`, `CryptoKey`                                                                                                                                                               | Yes       | Compose with `wintertc-crypto.wasm`, even for `crypto.randomUUID()` alone                                                                                                          |
| `performance`, `Performance`                                                                                                                                                                                  | Yes       |                                                                                                                                                                                    |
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
- **`disposeCryptoKey()` (non-standard):** a key's material lives in the composed crypto component
  and is otherwise freed only when the key is garbage collected, which may be late or never.
  `disposeCryptoKey(key)` frees it right away, for components that create many short-lived keys.
- **`URLPattern`:** regular expression groups such as `/:id(\\d+)` don't use ECMAScript's regular
  expressions. Lookahead, lookbehind and backreferences are rejected as invalid patterns, and some
  escapes and character classes differ. Patterns without regular expression groups behave as
  specified. The tentative `URLPattern.compareComponent()` and `generate()` are not available.
- **`URL`:** parsing lags the standard in a few places: an opaque path's trailing spaces
  (`data:text  ?q`) are stripped rather than the last one percent-encoded, some `file:` URL edge
  cases differ, and some invalid Punycode (`xn--`) labels are accepted.
- **`CompressionStream`, `DecompressionStream`:** the `brotli` format is not supported. Data after
  the end of a compressed stream (including a second GZIP member) is an error.
- **Fetch:** there is no CORS, cache, cookie store or credentials handling, and only `http:` and
  `https:` URLs are fetched, as in other server-side runtimes.
- **State held by composed components:** compression streams, and a `TextDecoder` in the middle of
  a `{ stream: true }` sequence, keep state in their component until the stream ends, errors or is
  canceled. If one is dropped while still open, its state is freed when it is garbage collected, on
  engines that have `FinalizationRegistry`; otherwise it stays for the life of the component
  instance.

Each module's source documents its remaining deviations.

## Implementation notes

The separately composed parts are pure algorithms that need large, well-tested implementations:
URL parsing with IDNA, URL patterns, deflate, every WHATWG text encoding, and cryptography. They
are currently written in Rust, using established crates, built for the `wasm32-wasip3` target, and
live in their own Cargo workspace in `packages/jco-std/crates`. The `jco:wintertc` interfaces are plain records and numbers, so the
implementation behind them can change without changing the JavaScript side.

### Sizes and licences

Composition copies these components into your binary, so their licences travel with it. Measured
from a release build for `wasm32-wasip3`, not further optimized:

| Component                   | Size     | Gzipped | Crates linked in (licences)                                                                                                                                                                                                                                                          |
| --------------------------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `wintertc-url.wasm`         | 281 KiB  | 103 KiB | `url`, `idna`, `idna_adapter`, `form_urlencoded`, `percent-encoding`, `smallvec`, `utf8_iter` and others (MIT OR Apache-2.0); ICU4X `icu_normalizer`, `icu_properties` and their data and support crates (Unicode-3.0)                                                               |
| `wintertc-urlpattern.wasm`  | 1.28 MiB | 423 KiB | `urlpattern` (MIT); `regex`, `regex-automata`, `regex-syntax`, `serde` (MIT OR Apache-2.0); `aho-corasick`, `memchr` (Unlicense OR MIT); the `url` crates and ICU4X data as above                                                                                                    |
| `wintertc-compression.wasm` | 106 KiB  | 43 KiB  | `miniz_oxide` (MIT OR Zlib OR Apache-2.0), `adler2` (0BSD OR MIT OR Apache-2.0)                                                                                                                                                                                                      |
| `wintertc-encoding.wasm`    | 230 KiB  | 150 KiB | `encoding_rs` ((Apache-2.0 OR MIT) AND BSD-3-Clause), `cfg-if`, `scopeguard` (MIT OR Apache-2.0)                                                                                                                                                                                     |
| `wintertc-crypto.wasm`      | 356 KiB  | 116 KiB | RustCrypto `sha1`, `sha2`, `hmac`, `hkdf`, `pbkdf2`, `aes`, `ctr`, `ghash`, `p256`, `p384`, `rand_chacha` and their support crates (MIT OR Apache-2.0); `ed25519-dalek`, `x25519-dalek`, `curve25519-dalek`, `subtle` (BSD-3-Clause); `zerocopy` (BSD-2-Clause OR Apache-2.0 OR MIT) |

Every component also links Rust's standard library (MIT OR Apache-2.0) and `wit-bindgen`'s runtime
(Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT). The components' own code is under jco's
licence, Apache-2.0 WITH LLVM-exception.

### Building and testing

Building the components needs [rustup][rustup], which installs the Rust toolchain and the
`wasm32-wasip3` target that `crates/rust-toolchain.toml` names. With [`wasm-tools`][wasm-tools] on
the `PATH`, the build also checks that each component imports only WASI 0.3. The package's
`prepack` builds them, so the published package includes them. From `packages/jco-std`:

```sh
node scripts/build-wintertc-components.mjs        # all components, into wasm/
node scripts/build-wintertc-components.mjs url    # one component
pnpm run test:wintertc                            # unit tests, WPT and end-to-end tests
```

The tests run inside real componentize-qjs components under wasmtime, composed with these
components.

[ecma-429]: https://ecma-international.org/publications-and-standards/standards/ecma-429/
[wasm-tools]: https://github.com/bytecodealliance/wasm-tools
[rustup]: https://rustup.rs
