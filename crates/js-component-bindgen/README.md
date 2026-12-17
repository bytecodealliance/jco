<h1 align="center">js-component-bindgen</h1>
<div align="center">
  <strong>
      Transpile WebAssembly components into JavaScript
  </strong>
</div>

<br />

<div align="center">
  <!-- Crates version -->
  <a href="https://crates.io/crates/js-component-bindgen">
    <img src="https://img.shields.io/crates/v/js-component-bindgen.svg?style=flat-square"
    alt="Crates.io version" />
  </a>
  <!-- Downloads -->
  <a href="https://crates.io/crates/js-component-bindgen">
    <img src="https://img.shields.io/crates/d/js-component-bindgen.svg?style=flat-square"
      alt="Download" />
  </a>
  <!-- docs.rs docs -->
  <a href="https://docs.rs/js-component-bindgen">
    <img src="https://img.shields.io/badge/docs-latest-blue.svg?style=flat-square"
      alt="docs.rs docs" />
  </a>
</div>

## Installation
```sh
$ cargo add js-component-bindgen
```

Generated JavaScript includes its runtime intrinsics inline by default.
Generating inline intrinsics is deprecated: enable the `embedded-cm-runtime`
Cargo feature, which jco itself uses, to bundle jco's runtime instead.
The next major release bundles the runtime unconditionally and removes the
inline intrinsics; see [Bundling the jco runtime](#bundling-the-jco-runtime).

To
select an external runtime, enable the opt-in `external-runtime` Cargo feature,
call `transpile_with_config`, and set `TranspileConfig::cm_runtime_es_module` to
`@bytecodealliance/jco-cm-runtime` or another package/directory base. Generated bindings
import `CM_RUNTIME_API_VERSION` from `<base>/runtime` and `tableGet` from
`<base>/intrinsics/resource`; directory and file/HTTP(S) URL bases append `.js`.
Relative bases resolve from the generated output. `tableGet` receives an explicit
trap context, table and handle; other intrinsics remain inline. Legacy provider
files and `runtime.create` must migrate to the
[named-module contract](../../packages/jco-cm-runtime/docs/runtime.md).

```toml
[dependencies]
js-component-bindgen = { version = "2.17", features = ["external-runtime"] }
```

```rust
use js_component_bindgen::{TranspileConfig, TranspileOpts, transpile_with_config};

let config = TranspileConfig::builder()
    .opts(TranspileOpts::builder().name("component".into()).build())
    .cm_runtime_es_module("@bytecodealliance/jco-cm-runtime".into())
    .build();
let transpiled = transpile_with_config(component, config)?;
```

The existing `transpile(component, opts)` API and `TranspileOpts` struct literals
remain supported. `TranspileConfig` is non-exhaustive so future configuration
fields can be added without breaking callers; construct it with its builder or
`Default`.

The separate opt-in `coop-threads` Cargo feature exposes the thread-named
`Intrinsic` aliases, such as `Intrinsic::GlobalCurrentThreadMeta`. The published
task-named variants remain available for exhaustive matches. This feature is
independent of `external-runtime`; it controls the public Rust names and does
not change the generated JavaScript.

### Using the Jco CLI defaults from Rust

`config::presets::jco_transpile` selects the binding options for a default
`jco transpile` invocation. Supply the output name the CLI derives from the
input filename and call `.build()` for direct ES module output. To export an
explicit instantiation function, use `config::presets::jco_transpile_with_instantiation` with
`InstantiationMode::Async` or `InstantiationMode::Sync`. The CLI flag
`--instantiation` without a value selects async instantiation. The mode determines
the default import mappings and trampoline settings.

```rust
use js_component_bindgen::{config::presets::jco_transpile, transpile_with_config};

let config = jco_transpile("service").build();
let transpiled = transpile_with_config(component, config)?;
```

The ES module preset includes the CLI's Preview 2, Preview 3, and Node
capability import maps. It also selects the CLI's base64 inlining threshold,
component-error wrapping, and TypeScript declaration defaults. Both presets return
the standard `TranspileConfigBuilder` with `opts` and `type_generation` already
set. Chain settings such as `.call_tracking(true)` or `.runtime_profile(...)`
before `.build()`. To edit individual preset values, such as an import mapping,
modify `config.opts` or `config.type_generation` on the built configuration.
Enable the `embedded-cm-runtime` Cargo feature to bundle the runtime used by the CLI.

**Compatibility.** The preset follows the Jco and `jco-transpile` sources
corresponding to the installed crate. Any preset value may change in any
release, including patch releases. An upgrade can break consumers of previously
generated bindings. Pin the crate version for reproducible output or set the
options your application depends on explicitly.

### Bundling the jco runtime

The opt-in `embedded-cm-runtime` Cargo feature replaces the inline intrinsics
with jco's Component Model runtime, `@bytecodealliance/jco-cm-runtime`.
With the feature enabled, and unless `cm_runtime_es_module` selects an external provider,
`transpile` and `transpile_with_config` bundle that runtime into the bindings:

- the bindings import no runtime, so consumers install nothing extra;
- only the runtime code the component reaches is kept;
- other imports, such as the component's own, stay external.

Bindings generated with an instantiation mode create that runtime anew
for each call of `instantiate`, in a function of its own at module scope,
so each instance can take the `debug` option that turns its logging on or off.

Bundling uses Oxc directly in Rust, so it also runs inside the bindgen Wasm
component used by jco's JavaScript API and CLI, which enables the feature.
The feature brings in the Oxc dependencies and the runtime's source text;
without it the crate generates inline intrinsics as before,
which is deprecated and removed in the next major release.
Selecting an external provider works the same way with or without it.

The crate ships the runtime it bundles under `runtime/`:

- `runtime-all.js` holds every runtime module in one file,
  and starts with two lines naming the runtime version it was built from
  and the commit that last changed those sources;
- `runtime-export-map.tsv` maps each public export to its name in that file.

Both are generated from `packages/jco-cm-runtime` and committed,
so the crate builds without a JavaScript toolchain.

The files are kept current with the runtime package:

- builds never regenerate the files, so a change to `packages/jco-cm-runtime`
  updates them in the same pull request;
- `cargo xtask update-embedded-runtime` updates them from the current runtime
  package, and the result is committed like any other change;
- the `update-embedded-runtime` workflow does the same on demand
  and opens a pull request with the result;
- `cargo xtask update-embedded-runtime --check` reports whether they differ.

The same commands also generate and check `src/config/cli-imports.tsv` from
`packages/jco/src/cmd/node-capability-map.ts` and
`packages/jco-transpile/src/wasi-shims.ts`. To support another stable WASI 0.3
patch release, raise `LAST_SUPPORTED_P3_PATCH` in `wasi-shims.ts`. To refresh
only the preset, run `node packages/jco-transpile/scripts/sync-cli-imports.mjs`
from the repository root (Node 24). Add `--check` to detect drift without writing.

CI fails a pull request whose files differ from the runtime package.
A crate release may still deliberately ship an older runtime,
so on the crate's release pull request CI only warns when they differ,
and comments on it.
Rolldown runs only when the files are updated.

# License

This project is licensed under the Apache 2.0 license with the LLVM exception.
See [LICENSE](LICENSE) for more details.

### Contribution

Unless you explicitly state otherwise, any contribution intentionally submitted
for inclusion in this project by you, as defined in the Apache-2.0 license,
shall be licensed as above, without any additional terms or conditions.

## Rust WIT parser versions

The default feature `wit-parser-259` exposes `js_component_bindgen::wit_parser_259`.
The crate-root functions and `source::wit_parser` use wit-parser 0.259 even when
default features are disabled. Callers can pass their own 0.259 `Resolve` and
`WorldId` to `js_component_bindgen::generate_types`.

Enable `wit-parser-262` to use wit-parser 0.262 through its versioned API.

```rust
use js_component_bindgen::wit_parser_262::{generate_types, wit_parser::Resolve};
```

Both APIs can be used in one build with the same `TranspileOpts` and
`TranspileConfig`. Each module exposes its matching `function_bindgen` and
`esm_bindgen`. With `wit-parser-262` enabled, binary transpilation uses the newer
parser.

### WIT getters and setters

With `wit-parser-262`, a WIT getter on an interface, a resource instance, or a
resource class becomes a JavaScript property. Read `api.value` to invoke the
getter and assign `api.value = next` to invoke its paired setter. A getter
declared alone produces a read-only property. Fallible accessors use the same
exception handling as other functions returning a WIT `result`.
Property exports require synchronous bindings. Selecting one as a suspending
JSPI export produces a transpilation error.

Supply an imported interface's properties on the interface object passed to
`instantiate`. For direct ES module imports, a mapping such as
`--map 'test:example/settings=./host.js#settings'` selects the named object
`settings`. An unmapped module can export an object with the properties as its
default export. Getter-only imports can also read live named module exports.
A module whose properties include a setter must export them on a default
object, because module namespace bindings cannot be assigned from outside.
Ordinary functions and resource classes keep their existing named imports.
Imported accessors are not supported with direct optimized import bindings,
and script engines do not support accessors yet.

At world scope, ES module exports use callable names. For example, a getter and
setter named `current-size` export `$getCurrentSize()` and
`$setCurrentSize(value)`. World imports use default functions from the respective
`[get]current-size` and `[set]current-size` specifiers.
