# Streaming components at runtime

> [!WARNING]
> `@bytecodealliance/jco-transpile/streaming` is experimental, and its API may change.

`jco transpile` generates bindings ahead of time, as a build step. The `/streaming` export of
`@bytecodealliance/jco-transpile` generates them at runtime instead, while a component is
loaded, so a page or a program can run a component it fetches without a build step:

```js
import { loadComponent } from '@bytecodealliance/jco-transpile/streaming';

const component = await loadComponent(fetch('/plugin.wasm'));
const instance = await component.instantiate({
    'example:plugin/host': { log: (message) => console.log(message) },
});
instance.run();
```

`loadComponent` accepts a `Response` (or a promise of one), a `ReadableStream`, an async iterable
of chunks, or the component's bytes. `instantiate` takes imports keyed by WIT name, as the
`instantiate` function of `--instantiation` does, and can be called any number of times.

The shared runtime installs as an optional dependency. If your installation omits optional
dependencies, install `@bytecodealliance/jco-cm-runtime` to use the default runtime.

## When to use streaming

It's useful to stream components when they're used or provided/uploaded dynamically:

- **Plugins and extensions** that users install, or that a server selects per user or tenant.
- **Components fetched from a registry** or a CDN, updated without redeploying the application.
- **Tools and playgrounds** that run components users upload or build in the page.

Transpile ahead of time with [`jco transpile`](./transpiling.md) when the component ships with
the application: nothing is generated at runtime, bundlers see the generated code, and the
bindgen is never downloaded.

## Inspecting and instantiating a component

A loaded component lists the WIT names of its imports and exports before it is instantiated, so
an application can check that it provides what the component needs:

```js
const component = await loadComponent(fetch('/plugin.wasm'), { name: 'plugin' });

component.imports; // ['example:plugin/host']
component.exports; // [['run', 'function']]

// Each call creates a separate instance, with its own state
const first = await component.instantiate(imports);
const second = await component.instantiate(imports);
```

## How a component is loaded

Unlike the ahead-of-time (AoT) transpilation that `jco` normally performs, streamed components load
a little differently:

1. **The component is read as it downloads.** Its sections are walked as their bytes arrive, and
   each core module it embeds is passed to `WebAssembly.compileStreaming` as soon as its section
   starts, so compiling one module overlaps with downloading the rest of the component.
2. **Bindings are generated** by the same bindgen as `jco transpile`, imported on first use. A
   loaded component behaves as one transpiled with `--instantiation async`.
3. **Bindings import the shared runtime** (`@bytecodealliance/jco-cm-runtime`) instead of
   embedding it, and load the modules compiled during the download rather than compiling them
   again.

The `/streaming` entry point itself is small: the bindgen is only imported when bindings are
generated. To build a minimal, fast-loading website that uses Jco to load components dynamically,
use the `/streaming` entry point, and bundle `@bytecodealliance/jco-cm-runtime` so that components
streamed in can load it.

## Options

| option             | description                                                                                                 |
|--------------------|-------------------------------------------------------------------------------------------------------------|
| `name`             | The name used in diagnostics and in the names of core module files.                                         |
| `bindings`         | Binding options, as for `transpile`: `asyncMode`, `perfSyncFastPath` (on by default), `flagsAsBigInt`, etc. |
| `runtime`          | Base URL of the Component Model runtime. Defaults to the `@bytecodealliance/jco-cm-runtime` it resolves to. |
| `cache`            | A `BindingsCache` (`get` and `set`) to keep generated bindings between loads.                               |
| `compileStreaming` | How to compile a module from a `Response`. Defaults to `WebAssembly.compileStreaming`.                      |
| `importBindings`   | How to import the source of generated bindings. Defaults to a blob URL, or a data URL in Node.js.           |
| `useBindingPlan`   | Build a binding plan as the component loads, and run from it without generated bindings (experimental).     |
| `signal`           | An `AbortSignal` that cancels the download. Loading rejects with the signal's reason.                       |

## Binding plans

With `useBindingPlan: true`, binding plans are built on the fly for the component that is loaded:

```js
const component = await loadComponent(fetch('/counter.wasm'), { useBindingPlan: true });
component.usesBindingPlan; // true when the component runs from its plan
```

A binding plan describes how to instantiate a component's core modules and which core functions
its exports lift. Once the component has arrived, a small plan decoder (about 2 KB gzipped, loaded
alongside the download) reads the sections a plan describes and builds the plan. The binding-plan
executor from `@bytecodealliance/jco-cm-runtime` then instantiates it from the modules compiled
during the download, so the bindgen is never imported. Core modules are validated by the engine as
it compiles them. The component itself is not fully validated: the decoder checks what it reads (the
types of lifted functions and of core imports, the names of exports, and the links between core
instances) and declines anything else.

> [!WARNING]
> Plans are experimental and describe few components so far: those without imports or nested
> components, whose exports are synchronous `func() -> s32`. Any other component (or one the plan
> decoder cannot read) falls back to generated bindings, as without the option.
>
> Plans are built and executed separately from the bindgen, so they may fall behind the Component
> Model as its specification and the bindgen change. Generated bindings remain the reference
> behavior.

