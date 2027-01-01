# Preview3 Shim

[WebAssembly System Interface (WASI) Preview 3][wasi] implementations for NodeJS & browsers.

Similar to the [Preview 2 Shim][p2-shim], the P3 shim makes available WASI
interfaces for [WebAssembly Components][cm-book] that make use of them.

[wasi]: https://github.com/webassembly/wasi
[cm-book]: https://component-model.bytecodealliance.org/
[p2-shim]: https://www.npmjs.com/package/@bytecodealliance/preview2-shim

### Output flush and shutdown

Node.js and browser hosts can await `stdout._flush()` or `stderr._flush()` to drain
writes currently queued on that output destination. `cli._flush()` waits for both. These
helpers leave the component's stream readers open and do not wait for guest EOF.

Once a component has stopped producing output, hosts can call
`stdout._shutdown()` or `stderr._shutdown()` to close that output's host-owned
readers, finish its active transfers and await destination completion.
`cli._shutdown()` does this for both streams. The shared destinations remain
open. `jco run` calls this helper after a command returns.

On Node.js, completion waits for the writable's callbacks. In the browser, the
helpers invoke the existing output handler's flush operation. Buffered or
asynchronous browser sinks can optionally provide a drain acknowledgement as a
second argument to `_setStdout(handler, drain)` or `_setStderr(handler, drain)`:

```js
import * as cli from "@bytecodealliance/preview3-shim/cli";

// `sink` is the host's buffered output destination.
cli._setStdout({ write: (bytes) => sink.enqueue(bytes.slice()) }, () => sink.drain());
await cli.stdout._flush();
```

The drain callback must complete after previously queued output is delivered to
the sink, and reject on delivery failure. Existing one-argument setters and
stream-write completion behavior are unchanged. Without a drain callback,
browser flushing has the existing synchronous handler's guarantees; it does not
infer completion of asynchronous work hidden inside a custom handler.

WASI `exit` and `exitWithCode` still signal exit immediately; they do not flush or
shut down output. Node.js terminates the process; the browser shim throws its
component-exit signal. A custom host can explicitly await `cli._shutdown()`
before invoking exit or disposing its component.

A completed component-model stream write acknowledges a copy to the receiving
side, not a flush to the final output destination. These helpers drain data the
host has accepted, up to the destination's acknowledgement boundary. They do not
guarantee browser rendering or delivery of all guest output on an abrupt exit,
or implement a new guest stream-completion protocol. Producers must
stop writing before shutdown begins; new transfers started afterward are not
covered by that shutdown call.

### Per-instance CLI and filesystem

Generate a component factory with `jco transpile --instantiation async --no-wasi-shim`.
Create one `WASIShim` per guest and pass its imports to the factory. Each shim
provides the Preview 3 environment, stdin, stdout, stderr, filesystem types and
preopens. Supply any additional interfaces alongside them.

```js
import { WASIShim } from "@bytecodealliance/preview3-shim/instantiation";
import { instantiate } from "./guest.js";

const shim = new WASIShim({
  sandbox: { args: ["report"], env: { FORMAT: "text" } },
  initialCwd: "/",
});
try {
  const guest = await instantiate(undefined, shim.getImportObject());
  try {
    await guest.run.run();
    await shim.flush();
  } finally {
    guest._util.stop();
  }
} finally {
  await shim.shutdown();
}
```

Arguments, environment, stdin and preopens start empty. On Node, pass a
`Readable` as `stdin`, and a `Writable` as `stdout` or `stderr`. The default
output destinations are the process streams. Map guest paths to host directories
with `sandbox.preopens`. In browsers, pass Preview 2 stream handlers and a
`browserFilesystem: { adapter, preopens }`. An explicit `sandbox.preopens`
overrides the adapter's preopen mapping. Use a separate adapter per guest
when each guest owns its storage lifetime.

Each shim tracks its own output readers. After stopping a guest, await its
shim's `shutdown()` to drain output and dispose its filesystem. The caller
owns the output destinations. Transpiled bindings look up imports without a
`--map` entry by unversioned name, as `getImportObject()` returns them. For
versioned names, call `getImportObject({ asVersion: "0.3.0" })`. For mixed Preview 2 and Preview 3
components, give overlapping interfaces distinct module mappings.

### Directory mutation (Node.js)

By default the Node filesystem does not enforce the `mutate-directory`
descriptor flag: a directory opened without it can still be modified, and
`get-flags` reports the flag on every directory. Guests commonly open a
directory read-only and then create, rename or remove entries through it, as
POSIX allows, and enforcing the flag makes those calls fail.

> [!NOTE]
> This is a known gap: `wasi:filesystem` requires such operations to fail with
> `read-only`, and by default they succeed. Enforcement is left opt-in for
> compatibility with those guests.

Do not rely on a directory descriptor opened without `mutate-directory` being
read-only, ex: when one component hands it to another, unless enforcement is
enabled:

```js
import { WASIShim } from "@bytecodealliance/preview3-shim/instantiation";

const shim = new WASIShim({
  sandbox: { preopens: { "/data": "/tmp/guest-data" } },
  nodeFilesystem: { enableMutateDirectory: true },
});
```

With this option, preopens have `read` and `mutate-directory`, subject to host
permissions. Through a directory opened without `mutateDirectory: true`,
`create-directory-at`, `remove-directory-at`, `unlink-file-at`, `rename-at`,
`link-at`, `symlink-at`, `set-times`, `set-times-at`, and `open-at` with
`create`, `truncate`, `write` or `mutate-directory` fail with `read-only`.
`rename-at` and `link-at` check both directories. Everything opened through a
read-only directory is read-only too. On a file, `set-times` requires `write`.

Some toolchains request `mutate-directory` together with `write` when opening a
regular file. The request is checked against the parent directory like any
other, and the flag is then dropped from the file's descriptor, as it only
applies to directories.

For components using the global filesystem imports, pass the option as
`filesystem._setPreopens({ "/data": "/tmp/guest-data" }, { enableMutateDirectory: true })`.
`_addPreopen` takes the same options as its third argument and
`createFilesystem` as its second. The option is captured by each new preopen
and inherited by every descriptor opened through it. It does not change
existing descriptors or other filesystem instances.

These rules apply to the Node filesystem. In browsers, the filesystem adapter
passed as `browserFilesystem` defines its own behavior.

### Contribution

Unless you explicitly state otherwise, any contribution intentionally submitted
for inclusion in this project by you, as defined in the Apache-2.0 license,
shall be licensed as above, without any additional terms or conditions.

# License

This project is licensed under the Apache 2.0 license with the LLVM exception.
See [LICENSE](LICENSE) for more details.
