# WASI Preview 1 shim

`@bytecodealliance/preview1-shim` runs core WebAssembly commands and reactors that import
`wasi_snapshot_preview1`. The package exports typed ES modules and has no runtime dependencies.
The default entry is a synchronous TypeScript host with an in-memory filesystem. It behaves the
same in browsers, Web Workers and Node.js, so one program runs unchanged everywhere, including
unit tests and server-side rendering. `@bytecodealliance/preview1-shim/browser` is an alias for
it. To give a guest real host directories on Node.js, import
`@bytecodealliance/preview1-shim/node` instead.

## Run a command

Each preopen is a directory tree. Strings become UTF-8 files, byte arrays become binary files,
and nested objects become directories. Each instance owns a copy of its initial files and input.
Use `readFile(mount, relativePath)` to retrieve an owned copy of a guest-written file, even after
the command has exited. Failures throw an `Error` with a Node-style `code` such as `ENOENT` or
`EISDIR`.

```js
import { WASI } from '@bytecodealliance/preview1-shim';

const chunks = [];
const wasi = new WASI({
    args: ['report', '/work/input.txt'],
    preopens: { '/work': { 'input.txt': 'hello\n', output: {} } },
    stdin: new Uint8Array(),
    stdout(bytes) {
        // The view is borrowed from guest memory for the duration of this call.
        chunks.push(bytes.slice());
    },
});
const module = await WebAssembly.compileStreaming(fetch('report.wasm'));
const instance = await WebAssembly.instantiate(module, wasi.getImportObject());
const exitCode = wasi.start(instance);
if (exitCode === 0) {
    console.log(new TextDecoder().decode(wasi.readFile('/work', 'output/report.csv')));
}
```

Stdin returns EOF when exhausted. The default output sinks decode UTF-8 incrementally
and print complete lines to the console. A command flushes its final unterminated line on exit.
A reactor holds that line until the host calls `wasi.flush()` or the guest closes the descriptor.

Each `WASI` object binds once to an instance exporting `memory`. For a command, `start(instance)`
invokes `_start` and returns its exit status. For a reactor, `initialize(instance)` invokes the
optional `_initialize` export. The host can then call the reactor's other exports.

## Native Node.js host

The `/node` entry wraps Node's built-in WASI implementation. Preopens map guest directory names
to host paths. Standard input, output, and error default to host descriptors 0, 1, and 2.
Arguments and environment variables default to empty. The example mounts the current directory
as `/work`. For host filesystem isolation considerations, see the
[Node WASI documentation](https://nodejs.org/api/wasi.html#security).

> [!NOTE]
> `node:wasi` is experimental, so Node prints an `ExperimentalWarning` when this entry loads.

```js
import { readFile } from 'node:fs/promises';
import { WASI } from '@bytecodealliance/preview1-shim/node';

const wasi = new WASI({
    args: ['report', '/work/input.txt'],
    env: { LANG: 'C' },
    preopens: { '/work': process.cwd() },
});
const { instance } = await WebAssembly.instantiate(
    await readFile('report.wasm'),
    wasi.getImportObject(),
);
const exitCode = wasi.start(instance);
```

The native host provides the same `start`, `initialize`, `getImportObject` and `flush` methods.
Its options follow `node:wasi`, so it has no `readFile`.

## In-memory host support

| Area                      | Behavior                                                                                                                                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Arguments and environment | UTF-8 pointer vectors, encoded once per instance                                                                                                                                                                                                          |
| Descriptors               | Scatter/gather and positioned I/O, seek, append, truncate, metadata, renumbering and rights reduction                                                                                                                                                     |
| Directories               | Preopens, directory cookies, hard links, relative symlinks, rename and removal. Lookups stay beneath the starting directory descriptor.                                                                                                                   |
| Clocks and randomness     | Realtime and monotonic clocks, secure random bytes through Web Crypto, including requests over 64 KiB                                                                                                                                                     |
| Polling                   | Immediate file and stdio readiness, per-event errors and clock deadlines. Future-only waits require a worker with shared memory and blocking Atomics enabled. A UI thread returns `ENOTSUP` when it would need to sleep.                                  |
| Other imports             | `sched_yield` succeeds. CPU-time clocks report the time elapsed since the `WASI` object was created, an upper bound on guest CPU time. Signals return `ENOSYS`. Socket calls return `EBADF` for unknown descriptors and `ENOTSOCK` for files and devices. |

## Tests

From the repository root, install workspace dependencies with pnpm. Set up Chrome and run the package checks.

```sh
export PUPPETEER_EXECUTABLE_PATH="$(node scripts/install-puppeteer.mjs)"
pnpm --filter @bytecodealliance/preview1-shim test
pnpm --filter @bytecodealliance/preview1-shim types:check
```

Puppeteer runs the browser tests in headless Chromium, covering a command, a reactor and a Web Worker.
You can also set `PUPPETEER_EXECUTABLE_PATH` to an existing Chromium executable.
The package tests also exercise the in-memory host under Node, host preopens on the native entry,
command and reactor lifecycles, memory growth, capability checks, and binary I/O. Each small
checked-in Wasm fixture has a matching WAT source. Regenerate one with
`wasm-tools parse input.wat -o input.wasm`.

### Conformance

CI runs the browser implementation under Node.js against 72 upstream Preview 1 guests written in AssemblyScript, C and Rust. Each guest starts with fresh memory and preopens. [WASI testsuite revision](https://github.com/WebAssembly/wasi-testsuite/tree/de056c60895ff589996da758c91200cda41feebe)

To reproduce, check out that revision, install its Python runner requirements, and build the shim. From the jco root, set `suite` to the checkout location and run the upstream harness.

```sh
python3 "$suite/test-runner/wasi_test_runner.py" \
    -r packages/preview1-shim/test/testsuite/adapter.py \
    -t "$suite"/tests/*/testsuite/wasm32-wasip1
```

## Related projects

- μWASI lets applications select the WASI features they need and supply custom handlers for standard I/O. [swiftwasm/uwasi](https://github.com/swiftwasm/uwasi)
- browser_wasi_shim exposes composable file descriptors for building browser hosts with in-memory files, preopened directories, and line-buffered console output. [bjorn3/browser_wasi_shim](https://github.com/bjorn3/browser_wasi_shim)
