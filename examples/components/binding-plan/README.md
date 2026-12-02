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

The producer currently takes a complete binary (or WAT). Wasmtime 50's component
`Translator::translate` accepts a complete byte slice and flattens the initializer graph.
A future incremental producer could use wasmparser's `Parser::parse(chunk, eof)` to discover
core sections during download. It would still need to validate and resolve the component to produce
a binding plan. The executor's module loader also accepts already-compiled modules.

With the runtime built and `wasm-tools` on PATH, run the cross-backend check from the repository root.

```sh
pnpm --filter @bytecodealliance/jco-cm-runtime run test:binding-plan
```
