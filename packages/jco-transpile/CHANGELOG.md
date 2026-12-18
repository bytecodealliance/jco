# Changelog

## [0.26.0] - 2026-12-17

### 🚀 Features

- _(transpile)_ add a streaming export to load components at runtime by @vados-cosmonic

- _(transpile)_ return the JSPI requirement of transpiled bindings by @vados-cosmonic

### 🐛 Bug Fixes

- _(transpile)_ transpile core modules of 2^28 bytes or more by @vados-cosmonic

- _(transpile)_ resolve sibling deps for WIT world metadata by @eduardomourar in #2619

- _(transpile)_ reject a then export with async instantiation by @vados-cosmonic in #2610

### 🚜 Refactor

- _(transpile)_ build bindgen options in a browser-safe module by @vados-cosmonic

### ⚡ Performance

- _(transpile)_ place streamed core modules by the bindgen's ranges by @vados-cosmonic in #2643

- _(transpile)_ benchmark streaming and binding plans in Chromium by @vados-cosmonic

- _(transpile)_ use the sync fast path by default by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ drop the 2^28-byte core module test by @vados-cosmonic

- _(transpile)_ transpile a core module of 2^28 bytes by @vados-cosmonic

- _(transpile)_ cover thread.yield and overlapping sync lifts by @vados-cosmonic in #2634

- _(transpile)_ require only four-byte event alignment by @vados-cosmonic in #2629

- _(transpile)_ cover misaligned waitable-set event pointers by @seunghyun-24

- _(transpile)_ check that initialization tests for JSPI once by @lucasavila00

- _(transpile)_ cover loading components with the streaming export by @vados-cosmonic

- _(transpile)_ check task elimination with shared export adapters by @vados-cosmonic in #2597

- _(transpile)_ exercise component errors on hosts without JSPI by @vados-cosmonic

- _(transpile)_ check the string fixture uses its UTF-16 decoder by @vados-cosmonic

- _(transpile)_ exercise the shared adapter with task creation by @vados-cosmonic

- _(transpile)_ cover a core module embedded twice by @vados-cosmonic

- _(transpile)_ cover installed adapters and measure export growth by @vados-cosmonic

- _(transpile)_ add absolute size budgets for bundled bindings by @vados-cosmonic

- _(transpile)_ type-check fixture declarations with strict settings by @vados-cosmonic

- _(transpile)_ exercise WIT accessors with a Rust component by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ preview2-shim -> 0.32.2, preview3-shim -> 0.15.1 by @vados-cosmonic in #2664

- _(transpile)_ drop unused @npmcli/run-script dev dependency by @gfx in #2635

## New Contributors

