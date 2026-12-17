# Changelog

## [2.21.1] - 2026-12-17

### 🚀 Features

- _(bindgen)_ map wasi:*@0.3.2 imports to preview3-shim by @eduardomourar in #2655


### 🐛 Bug Fixes

- _(bindgen)_ match compatible versions before unversioned wildcards by @vados-cosmonic




## [2.21.0] - 2026-12-16

### 🚀 Features

- _(bindgen)_ return unchanged core modules as ranges of the input by @vados-cosmonic

- _(bindgen)_ share synchronous export adapters across bindings by @vados-cosmonic

- _(bindgen)_ report why generated bindings need JSPI by @vados-cosmonic

- _(bindgen)_ support WIT getters and setters by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ type numeric streams with typed-array chunks by @vados-cosmonic in #2641

- _(bindgen)_ align versioned import object keys by @cdmurph32

- _(bindgen)_ adapt to oxc 0.161 object method split by @vados-cosmonic in #2638

- _(bindgen)_ protect shared return areas across JSPI calls by @vados-cosmonic

- _(bindgen)_ keep sync exports synchronous with thread.yield by @vados-cosmonic

- _(bindgen)_ guard the optional JSPI probe by @vados-cosmonic in #2631

- _(bindgen)_ check JSPI once before wrapping realloc and post-return by @lucasavila00

- _(bindgen)_ preserve globals in multi-memory adapters by @vados-cosmonic in #2624

- _(bindgen)_ support wasmtime-environ 51 by @vados-cosmonic

- _(bindgen)_ adapt to oxc property keys by @vados-cosmonic in #2623

- _(bindgen)_ match the CLI fast-path default in Rust presets by @vados-cosmonic

- _(bindgen)_ declare interfaces without items as modules by @vados-cosmonic

- _(bindgen)_ validate WIT accessor pairs when generating types by @vados-cosmonic in #2595

- _(bindgen)_ reject accessors in script engine worlds by @vados-cosmonic

- _(bindgen)_ diagnose unsupported accessor import bindings by @vados-cosmonic

- _(bindgen)_ quote reserved method names and gate property setters by @vados-cosmonic

- _(bindgen)_ decode with the wit-component matching wit_parser_262 by @vados-cosmonic

- _(bindgen)_ pass the profile's dropped labels to tree-shaking by @vados-cosmonic in #2592

- _(bindgen)_ keep profile labels when linking the embedded runtime by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ name the input files type and pass slices by @vados-cosmonic

- _(bindgen)_ iterate over deduplicated module entries by @vados-cosmonic


### ⚡ Performance

- _(bindgen)_ keep per-call stream metadata on shared getters by @vados-cosmonic

- _(bindgen)_ emit and compile a repeated core module once by @vados-cosmonic

- _(bindgen)_ share export task and lift/lower metadata per instance by @vados-cosmonic


### 🧪 Testing

- _(bindgen)_ polyfill imported memories in the input range fixture by @vados-cosmonic

- _(bindgen)_ cover core modules returned as input ranges by @vados-cosmonic

- _(bindgen)_ pass canonical_names to wit_component::encode by @vados-cosmonic in #2593


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ update the embedded jco-cm-runtime by @seunghyun-24

- _(bindgen)_ refresh the embedded synchronous export runner by @vados-cosmonic

- _(bindgen)_ record the embedded adapter source revision by @vados-cosmonic

- _(bindgen)_ update the embedded jco-cm-runtime by @vados-cosmonic




## [2.20.2] - 2026-11-29

### 🐛 Bug Fixes

- _(bindgen)_ canonicalize narrow integers, booleans and flags by @vados-cosmonic

- _(bindgen)_ preserve temporary names when lifting borrows by @vados-cosmonic in #2574

- _(bindgen)_ accept JavaScript names for top-level async exports by @vados-cosmonic

- _(bindgen)_ trap core exceptions escaping lifted exports by @vados-cosmonic


### 🎨 Styling

- _(bindgen)_ format scalar lifting checks by @vados-cosmonic in #2572




## [2.20.1] - 2026-11-27

### 🚀 Features

- _(bindgen)_ support wit-parser 0.259 and 0.262 side by side by @vados-cosmonic in #2558




## [2.20.0] - 2026-11-27

### 🚀 Features

- _(bindgen)_ report why the sync fast path is not used by @vados-cosmonic

- _(bindgen)_ log whether the sync fast path is used by @vados-cosmonic

- _(bindgen)_ add opt-in sync fast path by @vados-cosmonic

- _(bindgen)_ build jco transpile presets with optional overrides by @vados-cosmonic

- _(bindgen)_ expose a preset for jco transpile defaults by @vados-cosmonic

- _(bindgen)_ share the bundled runtime and remove its diagnostics by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ preserve three-field `Transpiled` literals and expose fast path diagnostics through `transpile_with_diagnostics` by @vados-cosmonic

- _(bindgen)_ preserve host failures caught by the guest by @vados-cosmonic in #2551

- _(bindgen)_ verify ownership before reusing a synchronous task by @vados-cosmonic

- _(bindgen)_ fail sync fast path export when an import throws by @vados-cosmonic

- _(bindgen)_ resume suspended stacks one at a time in inline glue by @vados-cosmonic

- _(bindgen)_ keep entries cancelled at the entry slot from running by @vados-cosmonic

- _(bindgen)_ give the entry slot to its waiters in arrival order by @vados-cosmonic

- _(bindgen)_ admit tasks by the callee's lift options and type by @vados-cosmonic

- _(bindgen)_ reserve the names of remaining trampoline intrinsics by @vados-cosmonic

- _(bindgen)_ keep polling instances held back by a sync call by @vados-cosmonic

- _(bindgen)_ mirror sync-call thread scheduling in generated bindings by @vados-cosmonic

- _(bindgen)_ reserve the names of waitable intrinsics by @vados-cosmonic

- _(bindgen)_ leave a task unresolved when its last thread exits by @vados-cosmonic

- _(bindgen)_ trap on out-of-range host resource handles when lifted by @vados-cosmonic

- _(bindgen)_ trap on handle indices past the end of a table by @vados-cosmonic

- _(bindgen)_ trap on busy future drops in generated bindings by @vados-cosmonic

- _(bindgen)_ isolate generated resource class prototypes by @vados-cosmonic

- _(bindgen)_ emit core import maps with null prototypes by @vados-cosmonic

- _(bindgen)_ ignore stale stream cancellations in generated bindings by @vados-cosmonic

- _(bindgen)_ finish UTF-8 writes that encodeInto leaves short by @vados-cosmonic

- _(bindgen)_ trap on a busy stream copy in the inline runtime by @vados-cosmonic

- _(bindgen)_ guard realloc and post-return where they are extracted by @vados-cosmonic

- _(bindgen)_ run host realloc calls with their own context slots by @keipes

- _(bindgen)_ enforce may_leave in prepareCall by @keipes

- _(bindgen)_ reserve platform globals against local names by @vados-cosmonic

- _(bindgen)_ adapt to wasm-tools 0.263 API changes by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ drop the code point count of an encoded string by @vados-cosmonic

- _(bindgen)_ reuse the transpile config builder for presets by @vados-cosmonic in #2528

- _(bindgen)_ expose jco transpile under config presets by @vados-cosmonic


### ⚡ Performance

- _(bindgen)_ specialize eligible synchronous browser bindings by @vados-cosmonic

- _(bindgen)_ share a view for adapter accesses to a second memory by @vados-cosmonic

- _(bindgen)_ lift typed lists by slicing a view of memory by @vados-cosmonic

- _(bindgen)_ link checked intrinsics directly in module scope by @vados-cosmonic

- _(bindgen)_ import context slot accessors from the runtime by @vados-cosmonic

- _(bindgen)_ [**breaking**] configure debug logging during instantiation by @vados-cosmonic


### 🎨 Styling

- _(bindgen)_ format the thread table removal assertion by @vados-cosmonic in #2543

- _(bindgen)_ format the removeThread assertion by @vados-cosmonic


### 🧪 Testing

- _(bindgen)_ name a subtask cancel unit test after a turn by @vados-cosmonic

- _(bindgen)_ match the rewritten host-task guard in removeThread by @vados-cosmonic

- _(bindgen)_ compare the Rust preset with CLI options in CI by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ embed scoped synchronous task handling by @vados-cosmonic