### Producing plans ahead of time

A plan can also be produced in a build step and shipped with the component's core modules. The
application then runs the plan with the executor alone: nothing is decoded at load time, and
neither `jco-transpile` nor the bindgen is downloaded.

`generateBindingPlan` takes a component's bytes and returns its plan, along with the bytes of the
core modules the plan names. A build script writes them out:

```js
// generate-plan.mjs: node generate-plan.mjs counter.wasm public/counter
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateBindingPlan } from '@bytecodealliance/jco-transpile/streaming';

const [input, output] = process.argv.slice(2);
const generated = await generateBindingPlan(await readFile(input));
if (!generated) {
    throw new Error(`No binding plan can describe ${input}; use jco transpile instead`);
}

const { plan, modules } = generated;
await mkdir(output, { recursive: true });
await writeFile(join(output, 'plan.json'), JSON.stringify(plan));
// The plan names each core module's file: module-0.wasm, module-1.wasm, etc.
for (const [index, module] of modules.entries()) {
    await writeFile(join(output, plan.modules[index]), module);
}
```

Serve those files together (core modules as `application/wasm`), and instantiate the plan with
`prepareBindingPlan` from `@bytecodealliance/jco-cm-runtime`:

```js
import { prepareBindingPlan } from '@bytecodealliance/jco-cm-runtime/experimental/binding-plan';

const response = await fetch('/counter/plan.json');
const instantiate = await prepareBindingPlan(await response.json(), (name) => {
    // Only load the files the plan was generated with
    if (!/^module-\d+\.wasm$/.test(name)) {
        throw new Error(`Unexpected core module ${name}`);
    }
    return WebAssembly.compileStreaming(fetch(new URL(name, response.url)));
});

// Each call creates a separate instance, with its own state
const counter = await instantiate();
counter.next(); // 2
```

`prepareBindingPlan` compiles the modules concurrently and checks every link before any start
function runs. Ship a plan with the modules it was produced from, and serve them with the same
integrity as the application's own code: a plan describes one build of a component. An export whose
core function does not return an s32 (from modules out of step with the plan) traps. Exports keep
their WIT names (`get-value`, not `getValue`).

See
[`examples/components/binding-plan`](https://github.com/bytecodealliance/jco/tree/main/examples/components/binding-plan)
for the example component and the executor's tests.

## Caching bindings

With a `cache`, bindings are keyed by the component's SHA-256 digest and every option. A
component loaded again skips the bindgen, and the bindgen is never imported:

```js
const cache = new Map();
const component = await loadComponent(fetch('/plugin.wasm'), {
    cache: { get: (key) => cache.get(key), set: (key, bindings) => cache.set(key, bindings) },
});
component.cached; // true when the bindings came from the cache
```

Cached bindings are plain data (`StreamingBindings`): the bindings source, and for each core module
either its place in the component or the bytes of a module the bindgen generated. They can be
kept in IndexedDB or on disk. The bindings source is JavaScript that runs when a component loads,
so protect the cache as the application's own scripts are: anyone who can write to it can run code
in the application. Keys do not include the version of `jco-transpile`, so clear a cache that
outlives an upgrade.

## Streaming only

`streamComponent` is the first step on its own: it reads a component and compiles its core
modules as they arrive, without generating bindings.

```js
import { streamComponent } from '@bytecodealliance/jco-transpile/streaming';

const { bytes, modules } = streamComponent(fetch('/plugin.wasm'));
await bytes; // every byte of the component
modules; // [{ offset, length, module: Promise<WebAssembly.Module> }, ...]
```

## Security considerations

A component loaded at runtime is isolated as a transpiled one is: its core modules run in the
WebAssembly sandbox, and reach the host only through the imports given to `instantiate`. Loading at
runtime changes where the bindings come from, which matters when components are not trusted:

- **Generated bindings run with the application's privileges.** The bindgen generates them from the
  component, as `jco transpile` would, but in the running application rather than in a build step
  that can be reviewed. With components from untrusted sources, the bindgen is part of the attack
  surface; keep `jco-transpile` up to date.
- **Content Security Policy.** Generated bindings are imported from a `blob:` URL (`data:` in
  Node.js, or where blob URLs are unavailable), which `script-src` must allow; pass
  `importBindings` to import them another way. Compiling WebAssembly needs `'wasm-unsafe-eval'`.
  Components that run from a binding plan import no generated code, and need only
  `'wasm-unsafe-eval'`.
- **Memory in Node.js.** Modules imported from data URLs stay in Node.js's module cache, so a
  long-running host that loads many different components keeps every set of bindings it imported.
- **Caches hold code.** See [Caching bindings](#caching-bindings).
- **Large components are decoded on the thread that loads them.** Load untrusted components in a
  worker to keep a large or slow one from blocking the page.
- **Binding plans are experimental**, and only partially validate the component (see
  [Binding plans](#binding-plans)). Plans produced ahead of time should be served with their own
  core modules, and the module loader given to `prepareBindingPlan` should only load the files the
  plan was generated with.