- @gfx made their first contribution in [#2635](https://github.com/bytecodealliance/jco/pull/2635)

## [0.25.0] - 2026-11-30

### 🚀 Features

- _(transpile)_ expose synchronous provider and compilation options by @vados-cosmonic

- _(transpile)_ log the sync fast path blocker with JCO_DEBUG by @vados-cosmonic

- _(transpile)_ add perfSyncFastPath option by @vados-cosmonic

- _(transpile)_ add the runtimeProfile option by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ check malformed WAST at the decoding stage by @vados-cosmonic

- _(transpile)_ cover export exceptions and JSPI request bodies by @vados-cosmonic in #2567

- _(transpile)_ check the sync fast path blocker and its debug log by @vados-cosmonic

- _(transpile)_ split the sync fast path tests by fixture by @vados-cosmonic in #2502

- _(transpile)_ extend sync fast path comparisons by @vados-cosmonic

- _(transpile)_ compare calls with and without sync fast path by @vados-cosmonic

- _(transpile)_ grow memories while adapters copy lists by @vados-cosmonic

- _(transpile)_ benchmark composed components and string lowering by @vados-cosmonic

- _(transpile)_ cover a sync call blocking beside another instance's host wait by @vados-cosmonic

- _(transpile)_ cover task.return memories by instance by @vados-cosmonic

- _(transpile)_ run trap-if-sync-and-waitable-set.wast by @vados-cosmonic

- _(transpile)_ rebuild p3 fixtures with wit-bindgen 0.59 and later by @vados-cosmonic

- _(transpile)_ cover a trap while an async start lowers its arguments by @vados-cosmonic

- _(transpile)_ cover a trap while a sync start lowers its arguments by @vados-cosmonic

- _(transpile)_ cover the thread index of a call waiting to enter by @vados-cosmonic

- _(transpile)_ cover a sync call beside another instance's host wait by @vados-cosmonic

- _(transpile)_ cover a stackful entry behind a blocked first slice by @vados-cosmonic

- _(transpile)_ run trap-if-block-and-sync by @vados-cosmonic

- _(transpile)_ expect a callback-loop trap to poison the instance by @vados-cosmonic

- _(transpile)_ check that a callback code trap poisons the instance by @vados-cosmonic

- _(transpile)_ cover async built-in traps end to end by @vados-cosmonic

- _(transpile)_ cover cancelling an entry queued behind a first slice by @vados-cosmonic

- _(transpile)_ run exit-without-resolving and during-sync-call-exclusive-resume by @vados-cosmonic

- _(transpile)_ expect the synchronous blocking trap for a sync caller of an exited callee by @vados-cosmonic

- _(transpile)_ cover exports named after trampoline intrinsics by @vados-cosmonic

- _(transpile)_ run the sync-call thread scheduling WASTs by @vados-cosmonic

- _(transpile)_ cover a sync-lowered call to a stackful callee without task.return by @vados-cosmonic

- _(transpile)_ vendor component-model WAST fixtures at 585526a by @vados-cosmonic

- _(transpile)_ trap on host resource handles with bit 31 set by @vados-cosmonic in #2538

- _(transpile)_ trap on handle indices with bit 31 set by @vados-cosmonic

- _(transpile)_ cover future drops before event delivery by @vados-cosmonic in #2527

- _(transpile)_ check constructed and lifted resource prototypes by @vados-cosmonic in #2515

- _(transpile)_ verify core import prototypes and explicit bindings by @vados-cosmonic

- _(transpile)_ exercise stale stream cancellation from a Rust guest by @vados-cosmonic in #2513

- _(transpile)_ cover and benchmark host streams returned unread by @vados-cosmonic

- _(transpile)_ cancel the blocked write of the stop fixture by @vados-cosmonic in #2505

- _(transpile)_ cover stream copies with an undelivered event by @vados-cosmonic

- _(transpile)_ trap on stream re-call while an event is pending by @seunghyun-24

- _(transpile)_ consolidate generated binding benchmarks by @vados-cosmonic

- _(transpile)_ benchmark calls through generated bindings by @vados-cosmonic

- _(transpile)_ run the context isolation tests with any runtime by @vados-cosmonic

- _(transpile)_ cover context isolation between tasks and instances by @vados-cosmonic

- _(transpile)_ pass benchmark options before the test callback by @vados-cosmonic in #2494

- _(transpile)_ clarify benchmark failures and retry noisy runs by @vados-cosmonic

- _(transpile)_ write the realloc context fixtures in Rust by @vados-cosmonic in #2492

- _(transpile)_ cover imports named after platform globals by @vados-cosmonic in #2493

- _(transpile)_ cover per-instance debug configuration by @vados-cosmonic

- _(transpile)_ exercise the updated synchronous call adapter by @vados-cosmonic in #2464

### ⚙️ Miscellaneous Tasks

- _(transpile)_ preview2-shim -> 0.32.0, preview3-shim -> 0.15.0 by @vados-cosmonic in #2569

## [0.24.0] - 2026-11-13

### 🐛 Bug Fixes

- _(transpile)_ [**breaking**] keep tool filesystem access private by @vados-cosmonic

- _(transpile)_ handle normalized wasm2js export accesses by @vados-cosmonic

- _(transpile)_ keep the runtime mode helper inside the package by @vados-cosmonic

- _(transpile)_ give the task class benchmark case its store trap by @vados-cosmonic

- _(transpile)_ remove empty list item in test config by @vados-cosmonic

- _(transpile)_ resolve component assets when bundled by @vados-cosmonic

- _(transpile)_ recreate bindgen instances after traps by @vados-cosmonic

### 🚜 Refactor

- _(transpile)_ remove stored benchmark snapshots by @vados-cosmonic

- _(transpile)_ consolidate runtime benchmark verification by @vados-cosmonic

### 🎨 Styling

- _(transpile)_ format component bundling fixture by @vados-cosmonic in #2422

### 🧪 Testing

- _(transpile)_ budget unbundled runtime calls separately by @vados-cosmonic

- _(transpile)_ move char component into a documented fixture by @vados-cosmonic in #2438

- _(transpile)_ verify char validation before guest calls by @vados-cosmonic

- _(transpile)_ cover labeled exports and anonymous resources by @vados-cosmonic

- _(transpile)_ read cm map declarations from the exports path by @vados-cosmonic

- _(transpile)_ use rust components for error class and static tests by @vados-cosmonic

- _(transpile)_ share type-check and component loading helpers by @vados-cosmonic

- _(transpile)_ allow 8% gzip overhead for the external runtime by @vados-cosmonic

- _(transpile)_ run suites against a custom runtime with JCO_TEST_RUNTIME=custom by @vados-cosmonic

- _(transpile)_ allow 6% brotli overhead for the external runtime by @vados-cosmonic

- _(transpile)_ share provider helpers across external runtime tests by @vados-cosmonic

- _(transpile)_ give conversion and WebIDL providers every runtime module by @vados-cosmonic

- _(transpile)_ share one runtime provider helper across families by @vados-cosmonic

- _(transpile)_ explain parity failures and tune gzip budget by @vados-cosmonic in #2387

- _(transpile)_ require JSPI for future provider execution by @vados-cosmonic

- _(transpile)_ verify selected future providers by @vados-cosmonic

- _(transpile)_ widen compressed size budgets for the external runtime by @vados-cosmonic in #2433

- _(transpile)_ await idle notifications without timer races by @vados-cosmonic in #2385

- _(transpile)_ select runtime packages for external benchmarks by @vados-cosmonic

- _(transpile)_ cover invocation handles and provider compatibility by @vados-cosmonic

- _(transpile)_ cover task group waits and isolation by @vados-cosmonic

- _(transpile)_ assert unused future bridges are omitted by @vados-cosmonic in #2383

- _(transpile)_ assemble browser host runtime with shared helper by @vados-cosmonic in #2382

- _(transpile)_ guard host integration tests for JSPI by @vados-cosmonic

- _(transpile)_ decouple task probes from utility exports by @vados-cosmonic

- _(transpile)_ allow trailing commas in runtime probes by @vados-cosmonic

- _(transpile)_ skip JSPI receiver test when unsupported by @vados-cosmonic

- _(transpile)_ adapt task probes to instance utilities by @vados-cosmonic

- _(transpile)_ verify provider idle-check capability by @vados-cosmonic in #2423

- _(transpile)_ cover instance task quiescence by @vados-cosmonic

- _(transpile)_ cover component loading with Vite by @vados-cosmonic

- _(transpile)_ cover component error identity and utility exports by @vados-cosmonic

- _(transpile)_ require JSPI for composed error-context tests by @vados-cosmonic

- _(transpile)_ include trap reporting in provider contracts by @vados-cosmonic in #2420

- _(transpile)_ extract instance stop WAT fixtures by @vados-cosmonic

- _(transpile)_ require JSPI for async waitable fixtures by @vados-cosmonic in #2379

- _(transpile)_ require JSPI for async channel shutdown tests by @vados-cosmonic in #2419

- _(transpile)_ run disposal regression with generated fixtures by @vados-cosmonic in #2418

- _(transpile)_ check named async type compatibility by @vados-cosmonic in #2417

- _(transpile)_ cover future disposal and writer ownership by @vados-cosmonic

- _(transpile)_ cover lazy exported futures by @vados-cosmonic in #2416

- _(transpile)_ cover numeric list ownership and bulk lifting by @vados-cosmonic in #2415

- _(transpile)_ measure call overhead with thread CPU time by @vados-cosmonic in #2414

- _(transpile)_ cover streamed host resources across component instances by @vados-cosmonic

- _(transpile)_ skip instance stop suite without JSPI by @vados-cosmonic in #2413

- _(transpile)_ cover instance stopping and resource cleanup by @vados-cosmonic

- _(transpile)_ cover canonical memory bounds and string traps by @vados-cosmonic in #2409

- _(transpile)_ allow 20 MB host-call memory growth by @vados-cosmonic in #2402

- _(transpile)_ run issue 2393 cases concurrently by @vados-cosmonic

- _(transpile)_ cover bindgen recovery and the browser facade by @vados-cosmonic

- _(transpile)_ roundtrip async resources from type-only imports by @vados-cosmonic

- _(transpile)_ sync upstream component-model WAST coverage by @vados-cosmonic in #2401

- _(transpile)_ cover Rust P3 fat LTO argument regression by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update preview2 and preview3 shim dependencies by @vados-cosmonic in #2466

## New Contributors

- @zion-sati made their first contribution in [#2437](https://github.com/bytecodealliance/jco/pull/2437)

## [0.23.0] - 2026-10-31

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update preview3-shim to 0.13.0 by @vados-cosmonic in #2367

## [0.22.0] - 2026-10-31

### 🧪 Testing

- _(transpile)_ skip clocks until the shim release by @vados-cosmonic

- _(transpile)_ cover async host import ordering by @vados-cosmonic

- _(transpile)_ cover exclusive task locks with Rust components by @vados-cosmonic in #2361

- _(transpile)_ cover task.return validation with a Rust component by @vados-cosmonic in #2360

- _(transpile)_ cover future resource transfers with Rust components by @vados-cosmonic in #2356

- _(transpile)_ cover synchronous stream writes with a Rust component by @vados-cosmonic in #2357

- _(transpile)_ cover compact strings with a Rust component by @vados-cosmonic in #2358

- _(transpile)_ cover thread index reuse with a Rust component by @vados-cosmonic in #2359

- _(transpile)_ cover invalid handle kinds with a Rust component by @vados-cosmonic

- _(transpile)_ cover unresolved callback exits with Rust components by @vados-cosmonic in #2354

- _(transpile)_ configure HTTP keep-alive timeout explicitly by @vados-cosmonic in #2355

- _(transpile)_ cover returned resource handles with Rust components by @vados-cosmonic

- _(transpile)_ cover Python cooperative threading by @vados-cosmonic

## [0.21.0] - 2026-10-28

### 🚀 Features

- _(transpile)_ expose script engine and script component builders by @vados-cosmonic

### 🐛 Bug Fixes

- _(transpile)_ reject invalid minified JavaScript by @vados-cosmonic

- _(transpile)_ preserve Unicode core export names in asm.js by @vados-cosmonic in #2302

- _(transpile)_ handle escaped names in generated JavaScript by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ cover inline interfaces in WIT world metadata by @vados-cosmonic

- _(transpile)_ cover interface naming with component fixtures by @vados-cosmonic in #2331

- _(transpile)_ cover precompiled JSPI host import dispatchers by @vados-cosmonic in #2324

- _(transpile)_ add regression test for JSPI import in initialization and destructor by @chenyan2002

- _(transpile)_ tolerate indentation in namespace export assertions by @vados-cosmonic in #2325

- _(transpile)_ run cooperative threading regressions concurrently by @vados-cosmonic

- _(transpile)_ add regression test for failing JSPI import trap by @vados-cosmonic in #2309

- _(transpile)_ add async class constructor regression test by @vados-cosmonic in #2308

- _(transpile)_ cover fatal cleanup and async result errors by @vados-cosmonic in #2305

- _(transpile)_ cover minifier parser diagnostics by @vados-cosmonic

- _(transpile)_ cover post-return trap propagation by @vados-cosmonic

- _(transpile)_ cover zero-valued resource representations by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ preview2-shim -> 0.31.0, preview3-shim -> 0.12.0 by @vados-cosmonic in #2337

## New Contributors

- @kiro-agent made their first contribution

## [0.20.0] - 2026-10-16

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update preview2-shim to v0.30.0 by @vados-cosmonic

## New Contributors

- @ryan-surname-p made their first contribution in [#2261](https://github.com/bytecodealliance/jco/pull/2261)

## [0.19.0] - 2026-10-14

### 🧪 Testing

- _(transpile)_ cover canonical ABI async regressions by @vados-cosmonic in #2238

- _(transpile)_ move inline WebAssembly override scripts into fixtures by @vados-cosmonic in #2224

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update preview3-shim to 0.10.0 by @vados-cosmonic in #2255

- _(transpile)_ update preview2-shim to v0.29.0 by @vados-cosmonic

## [0.18.0] - 2026-10-06

### 🧪 Testing

- _(transpile)_ instantiate conditional-suspending trampolines without runtime compilation by @O6lvl4 in #2209

### ⚙️ Miscellaneous Tasks

- _(transpile)_ preview2-shim -> 0.28.0, preview3-shim -> v0.9.0 by @vados-cosmonic

## New Contributors

- @O6lvl4 made their first contribution in [#2209](https://github.com/bytecodealliance/jco/pull/2209)

## [0.17.0] - 2026-10-04

### 🚀 Features

- _(transpile)_ add options to skip validation of copied strings by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ cover disposal of discarded host async values by @vados-cosmonic

- _(transpile)_ update normalized pointer output assertion by @vados-cosmonic in #2187

- _(transpile)_ cover copies between components with the same encoding by @vados-cosmonic

- _(transpile)_ cover strings and pointers in adapters and host bindings by @vados-cosmonic

- _(transpile)_ cover latin1+utf16 string transcoding by @vados-cosmonic

- _(transpile)_ cover host resources returned into a composed callee by @luizribeiro in #2183

- _(transpile)_ cover stale task metadata in composed commands by @vados-cosmonic

- _(transpile)_ relax CI sync call overhead limit by @vados-cosmonic in #2177

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update preview3-shim to v0.8.1 by @vados-cosmonic in #2199

- _(transpile)_ update preview2-shim to v0.27.1 by @vados-cosmonic

## [0.16.0] - 2026-09-28

### 🐛 Bug Fixes

- _(transpile)_ preopen WIT paths for wasm-tools by @vados-cosmonic in #2173

- _(transpile)_ preopen filesystem for WIT type generation by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ compile cancellation fixture in process by @vados-cosmonic in #2131

- _(transpile)_ cover pre-entry cancellation cleanup by @vados-cosmonic

- _(transpile)_ retire obsolete cancellation cases by @vados-cosmonic

- _(transpile)_ sync targeted cancellation WASTs by @vados-cosmonic

- _(transpile)_ sync tightened cancellation WASTs by @vados-cosmonic

- _(transpile)_ cover out-of-bounds list lifts by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update oxc-minify to 0.151.0 by @vados-cosmonic

- _(transpile)_ update binaryen to v132.0.0 by @vados-cosmonic

- _(transpile)_ preview2-shim -> v0.27.0, preview3-shim -> v0.8.0 by @vados-cosmonic

## [0.15.0] - 2026-09-23

### 🧪 Testing

- _(transpile)_ remove obsolete trap-on-reenter WAST by @vados-cosmonic in #2136

- _(transpile)_ remove obsolete cancellable WAST by @vados-cosmonic

- _(transpile)_ refresh Wasmtime yield fixtures by @vados-cosmonic

- _(transpile)_ use strict component index syntax by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ preview2-shim -> v0.26.0, preview3-shim -> v0.7.0 by @vados-cosmonic in #2153

## New Contributors

- @GreenBusDriver made their first contribution in [#2135](https://github.com/bytecodealliance/jco/pull/2135)

## [0.14.0] - 2026-09-14

### 🧪 Testing

- _(transpile)_ print deadlock detail from the p3 CLI runner's catch path by @vados-cosmonic

- _(transpile)_ cover resource destructor context isolation by @vados-cosmonic

- _(transpile)_ remove Web IDL fixture filename suffixes by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ preview2-shim -> v0.25.0, preview3-shim -> v0.6.1 by @vados-cosmonic

## [0.13.0] - 2026-09-08

### 🐛 Bug Fixes

- _(transpile)_ pass Wasmtime component async tests by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ relax async export call overhead limit in CI by @vados-cosmonic in #2043

- _(transpile)_ enable big-interleaving-test WAST by @vados-cosmonic

- _(transpile)_ increase transpiled code limit by @vados-cosmonic in #2038

- _(transpile)_ enable Wasmtime component-async skipped tests by @vados-cosmonic

- _(transpile)_ update WAST fixtures from upstream main by @vados-cosmonic in #2031

- _(transpile)_ enable cross-task-future WAST by @vados-cosmonic in #2032

- _(transpile)_ enable trap-if-transfer-in-waitable-set WAST by @vados-cosmonic in #2030

- _(transpile)_ align trap poisoning expectations by @vados-cosmonic in #2027

- _(transpile)_ enable builtin-trap-poisons-instance WAST by @vados-cosmonic

- _(transpile)_ enable validate-no-async-abi-for-sync-type WAST by @vados-cosmonic in #2026

- _(transpile)_ enable validate-no-stream-char WAST by @vados-cosmonic in #2025

- _(transpile)_ validate typed WAST artifacts by @vados-cosmonic

- _(transpile)_ enable trap-on-reenter WAST by @vados-cosmonic

- _(transpile)_ fix socket stream cancellation fixture by @vados-cosmonic in #2023

- _(transpile)_ enable cross-abi-calls WAST by @vados-cosmonic

- _(transpile)_ enable trap-if-done WAST by @vados-cosmonic

- _(transpile)_ note deferred stackful async WAST by @vados-cosmonic in #2021

- _(transpile)_ enable sync-barges-in WAST by @vados-cosmonic

- _(transpile)_ enable drop-cross-task-borrow WAST by @vados-cosmonic in #2019

- _(transpile)_ enable same-component-stream-future WAST by @vados-cosmonic in #2017

- _(transpile)_ enable drop-stream WAST by @vados-cosmonic in #2016

- _(transpile)_ enable closed-stream WAST by @vados-cosmonic

- _(transpile)_ enable dont-block-start WAST by @vados-cosmonic

- _(transpile)_ stabilize browser JSPI scheduling check by @vados-cosmonic in #2034

- _(transpile)_ enable sync-streams WAST by @vados-cosmonic in #2012

- _(transpile)_ enable deadlock WAST by @vados-cosmonic in #2011

- _(transpile)_ enable cancellable WAST by @vados-cosmonic in #2010

- _(transpile)_ enable async-calls-sync WAST by @vados-cosmonic

- _(transpile)_ organize WAST fixture skips by @vados-cosmonic

- _(transpile)_ enable partial-stream-copies WAST by @vados-cosmonic

- _(transpile)_ enable zero-length WAST by @vados-cosmonic in #2005

- _(transpile)_ enable cancel-stream WAST by @vados-cosmonic in #2004

- _(transpile)_ enable cancel-subtask WAST by @vados-cosmonic in #2002

- _(transpile)_ enable empty-wait WAST by @vados-cosmonic

- _(transpile)_ update borrowing handle trap by @vados-cosmonic in #1996

- _(transpile)_ enable passing-resources WAST by @vados-cosmonic

- _(transpile)_ enable drop-subtask WAST by @vados-cosmonic in #1993

- _(transpile)_ update future drop trap message by @vados-cosmonic

- _(transpile)_ enable futures-must-write WAST by @vados-cosmonic

- _(transpile)_ enable drop-waitable-set WAST test by @vados-cosmonic in #1990

- _(transpile)_ raise CI async call overhead limit by @vados-cosmonic in #1982

- _(transpile)_ instantiate browser transpile output, move cases to fixtures by @vados-cosmonic

- _(transpile)_ consolidate browser harness by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update deps by @vados-cosmonic in #2075

- _(transpile)_ update preview2-shim dep to v0.24.1 by @vados-cosmonic

- _(transpile)_ update preview2-shim to v0.24.0 by @vados-cosmonic

## [0.12.1] - 2026-08-24

This release contains an update of the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.8.1](https://crates.io/crates/js-component-bindgen/2.8.1)

### 🧪 Testing

- _(transpile)_ cover delayed future result lowering by @vados-cosmonic in #1969

- _(transpile)_ cover context-dependent resource disposal by @vados-cosmonic

## [0.12.0] - 2026-08-24

### 🚀 Features

- _(transpile)_ support wit unpacking from components by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ enable upstream WAST execution by @vados-cosmonic

- _(transpile)_ cover may-leave enforcement by @vados-cosmonic in #1942

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update preview3-shim, preview3-shim by @vados-cosmonic

## [0.11.0] - 2026-08-21

### 🚀 Features

- _(transpile)_ support enum values for sneaking case by @vados-cosmonic

- _(transpile)_ enable namespace objects for flags,enums,variants by @vados-cosmonic

- _(transpile)_ add variant inlining option by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ unskip tests that should be fixed now by @vados-cosmonic

- _(transpile)_ increase async component call overhead ratio in CI by @vados-cosmonic in #1934

- _(transpile)_ skip TCP stream fixture until shim release by @vados-cosmonic in #1923

- _(transpile)_ add test for deadlocks involving mid-stream writes by @vados-cosmonic

- _(transpile)_ cover strict u32 validation by @vados-cosmonic

- _(transpile)_ skip async enum test on platforms without JSPI by @vados-cosmonic in #1927

- _(transpile)_ unskip test for p3-shim tcp listener cleanup fix by @vados-cosmonic

- _(transpile)_ add extended test for issue 1887 by @vados-cosmonic

- _(transpile)_ add test for async host import hang by @vados-cosmonic in #1916

- _(transpile)_ add test for async host import trampolines by @vados-cosmonic

- _(transpile)_ add component to test sync lowered async imports by @vados-cosmonic in #1917

- _(transpile)_ add tests for sync lowered async by @vados-cosmonic

- _(transpile)_ add test for variatn type name collisions by @vados-cosmonic

- _(transpile)_ add tests for flags as bigint by @vados-cosmonic in #1912

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update p3-shim to v0.4.0 by @vados-cosmonic

- _(transpile)_ update p2-shim to 0.21.0 by @vados-cosmonic

## [0.10.0] - 2026-08-19

This release contains an update of the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.6.0](https://crates.io/crates/js-component-bindgen/2.6.0)

### 🚀 Features

- _(transpile)_ support flags as bigints by @vados-cosmonic

### 🐛 Bug Fixes

- _(transpile)_ use published p3-shim, disable test until release by @vados-cosmonic in #1904

- _(transpile)_ use workspace version, fix test setup by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ remove retry from tcp streams test by @vados-cosmonic

- _(transpile)_ restore invalid alignment coverage by @vados-cosmonic in #1903

## [0.9.0] - 2026-08-18

This release contains an update of the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.5.0](https://crates.io/crates/js-component-bindgen/2.5.0)

### 🚀 Features

- _(transpile)_ expose component wrapping option by @vados-cosmonic

### 🐛 Bug Fixes

- _(transpile)_ use ts compiler API (v6) from runtime tests by @vados-cosmonic in #1883

### 🧪 Testing

- _(transpile)_ add tests for wrapped/unwrapped results by @vados-cosmonic in #1892

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update p2-shim and p3-shim

## [0.8.0] - 2026-08-14

This release contains an update of the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.4.0](https://crates.io/crates/js-component-bindgen/2.4.0)

### 🚜 Refactor

- _(transpile)_ use WebAssembly.RuntimeError for traps by @vados-cosmonic in #1873

### 🧪 Testing

- _(transpile)_ increase transpile code char limit by @vados-cosmonic in #1872

- _(transpile)_ increase call overhead budget in CI by @vados-cosmonic in #1868

- _(transpile)_ add trap detection regression test by @vados-cosmonic

- _(transpile)_ skip call overhead without JSPI by @vados-cosmonic in #1870

- _(transpile)_ add regression test for component call overhead by @vados-cosmonic

- _(transpile)_ cover async result lowering failures by @vados-cosmonic

- _(transpile)_ add regression test for async import rejection by @vados-cosmonic

## [0.7.0] - 2026-08-10

This release contains an update of the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.3.1](https://crates.io/crates/js-component-bindgen/2.3.1)

### 🧪 Testing

- _(transpile)_ add regressions tests for async result args by @vados-cosmonic

- _(transpile)_ flip the roundtrip reproducer to a live regression gate by @lann

- _(transpile)_ add composed stream echo/relay pump regression tests by @lann

- _(transpile)_ cover async-lifted composed stream read-to-close by @lann

- _(transpile)_ add composed return-position stream-transfer regression test by @lann

- _(transpile)_ add composed return-position stream-transfer regression test by @lann

- _(transpile)_ cover wit-bindgen inter-task wakeup across CM tasks by @lann

- _(transpile)_ add composed cross-component future-transfer regression test by @lann

### ⚙️ Miscellaneous Tasks

- _(transpile)_ lint by @vados-cosmonic

## [0.6.3] - 2026-08-05

This release contains an update of the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.2.2](https://crates.io/crates/js-component-bindgen/2.2.2)

## [0.6.2] - 2026-08-04

### 🐛 Bug Fixes

- _(transpile)_ restore p3 CLI tests on Node 26 by @vados-cosmonic in #1827

### 🧪 Testing

- _(transpile)_ add regression test for manual async future return by @vados-cosmonic in #1831

## [0.6.1] - 2026-08-04

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update p2-shim to v0.20.2, p3-shim to 0.2.2 by @vados-cosmonic in #1819

## [0.6.0] - 2026-08-03

### 🚀 Features

- _(transpile)_ enable wasm enxref support switch by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ add a test for component resource disposal by @vados-cosmonic

- _(transpile)_ update test to allow for '\_util' export by @vados-cosmonic in #1788

- _(transpile)_ re-enable tests that use nested futures by @vados-cosmonic

- _(transpile)_ test full async parameter spillover by @vados-cosmonic in #1786

- _(transpile)_ test mixed async parameter boundaries by @vados-cosmonic

- _(transpile)_ test async parameter spillover by @vados-cosmonic

- _(transpile)_ test async flat parameter boundary by @vados-cosmonic

- _(transpile)_ test sync parameter spillover by @vados-cosmonic

- _(transpile)_ test sync flat parameter boundary by @vados-cosmonic

## [0.5.2] - 2026-07-27

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.1.2](https://crates.io/crates/js-component-bindgen/2.1.2)

## [0.5.1] - 2026-07-26

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.1.1](https://crates.io/crates/js-component-bindgen/2.1.1)

## [0.5.0] - 2026-07-25

### 🧪 Testing

- _(transpile)_ add rust component that uses maps by @vados-cosmonic in #1757

### ⚙️ Miscellaneous Tasks

- _(transpile)_ remove wit-component detection utility by @vados-cosmonic

## New Contributors

- @zacharywhitley made their first contribution

## [0.4.2] - 2026-07-09

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.0.11](https://crates.io/crates/js-component-bindgen/2.0.11)

## [0.4.1] - 2026-07-06

This release fixes a regression in package size that had drastic implications,
reducing the NPM package size of `jco-transpile` **from ~200MB to 2.1MB**, due to
debug builds being packaged over release builds. Tests have been added to avoid
this sort of regression in the future.

Thanks to @GamePad64 for catching this regression.

### 🐛 Bug Fixes

- _(transpile)_ don't rebuild jco in debug during the vendor step by @GamePad64 in #1732

## [0.4.0] - 2026-07-06

### 🐛 Bug Fixes

- _(transpile)_ align versions of p2-shim by @vados-cosmonic

- _(transpile)_ downgrade p3-shim to v0.1.2 by @vados-cosmonic

### 🚜 Refactor

- _(transpile)_ move in tests from jco by @vados-cosmonic

### 🧪 Testing

- _(transpile)_ use semantic assert for minified file length by @vados-cosmonic in #1721

- _(transpile)_ fix test exclude list by @vados-cosmonic

- _(transpile)_ increase limit for perf test by @vados-cosmonic

- _(transpile)_ increase transpiled code limit by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ move from terser to oxc-minify by @vados-cosmonic

## [0.3.9] - 2026-06-30

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.0.9](https://crates.io/crates/js-component-bindgen/2.0.9)

## [0.3.8] - 2026-06-29

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.0.8](https://crates.io/crates/js-component-bindgen/2.0.8)

## [0.3.7] - 2026-06-29

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.0.7](https://crates.io/crates/js-component-bindgen/2.0.7)

### ⚙️ Miscellaneous Tasks

- _(transpile)_ force build to always fully vendor by @vados-cosmonic in #1678

## [0.3.6] - 2026-06-26

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.0.6](https://crates.io/crates/js-component-bindgen/2.0.6)

## [0.3.5] - 2026-06-26

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.0.5](https://crates.io/crates/js-component-bindgen/2.0.5)

## [0.3.4] - 2026-06-26

This release contains an update fo the underlying transpiled `js-component-bindgen`
to [`js-component-bindgen` v2.0.4](https://crates.io/crates/js-component-bindgen/2.0.4)

## [0.3.3] - 2026-06-17

### 🐛 Bug Fixes

- _(transpile)_ feature passthrough during type gen by @vados-cosmonic in #1661

## [0.3.2] - 2026-06-17

### 🚀 Features

- _(transpile)_ make more wasm-tools utilites available by @vados-cosmonic

### 🐛 Bug Fixes

- _(transpile)_ pass-through of options for typegen by @vados-cosmonic in #1659

## [0.3.1] - 2026-06-17

### 🐛 Bug Fixes

- _(transpile)_ remove log messages by @vados-cosmonic in #1657

## [0.3.0] - 2026-06-17

### 🐛 Bug Fixes

- _(transpile)_ match current jco transpilation defaults by @vados-cosmonic in #1655

## [0.2.0] - 2026-06-17

### 🐛 Bug Fixes

- _(transpile)_ tsconfig node dep by @vados-cosmonic

- _(transpile)_ specify rootDir in tsconfig by @vados-cosmonic

- _(transpile)_ setup cmd by @vados-cosmonic

- _(transpile)_ lint:fix target by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ port transpile changes from jco by @vados-cosmonic

- _(transpile)_ fix types, allow implicit any by @vados-cosmonic in #1571

- _(transpile)_ update git cliff config by @vados-cosmonic

### 🔒️ Security

- _(transpile)_ move to pnpm by @vados-cosmonic

## New Contributors

- @QuantumSegfault made their first contribution in [#1421](https://github.com/bytecodealliance/jco/pull/1421)

## [0.1.3] - 2026-03-30

### 🧪 Testing

- _(transpile)_ add test for bare export ancillary types by @vados-cosmonic in #1349

## [0.1.2] - 2026-02-13

### ⚙️ Miscellaneous Tasks

- _(transpile)_ oxfmt by @vados-cosmonic

- _(transpile)_ swap eslint for oxlint by @vados-cosmonic

- _(transpile)_ add script for building jco when necessary by @vados-cosmonic

## [0.1.1] - 2025-11-06

### 🚀 Features

- _(transpile)_ add transpileBytes to the public API by @vados-cosmonic in #1103

## [0.1.0] - 2025-11-05

### 🚀 Features

- _(transpile)_ add helpers, example project, release test by @vados-cosmonic

- _(transpile)_ convert to typescript by @vados-cosmonic

### 🐛 Bug Fixes

- _(transpile)_ fix lint issues, add typescript-eslint by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ prep for packaging by @vados-cosmonic

## [0.1.0-rc.0] - 2025-11-05

### 🚀 Features

- _(transpile)_ add helpers, example project, release test by @vados-cosmonic

- _(transpile)_ convert to typescript by @vados-cosmonic

### 🐛 Bug Fixes

- _(transpile)_ fix lint issues, add typescript-eslint by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ prep for packaging by @vados-cosmonic

## [0.0.5] - 2025-11-05

### 🐛 Bug Fixes

- _(transpile)_ remove unused program arg from transpile() by @vados-cosmonic in #1086

- _(transpile)_ type declarations by @vados-cosmonic

### 🚜 Refactor

- _(transpile)_ remove chalk dependency by @vados-cosmonic in #1011

### 🧪 Testing

- _(transpile)_ add test for JS reserved word generation by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(transpile)_ eslint fix by @vados-cosmonic

## [0.0.4] - 2025-08-25

### ⚙️ Miscellaneous Tasks

- _(transpile)_ update preview2-shim to v0.17.3 by @vados-cosmonic in #967

## New Contributors

- @lrowe made their first contribution in [#956](https://github.com/bytecodealliance/jco/pull/956)
- @iamrajiv made their first contribution in [#901](https://github.com/bytecodealliance/jco/pull/901)
- @elmerbulthuis made their first contribution in [#859](https://github.com/bytecodealliance/jco/pull/859)

## [0.0.3] - 2025-07-03

### 🐛 Bug Fixes

- _(transpile)_ pack build cmd (#815) by @vados-cosmonic in #815

- _(transpile)_ copied files from jco build (#813) by @vados-cosmonic in #813

## [0.0.2] - 2025-06-26

### 🐛 Bug Fixes

- _(transpile)_ bugs, productionize for lib release (#773) by @vados-cosmonic in #773

### ⚙️ Miscellaneous Tasks

- _(transpile)_ check in vendor folder (#777) by @vados-cosmonic in #777
