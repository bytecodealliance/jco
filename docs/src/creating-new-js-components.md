# Creating new JavaScript and TypeScript components

Jco can build WebAssembly components from JavaScript or TypeScript using several backends:

| Backend | Selection | Installation and component interfaces |
| --- | --- | --- |
| [StarlingMonkey](./starlingmonkey.md) | Default; `--backend starlingmonkey` or `sm` | Included with Jco through `componentize-js`; builds against your WIT world. |
| [QuickJS](./quickjs.md) | `--backend quickjs` or `qjs` | Included with Jco through `componentize-qjs`; builds against your WIT world. |
| [Perry](./perry.md) (experimental) | `--backend perry` | User-selected compiler and WASI toolchain; produces WASI P2 commands without custom WIT bindings. |

The backend guides cover setup, complete build/run examples, and backend-specific options.
The scaffolding and bundling workflows below apply to StarlingMonkey and QuickJS;
Perry's guide describes its separate workflow.

## Scaffold a project from WIT

The quickest way to start a new component is with `jco scaffold`.

`jco scaffold` uses an existing WIT package file or directory to produce a JS component project that builds for
NodeJS or the Web, including typescript declarations and an implementation skeleton.

To use `jco scaffold`, simply name the folder and point at the WIT directory:

```console
jco scaffold hello-component --wit path/to/wit
```

Jco also bundles official WASI WIT packages for three common starting points:

```console
jco scaffold my-command --wit builtin:wasi-command
jco scaffold my-http-service --wit builtin:wasi-proxy
jco scaffold my-reactor --wit builtin:wasi-reactor
```

Without a version suffix these select WASI 0.3.0. To target the latest bundled WASI 0.2 release instead, use
`@0.2.x` (currently 0.2.12):

```console
jco scaffold my-command --wit builtin:wasi-command@0.2.x
```

The command and reactor aliases select the `wasi:cli/command` and `wasi:cli/imports` worlds. The proxy alias selects
`wasi:http/service` in WASI 0.3 and `wasi:http/proxy` in WASI 0.2. Jco copies the selected snapshot into the generated
project's `wit/` directory, so this workflow does not require a registry client or network access.

After running this command you can enter the folder and build the project:

```console
cd hello-component
pnpm install
pnpm check
pnpm test
pnpm build
```

By default Typescript and `pnpm` are used, but you may use JS and other package managers if desired:

```console
jco scaffold hello-js \
    --wit path/to/world.wit \
    --language javascript \
    --package-manager npm
```

If your WIT package contains one world, Jco selects it automatically. If it contains multiple worlds, use the `--world`
option to specify which one you'd like to target:

```console
jco scaffold hello-component \
    --wit path/to/wit \
    --world example:hello/app
```

By default, the scaffold checks and builds both Node.js and web targets. To build for only one target, you can use the
`--target` option. Note that the option can be repeated (this has the same effect as not specifying it):

```console
jco scaffold hello-node --wit path/to/wit --target nodejs
jco scaffold hello-web --wit path/to/wit --target web
jco scaffold hello-both --wit path/to/wit --target nodejs --target web
```

Multi-target projects have some shared files (`tsconfig.json`) but also platform specific files (e.g. `tsconfig.nodejs.json`),
with differing Rolldown configurations and scripts available in `package.json` for building (e.g. `build:nodejs` vs `build:web`).

A `README.md` will be generated which records the selected world and package-manager commands.

To scaffold the other side of the component boundary, use `--host`. This generates a host plugin whose default export
is an imports object ready to pass to the component's `instantiate` function:

```console
jco scaffold hello-host --wit path/to/wit --world example:hello/app --host
```

The regular scaffold implements the world's exports in `src/component.ts`; the host scaffold implements its imports
in `src/plugin.ts`. This makes it possible to generate both sides from the same WIT world.

Replace TODO bodies in generated files (`src/component.{js,ts}`), run `pnpm types` (or `npm run types`) after changing the
copied `wit/` package, and use `pnpm check`, `pnpm test`, and `pnpm build` throughout development.

## Build source directly

Building a JavaScript component is as easy as calling `jco componentize`, with a few options:

```console
jco componentize -w wit -o dist/component.wasm component.js
```

[StarlingMonkey](./starlingmonkey.md) is the default backend. Select
[QuickJS](./quickjs.md) with `--backend quickjs` or `--backend qjs`:

```console
jco componentize --backend qjs -w wit -o dist/component.wasm component.js
```

The StarlingMonkey backend also accepts the aliases `starlingmonkey` and `sm`. Note that `--engine <path>`
allows supplying a compatible custom engine build: a ComponentizeJS StarlingMonkey build for the StarlingMonkey
backend, or a componentize-qjs runtime module for the QuickJS backend.

To reuse one engine build across many scripts, `--script-only` builds the engine as its own component and packages
each script separately; see [Script-only components](./advanced/script-only-components.md).

With StarlingMonkey and QuickJS, TypeScript entry modules are transformed and bundled automatically:

```console
jco componentize -w wit -o dist/component.wasm component.ts
```

Jco uses Rolldown's native TypeScript support to erase type syntax. This does not perform semantic type
checking; run `tsc --noEmit` separately when type checking is part of your build. TypeScript component
projects can import local modules and npm dependencies, and Jco discovers the nearest `tsconfig.json`
from the entry project.

