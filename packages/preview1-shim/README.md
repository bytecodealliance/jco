# WASI Preview 1 shim

`@bytecodealliance/preview1-shim` runs core WebAssembly commands and reactors that import
`wasi_snapshot_preview1`. The package exports typed ES modules.
The default entry is a synchronous TypeScript host with an in-memory filesystem. It behaves the
same in browsers, Web Workers and Node.js, so one program runs unchanged everywhere, including
unit tests and server-side rendering. `@bytecodealliance/preview1-shim/browser` is an alias for
it. To give a guest real host directories on Node.js, import
`@bytecodealliance/preview1-shim/node` instead.

## Run a command

`WASIShim` takes the guest's arguments, environment variables and preopens in `sandbox`,
as the Preview 2 shim's `WASIShim` does, and standard I/O handlers at the top level.
Each preopen is a directory tree. Strings become UTF-8 files, byte arrays become binary files,
and nested objects become directories. Each instance owns a copy of its initial files and input.
Use `readFile(mount, relativePath)` to retrieve an owned copy of a guest-written file, even after
the command has exited. Failures throw an `Error` with a Node-style `code` such as `ENOENT` or
`EISDIR`.

```js
import { WASIShim } from '@bytecodealliance/preview1-shim';

const chunks = [];
const wasi = new WASIShim({
    sandbox: {
        args: ['report', '/work/input.txt'],
        preopens: { '/work': { 'input.txt': 'hello\n', output: {} } },
    },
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

Each `WASIShim` binds once to an instance exporting `memory`. For a command, `start(instance)`
invokes `_start` and returns its exit status. For a reactor, `initialize(instance)` invokes the
optional `_initialize` export. The host can then call the reactor's other exports.

## Node.js host directories

The `/node` entry runs the same host over `node:fs`, and does not use `node:wasi`.
Its configuration extends the default entry's: a `sandbox.preopens` entry that is a string
mounts that host directory, and one that is an object is an in-memory tree as before.
Standard input, output and error default to the process's descriptors 0, 1 and 2.
Arguments and environment variables default to empty.
The example mounts the current directory as `/work`.

Every path is resolved by the shared resolver one component at a time,
so a guest sees the same errors from host directories as from memory.
Lookups never leave the preopen, including through symlinks.
Node has no `openat`, so the host checks before each lookup that a directory descriptor
still resolves to the real path it was opened at, and refuses with `ENOTCAPABLE` if not.
A process that can rename directories under a preopen while the guest runs can still race a lookup.
Treat a host preopen as a convenience, not a sandbox boundary.

> [!NOTE]
> Node sets file times from a double number of seconds,
> so times set by a guest on host files are rounded to about a microsecond.

```js
import { readFile } from 'node:fs/promises';
import { WASIShim } from '@bytecodealliance/preview1-shim/node';

const wasi = new WASIShim({
    sandbox: {
        args: ['report', '/work/input.txt'],
        env: { LANG: 'C' },
        preopens: { '/work': process.cwd() },
    },
});
const { instance } = await WebAssembly.instantiate(
    await readFile('report.wasm'),
    wasi.getImportObject(),
);
const exitCode = wasi.start(instance);
```

Renames and file advice use `@bytecodealliance/jco-node-fs`, shared with the Preview 2 and 3 shims.
Without a prebuilt binary for the platform, renames fall back to `fs.renameSync` and advice is ignored.

## Storage adapters

The `filesystem` option adds preopens from storage the application chooses,
with the same adapter model as the Preview 2 and 3 shims.
An adapter's `getRoot(capability)` returns the directory to mount for each preopen.
Its names must not repeat those in `sandbox.preopens`.
Both entries export the adapters below.

- `InMemoryFilesystemAdapter` copies a directory tree when first mounted.
  Mounting the same tree object again, from any `WASIShim`, shares that live copy.
  `onChange` runs after each change.
- `OpfsFilesystemAdapter` keeps preopens in the browser's Origin Private File System.
  `loadOpfsCapability(handle)` loads a directory into memory first,
  so guest calls stay synchronous.
  Changes are written back once the guest returns to the event loop.
  `flush()` writes immediately; `dispose()` writes a final time and stops automatic writes.
  File contents, directories and symlinks persist; times and hard links do not.
  Symlinks are kept in `.__wasi_symlinks__.json` at the root, as the Preview 2 shim does.

```js
import {
    loadOpfsCapability,
    OpfsFilesystemAdapter,
    WASIShim,
} from '@bytecodealliance/preview1-shim';