- _(bindgen)_ refresh the checked runtime snapshot by @vados-cosmonic

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2503

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2549

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2547

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2548

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2546

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2545

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2544

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2541

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2542

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2539

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2540

- _(bindgen)_ bump oxc crates from 0.157.0 to 0.158.0 by @vados-cosmonic in #2530

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2506

- _(bindgen)_ regenerate the embedded stream runtime by @vados-cosmonic in #2498

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic in #2497

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic

- _(bindgen)_ regenerate the embedded runtime by @vados-cosmonic

- _(bindgen)_ regenerate the embedded runtime and export map by @vados-cosmonic in #2495

- _(bindgen)_ regenerate the embedded runtime and export map by @vados-cosmonic

- _(bindgen)_ regenerate the embedded runtime and export map by @vados-cosmonic

- _(bindgen)_ regenerate the embedded runtime and export map by @keipes

- _(bindgen)_ scope test-only items to the features that use them by @vados-cosmonic



## New Contributors
* @keipes made their first contribution


## [2.19.1] - 2026-11-13

### ⚡ Performance

- _(bindgen)_ resume the tick loop on the next macrotask, not a clamped timer by @zion-sati in #2468




## [2.19.0] - 2026-11-12

### 🚀 Features

- _(bindgen)_ add embedded-cm-runtime feature to bundle the runtime by @vados-cosmonic

- _(bindgen)_ make declaration contracts configurable by @vados-cosmonic

- _(bindgen)_ document the layers of async future results by @vados-cosmonic

- _(bindgen)_ throw named result errors as typed classes by @vados-cosmonic

- _(bindgen)_ make resources the bindings provide nominal types by @vados-cosmonic

- _(bindgen)_ declare import and export sides of interfaces apart by @vados-cosmonic

- _(bindgen)_ let host-only async imports return values directly by @vados-cosmonic

- _(bindgen)_ let result arms without a payload omit val by @vados-cosmonic

- _(bindgen)_ document WIT item stability with JSDoc tags by @vados-cosmonic

- _(bindgen)_ replace task groups with optional call tracking by @vados-cosmonic

- _(bindgen)_ await individual call task groups by @vados-cosmonic

- _(bindgen)_ await guest task quiescence by @vados-cosmonic

- _(bindgen)_ notify hosts of background traps by @vados-cosmonic

- _(bindgen)_ use external component state and scheduling intrinsics by @vados-cosmonic in #2378

- _(bindgen)_ add instance stop utility by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ reject invalid strings when lowering chars by @vados-cosmonic

- _(bindgen)_ keep the published EsmBindgen render signatures by @vados-cosmonic

- _(bindgen)_ omit wit introduction versions from declarations by @vados-cosmonic in #2436

- _(bindgen)_ preserve export names and resource identities by @vados-cosmonic

- _(bindgen)_ declare one short alias for same-named exports by @vados-cosmonic

- _(bindgen)_ brand resources by semver compatible track by @vados-cosmonic

- _(bindgen)_ support static functions named like class members by @vados-cosmonic

- _(bindgen)_ gate optional result payloads and fix doc tags by @vados-cosmonic

- _(bindgen)_ reference globals shadowed by world-level types by @vados-cosmonic

- _(bindgen)_ correct invalid and incomplete type declarations by @vados-cosmonic

- _(bindgen)_ select inline trap and idle functions for every context that calls them by @vados-cosmonic

- _(bindgen)_ correct flat lowering of chars, lists, enums and error contexts by @vados-cosmonic

- _(bindgen)_ recognize component errors with a private predicate by @vados-cosmonic

- _(bindgen)_ expose the component error constructor in utilities by @vados-cosmonic

- _(bindgen)_ dispose late host stream values by @vados-cosmonic

- _(bindgen)_ preserve external runtime trap notifications by @vados-cosmonic

- _(bindgen)_ preserve future payload ownership during disposal by @vados-cosmonic

- _(bindgen)_ close streams and futures when stopping by @vados-cosmonic

- _(bindgen)_ deduplicate host disposal during shutdown by @vados-cosmonic

- _(bindgen)_ dispose host futures and unblock writers by @vados-cosmonic

- _(bindgen)_ preserve lazy futures returned by async exports by @vados-cosmonic

- _(bindgen)_ lift streamed host resources from the correct instance table by @vados-cosmonic

- _(bindgen)_ enforce canonical memory and string bounds by @vados-cosmonic

- _(bindgen)_ provide task context for core start imports by @vados-cosmonic

- _(bindgen)_ resolve type-only imported resources used by async exports by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ drop the dead stream code the runtime no longer carries by @vados-cosmonic

- _(bindgen)_ name stream contexts after their runtime exports by @vados-cosmonic

- _(bindgen)_ align external intrinsic context enum style by @vados-cosmonic

- _(bindgen)_ clarify dependency discovery helper names by @vados-cosmonic

- _(bindgen)_ align task context intrinsic names by @vados-cosmonic

- _(bindgen)_ clarify external error-context intrinsic names by @vados-cosmonic in #2380

- _(bindgen)_ clarify external context intrinsic names by @vados-cosmonic

- _(bindgen)_ name channel instance-stop hooks explicitly by @vados-cosmonic

- _(bindgen)_ collapse initialization context guard by @vados-cosmonic in #2407


### ⚡ Performance

- _(bindgen)_ omit unused future task dependencies by @vados-cosmonic

- _(bindgen)_ bulk copy numeric lists by @vados-cosmonic


### 🧪 Testing

- _(bindgen)_ simplify error context lowering assertions by @vados-cosmonic

- _(bindgen)_ cover late stream resource cleanup by @vados-cosmonic in #2421