There are many examples in the [Jco component examples folder][jco-component-examples]

[jco-component-examples]: https://github.com/bytecodealliance/jco/tree/main/examples/components

## Bundling

With StarlingMonkey and QuickJS, Jco passes a JavaScript source module directly to the selected backend by default.
TypeScript entry modules are always bundled so those backends receive generated JavaScript.
The [Perry backend](./perry.md) handles its own source graph and does not use Jco's bundler.

Use `--bundle` to bundle the entry module and its local or npm package dependencies before componentization.
Package resolution starts from the entry module's project, and `wasi:*` imports remain external so they can
be matched to component capabilities.

Passing `--bundle` for a TypeScript entry is supported but unnecessary.

> [!NOTE]
> Rolldown automatically treats unresolved imports (e.g. `wasi:http`, which is not a traditional import)
> as external, and prints warnings for imports it deems missing.
> By default we mark `wasi:*` imports as external, but in a future release automatic detection of import/export
> interfaces will mark all expected imports as well.

The bundle itself is generated in memory as a single ES module:

```shell
jco componentize app.js --bundle --wit wit -o component.wasm
```

### Customizing bundle configuration

If you need to configure the Rolldown-generated bundle and do some processing on top of the default configuration,
use `--bundle-config <path>` to merge a [Rolldown configuration module][rolldown-config-docs]. JavaScript entries
must also specify `--bundle`; TypeScript entries bundle automatically and do not need the redundant flag.

The module can export a configuration object created with Rolldown's `defineConfig` helper:

```js
// rolldown.config.mjs
import { defineConfig } from 'rolldown';

export default defineConfig({
    resolve: {
        alias: {
            // For example, if you wanted to hard-code/mock a certain import
            'virtual:config': './src/config.js',
        },
    },
    transform: {
        define: {
            // For example, if you wanted to specify a build-time transform
            __BUILD_MODE__: JSON.stringify('component'),
        },
    },
});
```

```console
jco componentize app.js --bundle --bundle-config rolldown.config.mjs --wit wit -o component.wasm
```

`jco componentize` will merge the following configurations:

- plugins
- aliases
- external rules
- transforms
- output customization

Other settings will remain fixed/overriden by the built-in configuration to Jco where necessary to
ensure a component is built properly.

Providing configuration functions in your supplemental config files is supported (`{ bundle: true }`
will be provided as an input). Configuration arrays and configuration files that produce multiple outputs
will be rejected.

Rolldown uses the nearest `tsconfig.json` for TypeScript entries unless the supplemental configuration provides
an explicit `tsconfig` setting. TSX follows the JSX mode and runtime configured by that project. Any JSX runtime
introduced by the transform must be resolvable and compatible with the component environment.

### Supplying imports from bundled modules

Use `--map <specifier>=<module>` to bundle a module in place of a component import. The import is left out of the
built component, so the host does not have to provide it. For example, a component that uses `node:dns` normally
imports `jco:node/dns`, which a host that only implements WASI does not supply:

```console
jco componentize app.js --bundle --wit wit -o component.wasm \
    --map 'jco:node/dns@0.1.0=./providers/dns.js'
```

Any import can be mapped, not just those of Node builtins. Keys and targets have the same syntax as
[`jco transpile --map`](./transpiling.md#map-configuration), including `*` wildcards and `#` members. Relative
modules are resolved from the working directory, and package names from the entry module.

- A module exports what the interface declares, with the names and values
  [a guest sees for an import](./advanced/wit-type-representations.md). To return the error of a `result`, throw it.
  Export every function that the bundled code refers to, even if it only throws.
- A module can import other interfaces, such as `wasi:clocks/monotonic-clock`. Declare those in your WIT world.
- A module can also import the interface it is mapped to, in order to wrap the host's implementation. The component
  then keeps that import.
- Your WIT files keep the mapped import. Only the world that the component is built against leaves it out.

> [!TIP]
> `--map` is a convenience option for replacing component imports. The bundler configuration itself is customizable:
> for more detailed control over bundling, such as plugins, aliases and transforms, use `--bundle-config` as described
> in [Customizing bundle configuration](#customizing-bundle-configuration). The two options can be combined.

> [!NOTE]
> `--map` requires bundling, and is not available with `--script-only` or the Perry backend.

The hosts of some Node capabilities call back into the component through a `jco:node/<name>-callbacks` export. Mapping
such a capability also removes that export. Its module makes the calls itself, through an object that Jco provides:

| Capability | Callbacks |
| --- | --- |
| `jco:node/dgram` | `import { dgramCallbacks } from "jco:node-dgram-callbacks"` |
| `jco:node/http` | `import { httpCallbacks } from "jco:node-http-callbacks"` |
| `jco:node/http2` | `import { http2Callbacks } from "jco:node-http2-callbacks"` |
| `jco:node/inspector` | `import { inspectorCallbacks } from "jco:node-inspector-callbacks"` |
| `jco:node/timers` | `import { timersCallbacks } from "jco:node-timer-callbacks"` |
| `jco:node/tls` | `import { tlsCallbacks } from "jco:node-tls-callbacks"` |
| `jco:node/worker-threads` | `import { workerThreadsCallbacks } from "jco:node-worker-threads-callbacks"` |

[rolldown-config-docs]: https://rolldown.rs/apis/cli#configuration-files