const adapter = new OpfsFilesystemAdapter();
const directory = await (
    await navigator.storage.getDirectory()
).getDirectoryHandle('app', {
    create: true,
});
const wasi = new WASIShim({
    filesystem: { adapter, preopens: { '/data': await loadOpfsCapability(directory) } },
});
```

For other storage, implement `FilesystemAdapter` and return your own `DirectoryNode`.
The shim resolves every path, enforces rights and confinement, and checks error precedence,
so each `DirectoryNode` method handles one entry of that directory,
and each `FileNode` opens a `FileHandle` for reads and writes at an offset.
Throw `new WasiError(Errno.Perm)` and the like to report errors to the guest.
Nodes from different adapters, as told by their `backend`, cannot be linked or renamed into each other.
The [key-value test adapter](./test/fixtures/key-value-adapter.js) is a complete example:
flat directories whose files live in a `Map`.
It is test code, not a supported package.

## Host support

| Area                      | Behavior                                                                                                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Arguments and environment | UTF-8 pointer vectors, encoded once per instance                                                                                                                                                                                                                                                                   |
| Descriptors               | Scatter/gather and positioned I/O, seek, append, truncate, metadata, renumbering and rights reduction                                                                                                                                                                                                              |
| Directories               | Preopens, directory cookies, hard links, relative symlinks, rename and removal. Lookups stay beneath the starting directory descriptor.                                                                                                                                                                            |
| Clocks and randomness     | Realtime and monotonic clocks, secure random bytes through Web Crypto, including requests over 64 KiB                                                                                                                                                                                                              |
| Polling                   | Immediate file and stdio readiness, per-event errors and clock deadlines. Future-only waits require a worker with shared memory and blocking Atomics enabled. A UI thread returns `ENOTSUP` when it would need to sleep.                                                                                           |
| Other imports             | `sched_yield` succeeds. In-memory CPU-time clocks report the time elapsed since the `WASIShim` was created, an upper bound on guest CPU time. The `/node` entry reports the process's CPU time. Signals return `ENOSYS`. Socket calls return `EBADF` for unknown descriptors and `ENOTSOCK` for files and devices. |

## Tests

From the repository root, install workspace dependencies with pnpm. Set up Chrome and run the package checks.

```sh
export PUPPETEER_EXECUTABLE_PATH="$(node scripts/install-puppeteer.mjs)"
pnpm --filter @bytecodealliance/preview1-shim test
pnpm --filter @bytecodealliance/preview1-shim types:check
```

Puppeteer runs the browser tests in headless Chromium, covering a command, a reactor and a Web Worker.
You can also set `PUPPETEER_EXECUTABLE_PATH` to an existing Chromium executable.
The package tests also run every path error case on both memory and host directories,
check that host lookups stay below their directory descriptor, and cover the process's stdio,
command and reactor lifecycles, memory growth, capability checks, and binary I/O. Each small
checked-in Wasm fixture has a matching WAT source. Regenerate one with
`wasm-tools parse input.wat -o input.wasm`.

### Conformance

CI runs 72 upstream Preview 1 guests written in AssemblyScript, C and Rust against both the in-memory host and host directories under Node.js, as parallel jobs on every change. Each guest starts with fresh memory and preopens. [WASI testsuite revision](https://github.com/WebAssembly/wasi-testsuite/tree/de056c60895ff589996da758c91200cda41feebe)

To reproduce, check out that revision, install its Python runner requirements, and build the shim. From the jco root, set `suite` to the checkout location and run the upstream harness.

```sh
python3 "$suite/test-runner/wasi_test_runner.py" \
    -r packages/preview1-shim/test/testsuite/adapter.py \
    -t "$suite"/tests/*/testsuite/wasm32-wasip1
```

To run against host directories, set `PREVIEW1_HOST=node` and add
`-e packages/preview1-shim/test/testsuite/node-expectations.toml`.
Three timestamp tests expect nanosecond precision that Node's `fs` API cannot set.

## Related projects

- μWASI lets applications select the WASI features they need and supply custom handlers for standard I/O. [swiftwasm/uwasi](https://github.com/swiftwasm/uwasi)
- browser_wasi_shim exposes composable file descriptors for building browser hosts with in-memory files, preopened directories, and line-buffered console output. [bjorn3/browser_wasi_shim](https://github.com/bjorn3/browser_wasi_shim)
