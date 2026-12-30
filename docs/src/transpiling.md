# Transpiling

Components can be transpiled in two separate modes:

* ESM Integration (default)
* [Instantiation](#instantiation) - async or sync

Components can also be [streamed](#streaming) at runtime, without a build step.

When using the default direct ESM transpilation mode, the output file is a JavaScript module, which imports the component imports,
and exports the component exports.

[Instantiation mode](#instantiation) allows dynamically providing the imports for the component instantiation, as well as for instantiating a component multiple times.

For the default output, you will likely want to ensure there is a package.json file with a `{ "type": "module" }` set for Node.js ES module support (although this is not needed for browser module loading or JS build tooling).

<!-- toc -->

## Usage

To transpile a component into JS:

```
jco transpile component.wasm -o out-dir
```

The resultant file can be imported providing the bindings of the component as if it were imported directly:

app.js
```
import { fn } from './out-dir/component.js';

fn();
```

Imports can be remapped using the `--map` flag, or to provide imports as an argument use the `--instantiation` option.

Components relying on WASI bindings will contain external WASI imports, which are automatically updated
to the `@bytecodealliance/preview2-shim` package. This package can be installed from npm separately for
runtime usage. This shim layer supports both Node.js and browsers.

Rust callers can select the same binding options with
`config::presets::jco_transpile`. The preset tracks CLI and `jco-transpile` defaults,
which may change even in a patch release. See the
[Rust crate's usage example](https://github.com/bytecodealliance/jco/blob/main/crates/js-component-bindgen/README.md#using-the-jco-cli-defaults-from-rust).

## Options

Options include:

* `--name`: Give a custom name for the component JS file in `out-dir/[name].js`
* `--minify`: Minify the component JS
* `--eager-compile` adds a file-wide compile hint to the generated JavaScript entry module. Supporting browsers can spend more time importing the module and less time compiling functions during the first call. This can reduce first-interaction latency when an application imports a component ahead of use. If the application imports and calls the component together, measure both steps. The option also works with `--minify`. [V8 compile hints](https://v8.dev/blog/explicit-compile-hints)
* `--optimize`: Runs the internal core Wasm files through Binaryen for optimization. Optimization options can be passed with a `-- <binaryen options>` flag separator.
* `--tla-compat`: Instead of relying on top-level-await, requires an `$init` promise to be imported and awaited first.
* `--js`: Converts core Wasm files to JavaScript for environments that don't even support core Wasm.
* `--base64-cutoff=<number>`: Sets the maximum number of bytes for inlining Wasm files into the JS using base64 encoding. Set to zero to disable base64 inlining entirely.
* `--core-compression-cutoff=<number>`: Compresses core Wasm files of at least this many bytes with gzip when they are written as separate files. Set to zero (the default) to disable compression. Base64-inlined modules stay uncompressed. See [Compressed core modules](#compressed-core-modules).
* `--no-wasi-shim`: Disable the WASI shim mapping to `@bytecodealliance/preview2-shim`.
* `--map`: Provide custom mappings for world imports. Supports both wildcard mappings (`*` similarly as in the package.json "exports" field) as well as `#` mappings for targetting exported interfaces. For example, the WASI mappings are internally defined with mappings like `--map wasi:filesystem/*=@bytecodealliance/preview2-shim/filesystem#*` to map `import as * filesystem from 'wasi:filesystem/types'` to `import { types } from '@bytecodealliance/preview2-shim/filesystem`.
* `--no-nodejs-compat`: Disables Node.js compat in the output to load core Wasm with FS methods.
* `--instantiation [mode]`: Instead of a direct ES module, export an `instantiate` function which can take the imports as an argument instead of implicit imports. The `instantiate` function can be async (with `--instantiation` or `--instantiation async`), or sync (with `--instantiation sync`).
* `--cm-runtime-es-module <base>`: Select an experimental API-v1 Component Model runtime package or directory base. Bindings import named exports from `<base>/runtime` and `<base>/intrinsics/resource`; directory and file/HTTP(S) URL bases append `.js`. Relative bases resolve from the generated bindings. Install the runtime alongside the generated component; omitting this option bundles jco's own runtime into the bindings, which then import no runtime. The current operation is `tableGet(context, table, handle)`. Legacy provider files such as `./provider.js` must migrate to a directory base. See the [runtime contract](https://github.com/bytecodealliance/jco/blob/main/packages/jco-cm-runtime/docs/runtime.md).
* `--cm-runtime-target current|compatible` selects the operations generated code calls. Use `current` for the matching runtime build and `compatible` for the baseline API-v1 modules. Pin the installed package or deployment URL independently. See the [provider targets](https://github.com/bytecodealliance/jco/blob/main/packages/jco-cm-runtime/docs/runtime.md#selecting-a-provider-target).
* `--cm-runtime-sync-imports`: Select the checked synchronous-import extension for a custom runtime package or directory that provides `intrinsics/sync`. The standard checked runtime package enables it automatically.
* `--valid-lifting-optimization`: Internal validations are removed assuming that core Wasm binaries are valid components, providing a minor output size saving.
* `--flags-as-bigint`: Represents WIT flags as `bigint` values and exports named flag constants. By default, flags remain objects of booleans for backwards compatibility.
* `--variants-inline-cases`: Inlines WIT variant cases in their discriminated unions instead of exporting a named interface for every case. The named interfaces remain the default for backwards compatibility.
* `--use-namespace-objects`: Exports namespace objects for WIT enums, flags, and variants. This implies `--flags-as-bigint` and cannot be combined with `--variants-inline-cases`.
* `--enum-values-screaming-snake-case`: Represents WIT enum values as `SCREAMING_SNAKE_CASE` strings instead of their original kebab-case names.
* `--no-perf-sync-fast-path`: Create a Component Model task for every call of a synchronous export or import. By default, a component of one instance that uses no asynchronous function, stream, future, JSPI import or export, call tracking or `--js` calls them without one; other components are generated the same either way. See [Sync fast path](./advanced/performance/sync-fast-path.md).
* `--tracing`: Emit tracing calls for all function entry and exits.
* `--call-tracking`: Emit optional invocation handles to observe selected guest execution. See [Tracking individual calls](./advanced/call-tracking.md).
* `--no-component-error-wrapping`: Throw the lifted error payload directly for a top-level `result::err` instead of wrapping it in a generated `ComponentError`. Jco preserves wrapping by default for compatibility.
* `--no-namespaced-exports`: Removes exports of the type `test as "test:flavorful/test"` which are not compatible with typescript
* `--multi-memory`: Keep the core Wasm that copies values between the components of a composed component as it is, which needs WebAssembly multi-memory in the engine. Calls between components are several times faster with it. See [Calls between components](#calls-between-components).

* `--async-mode [mode]`: EXPERIMENTAL: For the component imports and exports, functions and methods on resources can be specified as `async`. The only option is `jspi` (JavaScript Promise Integration).
* `--async-imports <imports...>`: EXPERIMENTAL: Specify the component imports as `async`. Used with `--async-mode`.
* `--async-exports <exports...>`: EXPERIMENTAL: Specify the component exports as `async`. A top-level WIT function such as `run-command` can also be selected by its JavaScript name, `runCommand`. Used with `--async-mode`.

### Calls between components

A component built from several components keeps one memory per component.
A value passed from one to another is copied between their memories by an adapter,
a core Wasm module that uses both memories at once.
That takes the WebAssembly [multi-memory](https://github.com/WebAssembly/multi-memory) feature.

By default Jco rewrites each adapter to use a single memory, so that the output runs on engines without multi-memory.
Every load or store on the other memory becomes a call to a JavaScript function,
one per number copied.
Lists of numbers and of records pay the most; strings are copied as a whole and are hardly affected.

`--multi-memory` emits the adapters unchanged, which makes passing a list of numbers between components several times faster,
and more so the longer the list.
To measure the difference for an engine, run `packages/jco-transpile/bench/perf-experiments/composed.mjs`,
which that directory's README describes.

Use the flag when every engine that runs the output supports multi-memory.
According to the [WebAssembly feature table](https://webassembly.org/features/) at the time of writing,
Chrome 120, Firefox 125, Node.js 22 and Deno 1.38 do, and Safari is not listed.
Output transpiled with the flag fails to compile on an engine without the feature.
Components that are not composed of others have no adapter, and the flag changes nothing for them.

## Compressed core modules

Large core Wasm modules can exceed the file size limit of a static host. Gzip makes these files much smaller.

```
jco transpile component.wasm -o out --core-compression-cutoff 1000000
```

Jco writes each core module of at least 1000000 bytes as `<name>.coreN.wasm.gz`. The generated code fetches the file, decompresses it, and compiles it as a stream.

* The option applies only to core modules that jco writes as separate files. It does not change modules that `--base64-cutoff` inlines.
* With `--instantiation`, jco gives `getCoreModule` the `.gz` file name. The loader that you provide must decompress the file.
* In Node.js, the generated code uses `node:zlib`. In browsers, it uses `DecompressionStream('gzip')`, which needs Chrome 80, Firefox 113, Safari 16.4, or later.
* The generated loader reads the first bytes of the file to find the format. It decompresses gzip files and compiles other bytes as they are. Use this to serve files that the host already decoded through `Content-Encoding`.
* Gzip is the only format that jco writes. The loader also decodes zstd files where the runtime supports them, through `DecompressionStream('zstd')` or `node:zlib`. Elsewhere, it throws an error that names the unsupported format.
* Jco does not read compressed input components.

## Browser Support

Jco itself can be used in the browser, which provides the simpler Jco API that is just exactly the same
as the internal [Jco component](https://github.com/bytecodealliance/jco/blob/main/crates/js-component-bindgen-component/wit/js-component-bindgen.wit) Jco uses to self-host.

To use this browser-supported internal component build, import the `/component` subpath directly:

```js
import { transpile } from '@bytecodealliance/jco/component';
```

Most JS build tools should then correctly work with such code bundled for the browser.

### Experimental WebIDL Imports

Jco has experimental support for zero-runtime and zero-configuration WEbIDL bindings, when using the
`webidl:` interface.

A canonical WebIDL resource is not yet available, but some examples of these IDLs and WITs can be found
in the [IDL fixtures directory](https://github.com/bytecodealliance/jco/tree/main/test/fixtures/idl/).

Whenever the `webidl:` namespace is used, Jco will automatically bind such imports to the global object.

Two top-level conventions are then provided for global access:

1. A top-level `getWindow` function can be used (or for any singleton global name) to obtain the global object.
2. If the imported interface name starts with `global-` such as `global-console`, then the interface is bound
  to that object name on the global object, with dashes replaced with `.` access, ie `globalThis.console`.

Under these conventions, many WebIDL files can be directly supported for components without any additional
runtime configuration needed. A WebIDL to WIT converter is in development at https://github.com/wasi-gfx/webidl2wit.

This work is highly experimental, and contributors and improvements would be welcome to help steer this
feature to stability.

## Transpilation Semantics

### Export Conventions

Components can represent both bundles of modules and individual modules. Compponents export the direct export interface as well as the canonical named interface for the implementation to represent both of these cases.

For example a component that imports an interface will be output as:

```js
export { interface, interface as 'my:pkg/interface@version' }
```

The exact version allows for disambiguation when a component exports multiple interfaces with the same name but different versions.

If not needing this disambiguation feature, and since support for string exports in JS can be limited, this feature can be disabled with the `--no-namespaced-exports` flag to instead output only:

```js
export { interface }
```

### Generated utilities

Jco-generated bindings provide an `_util` object alongside the component's exports.
For default ES module output, import it from the generated module:

```js
import { _util } from './component.js';
```

With `--instantiation sync` or `--instantiation async`, use the utilities returned by
`instantiate()` for that instance:

```js
import { instantiate } from './component.js';

const instance = await instantiate(getCoreModule, imports);
const { _util } = instance;
```

| Helper | Purpose |
| --- | --- |
| `stop()` | Permanently stop this instantiation and dispose guest-owned host resources. See [Stopping running instances](./advanced/stopping-running-instances.md). |
| `isComponentError(value)` | Recognize a wrapped, declared WIT `result::err` from this instantiation. See [Recognizing declared errors](./advanced/wit-type-representations.md#results-in-context-function-return-values). |

`isComponentError()` is available when the generated bindings use `ComponentError` wrapping.
The `jco` API and CLI enable wrapping by default; for `@bytecodealliance/jco-transpile`, set
`noComponentErrorWrapping: false`. Bindings without error wrapping omit the predicate.
The error constructor stays private, and the predicate only recognizes errors from the same
generated module or explicit instantiation. In TypeScript, it narrows the value to
`Error & { readonly payload: unknown }`.

**Traps are not `ComponentError` instances.** They have a distinct type,
`WebAssembly.RuntimeError`, and `isComponentError()` returns `false` for them.
See [Detecting traps](./advanced/detecting-traps.md) for trap handling and notifications.

### Import Conventions

When using the ESM integration default transpilation output bindings are output directly in the `registry:name/interface` form, but with versions removed.

For example an import to `my:pkg/interface@1.2.3` will become an import to `import { fn } from 'my:pkg/interface';`.

### Map Configuration

To customize the import specifiers used in JS, a `--map` configuration can be provided to the transpilation operation to convert the imports.

For example, `jco transpile component.wasm --map my:pkg/interface@1.2.3=./myinterface.js` will instead output `import { fn } from './myinterface.js'`.

Where the file `myinterface.js` would contain the function that is being imported from the interface:

```js
export function fn () {
  // .. function implementation ..
}
```

Map configuration also supports `#` targets, which means that the interface can be read off of a nested JS object export.

For example with a JS file written:

```js
export const interface = {
  fn () {
    // exported function to be imported from my:pkg/interface
  }
}
```

We can map the interface directly to this object instead of the entire module using the map configuration:

```
jco transpile component.wasm --map my:pkg/interface@1.2.3=./mypkg.js#interface
```

This way a single JS file can define multiple interfaces together.

Furthermore, wildcard mappings are also supported so that using (and quoting for bash compatibility):

```
jco transpile component.wasm --map 'my:pkg/*@1.2.3=./mypkg.js#*'
```

we can map all interfaces into a single JS file reading them off of exported objects for those interfaces.

A versioned mapping also applies to other semver-compatible stable versions of the package (`@1.2.3` matches `1.3.0`, `@0.3.0` matches `0.3.5`),
and takes precedence over an unversioned wildcard such as `my:pkg/*`.

### WASI Shims

WASI is given special treatment and is automatically mapped to the `@bytecodealliance/preview2-shim` npm package, with interfaces imported off of the relevant subsystem.

Using the above rules, this is effectively provided by the default map configuration which is always automatically provided:

```
jco transpile component.wasm --map wasi:cli/*@0.2.0=@bytecodealliance/preview2-shim/cli#*
```

For all subsystems - `cli`, `clocks`, `filesystem`, `http`, `io`, `random` and `sockets`.

To disable this automatic WASI handling the `--no-wasi-shim` flag can be provided and WASI will be treated like any other import without special handling.

Browser WASI support is subject to web-platform capability limitations; some interfaces require
application-provided adapters.

### Interface Implementation Example

Here's an example of implementing a custom WIT interface in JavaScript:

example.wit
```wit
package test:pkg;
interface interface-types {
  type some-type = list<u32>;
  record some-record {
    some-field: some-type
  }
}
interface iface {
  use interface-types.{some-record};
  interface-fn: func(%record: some-record) -> result<string, string>;
}
world myworld {
  import iface;
  export test: func() -> string;
}
```

When transpiling, we can use the map rules as described in the previous section to implement all interfaces from a single JS file.

Given a component compiled for this world, we could transpile it, but given this is only an example, we can use the `--stub` feature of transpile to inspect the bindings:

```
jco transpile example.wit --stub -o output --map 'test:pkg/*=./imports.js#*'
```

The `output/example.js` file contains the generated bindgen:

```js
import { iface } from './imports.js';
const { interfaceFn } = iface;

// ... bindings ...

function test () {
  // ...
}

export { test }
```

Therefore, we can implement this mapping of the world with the following JS file:

imports.js
```js
export const iface = {
  interfaceFn (record) {
    return 'string';
  }
};
```

> [!NOTE]
> Top-level results are turned into JS exceptions, all other results are treated as tagged objects `{ tag: 'ok' | 'err', val }`.

## WASI Proposals

**Jco will always take PRs to support all open WASI proposals.**

These PRs can be implemented by extending the [default map configuration provided by Jco](https://github.com/bytecodealliance/jco/blob/main/packages/jco/src/cmd/transpile.ts) to support the new `--map wasi:subsytem/*=shimpkg/subsystem#*` for the WASI subsystem being implemented.

> `shimpkg` in the above refers to a published npm package implementation to install per JS ecosystem conventions. This way, polyfill packages can be published to npm.

Upstreaming into the [@bytecodealliance/preview2-shim](https://github.com/bytecodealliance/jco/tree/main/packages/preview2-shim) package is also possible for WASI proposals that have progressed to Phase 1 in the [WASI proposal stage process](https://github.com/WebAssembly/WASI/blob/main/docs/Proposals.md).

## Instantiation

Instantiation output is enabled via `jco transpile component.wasm --instantiation sync|async`.

When using instantiation mode, the output is a JS module with a single `instantiate()` function.

For async instantiation, the instantiate function takes the following signature:

```ts
export async function instantiate(
  getCoreModule: (path: string) => Promise<WebAssembly.Module>,
  imports: {
    [importName: string]: any
  },
  instantiateCore?: (module: WebAssembly.Module, imports: Record<string, any>) => Promise<WebAssembly.Instance>,
  options?: InstantiateOptions
): Promise<{ [exportName: string]: any }>;
```

`imports` allows customizing the imports provided for instantiation. Its keys are the component's
import names as the WIT spells them, without versions (for example `wasi:cli/environment` or
`jco:node/process`). `--map` rewrites those keys the same way it rewrites ESM import specifiers;
Jco's default Node capability map is not applied to instantiation output.

`instantiateCore` defaults to `WebAssembly.instantiate`.

`getCoreModule` can typically be implemented as:

```ts
export async function getCoreModule(path: string) {
  return await WebAssembly.compile(await readFile(new URL(`./${path}`, import.meta.url)));
}
```

For synchronous instantiation, the instantiate function has the following signature:

```ts
export function instantiate(
  getCoreModule: (path: string) => WebAssembly.Module,
  imports: {
    [importName: string]: any
  },
  instantiateCore?: (module: WebAssembly.Module, imports: Record<string, any>) => WebAssembly.Instance,
  options?: InstantiateOptions
): { [exportName: string]: any };
```

Where instead of promises, all functions are synchronous.

### Instantiation options

Both instantiation modes accept an optional fourth argument, `options`. Pass `undefined`
for the third argument to keep the default core instantiator. The generated bindings export
its type as `InstantiateOptions`:

```ts
export interface InstantiateOptions {
  debug?: boolean;
  onTrap?: (error: WebAssembly.RuntimeError) => void;
  shim?: {
    globals?: {
      WebAssembly?: typeof WebAssembly;
    };
  };
}
```

| Option | Purpose | Default |
| --- | --- | --- |
| [`debug`](#debug-logging) | Enable or disable diagnostics retained by the `debug` runtime profile. Absent when the bindings import an external runtime. | The truthiness of `JCO_DEBUG` when instantiation begins. |
| [`onTrap`](#trap-notifications) | Receive traps, including traps from background guest tasks. | No callback; failed calls still report their errors. |
| [`shim.globals.WebAssembly`](#runtime-overrides) | Supply the WebAssembly implementation used by runtime helpers and the default core instantiator. | `globalThis.WebAssembly`. |

```js
const instance = await instantiate(getCoreModule, imports, undefined, {
  debug: false,
  onTrap: (error) => console.error('Component trapped:', error),
});
```

#### Debug logging

Generated bindings use the `checked` runtime profile by default, which removes
runtime diagnostics. Setting `JCO_DEBUG=1` or `debug: true` cannot restore those
statements. To debug a component, regenerate its bindings with the `debug` profile:

```sh
jco transpile component.wasm -o output --runtime-profile debug
JCO_DEBUG=1 node app.js
```

The JavaScript API accepts the equivalent `runtimeProfile: 'debug'` transpilation
option. Both profiles retain canonical ABI validation, traps, and assertions.

`jco run` and `jco serve` generate bindings as they start, and take the profile as
`--jco-runtime-profile`:

```sh
JCO_DEBUG=1 jco run --jco-runtime-profile debug component.wasm
```

With the `debug` profile, `debug: true` enables `console.debug` diagnostics;
`debug: false` disables them even when `JCO_DEBUG` is set. If omitted, the runtime
reads `JCO_DEBUG` once during instantiation. Each instance keeps its own setting,
so later changes to the options object or environment do not affect it.

The option exists only where the bindings contain their runtime. Bindings that
import an external runtime share that module's logger between instances, so their
`InstantiateOptions` has no `debug` property. Select the external debug build by
its module base; `--runtime-profile` does not select an external runtime's profile:

```sh
jco transpile component.wasm -o output \
  --cm-runtime-es-module @bytecodealliance/jco-cm-runtime/debug
JCO_DEBUG=1 node app.js
```

The external debug runtime reads `JCO_DEBUG` once when it loads. Direct ESM output
with a bundled debug runtime also reads it once when the module loads. Set the
variable before starting the process or before the first import of the bindings.

#### Trap notifications

`options.onTrap` is called with each trap of the instance, once, as soon as it happens. That includes
a trap in a task a guest left running, after the calls of the host's that started it have returned,
which no promise would otherwise report; a trap that also fails a call does that as well. A deadlock
is reported too. A host import throwing something other than a `WebAssembly.RuntimeError` isn't a
trap, and isn't reported: the host knows it threw.
`onTrap` is called from the middle of the runtime's unwinding: it may call `_util.stop()`, but it
shouldn't use the instance otherwise. An exception it throws is left uncaught.
See [Detecting traps](./advanced/detecting-traps.md#receive-background-traps-with-ontrap)
for examples of catching failed calls and receiving background trap notifications.

#### Runtime overrides

Runtime overrides are grouped under `shim`. Set `options.shim.globals.WebAssembly` to provide
a custom `WebAssembly` implementation for that instance. It defaults to `globalThis.WebAssembly`
when the override is omitted or nullish at any level.
The override applies to the generated component's helpers and its default core instantiator
(`WebAssembly.instantiate` in async mode, `new WebAssembly.Instance` in sync mode), which calls
the implementation as a method. An explicit `instantiateCore` callback still takes precedence.
When neither an override nor a platform `WebAssembly` global is available, `instantiate` throws
unless an explicit `instantiateCore` is supplied.

```js
const component = await instantiate(getCoreModule, imports, undefined, {
  shim: {
    globals: { WebAssembly: customWebAssembly },
  },
});
```

The supplied WebAssembly implementation must provide the APIs used by the component, including JSPI
APIs when needed. To override only selected APIs, inherit from the platform implementation
with `Object.create(WebAssembly)`; its properties are not enumerable, so object spread does
not copy them. Callbacks supplied by the caller, such as `getCoreModule`, must use the custom
implementation themselves if needed.

### Dropping a received future

A future received from a guest is lazy: receiving it does not consume its value. Read it with
`await future`, or call `future[Symbol.dispose]?.()` to release its readable end. Disposal is
idempotent, rejects a pending read, and notifies a waiting or subsequent writer that the reader
has gone. Further reads reject. A value already delivered by `await` or a fulfillment callback
belongs to the caller and remains usable after the future is disposed. The caller must dispose
that value separately when appropriate. Disposal only releases a copied disposable value if
it has not yet been delivered. Host-supplied promises need not implement disposal, so generated
future types make the method optional.

### Stopping an instance

Call `instance._util.stop()` to permanently stop a generated instantiation, including its
background guest work. For direct ES module output, call the exported `_util.stop()`.

See [Stopping running instances](./advanced/stopping-running-instances.md) for the scope of
shutdown, channel and resource ownership, host cleanup, and output draining.

### Knowing when an instance is idle

`instance._util.whenIdle()` waits for guest task exit, including background work after an
export returns. It also resolves when the instance stops or traps. See
[Wait for guest tasks to exit](./advanced/stopping-running-instances.md#wait-for-guest-tasks-to-exit)
for completion semantics and an orderly shutdown example.

With `--call-tracking`, `_util.calls.start(fn, ...args)` returns a handle with a separate
`finished` promise for selected guest execution. See [Tracking individual calls](./advanced/call-tracking.md).

## Streaming

> [!WARNING]
> `@bytecodealliance/jco-transpile/streaming` is experimental, and its API may change.

`jco transpile` runs ahead of time, so the components an application runs must be known when it
is built. When they are not, such as plugins, user uploads, or components fetched from a
registry, the `/streaming` export of `@bytecodealliance/jco-transpile` loads a component at
runtime instead:

```js
import { loadComponent } from '@bytecodealliance/jco-transpile/streaming';

const component = await loadComponent(fetch('/plugin.wasm'));
const instance = await component.instantiate({
    'example:plugin/host': { log: (message) => console.log(message) },
});
instance.run();
```

The component's core modules compile while it downloads, and its bindings are generated by the
same bindgen as `jco transpile`, with the semantics of `--instantiation async`. Generated bindings
can be cached, so a component loaded again starts without running the bindgen.

Prefer `jco transpile` when the component is known at build time: there is no bindgen to load at
runtime, and the output can be bundled and inspected.

See [Streaming components at runtime](./streaming.md) for the options, caching and binding plans.