## New Contributors
* @zion-sati made their first contribution in [#2437](https://github.com/bytecodealliance/jco/pull/2437)


## [2.18.0] - 2026-10-31

### 🚀 Features

- _(bindgen)_ import named runtime exports with trap contexts by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ preserve async host import ordering by @vados-cosmonic

- _(bindgen)_ align zero-length stream semantics with component model by @vados-cosmonic in #2362

- _(bindgen)_ retain exclusive task locks across core thread yields by @vados-cosmonic

- _(bindgen)_ reject task.return from synchronous canonical lifts by @vados-cosmonic

- _(bindgen)_ transfer future resources between component tables by @vados-cosmonic

- _(bindgen)_ avoid suspending immediately completed stream writes by @vados-cosmonic

- _(bindgen)_ support compact strings in async payloads and errors by @vados-cosmonic

- _(bindgen)_ release initialization tasks and thread indices by @vados-cosmonic

- _(bindgen)_ expose subtask waitables for handle validation by @vados-cosmonic in #2353

- _(bindgen)_ trap on invalid canonical handle kinds by @vados-cosmonic

- _(bindgen)_ reject unresolved callback exits before teardown by @vados-cosmonic

- _(bindgen)_ initialize resource tables used only by transfers by @vados-cosmonic

- _(bindgen)_ preserve thread context across realloc by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ split inline and external intrinsic runtimes by @vados-cosmonic

- _(bindgen)_ keep the named runtime API at v1 by @vados-cosmonic




## [2.17.0] - 2026-10-28

### 🚀 Features

- _(bindgen)_ generate script engines and script components by @vados-cosmonic

- _(bindgen)_ support external runtime provider by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ preserve interface identity in resources and aliases by @vados-cosmonic

- _(bindgen)_ support scoped guest resource class names by @vados-cosmonic

- _(bindgen)_ preserve Rust API compatibility for 2.17 by @vados-cosmonic in #2330

- _(bindgen)_ retire implicit JSPI initialization tasks by @vados-cosmonic

- _(bindgen)_ bypass JSPI for nonblocking host import callers by @vados-cosmonic

- _(bindgen)_ return JSPI host imports synchronously when the context cannot wait by @chenyan2002

- _(bindgen)_ handle cooperative thread waits, traps and registers by @vados-cosmonic

- _(bindgen)_ make thread resume intrinsic match exhaustive by @vados-cosmonic in #2282

- _(bindgen)_ fix async import hang by @vados-cosmonic

- _(bindgen)_ fix async constructor and static functions by @vados-cosmonic

- _(bindgen)_ preserve result tags through async completion by @vados-cosmonic

- _(bindgen)_ trap cleanup failures across component boundaries by @vados-cosmonic

- _(bindgen)_ propagate post-return traps by @vados-cosmonic

- _(bindgen)_ normalize resource capture keys to unsigned reps by @vados-cosmonic in #2294

- _(bindgen)_ keep every bit of resource reps in handle tables by @kiro-agent

- _(bindgen)_ allow zero-valued resource representations by @vados-cosmonic

- _(bindgen)_ bind runtime intrinsics to their receivers by @vados-cosmonic

- _(bindgen)_ preserve runtime WebAssembly overrides by @vados-cosmonic

- _(bindgen)_ make external runtime opt-in by @vados-cosmonic

- _(bindgen)_ observe core-load rejections immediately by @gurkerl83

- _(bindgen)_ prevent resources from shadowing Promise by @gurkerl83

- _(bindgen)_ avoid map-lowering loop counter collisions by @andreiltd in #2279


### 🚜 Refactor

- _(bindgen)_ name the thread switch built-ins' index threadIdx by @vados-cosmonic


### 🧪 Testing

- _(bindgen)_ cover the cooperative threading fixes by @vados-cosmonic

- _(bindgen)_ address core-load rejection review feedback by @vados-cosmonic in #2281


### 🔒️ Security

- _(bindgen)_ escape names and specifiers at every quoted emission site by @vados-cosmonic

- _(bindgen)_ escape non-identifier names in generated property keys by @vados-cosmonic



## New Contributors
* @kiro-agent made their first contribution
* @ryan-surname-p made their first contribution in [#2261](https://github.com/bytecodealliance/jco/pull/2261)


## [2.16.0] - 2026-10-13

### 🚀 Features

- _(bindgen)_ add admission queue for tasks by @vados-cosmonic in #2242

- _(bindgen)_ allow per-instance WebAssembly overrides by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ treat prepare_call's callee flag as the function type's async flag by @vados-cosmonic in #2244

- _(bindgen)_ trap on out-of-bounds pointers given to built-ins by @vados-cosmonic

- _(bindgen)_ admit the next call only once the previous slice has ended by @vados-cosmonic

- _(bindgen)_ use shared index handle space for resources by @vados-cosmonic

- _(bindgen)_ post argument lift subtask index creation by @vados-cosmonic

- _(bindgen)_ record traps at the throw site so queued calls never run by @vados-cosmonic in #2239

- _(bindgen)_ trap on invalid handle indices and callback codes by @vados-cosmonic

- _(bindgen)_ race only async-lifted exports against task resolution by @vados-cosmonic

- _(bindgen)_ stop the lock handoff from spinning while the holder is blocked by @vados-cosmonic

- _(bindgen)_ do not resume a deadlocked wait with a fabricated cancellation by @vados-cosmonic

- _(bindgen)_ deliver a callback export's result at task.return by @vados-cosmonic

- _(bindgen)_ run callbacks that reach a sync start call under JSPI by @vados-cosmonic

- _(bindgen)_ trap when task.return's result type is not the function's by @vados-cosmonic

- _(bindgen)_ trap the caller when an async-lowered callee exits unresolved by @vados-cosmonic

- _(bindgen)_ block synchronous stream and future copies that cannot complete by @vados-cosmonic

- _(bindgen)_ reserve every intrinsic name against local names by @vados-cosmonic

- _(bindgen)_ keep a deferred subtask start from failing outside its call by @vados-cosmonic

- _(bindgen)_ trap on an invalid waitable set in a callback WAIT by @vados-cosmonic

- _(bindgen)_ recheck backpressure after acquiring the exclusive lock by @vados-cosmonic

- _(bindgen)_ let async-lifted callees of sync-lowered calls block by @vados-cosmonic

- _(bindgen)_ resolve stackful async lifts only through task.return by @vados-cosmonic

- _(bindgen)_ allow zero-length same-component non-numeric stream copies by @vados-cosmonic

- _(bindgen)_ trap when waitable-set.poll is given a non-set handle by @vados-cosmonic

- _(bindgen)_ trap on out-of-range resource handle indices by @vados-cosmonic

- _(bindgen)_ trap on backpressure.dec below zero by @vados-cosmonic

- _(bindgen)_ harden per-instance WebAssembly overrides by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ group global overrides under shim options by @vados-cosmonic




## [2.15.0] - 2026-10-05

### 🐛 Bug Fixes

- _(bindgen)_ load conditional-suspending trampolines through getCoreModule by @O6lvl4



## New Contributors
* @O6lvl4 made their first contribution


## [2.14.0] - 2026-10-02

### 🚀 Features

- _(bindgen)_ dispose host async values discarded by guests by @vados-cosmonic

- _(bindgen)_ allow skipping validation of copied strings by @vados-cosmonic

- _(bindgen)_ implement latin1 and compact utf16 transcoders by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ preserve computed memory addresses beyond wasm32 by @vados-cosmonic

- _(bindgen)_ match the canonical ABI for strings and pointers by @vados-cosmonic

- _(bindgen)_ lift utf16 strings passed to task.return in #2186

- _(bindgen)_ lower owned async import results into the call site's table by @luizribeiro

- _(bindgen)_ implement utf16 copy transcoder in #2184

- _(bindgen)_ recover stale task metadata in compatibility imports by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ make utf16 validating copy an intrinsic by @vados-cosmonic




## [2.13.0] - 2026-09-28

### 🐛 Bug Fixes

- _(bindgen)_ retire cancelled tasks before entry by @vados-cosmonic

- _(bindgen)_ resolve live FACT context tasks by @vados-cosmonic

- _(bindgen)_ target callback cancellation delivery by @vados-cosmonic

- _(bindgen)_ tighten subtask cancellation scheduling by @vados-cosmonic

- _(bindgen)_ preserve completed future events by @vados-cosmonic

- _(bindgen)_ deliver idle stream and future drop events by @vados-cosmonic




## [2.12.1] - 2026-09-28

This release fixes the following important security advisory filed against Jco:
[GHSA-3827-xxx2-c5qc](https://github.com/bytecodealliance/jco/security/advisories/GHSA-3827-xxx2-c5qc)

### 🐛 Bug Fixes

- _(bindgen)_ trap on out-of-bounds list lifts by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ fix clippy by @vados-cosmonic in #2159




## [2.12.0] - 2026-09-23

### 🐛 Bug Fixes

- _(bindgen)_ deconflict instantiation helper locals from WIT import names by @GreenBusDriver in #2135


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ support Wasmtime 49 translation APIs by @vados-cosmonic



## New Contributors
* @GreenBusDriver made their first contribution in [#2135](https://github.com/bytecodealliance/jco/pull/2135)


## [2.11.0] - 2026-09-16

### 🚀 Features

- _(bindgen)_ introduce call runtime mode by @andreiltd


### 🐛 Bug Fixes

- _(bindgen)_ address code review feedback by @andreiltd in #2132




## [2.10.1] - 2026-09-14

### 🐛 Bug Fixes

- _(bindgen)_ stop false deadlock traps around cancelled host stream reads by @vados-cosmonic in #2109




## [2.10.0] - 2026-09-11

### 🚀 Features

- _(bindgen)_ add opt-in dealloc for owned abi buffers by @andreiltd in #2105


### 🐛 Bug Fixes

- _(bindgen)_ isolate resource destructor task contexts by @vados-cosmonic


### 🧪 Testing

- _(bindgen)_ require a fresh task for resource destructors by @vados-cosmonic




## [2.9.0] - 2026-09-06

### 🚀 Features

- _(bindgen)_ report the state behind a detected deadlock by @vados-cosmonic in #2041

- _(bindgen)_ support wildcard async functions by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ track guest starts during deadlock detection by @vados-cosmonic

- _(bindgen)_ use taskState when reporting deadlocks by @vados-cosmonic in #2049

- _(bindgen)_ drive cancellation cleanup through JSPI suspension by @vados-cosmonic in #2033

- _(bindgen)_ resolve async transpilation regressions by @vados-cosmonic

- _(bindgen)_ reconcile eager async scheduling by @vados-cosmonic

- _(bindgen)_ preserve eager canonical async scheduling by @vados-cosmonic

- _(bindgen)_ enforce canonical async operation state by @vados-cosmonic

- _(bindgen)_ reject transfers from waitable sets by @vados-cosmonic

- _(bindgen)_ poison trapped component instances by @vados-cosmonic

- _(bindgen)_ canonicalize core WebAssembly traps by @vados-cosmonic

- _(bindgen)_ restore suspending import invocation by @vados-cosmonic

- _(bindgen)_ preserve canonical FACT trap messages by @vados-cosmonic

- _(bindgen)_ complete void cross-ABI calls eagerly by @vados-cosmonic

- _(bindgen)_ classify suspension by current task by @vados-cosmonic

- _(bindgen)_ complete void cross-ABI calls eagerly by @vados-cosmonic

- _(bindgen)_ lift callbackless async results by @vados-cosmonic

- _(bindgen)_ reject terminal future and stream use by @vados-cosmonic

- _(bindgen)_ track resource borrows per task by @vados-cosmonic

- _(bindgen)_ use canonical intra-component future trap by @vados-cosmonic

- _(bindgen)_ track blocked future writer component by @vados-cosmonic

- _(bindgen)_ reject dropping busy streams by @vados-cosmonic

- _(bindgen)_ preserve synchronous suspending imports by @vados-cosmonic in #2014

- _(bindgen)_ preserve JSPI continuation scheduling by @vados-cosmonic

- _(bindgen)_ let manually async tasks suspend by @vados-cosmonic

- _(bindgen)_ trap blocking component starts by @vados-cosmonic

- _(bindgen)_ split sync return from callee exit by @vados-cosmonic

- _(bindgen)_ track external async wake sources by @vados-cosmonic

- _(bindgen)_ detect store-wide async deadlocks by @vados-cosmonic

- _(bindgen)_ suspend cancellable thread yields by @vados-cosmonic

- _(bindgen)_ propagate cancellable wait metadata by @vados-cosmonic

- _(bindgen)_ enter async subtasks of blocking callees synchronously by @vados-cosmonic in #2008

- _(bindgen)_ finish cancelled slices before resuming by @vados-cosmonic

- _(bindgen)_ defer callback yields to the scheduler by @vados-cosmonic

- _(bindgen)_ reserve async callee entry before start by @vados-cosmonic

- _(bindgen)_ hold sync callee entry until return by @vados-cosmonic

- _(bindgen)_ preserve host-injected stream data across read cancellation by @vados-cosmonic in #2029

- _(bindgen)_ keep async stream operations synchronous by @vados-cosmonic

- _(bindgen)_ allocate readable stream handles first by @vados-cosmonic

- _(bindgen)_ return sync lowers at task return by @vados-cosmonic

- _(bindgen)_ preserve cancellation after partial stream copies by @vados-cosmonic

- _(bindgen)_ start suspending async lowers immediately by @vados-cosmonic

- _(bindgen)_ skip return lowering for cancelled tasks by @vados-cosmonic

- _(bindgen)_ resume cancellable subtasks immediately by @vados-cosmonic

- _(bindgen)_ avoid promoting mutable table exports by @vados-cosmonic in #2000

- _(bindgen)_ gate sync-call suspension on JSPI by @vados-cosmonic

- _(bindgen)_ detect suspension through mutable tables by @vados-cosmonic

- _(bindgen)_ defer entry for suspending async callees by @vados-cosmonic

- _(bindgen)_ complete non-suspending async lowers eagerly by @vados-cosmonic

- _(bindgen)_ avoid suspending async future operations by @vados-cosmonic

- _(bindgen)_ propagate suspending sync call exports by @vados-cosmonic

- _(bindgen)_ allocate readable future handles first by @vados-cosmonic

- _(bindgen)_ align invalid resource handle traps by @vados-cosmonic

- _(bindgen)_ report dropped partial streams by @vados-cosmonic

- _(bindgen)_ transfer owned stream resources by @vados-cosmonic

- _(bindgen)_ clean up blocking call subtasks by @vados-cosmonic

- _(bindgen)_ align unresolved subtask drop trap by @vados-cosmonic

- _(bindgen)_ complete callbackless async lifts by @vados-cosmonic

- _(bindgen)_ track blocking state across guest calls by @vados-cosmonic

- _(bindgen)_ avoid inferred async name markers by @vados-cosmonic

- _(bindgen)_ preserve synchronous export bindings by @vados-cosmonic

- _(bindgen)_ separate future endpoint drop state by @vados-cosmonic

- _(bindgen)_ settle manually async task failures by @vados-cosmonic

- _(bindgen)_ infer suspending component exports by @vados-cosmonic

- _(bindgen)_ share future endpoint drop state by @vados-cosmonic

- _(bindgen)_ match waitable-set drop trap by @vados-cosmonic

- _(bindgen)_ start async subtasks before returning by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ share canonical trap messages by @vados-cosmonic in #2024

- _(bindgen)_ consolidate async analysis state by @vados-cosmonic in #1992

- _(bindgen)_ name transpile bindgen results by @vados-cosmonic


### 🧪 Testing

- _(bindgen)_ cover async deadlock scheduling by @vados-cosmonic

- _(bindgen)_ cover cancellable suspension intrinsics by @vados-cosmonic

- _(bindgen)_ cover async call admission ordering by @vados-cosmonic




## [2.8.1] - 2026-08-24

### 🐛 Bug Fixes

- _(bindgen)_ preserve task context across core helper calls by @vados-cosmonic

- _(bindgen)_ run resource destructors in guest task context by @vados-cosmonic




## [2.8.0] - 2026-08-23

### 🚀 Features

- _(bindgen)_ support WIT unpacking by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ preserve lifted stream completion on dispose by @vados-cosmonic in #1955

- _(bindgen)_ support zero-copy encoding with old adapters by @vados-cosmonic in #1945

- _(bindgen)_ restore zero-copy UTF-8 lowering by @vados-cosmonic

- _(bindgen)_ fix enum collision by @vados-cosmonic in #1944

- _(bindgen)_ support unit futures and streams by @vados-cosmonic

- _(bindgen)_ complete may-leave enforcement by @vados-cosmonic




## [2.7.0] - 2026-08-21

### 🚀 Features

- _(bindgen)_ add enum values screaming case option by @vados-cosmonic

- _(bindgen)_ enable namespace objects for enums,variants,flags by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ stream drop semantics by @vados-cosmonic

- _(bindgen)_ create task before arg handling for core wasm exports by @vados-cosmonic

- _(bindgen)_ return directly from async host imports by @vados-cosmonic

- _(bindgen)_ use of subtask resolve check by @vados-cosmonic

- _(bindgen)_ honor core ABI for lowered imports by @vados-cosmonic

- _(bindgen)_ avoid TypeScript variant name collisions by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ use option for inlining variant cases by @vados-cosmonic




## [2.6.0] - 2026-08-19

### 🚀 Features

- _(bindgen)_ add opt-in bigint flags by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ register generated intrinsic usages by @vados-cosmonic

- _(bindgen)_ avoid cancelling next operation when pending by @vados-cosmonic

- _(bindgen)_ validate lifted list pointer alignment by @vados-cosmonic

- _(bindgen)_ emit FutureEnd classes for FutureRead/FutureWrite by @evanlhatch

- _(bindgen)_ sort RESERVED_KEYWORDS so binary_search finds eval by @evanlhatch in #1899


### 🚜 Refactor

- _(bindgen)_ move future & stream helpers to own intrinsics by @vados-cosmonic in #1902

- _(bindgen)_ move stream and future functions out of cstate by @vados-cosmonic

- _(bindgen)_ discover intrinsic dependencies while rendering by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ lint by @vados-cosmonic in #1900



## New Contributors
* @evanlhatch made their first contribution


## [2.5.0] - 2026-08-19

### 🚀 Features

- _(bindgen)_ accept wrapped/unwrapped results from host imports by @vados-cosmonic

- _(bindgen)_ allow disabling ComponentError wrap for sync calls by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ current task during WebAssembly.initialize by @vados-cosmonic

- _(bindgen)_ restrict numeric conversions by @vados-cosmonic in #1882




## [2.4.0] - 2026-08-14

### 🚀 Features

- _(bindgen)_ detect and disable component after trap by @vados-cosmonic

- _(bindgen)_ expose explicit TrapError by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ trap on invalid resource handles by @vados-cosmonic in #1874

- _(bindgen)_ propagate async result lowering errors by @vados-cosmonic in #1866

- _(bindgen)_ propagate async import rejections by @vados-cosmonic in #1865

- _(bindgen)_ fix typo in var name for variant alignment by @vados-cosmonic in #1864




## [2.3.1] - 2026-08-10

### 🐛 Bug Fixes

- _(bindgen)_ prevent lifted future call races by @vados-cosmonic in #1852




## [2.3.0] - 2026-08-10

### 🐛 Bug Fixes

- _(bindgen)_ defer lifted stream values until unlock by @vados-cosmonic in #1848

- _(bindgen)_ task locking, i32 lifting, sync-lowered async by @vados-cosmonic

- _(bindgen)_ future transfer, guest call jspi, flat type join by @vados-cosmonic

- _(bindgen)_ keep the current-task register correct across JSPI suspensions by @lann

- _(bindgen)_ implement future.transfer by @lann

- _(bindgen)_ extract the sync lowering's spilled-result return pointer in prepare-call by @lann

- _(bindgen)_ make the per-slice exclusive lock owned and waited by @lann

- _(bindgen)_ defer resource class references in own-lift metadata by @lann

- _(bindgen)_ harden async-lowered import return handshake by @lann

- _(bindgen)_ batch stream element copies in both directions by @lann

- _(bindgen)_ allow spilled async call parameters by @vados-cosmonic in #1847

- _(bindgen)_ drop stray resolve/reject from _asyncStartCall driver-loop call by @lann

- _(bindgen)_ implement subtask.cancel per the Canonical ABI by @lann

- _(bindgen)_ fix utf-16 string lowering by @lann in #1838

- _(bindgen)_ lower string length as bytes, not codepoints by @lann

- _(bindgen)_ fix TypeError from sync-lowered async funcs by @lann in #1839

- _(bindgen)_ fix utf-8 to utf-16 transcode length calculation by @lann in #1840




## [2.2.2] - 2026-08-05

### 🐛 Bug Fixes

- _(bindgen)_ flags lowered little-endianly by @lann in #1834




## [2.2.1] - 2026-08-04

### 🐛 Bug Fixes

- _(bindgen)_ single future wrapping for manuall-async exports by @vados-cosmonic




## [2.2.0] - 2026-08-03

### 🚀 Features

- _(bindgen)_ expose the wasm exnref support switch by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ dispose component resources correctly by @vados-cosmonic

- _(bindgen)_ scope nested future task completion by @vados-cosmonic

- _(bindgen)_ nested futures implementation by @vados-cosmonic

- _(bindgen)_ generate named stream and future types by @andreiltd in #1785




## [2.1.2] - 2026-07-27

### 🐛 Bug Fixes

- _(bindgen)_ reject task on driver loop exception by @lann in #1775




## [2.1.1] - 2026-07-26

### 🐛 Bug Fixes

- _(bindgen)_ lowered 8-bit writes actually write 8 bits by @lann in #1768




## [2.1.0] - 2026-07-25

### 🚀 Features

- _(bindgen)_ support component model implements and external-id by @ricochet in #1756

- _(bindgen)_ add support for map<t> by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ fix dropping multiple borrow types in one func by @lann in #1760


### 🚜 Refactor

- _(bindgen)_ use wasm_encoder::reencode API by @vados-cosmonic in #1758


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ update upstream deps by @vados-cosmonic

- _(bindgen)_ fix clippy lints by @vados-cosmonic in #1744




## [2.0.11] - 2026-07-09

### 🐛 Bug Fixes

- _(bindgen)_ async host import stream/future result lowering by @lann in #1739

- _(bindgen)_ render string encode intrinsics for flat string lowering by @lann in #1738




## [2.0.10] - 2026-07-06

### 🐛 Bug Fixes

- _(bindgen)_ treat `undefined` as `none` when lowering options by @GamePad64 in #1722




## [2.0.9] - 2026-06-30

### 🚀 Features

- _(bindgen)_ cache WebAssembly.promising wrapped callees by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ emit Option/Result type aliases outside the world interface by @vados-cosmonic




## [2.0.8] - 2026-06-29

### 🐛 Bug Fixes

- _(bindgen)_ catch and debug log failures for unresolved host calls by @vados-cosmonic in #1704




## [2.0.7] - 2026-06-29

### 🐛 Bug Fixes

- _(bindgen)_ plug subtask memory leak during sync host calls by @vados-cosmonic in #1700




## [2.0.6] - 2026-06-26

### 🐛 Bug Fixes

- _(bindgen)_ export result handling, stricter resolution check by @vados-cosmonic in #1690




## [2.0.5] - 2026-06-26

### 🐛 Bug Fixes

- _(bindgen)_ centralize task rejection handling to task.exit() by @vados-cosmonic




## [2.0.4] - 2026-06-26

### 🐛 Bug Fixes

- _(bindgen)_ avoid using task.reject by @vados-cosmonic in #1681

- _(bindgen)_ fix use of undefined current subtask by @vados-cosmonic in #1677

- _(bindgen)_ streams/futures in waitable sets cannot be lifted by @vados-cosmonic in #1670




## [2.0.3] - 2026-06-16

### 🐛 Bug Fixes

- _(bindgen)_ fix missing async stream early intrinsic by @gurkerl83 in #1646

- _(bindgen)_ include missing enum lifting early intrinsic by @gurkerl83

- _(bindgen)_ utf-16 bindgen by @gurkerl83



## New Contributors
* @gurkerl83 made their first contribution in [#1646](https://github.com/bytecodealliance/jco/pull/1646)


## [2.0.2] - 2026-06-15

### ⚙️ Miscellaneous Tasks

- _(bindgen)_ update to WASI 0.3.0 by @vados-cosmonic




## [2.0.1] - 2026-06-15

### 🐛 Bug Fixes

- _(bindgen)_ storage len accounting when lifting lists by @vados-cosmonic in #1634




## [2.0.0] - 2026-06-11

### 🐛 Bug Fixes

- _(bindgen)_ flattening of f32 in variant by @vados-cosmonic

- _(bindgen)_ direct param lifts by @vados-cosmonic in #1615

- _(bindgen)_ context.get/set deps by @vados-cosmonic

- _(bindgen)_ save component idx during gen for context.{get,set} by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ rework lowers for variant based types by @vados-cosmonic




## [1.20.1] - 2026-06-10

### 🐛 Bug Fixes

- _(bindgen)_ let host provided imports enter immediately by @andreiltd in #1619




## [1.20.0] - 2026-06-10

### 🚀 Features

- _(bindgen)_ pass through generation purpose (import/export) by @vados-cosmonic

- _(bindgen)_ add Waitable#waitForPendingEvent by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ perform lifts on async-ness and host imports by @vados-cosmonic

- _(bindgen)_ yield intrinsic using removed yield fn by @vados-cosmonic

- _(bindgen)_ start lowered import in microtask by @vados-cosmonic

- _(bindgen)_ use new JS task for subtask start by @vados-cosmonic

- _(bindgen)_ remove current task wait code by @vados-cosmonic

- _(bindgen)_ mark thread yield as early trampoline by @vados-cosmonic

- _(bindgen)_ use of jspi for yield by @vados-cosmonic

- _(bindgen)_ set typedArray in js lowering functions by @lann in #1611


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ add debug logging for errors during calls by @vados-cosmonic

- _(bindgen)_ improve logging, add check for return fn called by @vados-cosmonic

- _(bindgen)_ improve debug logging by @vados-cosmonic



## New Contributors
* @lann made their first contribution in [#1611](https://github.com/bytecodealliance/jco/pull/1611)


## [1.19.7] - 2026-06-08

### 🐛 Bug Fixes

- _(bindgen)_ complete host stream reads after partial progress by @andreiltd in #1604

- _(bindgen)_ lower async flag results with js field names by @andreiltd in #1598

- _(bindgen)_ generate ASYNC_BLOCKED_CODE for futures by @andreiltd in #1599




## [1.19.6] - 2026-06-02

### 🐛 Bug Fixes

- _(bindgen)_ restore storageLen budget after a list field in records and tuples by @temporaryfix in #1586



## New Contributors
* @temporaryfix made their first contribution in [#1586](https://github.com/bytecodealliance/jco/pull/1586)


## [1.19.5] - 2026-06-01

### 🐛 Bug Fixes

- _(bindgen)_ track resource origination at runtime by @vados-cosmonic

- _(bindgen)_ resource transfer logic by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ clearer autovivicaion of individual handle table by @vados-cosmonic in #1572

- _(bindgen)_ make handle tables global screaming snake case by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ remove dead code by @vados-cosmonic




## [1.19.4] - 2026-05-27

### 🐛 Bug Fixes

- _(bindgen)_ remove _isHostProvided by @vados-cosmonic

- _(bindgen)_ avoid spread calls for host stream buffers by @andreiltd in #1561

- _(bindgen)_ support rejecting oversized host stream reads by @andreiltd




## [1.19.3] - 2026-05-26

### 🐛 Bug Fixes

- _(bindgen)_ propagate host stream drop/cancel by @andreiltd

- _(bindgen)_ support for WIT type aliases


### 🚜 Refactor

- _(bindgen)_ match logic for type resolution for type aliases by @vados-cosmonic in #1549




## [1.19.2] - 2026-05-20

### 🐛 Bug Fixes

- _(bindgen)_ lift imported own handles via captureTable by @andreiltd in #1515


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ update git cliff config by @vados-cosmonic




## [1.19.1] - 2026-05-19

### 🐛 Bug Fixes

- _(bindgen)_ fix realloc fn lowering by @andreiltd in #1509




## [1.19.0] - 2026-05-16

### 🚀 Features

- _(bindgen)_ allow expanding numeric chunks in stream lowering by @andreiltd in #1481

- _(bindgen)_ add support for stream reads with count > 1 by @andreiltd


### 🐛 Bug Fixes

- _(bindgen)_ avoid assuming WebAssembly global is present by @vados-cosmonic in #1497

- _(bindgen)_ getGlobalCurrentTaskMeta null handling by @wondenge in #1378

- _(bindgen)_ use builder for TranspileOpts by @vados-cosmonic in #1490

- _(bindgen)_ make canon opts optional for func bindgen by @vados-cosmonic in #1488

- _(bindgen)_ register p3 global table-map intrinsics before per-table assignments by @GamePad64 in #1464

- _(bindgen)_ fix result rejection lowering and stream drop propagation by @andreiltd in #1461

- _(bindgen)_ allow external crates to use intrinsic renderer by @vados-cosmonic in #1462

- _(bindgen)_ ensure moving storage pointers by abi size by @andreiltd in #1452

- _(bindgen)_ cache the listValue implementation by @andreiltd in #1445

- _(bindgen)_ lift numeric p3 lists and streams as typed arrays by @andreiltd

- _(bindgen)_ populate imported resource lower metadata by @andreiltd in #1450

- _(bindgen)_ use async ABI for async imports by @andreiltd in #1449

- _(bindgen)_ address code review by @andreiltd

- _(bindgen)_ get blocked copy result from pending event by @andreiltd

- _(bindgen)_ avoid async future and stream host injection deadlocks by @andreiltd


### 🚜 Refactor

- _(bindgen)_ remove usage of _FN_LOCALS by @vados-cosmonic in #1500

- _(bindgen)_ remove canon opts from function bindgen by @vados-cosmonic

- _(bindgen)_ move stream host injection readiness check by @andreiltd in #1437



## New Contributors
* @GamePad64 made their first contribution in [#1464](https://github.com/bytecodealliance/jco/pull/1464)


## [1.19.0-rc.7] - 2026-05-16

### 🚜 Refactor

- _(bindgen)_ remove usage of _FN_LOCALS by @vados-cosmonic in #1500




## [1.19.0-rc.6] - 2026-05-16

### 🐛 Bug Fixes

- _(bindgen)_ avoid assuming WebAssembly global is present by @vados-cosmonic in #1497




## [1.19.0-rc.5] - 2026-05-15

### 🐛 Bug Fixes

- _(bindgen)_ getGlobalCurrentTaskMeta null handling by @wondenge in #1378


### 🚜 Refactor

- _(bindgen)_ remove canon opts from function bindgen by @vados-cosmonic




## [1.19.0-rc.4] - 2026-05-15

### 🐛 Bug Fixes

- _(bindgen)_ use builder for TranspileOpts by @vados-cosmonic in #1490




## [1.19.0-rc.3] - 2026-05-15

### 🚀 Features

- _(bindgen)_ allow expanding numeric chunks in stream lowering by @andreiltd in #1481


### 🐛 Bug Fixes

- _(bindgen)_ make canon opts optional for func bindgen by @vados-cosmonic in #1488




## [1.19.0-rc.2] - 2026-05-13

This RC tests new release machinery that allows for augmenting changelog entries
with custom messages (like this one).


## [1.19.0-rc.1] - 2026-05-13



## [1.19.0-rc.0] - 2026-05-12

### 🚀 Features

- _(bindgen)_ add support for stream reads with count > 1 by @andreiltd


### 🐛 Bug Fixes

- _(bindgen)_ register p3 global table-map intrinsics before per-table assignments by @GamePad64 in #1464

- _(bindgen)_ fix result rejection lowering and stream drop propagation by @andreiltd in #1461

- _(bindgen)_ allow external crates to use intrinsic renderer by @vados-cosmonic in #1462

- _(bindgen)_ ensure moving storage pointers by abi size by @andreiltd in #1452

- _(bindgen)_ cache the listValue implementation by @andreiltd in #1445

- _(bindgen)_ lift numeric p3 lists and streams as typed arrays by @andreiltd

- _(bindgen)_ populate imported resource lower metadata by @andreiltd in #1450

- _(bindgen)_ use async ABI for async imports by @andreiltd in #1449

- _(bindgen)_ address code review by @andreiltd

- _(bindgen)_ get blocked copy result from pending event by @andreiltd

- _(bindgen)_ avoid async future and stream host injection deadlocks by @andreiltd


### 🚜 Refactor

- _(bindgen)_ move stream host injection readiness check by @andreiltd in #1437



## New Contributors
* @GamePad64 made their first contribution in [#1464](https://github.com/bytecodealliance/jco/pull/1464)


## [1.18.0] - 2026-04-29

### 🚀 Features

- _(bindgen)_ implement future<future<t>> lower by @vados-cosmonic

- _(bindgen)_ fill out future lower impl by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ return state-only handle when async-lowered import resolves eagerly by @andreiltd in #1434

- _(bindgen)_ use waitable index in p3 future event payload by @andreiltd in #1433

- _(bindgen)_ lint & nested future check by @vados-cosmonic in #1422

- _(bindgen)_ progress towards nested futture read by @vados-cosmonic

- _(bindgen)_ fix task.return param spill check by @vados-cosmonic

- _(bindgen)_ more direct task failure by @vados-cosmonic

- _(bindgen)_ fix error passing for initial export call errors by @vados-cosmonic

- _(bindgen)_ re-enable determinism coinflip by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ update comment by @vados-cosmonic

- _(bindgen)_ set errored on tasks that error early by @vados-cosmonic




## [1.17.0] - 2026-04-22


## New Contributors
* @QuantumSegfault made their first contribution in [#1421](https://github.com/bytecodealliance/jco/pull/1421)


## [1.16.8] - 2026-04-18

### 🚜 Refactor

- _(bindgen)_ update 'use jco' directive to 'use components' by @vados-cosmonic




## [1.16.7] - 2026-04-17

### 🚀 Features

- _(bindgen)_ add --strict option for enabling type checks by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ remove leftover debug code by @vados-cosmonic




## [1.16.6] - 2026-04-16

### 🚀 Features

- _(bindgen)_ add support for p3 futures by @vados-cosmonic

- _(bindgen)_ add explicit checks for lowered numeric primitives by @vados-cosmonic

- _(bindgen)_ host side stream writes from any async iterator by @vados-cosmonic

- _(bindgen)_ implement Instruction::StreamLower by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ use IndexMap for deterministic export iteration order by @wondenge

- _(bindgen)_ resource hookup for imports by @vados-cosmonic in #1371

- _(bindgen)_ use adhoc mapping while generating lift/lower fns by @vados-cosmonic

- _(bindgen)_ impl async stream lower owned resources by @vados-cosmonic

- _(bindgen)_ implementation of flat lower own by @vados-cosmonic

- _(bindgen)_ fix async future JS codegen producing invalid output by @wondenge in #1367

- _(bindgen)_ async stream list lower impl by @vados-cosmonic

- _(bindgen)_ option, result, flag lowers by @vados-cosmonic

- _(bindgen)_ async stream option & result lowering by @vados-cosmonic

- _(bindgen)_ revert utf16 encoding changes by @vados-cosmonic

- _(bindgen)_ utf16 decode logic by @vados-cosmonic

- _(bindgen)_ fill in missing lower impls by @vados-cosmonic

- _(bindgen)_ async stream record lowering impl by @vados-cosmonic

- _(bindgen)_ async string flat lowering missing realloc by @vados-cosmonic

- _(bindgen)_ missing ctx in memory usage by @vados-cosmonic

- _(bindgen)_ host-side write post-read event clearing by @vados-cosmonic

- _(bindgen)_ fix Instruction::StreamLift in async contexts by @vados-cosmonic

- _(bindgen)_ done check during read by @vados-cosmonic

- _(bindgen)_ check for host data in host-controlled streams by @vados-cosmonic

- _(bindgen)_ stream drop logic by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ use upstream indexmap dep by @vados-cosmonic

- _(bindgen)_ factor out strewam write injection, use w/ lower by @vados-cosmonic

- _(bindgen)_ resource lift handling by @vados-cosmonic

- _(bindgen)_ move resouce scope tracking by @vados-cosmonic in #1358

- _(bindgen)_ use older iteration pattern for node 18/20 by @vados-cosmonic in #1343

- _(bindgen)_ rework lowering code by @vados-cosmonic

- _(bindgen)_ late handling of string encoding by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ update wasm/wit deps to 0.245.1 by @vados-cosmonic

- _(bindgen)_ fmt by @vados-cosmonic

- _(bindgen)_ clippy by @vados-cosmonic



## New Contributors
* @wondenge made their first contribution


## [1.16.5] - 2026-03-30

### 🚀 Features

- _(bindgen)_ configure wasmparser for wasm 3.0 support by @vados-cosmonic in #1348

- _(bindgen)_ add drop for external stream class by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ generate ancillary type generation for functions by @vados-cosmonic

- _(bindgen)_ bindgen runtime bugs by @vados-cosmonic in #1347

- _(bindgen)_ flat stream lift for nested streams by @vados-cosmonic

- _(bindgen)_ allow for imported resources to be lifted out by @vados-cosmonic

- _(bindgen)_ more gracefully handle missing type data by @vados-cosmonic

- _(bindgen)_ add remaining stream lift tests by @vados-cosmonic




## [1.16.4] - 2026-03-24

### 🐛 Bug Fixes

- _(bindgen)_ regression in support for core wasm export initialize by @vados-cosmonic




## [1.16.3] - 2026-03-23

### 🚀 Features

- _(bindgen)_ add stream lift for flags by @vados-cosmonic

- _(bindgen)_ add flat lift for tuple<t> by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ stream timing issue by @vados-cosmonic

- _(bindgen)_ list canon lower for special cased list<u8> by @vados-cosmonic

- _(bindgen)_ use of async enter by @vados-cosmonic

- _(bindgen)_ error tag name by @vados-cosmonic

- _(bindgen)_ async flat lift impl for fixed length lists by @vados-cosmonic

- _(bindgen)_ list async lift impls for list & fixed size list by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ impl for fixed/unknown length lists by @vados-cosmonic

- _(bindgen)_ rework async lift for enums by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ clippy by @vados-cosmonic

- _(bindgen)_ show value in debug msg for incorrect variant input by @vados-cosmonic




## [1.16.2] - 2026-03-18

### 🚀 Features

- _(bindgen)_ implement fixed length lists by @yannbolliger


### 🐛 Bug Fixes

- _(bindgen)_ make all bindings const by @yannbolliger in #1315




## [1.16.1] - 2026-03-18

### 🐛 Bug Fixes

- _(bindgen)_ variant lifting impl, update code for lowering by @vados-cosmonic in #1316

- _(bindgen)_ record lift implementation by @vados-cosmonic




## [1.16.0] - 2026-03-17

### 🚀 Features

- _(bindgen)_ add stubs for {Enter,Exit}SyncCall by @vados-cosmonic in #1279

- _(bindgen)_ add basic avoidance of overlapping async task runs by @vados-cosmonic


### 🐛 Bug Fixes

- _(bindgen)_ flat string lift by @vados-cosmonic

- _(bindgen)_ allow overriding lower import trampolines for deno by @vados-cosmonic

- _(bindgen)_ err ctx impl by @vados-cosmonic

- _(bindgen)_ stream impl, determinism, async machinery by @vados-cosmonic

- _(bindgen)_ wait for exits rather than result returns by @vados-cosmonic

- _(bindgen)_ avoid component invariant checking for host tasks by @vados-cosmonic

- _(bindgen)_ remove lift/lower duplication on task.resolve by @vados-cosmonic

- _(bindgen)_ stream end handling, event loop by @vados-cosmonic


### 🚜 Refactor

- _(bindgen)_ consistent use of promise with resolvers ponyfill by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ remove leftover debug line by @vados-cosmonic in #1308

- _(bindgen)_ add debugging to unexpected results branch by @vados-cosmonic

- _(bindgen)_ update upstream deps by @vados-cosmonic

- _(bindgen)_ remove extra tick by @vados-cosmonic

- _(bindgen)_ fmt by @vados-cosmonic




## [1.15.0] - 2026-02-13

### 🚀 Features

- _(bindgen)_ add p3 stream implementation by @vados-cosmonic

- _(bindgen)_ add semver-compatible matching by @ricochet


### 🐛 Bug Fixes

- _(bindgen)_ enable wasm exceptions proposal support by @rioam2 in #1258

- _(bindgen)_ missing scope_id for resource borrow by @vados-cosmonic

- _(bindgen)_ async host import lookup by @vados-cosmonic

- _(bindgen)_ resource connecting, comments around lifts for futures by @vados-cosmonic

- _(bindgen)_ resource tracking by @vados-cosmonic

- _(bindgen)_ typo in lift code by @vados-cosmonic

- _(bindgen)_ unit stream copy check by @vados-cosmonic

- _(bindgen)_ refactor canon list lower handling by @vados-cosmonic

- _(bindgen)_ s32 flat lower by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

- _(bindgen)_ lint by @vados-cosmonic

- _(bindgen)_ fix clippy by @vados-cosmonic in #1252

- _(bindgen)_ cargo fmt by @vados-cosmonic



## New Contributors
* @rioam2 made their first contribution in [#1258](https://github.com/bytecodealliance/jco/pull/1258)


## [1.14.1] - 2026-02-04

### 🐛 Bug Fixes

* let instead of const on backpressureCleared because it is reassigned

## New Contributors
* @rgripper made their first contribution in [#1241](https://github.com/bytecodealliance/jco/pull/1241)


## [1.14.0] - 2026-02-01

### 🚀 Features

* *(bindgen)* add "use jco" telemetry directive by @vados-cosmonic

* *(bindgen)* add a check for multiple tasks for a wasm export by @vados-cosmonic

* *(bindgen)* lower impl for results/variants, error context by @vados-cosmonic

* *(bindgen)* add machinery for lowering guest->guest async results by @vados-cosmonic

* *(bindgen)* require lifted exports to be async lowered by @vados-cosmonic

* *(bindgen)* wrap detected lowers for host fns by @vados-cosmonic

* *(bindgen)* record call metadata with subtasks by @vados-cosmonic

* *(bindgen)* support recording memories for components by @vados-cosmonic

* *(bindgen)* introduce global per-component async lower lookup by @vados-cosmonic

* *(bindgen)* async lowering logic for host imports by @vados-cosmonic

* *(bindgen)* add trampoline for lower import by @vados-cosmonic

* *(bindgen)* generate subtasks for async host imports by @vados-cosmonic

* *(bindgen)* distinguish host provided imports by @vados-cosmonic

* *(bindgen)* implement gc valtype conversion by @vados-cosmonic


### 🐛 Bug Fixes

* *(bindgen)* remove extraneous subtask resolve by @vados-cosmonic

* *(bindgen)* params/result ptr separation, import key trimming by @vados-cosmonic

* *(bindgen)* waitable set poll functionality for latest p3 updates by @vados-cosmonic

* *(bindgen)* param checking logic, prepare call by @vados-cosmonic

* *(bindgen)* fix bugs in future/stream & waitable trampolines by @vados-cosmonic

* *(bindgen)* post-return test, loosen reqs for fused post-return by @vados-cosmonic

* *(bindgen)* lowers for top level (root) host imports by @vados-cosmonic

* *(bindgen)* disable useful error test, fix fn name parsing by @vados-cosmonic

* *(bindgen)* async host imports by @vados-cosmonic

* *(bindgen)* subtask return logic for fused components by @vados-cosmonic

* *(bindgen)* wire up fused lift lower by @vados-cosmonic

* *(bindgen)* interpolation on string length during encoding by @vados-cosmonic

* *(bindgen)* working basic async host imports by @vados-cosmonic

* *(bindgen)* lowering, refactor string intrinsics for clarity by @vados-cosmonic

* *(bindgen)* memory index usage by @vados-cosmonic

* *(bindgen)* update async task & host code by @vados-cosmonic

* *(bindgen)* pass in memory getter to lower import by @vados-cosmonic

* *(bindgen)* host import in subtask start logic by @vados-cosmonic

* *(bindgen)* backpressure functionality by @vados-cosmonic

* *(bindgen)* fix missing backpressure machinery by @vados-cosmonic

* *(bindgen)* webidl binding account for missing internal keys by @vados-cosmonic

* *(bindgen)* allow missing current task by @vados-cosmonic

* *(bindgen)* required intrisnics for err context by @vados-cosmonic

* *(bindgen)* host provided hint on constructors by @vados-cosmonic

* *(bindgen)* use of size param, increase code limit by @vados-cosmonic

* *(bindgen)* fix host async import calling by @vados-cosmonic

* *(bindgen)* workaround lint for unused variables in macros by @vados-cosmonic in #1166

* *(bindgen)* loosen checks for task completion, fix conflict by @vados-cosmonic

* *(bindgen)* fix post return lookup by @vados-cosmonic

* *(bindgen)* async impl for task state & subtask management by @vados-cosmonic

* *(bindgen)* use ponyfill for `Promise.withResolvers` by @wooorm-arcjet in #1156


### 🚜 Refactor

* *(bindgen)* remove AsyncTask#pollForEvent by @vados-cosmonic

* *(bindgen)* clean up some code by @vados-cosmonic

* *(bindgen)* rework memory idx setting for tasks by @vados-cosmonic

* *(bindgen)* followup for rename of task creation intrinsic by @vados-cosmonic

* *(bindgen)* rename task creation intrinsic by @vados-cosmonic

* *(bindgen)* more flexibility for missing memories by @vados-cosmonic

* *(bindgen)* rework async task/subtask resolution handling by @vados-cosmonic

* *(bindgen)* exclusive locking logic by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

* *(bindgen)* wit-bindgen -> 0.52.0 by @vados-cosmonic in #1229

* *(bindgen)* add backpressure dec/inc to early trampolines by @vados-cosmonic

* *(bindgen)* rustfmt by @vados-cosmonic in #1151

* *(bindgen)* fix lint by @vados-cosmonic

* *(bindgen)* cleanup testing code by @vados-cosmonic

* *(bindgen)* prep for writing out results for async calls by @vados-cosmonic

* *(bindgen)* remove some overly verbose logging by @vados-cosmonic

* *(bindgen)* temporarily use pre-merged wit-bindgen code by @vados-cosmonic

* *(bindgen)* fix lint by @vados-cosmonic



## New Contributors
* @molarmanful made their first contribution in [#1184](https://github.com/bytecodealliance/jco/pull/1184)
* @wffurr made their first contribution in [#1172](https://github.com/bytecodealliance/jco/pull/1172)
* @wooorm-arcjet made their first contribution in [#1156](https://github.com/bytecodealliance/jco/pull/1156)


## [1.13.0] - 2025-11-03

### 🚀 Features

* *(bindgen)* return promises for sync lowered async functions by @vados-cosmonic


### 🐛 Bug Fixes

* *(bindgen)* allow extended const wasm feature during parse by @vados-cosmonic in #1085

* *(bindgen)* async task return value by @vados-cosmonic in #1084

* *(bindgen)* assert for stack values during a return for async by @vados-cosmonic

* *(bindgen)* fix async return param logic by @vados-cosmonic

* *(bindgen)* declare within declare for reserved words by @vados-cosmonic


### ⚙️ Miscellaneous Tasks

* *(bindgen)* fix lint by @vados-cosmonic

* *(bindgen)* fix lint by @vados-cosmonic

* *(bindgen)* update upstream deps by @vados-cosmonic in #1028

* *(bindgen)* remove leftover debug logs by @vados-cosmonic in #979




## [1.12.0] - 2025-08-25

### 🚀 Features

* *(bindgen)* generate Disposable interface for wasm resources (#901) by @iamrajiv in #901

* *(bindgen)* support futures and streams (#806) by @vados-cosmonic in #806

* *(bindgen)* implement waitable set intrinsics (#767) by @vados-cosmonic in #767

* *(bindgen)* implement yield (#745) by @vados-cosmonic in #745

* *(bindgen)* implement task.cancel (#743) by @vados-cosmonic in #743

* *(bindgen)* implement backpressure.set (#742) by @vados-cosmonic in #742

* *(bindgen)* context.{get|set}, initial task.return impl (#736) by @vados-cosmonic in #736


### 🐛 Bug Fixes

* *(bindgen)* dispose type generation by @vados-cosmonic in #954

* *(bindgen)* small fixups to global task id tracking codegen by @vados-cosmonic in #951


### 🚜 Refactor

* *(bindgen)* intrinsics (#811) by @vados-cosmonic in #811



## New Contributors
* @lrowe made their first contribution in [#956](https://github.com/bytecodealliance/jco/pull/956)
* @dependabot[bot] made their first contribution in [#958](https://github.com/bytecodealliance/jco/pull/958)
* @jco-release-bot made their first contribution in [#930](https://github.com/bytecodealliance/jco/pull/930)
* @iamrajiv made their first contribution in [#901](https://github.com/bytecodealliance/jco/pull/901)
* @elmerbulthuis made their first contribution in [#859](https://github.com/bytecodealliance/jco/pull/859)
* @andreiltd made their first contribution in [#764](https://github.com/bytecodealliance/jco/pull/764)
* @thomas9911 made their first contribution in [#765](https://github.com/bytecodealliance/jco/pull/765)
* @emmanuel-ferdman made their first contribution in [#756](https://github.com/bytecodealliance/jco/pull/756)


## [1.12.0-rc.0] - 2025-08-21

### 🚀 Features

* *(bindgen)* generate Disposable interface for wasm resources (#901) by @iamrajiv in #901

* *(bindgen)* support futures and streams (#806) by @vados-cosmonic in #806

* *(bindgen)* implement waitable set intrinsics (#767) by @vados-cosmonic in #767

* *(bindgen)* implement yield (#745) by @vados-cosmonic in #745

* *(bindgen)* implement task.cancel (#743) by @vados-cosmonic in #743

* *(bindgen)* implement backpressure.set (#742) by @vados-cosmonic in #742

* *(bindgen)* context.{get|set}, initial task.return impl (#736) by @vados-cosmonic in #736


### 🐛 Bug Fixes

* *(bindgen)* small fixups to global task id tracking codegen by @vados-cosmonic in #951


### 🚜 Refactor

* *(bindgen)* intrinsics (#811) by @vados-cosmonic in #811



## New Contributors
* @dependabot[bot] made their first contribution in [#947](https://github.com/bytecodealliance/jco/pull/947)
* @jco-release-bot made their first contribution in [#930](https://github.com/bytecodealliance/jco/pull/930)
* @iamrajiv made their first contribution in [#901](https://github.com/bytecodealliance/jco/pull/901)
* @elmerbulthuis made their first contribution in [#859](https://github.com/bytecodealliance/jco/pull/859)
* @andreiltd made their first contribution in [#764](https://github.com/bytecodealliance/jco/pull/764)
* @thomas9911 made their first contribution in [#765](https://github.com/bytecodealliance/jco/pull/765)
* @emmanuel-ferdman made their first contribution in [#756](https://github.com/bytecodealliance/jco/pull/756)



## [js-component-bindgen-v1.11.0] - 2025-04-28

### ⚙️ Miscellaneous Tasks

* *(bindgen)* decouple jco and component bindgen versioning (#635) by @vados-cosmonic in #635

