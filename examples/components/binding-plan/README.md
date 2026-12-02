# Executing a component binding plan

The experimental `@bytecodealliance/jco-cm-runtime/experimental/binding-plan` entry executes a
versioned JSON plan with native core Wasm modules. The Rust `binding_plan` example produces the
plan from a component validated with wasmparser and translated by the Wasmtime version pinned in
Jco. The example component links a stateful counter into a second core module. Its start function
increments the counter before the first exported call.

From the repository root, build the runtime and write the assets to a fresh output directory.

```sh
pnpm --filter @bytecodealliance/jco-cm-runtime build
cargo run --locked -p js-component-bindgen --example binding_plan -- \
    examples/components/binding-plan/counter.wat out/counter
```

A browser application with the workspace runtime bundled can serve those files under
`/counter/`. Serve the core modules as `application/wasm`.

```js
import { prepareBindingPlan } from '@bytecodealliance/jco-cm-runtime/experimental/binding-plan';

const response = await fetch('/counter/plan.json');
const instantiate = await prepareBindingPlan(await response.json(), (name) =>
    WebAssembly.compileStreaming(fetch(new URL(name, response.url))),
);
const counter = await instantiate();
console.log(counter.next()); // 2
```

Prepare with a plan and modules from the same build. Preparation loads the modules concurrently
and checks the kinds and order of links. It retains the compiled modules across instantiations.
Each call to the factory creates fresh core instances in initializer order. The output object uses
the component's export names.

Version 1 covers one component instance, static core instantiations, imports wired to prior core
exports, and synchronous top-level functions of type `() -> s32`. The producer rejects component
imports, unsupported initializers and other lifts. It validates the entire component before emitting
assets. The executor relies on that validation for canonical signatures. A trap poisons the calling
instance.

## Loading the original component incrementally

Serve the original binary and deploy the decoder's emitted core next to the bundled JavaScript.
Build the workspace runtime first. The standard Jco build includes the decoder, or build just its
release assets with the following command.

```sh
cargo xtask build binding-plan-decoder packages/jco-transpile/vendor
wasm-tools parse examples/components/binding-plan/counter.wat -o counter.wasm
```

```js
import { bindingPlan } from '@bytecodealliance/jco-transpile/binding-plan-decoder';
import { prepareStreamingBindingPlan } from '@bytecodealliance/jco-cm-runtime/experimental/binding-plan';

const instantiate = await prepareStreamingBindingPlan(fetch('/counter.wasm'), () => new bindingPlan.Decoder());
const counter = await instantiate();
console.log(counter.next()); // 2
```

The loader also accepts a `ReadableStream<Uint8Array>`. Pass the same `AbortSignal` to `fetch` and
to the loader's third argument, `{ signal }`, to cancel during either stage. A caller can supply
a `compileStreaming(response)` hook for instrumentation or a custom streaming compiler.

Each WIT resource consumes one component. Its synchronous `push` reports absolute ranges for core
modules as soon as their section lengths are available. JavaScript owns the asynchronous network
reader and feeds each original range to a backpressured `WebAssembly.compileStreaming` response.
Multiple compilations can overlap. Rust advances wasmparser's nested parsers and validator with
each input window, validates function bodies, and records the links. At EOF, `finish` checks the
remaining input and returns the typed plan. Only after validation and compilation succeed does
the caller receive a factory that can run guest start functions.

The browser path uses one pass over the component. A WIT call copies its input into decoder
memory. A partially received wasmparser payload, such as a large data section or function body,
can span many windows and must fit in memory. The decoder uses the plan-v1 subset above and
rejects nested components, host imports, and unsupported canonical operations. Wasmtime 50's
component translator takes a complete slice. The native reference producer uses that API for
differential testing. Both producers work with the pinned upstream dependencies.

With the runtime built and `wasm-tools` on PATH, run the cross-backend check from the repository root.

```sh
pnpm --filter @bytecodealliance/jco-cm-runtime run test:binding-plan
```

To reproduce the Chromium payload and first-call benchmark, install the workspace's Puppeteer
browser or set `PUPPETEER_EXECUTABLE_PATH`, then run the following from the repository root.
The JSON contains per-asset raw and gzip bytes and each timing observation.

```sh
node packages/jco-transpile/bench/binding-plan.mjs > binding-plan-results.json
```

Set `JSCO_ENTRY` to the absolute path of a built jsco release's `index.js` to include
`createComponent` in the same run. `ROUNDS` controls the observations per configuration.
