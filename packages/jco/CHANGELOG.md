# Changelog

## [1.44.0] - 2026-12-18

### 🚀 Features

- _(jco)_ export curated bundle and componentize entry points by @vados-cosmonic in #2618

- _(jco)_ expose bundleComponentSource and nodeBuiltinPlugin as public API by @eduardomourar

- _(jco)_ warn when transpiled bindings need JSPI by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ drop the wasi:sockets network noop workaround by @vados-cosmonic in #2666

- _(jco)_ give componentize-js Jco's preview1 adapter by @vados-cosmonic

- _(jco)_ narrow the preview1 adapter worlds by @vados-cosmonic

- _(jco)_ pass a BigInt to wasi:random get-random-bytes in QuickJS by @MendyBerger in #2650

- _(jco)_ treat bare perf_hooks the same as other Node builtins by @eduardomourar

- _(jco)_ depend on the released transpiler by @vados-cosmonic

- _(jco)_ use the workspace transpiler for accessor support by @vados-cosmonic

### ⚡ Performance

- _(jco)_ transpile with the sync fast path by default by @vados-cosmonic

### 🎨 Styling

- _(jco)_ format runtime target options by @vados-cosmonic

### 🧪 Testing

- _(jco)_ avoid pinning the wit-component producer version by @vados-cosmonic

- _(jco)_ use the suite timeout for the http2 startup-failure test by @vados-cosmonic in #2651

- _(jco)_ cover bare perf_hooks imports end to end by @vados-cosmonic in #2617

- _(jco)_ use the transpiler vendor files for typegen compatibility by @vados-cosmonic

- _(jco)_ restore QuickJS VFS callback and promise coverage by @vados-cosmonic in #2588

### ⚙️ Miscellaneous Tasks

- _(jco)_ bump jco-std to 0.12.3 by @vados-cosmonic

- _(jco)_ bump preview2-shim to 0.32.3 by @vados-cosmonic

- _(jco)_ bump componentize-qjs to 0.6.2 by @vados-cosmonic

- _(jco)_ bump componentize-js to 0.25.0 by @vados-cosmonic

- _(jco)_ update jco-transpile, jco-std and WASI shims by @vados-cosmonic

## [1.43.0] - 2026-11-30

### 🚀 Features

- _(jco)_ bundle and run Node commands on WASI Preview 3 by @vados-cosmonic

- _(jco)_ add --perf-sync-fast-path to transpile by @vados-cosmonic

- _(jco)_ add --perf-main-thread-filesystem to run and serve by @vados-cosmonic

- _(jco)_ select the runtime profile of generated bindings by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ name the required WASI preview in URL diagnostics by @vados-cosmonic in #2582

- _(jco)_ use the published standard library for Node adapters by @vados-cosmonic

- _(jco)_ bundle Node filesystem access through WASI preopens by @vados-cosmonic

- _(jco)_ defer builtin WIT requirement reporting to bundle generation by @vados-cosmonic in #2580

- _(jco)_ normalize omitted file encodings for Node types by @vados-cosmonic

### 🚜 Refactor

- _(jco)_ load commands through a table of their modules by @vados-cosmonic

### ⚡ Performance

- _(jco)_ load each command when it runs by @vados-cosmonic

### 🧪 Testing

- _(jco)_ restore WASI filesystem command coverage by @vados-cosmonic in #2586

- _(jco)_ restore coverage for the released transpiler and shim by @vados-cosmonic

- _(jco)_ run independent adapter and CLI cases concurrently by @vados-cosmonic

- _(jco)_ observe which modules the cli loads at start-up by @vados-cosmonic

- _(jco)_ skip the issue 2510 test until a shim release by @miniex in #2511

- _(jco)_ drop an accepted TCP socket from a C component by @miniex

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile and preview2-shim by @vados-cosmonic

## [1.42.0] - 2026-11-13

### 🐛 Bug Fixes

- _(jco)_ preserve filesystem access when componentizing by @vados-cosmonic in #2443

- _(jco)_ support published transpiler declarations during builds by @vados-cosmonic in #2434

- _(jco)_ preserve declaration compatibility by default by @vados-cosmonic

- _(jco)_ tolerate unmapped optional output shims by @vados-cosmonic

- _(jco)_ retain local binding for the shared test executor by @vados-cosmonic

- _(jco)_ drain Preview 3 output before exiting by @darshpatel1052

- _(jco)_ wait for bindgen recovery in queued component API calls by @vados-cosmonic

### 🎨 Styling

- _(jco)_ use suites, document helpers, and name globals by @vados-cosmonic

### 🧪 Testing

- _(jco)_ adapt CLI assertions to the released transpiler by @vados-cosmonic in #2471

- _(jco)_ flush TCP readiness before blocking socket polls by @vados-cosmonic

- _(jco)_ make release fixtures portable on Windows by @vados-cosmonic

- _(jco)_ cover the workspace runtime through transpile and run by @vados-cosmonic

- _(jco)_ defer call tracking CLI coverage until release by @vados-cosmonic

- _(jco)_ run output lifecycle regressions concurrently by @vados-cosmonic

- _(jco)_ drain subprocess output before returning by @vados-cosmonic in #2375

- _(jco)_ cover component resources and queued recovery by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update internal dependencies for 1.42.0 by @vados-cosmonic

## [1.41.0] - 2026-11-02

### 🧪 Testing

- _(jco)_ restore skipped tests after dependency releases by @vados-cosmonic in #2368

- _(jco)_ retry external DNS lookup in CI by @vados-cosmonic in #2363

- _(jco)_ defer named runtime tests until transpiler release by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.23.0 by @vados-cosmonic in #2394

## [1.40.0] - 2026-10-28

### 🚀 Features

- _(jco)_ build script engines and script-only components with --script-only by @vados-cosmonic

- _(jco)_ cooperative threading by @TartanLlama

- _(jco)_ add user-managed Perry componentization backend by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ support QuickJS 0.5 in the TLS fixture by @vados-cosmonic in #2310

### 🎨 Styling

- _(jco)_ format runtime CLI tests by @vados-cosmonic

### 🧪 Testing

- _(jco)_ unskip pthread tests by @TartanLlama in #2339

- _(jco)_ run script-only coverage against workspace jco-transpile by @vados-cosmonic

- _(jco)_ defer script-only coverage and run tests concurrently by @vados-cosmonic in #2311

- _(jco)_ support current codegen and Node 22 script engines by @vados-cosmonic

- _(jco)_ exercise runtime option through the CLI by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-std to v0.10.0 by @vados-cosmonic in #2346

- _(jco)_ update preview2-shim to v0.31.0 by @vados-cosmonic in #2341

- _(jco)_ update jco-transpile to 0.21.0 by @vados-cosmonic in #2340

- _(jco)_ bump componentize-qjs by @andreiltd in #2307

## [1.39.0] - 2026-10-16

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.20.0 by @vados-cosmonic

- _(jco)_ update preview2-shim to v0.30.0 by @vados-cosmonic

## [1.38.0] - 2026-10-14

### 🚀 Features

- _(jco)_ support node:path with a WASI P3 environment by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ resolve WASI fixture runner URLs as native paths by @vados-cosmonic

- _(jco)_ honor synchronous QuickJS builds and isolate WIT files by @vados-cosmonic

- _(jco)_ preserve console globals and suspend HTTP client polling by @vados-cosmonic

- _(jco)_ correct Node builtin bundling and host callback bindings by @vados-cosmonic

- _(jco)_ make plugin timing diagnostics opt-in by @vados-cosmonic

- _(jco)_ repair node component bundling and host wiring by @vados-cosmonic

### 🧪 Testing

- _(jco)_ use POSIX expectations for component path APIs by @vados-cosmonic in #2249

- _(jco)_ isolate dependency links and exercise QuickJS test globals by @vados-cosmonic in #2230

- _(jco)_ update portable globals fixtures and builtin contracts by @vados-cosmonic

- _(jco)_ align HTTP and stream component fixtures by @vados-cosmonic

- _(jco)_ cover builtin adapters, globals and async context by @vados-cosmonic

- _(jco)_ add note about tty pty python script by @vados-cosmonic

- _(jco)_ guard component tests by runtime capabilities by @vados-cosmonic in #2225

- _(jco)_ skip confirmed componentize-qjs regressions by @vados-cosmonic

- _(jco)_ restore remaining reviewed test coverage by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.19.0 by @vados-cosmonic

- _(jco)_ update jco-std to v0.8.0 by @vados-cosmonic

- _(jco)_ update preview2-shim to v0.29.0 by @vados-cosmonic

## [1.37.0] - 2026-10-06

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.18.0 by @vados-cosmonic

- _(jco)_ update preview2-shim to v0.28.0 by @vados-cosmonic

- _(jco)_ update jco-std to v0.7.0 by @vados-cosmonic

## [1.36.1] - 2026-10-05

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-std to v0.6.0 by @vados-cosmonic in #2211

## [1.36.0] - 2026-10-04

### 🚀 Features

- _(jco)_ add flags to skip validation of copied strings by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ deny HTTP in sandboxed runs by @vados-cosmonic

- _(jco)_ preserve run filesystem access by @vados-cosmonic

### 🧪 Testing

- _(jco)_ defer composed CLI test until transpile release by @vados-cosmonic in #2188

- _(jco)_ skip Windows HTTP/2 tests pending shim release by @vados-cosmonic in #2174

- _(jco)_ defer sandbox preopen integration by @vados-cosmonic in #2163

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.17.0 by @vados-cosmonic in #2202

- _(jco)_ update preview2-shim to v0.27.1 by @vados-cosmonic

- _(jco)_ update deps by @vados-cosmonic

## [1.35.0] - 2026-09-24

### 🚀 Features

- _(jco)_ add quickjs p3 example by @andreiltd

### 🐛 Bug Fixes

- _(jco)_ fix qjs argument typo and select sync runtime in the componentize tests by @andreiltd in #2141

### 🧪 Testing

- _(jco)_ update wit-component metadata version by @vados-cosmonic

- _(jco)_ fix node FFI integration assertions by @vados-cosmonic in #2140

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-std, jco-transpile, preview2-shim by @vados-cosmonic

- _(jco)_ bump componentize-qjs by @andreiltd

## [1.34.0] - 2026-09-14

### 🚀 Features

- _(jco)_ support node:v8 component imports by @vados-cosmonic

- _(jco)_ componentize node:vfs with selectable filesystem storage by @vados-cosmonic

- _(jco)_ resolve node:wasi through the builtin plugin by @vados-cosmonic

- _(jco)_ rewrite regex syntax the component engines reject by @vados-cosmonic

- _(jco)_ supply the Node built-ins an unmodified app reaches by @vados-cosmonic

- _(jco)_ support node:vm in guest components by @vados-cosmonic

- _(jco)_ wire the zlib compression capability by @vados-cosmonic

- _(jco)_ wire worker_threads capability and callbacks by @vados-cosmonic

- _(jco)_ support node:trace_events in components by @vados-cosmonic

- _(jco)_ resolve node util and util types imports by @vados-cosmonic

- _(jco)_ wire node:dgram imports and UDP capabilities by @vados-cosmonic

- _(jco)_ carry server trailers through HTTP/2 components by @vados-cosmonic

- _(jco)_ route Node TLS and HTTP through shared capability by @vados-cosmonic

- _(jco)_ add the Node TLS capability WIT by @vados-cosmonic

- _(jco)_ bundle node:url with portable runtime adapters by @vados-cosmonic

- _(jco)_ wire node:test and reporter imports by @vados-cosmonic

- _(jco)_ implement Node timer APIs by @vados-cosmonic in #2098

- _(jco)_ resolve node:tty through the builtin plugin by @vados-cosmonic

- _(jco)_ resolve node:repl through the builtin plugin by @vados-cosmonic

- _(jco)_ resolve readline through the builtin plugin by @vados-cosmonic

- _(jco)_ wire node:sqlite imports and explicit host providers by @vados-cosmonic

- _(jco)_ resolve node:process through the builtin plugin by @vados-cosmonic

- _(jco)_ resolve node:perf_hooks during bundling by @vados-cosmonic

- _(jco)_ resolve classic Node stream builtins by @vados-cosmonic

- _(jco)_ resolve node:net through the builtin plugin by @vados-cosmonic

- _(jco)_ wire wasi:tls into HTTPS componentization by @vados-cosmonic

- _(jco)_ resolve node:https through the builtin plugin by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ reconcile Express support with current builtin adapters by @vados-cosmonic

- _(jco)_ lower parsed Unicode regex literals with regexpu by @vados-cosmonic

- _(jco)_ let a component reach wasi:sockets at all by @vados-cosmonic

- _(jco)_ correct Node WIT injection and the HTTP transport flag by @vados-cosmonic

- _(jco)_ keep instantiation imports WIT-spelled instead of remapping them by @vados-cosmonic

- _(jco)_ identify TLS failures in the QuickJS snapshot linker by @vados-cosmonic

### 🚜 Refactor

- _(jco)_ port Express support to modular builtin adapters by @vados-cosmonic

- _(jco)_ reuse current std adapters for Express dependencies by @vados-cosmonic

- _(jco)_ defer to jco-std's node:string_decoder and node:os by @vados-cosmonic

- _(jco)_ compose Node builtin adapters by API by @vados-cosmonic

- _(jco)_ remove TLS-specific componentization handling by @vados-cosmonic

- _(jco)_ vendor the local TLS contract without IO bridges by @vados-cosmonic

- _(jco)_ generate tests without filename suffixes by @vados-cosmonic

### 🎨 Styling

- _(jco)_ separate zlib component test sections by @vados-cosmonic in #2110

- _(jco)_ expand the bundled zlib WIT contract by @vados-cosmonic

- _(jco)_ space UDP interfaces and fixture declarations by @vados-cosmonic in #2102

- _(jco)_ space readline fixture declarations by @vados-cosmonic

- _(jco)_ separate builtin callback declaration by @vados-cosmonic

### 🧪 Testing

- _(jco)_ handle unavailable V8 profiling in Node 22 by @vados-cosmonic

- _(jco)_ exercise V8 components with native and denied hosts by @vados-cosmonic

- _(jco)_ supply denied TTY imports to VFS components by @vados-cosmonic

- _(jco)_ exercise VFS components through aliased host roots by @vados-cosmonic

- _(jco)_ exercise VFS storage and async APIs in components by @vados-cosmonic

- _(jco)_ add node:wasi plugin and guest tests by @vados-cosmonic

- _(jco)_ align zlib checks with bare builtin resolution by @vados-cosmonic in #2036

- _(jco)_ defer blocked component cases until the next std release by @vados-cosmonic

- _(jco)_ compare unmodified Express with native Node by @vados-cosmonic

- _(jco)_ skip the two tests a trapping node:path blocks by @vados-cosmonic

- _(jco)_ keep the wasi:sockets guest alive explicitly by @vados-cosmonic

- _(jco)_ serve over wasi:sockets from a component by @vados-cosmonic

- _(jco)_ serve real HTTP from an Express component by @vados-cosmonic

- _(jco)_ run an Express application in a component by @vados-cosmonic

- _(jco)_ cover the widened Node builtin resolution by @vados-cosmonic

- _(jco)_ exercise zlib in both component backends by @vados-cosmonic

- _(jco)_ exercise worker_threads in components by @vados-cosmonic

- _(jco)_ exercise util in both component engines by @vados-cosmonic

- _(jco)_ instantiate UDP under its WIT interface name by @vados-cosmonic

- _(jco)_ exercise UDP components with Node passthrough by @vados-cosmonic

- _(jco)_ guard URL E2E prerequisites in CI by @vados-cosmonic

- _(jco)_ exercise node:url in both component backends by @vados-cosmonic

- _(jco)_ exercise Node test APIs in components by @vados-cosmonic

- _(jco)_ add node:tty plugin and guest tests by @vados-cosmonic

- _(jco)_ clarify readline and repl release blockers by @vados-cosmonic in #2096

- _(jco)_ add node:repl plugin and guest tests by @vados-cosmonic

- _(jco)_ skip readline component tests until jco-std exports are published by @vados-cosmonic

- _(jco)_ exercise readline examples in Node and components by @vados-cosmonic

- _(jco)_ guard SQLite component tests on JSPI support by @vados-cosmonic in #2092

- _(jco)_ follow reorganized builtin adapter entry point by @vados-cosmonic

- _(jco)_ exercise SQLite passthrough on both component backends by @vados-cosmonic

- _(jco)_ skip process integration until exports are published by @vados-cosmonic in #2091

- _(jco)_ bind custom process provider objects in components by @vados-cosmonic

- _(jco)_ exercise process passthrough in both component backends by @vados-cosmonic

- _(jco)_ exercise perf_hooks in component backends by @vados-cosmonic

- _(jco)_ exercise classic streams on both component backends by @vados-cosmonic

- _(jco)_ cover classic stream builtin adapters by @vados-cosmonic

- _(jco)_ guard net component tests on JSPI support by @vados-cosmonic in #2046

- _(jco)_ exercise node:net in QuickJS and StarlingMonkey by @vados-cosmonic

- _(jco)_ cover node:net adapters and WIT imports by @vados-cosmonic

- _(jco)_ use installed transpiler in HTTPS TLS fixture by @vados-cosmonic in #2040

- _(jco)_ reconcile HTTP fixtures after HTTPS rebase by @vados-cosmonic

- _(jco)_ run HTTPS components with the jco-std TLS host by @vados-cosmonic

- _(jco)_ verify TLS WIT without feature preprocessing by @vados-cosmonic

- _(jco)_ remove redundant test filename suffixes by @vados-cosmonic

- _(jco)_ update HTTPS fixture imports and linker diagnostic by @vados-cosmonic

- _(jco)_ execute HTTPS components over WASI TLS by @vados-cosmonic

- _(jco)_ cover TLS mappings and WIT feature resolution by @vados-cosmonic

- _(jco)_ add node:https plugin and guest tests by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.14.0 by @vados-cosmonic in #2127

- _(jco)_ update jco-std to 0.4.0 by @vados-cosmonic

- _(jco)_ update preview2-shim to 0.25.0 by @vados-cosmonic

- _(jco)_ omit unused wit-deps metadata from TLS WIT by @vados-cosmonic

## [1.33.0] - 2026-09-09

### 🚀 Features

- _(jco)_ bundle node http2 builtin by @vados-cosmonic

- _(jco)_ resolve node:module through the builtin plugin by @vados-cosmonic

- _(jco)_ bundle Node stream modules by @vados-cosmonic

- _(jco)_ export Node callback resources by @vados-cosmonic

- _(jco)_ wire Node HTTP server callbacks by @vados-cosmonic

- _(jco)_ select Node HTTP transport by @vados-cosmonic

- _(jco)_ inject Node HTTP WIT capabilities by @vados-cosmonic

- _(jco)_ bundle Node string decoder by @vados-cosmonic

- _(jco)_ resolve node:inspector through the builtin plugin by @vados-cosmonic

- _(jco)_ expose the complete Node path surface by @vados-cosmonic

- _(jco)_ bundle the Node OS API by @vados-cosmonic

- _(jco)_ inject the Buffer global on demand by @vados-cosmonic

- _(jco)_ resolve node:ffi through the builtin plugin by @vados-cosmonic

- _(jco)_ bundle Node filesystem APIs by @vados-cosmonic

- _(jco)_ configure Node DNS imports for JSPI by @vados-cosmonic

- _(jco)_ deny Node DNS by default by @vados-cosmonic

- _(jco)_ inject Node DNS capabilities by @vados-cosmonic

- _(jco)_ layer jco-std's node:events entry points over unenv's emitter by @vados-cosmonic

- _(jco)_ inject Node error globals on demand by @vados-cosmonic

- _(jco)_ resolve node:diagnostics_channel through the builtin plugin by @vados-cosmonic

- _(jco)_ resolve node:domain through the builtin plugin by @vados-cosmonic

- _(jco)_ deny Node console host access by default by @vados-cosmonic

- _(jco)_ bundle Node console with WIT injection by @vados-cosmonic

- _(jco)_ inject Node API WIT imports by @vados-cosmonic

- _(jco)_ add audited unenv NodeJS builtins by @vados-cosmonic

- _(jco)_ add shimming to componentize for 'node:assert' by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ restore supported globals in StarlingMonkey guests by @vados-cosmonic

- _(jco)_ automatically configure async DNS imports by @vados-cosmonic

- _(jco)_ remove HTTP2 workspace workarounds by @vados-cosmonic

- _(jco)_ deny node:inspector by default and declare the http WIT package by @vados-cosmonic

- _(jco)_ componentize from the entry directory instead of the process cwd by @vados-cosmonic

- _(jco)_ resolve unenv aliases without relying on narrowing by @vados-cosmonic

- _(jco)_ use the node:path adapters during componentization by @vados-cosmonic in #1977

### 🚜 Refactor

- _(jco)_ drop the unused witExports requirement field by @vados-cosmonic

- _(jco)_ table-drive jco-std module resolution and WIT requirement construction by @vados-cosmonic

- _(jco)_ install typed DNS WIT by @vados-cosmonic

- _(jco)_ install typed filesystem WIT by @vados-cosmonic

- _(jco)_ give each Node API WIT interface its own file by @vados-cosmonic

### 🧪 Testing

- _(jco)_ guard inspector and DNS integrations on JSPI support by @vados-cosmonic in #2080

- _(jco)_ respect host JSPI support in HTTP integration tests by @vados-cosmonic

- _(jco)_ replace public HTTP2 endpoint with a local Node server by @vados-cosmonic

- _(jco)_ restore HTTP server integration with instance isolation by @vados-cosmonic

- _(jco)_ temporarily skip globals and HTTP callback failures by @vados-cosmonic

- _(jco)_ use the globals fixture source and WIT paths by @vados-cosmonic

- _(jco)_ compare guest builtins with the Node 24 target by @vados-cosmonic

- _(jco)_ use the StarlingMonkey HTTP2 fixture world by @vados-cosmonic

- _(jco)_ wire HTTP resources and isolate the socket peer by @vados-cosmonic

- _(jco)_ supply the console host during explicit instantiation by @vados-cosmonic

- _(jco)_ account for transpile runtime growth in size budget by @vados-cosmonic

- _(jco)_ update metadata expectations for merged start shim by @vados-cosmonic

- _(jco)_ resolve cluster and child process host adapters by @vados-cosmonic

- _(jco)_ exercise filesystem and DNS with workspace std by @vados-cosmonic

- _(jco)_ wire the DNS host adapter and async import by @vados-cosmonic

- _(jco)_ resolve the published filesystem host adapter by @vados-cosmonic

- _(jco)_ skip failing release-update cases pending fixes by @vados-cosmonic

- _(jco)_ enable integration tests blocked on jco-std release by @vados-cosmonic

- _(jco)_ use shared HTTP2 callback exports by @vados-cosmonic

- _(jco)_ cover node http2 component integration by @vados-cosmonic

- _(jco)_ execute the generated node:buffer and node:querystring adapters by @vados-cosmonic

- _(jco)_ run node builtin plugin tests concurrently by @vados-cosmonic

- _(jco)_ exercise node:module through a componentized guest by @vados-cosmonic

- _(jco)_ exercise Node stream modules by @vados-cosmonic

- _(jco)_ cover Node callback exports by @vados-cosmonic

- _(jco)_ cover Node HTTP server integration by @vados-cosmonic

- _(jco)_ cover Node HTTP integration by @vados-cosmonic

- _(jco)_ cover Node string decoder bundling by @vados-cosmonic

- _(jco)_ drive node:inspector through a componentized guest by @vados-cosmonic

- _(jco)_ cover the Node path legacy alias by @vados-cosmonic

- _(jco)_ cover Node OS bundling by @vados-cosmonic

- _(jco)_ exercise globals in a component by @vados-cosmonic

- _(jco)_ cover Node global injection by @vados-cosmonic

- _(jco)_ call native code through node:ffi in a component by @vados-cosmonic

- _(jco)_ remove dispatcher implementation checks by @vados-cosmonic

- _(jco)_ verify typed DNS imports by @vados-cosmonic

- _(jco)_ verify typed filesystem imports by @vados-cosmonic

- _(jco)_ cover Node filesystem integration by @vados-cosmonic

- _(jco)_ resolve external DNS from a component by @vados-cosmonic

- _(jco)_ cover Node DNS JSPI bindings by @vados-cosmonic

- _(jco)_ cover Node DNS integration by @vados-cosmonic

- _(jco)_ exercise node:events through a componentized guest by @vados-cosmonic

- _(jco)_ skip unpublished Errors buffer integration by @vados-cosmonic in #1991

- _(jco)_ skip unpublished Errors integration by @vados-cosmonic

- _(jco)_ cover Node Errors injection by @vados-cosmonic

- _(jco)_ cover node:diagnostics_channel plugin resolution by @vados-cosmonic

- _(jco)_ cover node:domain plugin resolution by @vados-cosmonic

- _(jco)_ cover Node console integration by @vados-cosmonic

- _(jco)_ build the node:child_process fixture with the shared helpers by @vados-cosmonic

- _(jco)_ build node:cluster fixtures with the shared componentize helpers by @vados-cosmonic

- _(jco)_ componentize node:cluster fixtures with starlingmonkey by @vados-cosmonic

- _(jco)_ cover node:cluster guest-side through componentization by @vados-cosmonic

- _(jco)_ cover child process host integration by @vados-cosmonic

- _(jco)_ use per-test WIT temp directories by @vados-cosmonic

- _(jco)_ skip guest-side node:assert pending a jco-std release by @vados-cosmonic

- _(jco)_ organize Node builtin coverage by @vados-cosmonic

- _(jco)_ exercise unenv builtins in guest components by @vados-cosmonic

- _(jco)_ cover audited unenv NodeJS builtins by @vados-cosmonic

- _(jco)_ exercise NodeJS assert in a guest component by @vados-cosmonic

- _(jco)_ cover NodeJS assert builtin adapters by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ replace workspace dependencies with published versions by @vados-cosmonic

- _(jco)_ jco-std -> v0.3.0, jco-transpile -> v0.13.0 by @vados-cosmonic

- _(jco)_ update preview2-shim dep to v0.24.1 by @vados-cosmonic

- _(jco)_ update preview2-shim to v0.24.0 by @vados-cosmonic

- _(jco)_ fmt by @vados-cosmonic

- _(jco)_ improve code docs around cwd usage by @vados-cosmonic

## [1.32.1] - 2026-08-24

### 🚜 Refactor

- _(jco)_ remove ora spinner dependency by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.12.1 by @vados-cosmonic

## [1.32.0] - 2026-08-24

### 🚀 Features

- _(jco)_ prewarm isolated request workers by @vados-cosmonic

- _(jco)_ isolate served requests by @vados-cosmonic

- _(jco)_ support pulling WIT OCI during scaffold by @vados-cosmonic

### 🧪 Testing

- _(jco)_ unskip scaffold OCI WIT tests by @vados-cosmonic

- _(jco)_ compare larger worker pool by @vados-cosmonic

- _(jco)_ compare serve isolation modes by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.12.0 by @vados-cosmonic

- _(jco)_ update p2-shim to v0.22.0 by @vados-cosmonic

- _(jco)_ remove unused preview3-shim dep by @vados-cosmonic in #1965

## [1.31.0] - 2026-08-21

### 🚀 Features

- _(jco)_ enum screaming case by @vados-cosmonic

- _(jco)_ pass through namespace object config, fix flags as bigint by @vados-cosmonic

- _(jco)_ add variant inlining option by @vados-cosmonic

- _(jco)_ add builtin WASI scaffold worlds by @vados-cosmonic in #1918

### 🧪 Testing

- _(jco)_ add wstd P2 HTTP trailers regression by @vados-cosmonic in #1924

- _(jco)_ unskip tests that should now pass by @vados-cosmonic in #1922

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.11.0 by @vados-cosmonic in #1939

- _(jco)_ update preview3-shim to v0.4.0 by @vados-cosmonic in #1937

- _(jco)_ update p2-shim to 0.21.0 by @vados-cosmonic

## [1.30.0] - 2026-08-19

### 🚀 Features

- _(jco)_ support flags as bigints by @vados-cosmonic

- _(jco)_ add run sandbox controls by @vados-cosmonic in #1901

- _(jco)_ integrate wrapping option, disabled for backwards compat by @vados-cosmonic

- _(jco)_ scaffold host plugins by @vados-cosmonic

- _(jco)_ add explicit core-to-component tool by @vados-cosmonic

- _(jco)_ abstract scaffold package managers by @vados-cosmonic

- _(jco)_ scaffold component projects by @vados-cosmonic

- _(jco)_ rename low-level new command by @vados-cosmonic

### 🚜 Refactor

- _(jco)_ improve documentation, impl for jco new by @vados-cosmonic

### 🧪 Testing

- _(jco)_ fix test consuming exported resource by @vados-cosmonic in #1893

- _(jco)_ disable extended 1887 test until jco-transpile release by @vados-cosmonic in #1888

- _(jco)_ add extended test for issue 1887 by @vados-cosmonic

- _(jco)_ generate world-shaped scaffold tests by @vados-cosmonic

- _(jco)_ validate generated component sources by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile, preview2-shim, preview3-shim by @vados-cosmonic

- _(jco)_ lint by @vados-cosmonic

- _(jco)_ update scaffold toolchain by @vados-cosmonic

## [1.29.0] - 2026-08-15

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.8.0 by @vados-cosmonic in #1878

## [1.28.1] - 2026-08-11

### ⚙️ Miscellaneous Tasks

- _(jco)_ update preview3-shim to v0.3.0 by @vados-cosmonic in #1857

## [1.28.0] - 2026-08-11

### 🧪 Testing

- _(jco)_ increase transpiled test code limit by @vados-cosmonic in #1837

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.7.0 by @vados-cosmonic

## [1.27.0] - 2026-08-04

### 🚀 Features

- _(jco)_ enable exnref support switch by @vados-cosmonic in #1806

- _(jco)_ add shimming to componentize for 'node:path' by @vados-cosmonic

### 🧪 Testing

- _(jco)_ fix export line seaching in test by @vados-cosmonic

- _(jco)_ re-enable resource guest destructor componentize-js test by @vados-cosmonic

- _(jco)_ add test for CM destructor metadata fix by @vados-cosmonic in #1797

### ⚙️ Miscellaneous Tasks

- _(jco)_ update p3-shim to v0.2.2 by @vados-cosmonic

- _(jco)_ update p2-shim to v0.20.1 by @vados-cosmonic

- _(jco)_ update jco-transpile to v0.6.1 by @vados-cosmonic

- _(jco)_ update jco-transpile to v0.6.0 by @vados-cosmonic

- _(jco)_ update componentize-js to v0.22.0 by @vados-cosmonic

## [1.26.1] - 2026-07-27

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.5.2 by @vados-cosmonic in #1783

## [1.26.0] - 2026-07-26

### 🚀 Features

- _(jco)_ convert jco to typescript by @vados-cosmonic

- _(jco)_ add custom backends, support for componentize-qjs by @vados-cosmonic

- _(jco)_ add --wizer-bin option to componentize command by @Sorixelle in #1761

- _(jco)_ support direct bundling of typescript components by @vados-cosmonic

- _(jco)_ enable pre-componentize bundling by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ browser entry re-exports bindgen from jco-transpile by @zacharywhitley

### 🧪 Testing

- _(jco)_ remove use of wit-component version detection by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.5.1 by @vados-cosmonic in #1771

- _(jco)_ update jco-transpile to v0.5.0 by @vados-cosmonic in #1767

## New Contributors

- @Sorixelle made their first contribution in [#1761](https://github.com/bytecodealliance/jco/pull/1761)
- @zacharywhitley made their first contribution

## Unreleased

### 🚀 Features

- _(jco)_ support componentizing TypeScript entry modules directly

## [1.25.2] - 2026-07-09

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.4.2 by @vados-cosmonic in #1742

## [1.25.1] - 2026-07-07

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.4.1 by @vados-cosmonic in #1735

## [1.25.0] - 2026-07-06

### 🚜 Refactor

- _(jco)_ remove transpilation focused tests by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.4.0 by @vados-cosmonic in #1730

- _(jco)_ remove terser dep by @vados-cosmonic

## [1.24.6] - 2026-06-30

### 🧪 Testing

- _(jco)_ allow retries, avoid old node versions in perf test by @vados-cosmonic in #1716

- _(jco)_ enable parallelism on TS tests by @vados-cosmonic

- _(jco)_ enable tests for recent transpile fixes by @vados-cosmonic

- _(jco)_ add perf gate for async calls by @vados-cosmonic in #1712

- _(jco)_ temporarily disable new test until jco-transpile release by @vados-cosmonic in #1710

- _(jco)_ add regression test test for result/option helper types by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to v0.3.9 by @vados-cosmonic

## [1.24.5] - 2026-06-29

### 🐛 Bug Fixes

- _(jco)_ fix test file generation by @vados-cosmonic

### 🧪 Testing

- _(jco)_ add regression test for subtask removal memory leak by @vados-cosmonic in #1701

- _(jco)_ refactor to list of explicit tests rather than walking by @vados-cosmonic in #1609

- _(jco)_ rename fixture wat directory to wast by @vados-cosmonic

- _(jco)_ temporarily disable WAST tests by @vados-cosmonic

- _(jco)_ support WastDirective::AssertTrap by @vados-cosmonic

- _(jco)_ wast->js conversion logic by @vados-cosmonic

- _(jco)_ add skipped tests to wast by @vados-cosmonic

- _(jco)_ add component model WAST test harness by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update to jco-transpile v0.3.8 by @vados-cosmonic

- _(jco)_ add component-model repo wat tests by @vados-cosmonic

## [1.24.4] - 2026-06-26

### 🧪 Testing

- _(jco)_ add regression test for subtask reference error fix by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update jco-transpile to 0.3.6 by @vados-cosmonic

## [1.24.3] - 2026-06-19

### 🐛 Bug Fixes

- _(jco)_ world name config option regression by @vados-cosmonic

### 🧪 Testing

- _(jco)_ add regression test for world picking during typegen by @vados-cosmonic in #1665

## [1.24.2] - 2026-06-18

### 🚀 Features

- _(jco)_ use wasm-tools via jco-transpile by @vados-cosmonic

- _(jco)_ use jco-transpile exclusively for transpile by @vados-cosmonic

### 🚜 Refactor

- _(jco)_ use generate fn from jco-transpile by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ remove un-needed dist files, re-enable tests by @vados-cosmonic in #1654

- _(jco)_ update jco-transpile to v0.3.3 by @vados-cosmonic

- _(jco)_ ignore output files in fmt by @vados-cosmonic in #1651

## [1.24.1] - 2026-06-16

This release updates jco-internal `js-component-bindgen` code to v2.0.3, which
includes some bindgen fixes.

see: https://github.com/bytecodealliance/jco/releases/tag/js-component-bindgen-v2.0.3

## [1.24.0] - 2026-06-15

### 🚜 Refactor

- _(jco)_ map previous p3 versions to avoid breaking changes by @vados-cosmonic in #1627

### ⚙️ Miscellaneous Tasks

- _(jco)_ update to WASI 0.3.0 by @vados-cosmonic

## [1.23.1] - 2026-06-15

### 🧪 Testing

- _(jco)_ add regression test for storage len budgets during lift by @vados-cosmonic

## [1.23.0] - 2026-06-11

### 🚜 Refactor

- _(jco)_ stream tests, add debug config hint by @vados-cosmonic

### 🧪 Testing

- _(jco)_ re-enable test, make tests in p3/async.js concurrent by @vados-cosmonic in #1624

- _(jco)_ add f64 to tests, re-enable all by @vados-cosmonic

- _(jco)_ re-enable variant f32 flattening test by @vados-cosmonic

- _(jco)_ remove unused tests by @vados-cosmonic

- _(jco)_ reduce binary sizes by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ lint, remove invalid uses of checkStreamValues by @vados-cosmonic

- _(jco)_ update hello-stdout component by @vados-cosmonic

- _(jco)_ add minify hints by @vados-cosmonic

## [1.22.0] - 2026-06-10

### 🧪 Testing

- _(jco)_ add test for host fn using future by @vados-cosmonic

- _(jco)_ add retry to udp-sample-application test by @vados-cosmonic in #1603

- _(jco)_ allow retry for post return async sleep by @vados-cosmonic

- _(jco)_ add retry for http outbound content length test by @vados-cosmonic

- _(jco)_ increase allowed time for post return async sleep by @vados-cosmonic

- _(jco)_ re-enable yield tests by @vados-cosmonic

- _(jco)_ add note about sleep post return components by @vados-cosmonic

- _(jco)_ remove logging, update called time expect fn by @vados-cosmonic

- _(jco)_ support focusing on single fixture by @vados-cosmonic

- _(jco)_ fill out async yield tests by @vados-cosmonic

- _(jco)_ fix async p3 yield scenario test setup, update vitest by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update bundled preview3-shim to 0.1.2 by @vados-cosmonic in #1622

- _(jco)_ ignore generated JS by @vados-cosmonic in #1610

## [1.21.0] - 2026-06-08

### 🧪 Testing

- _(jco)_ update vitest config by @vados-cosmonic

- _(jco)_ add repro & test for jco issue 1390 by @vados-cosmonic

- _(jco)_ add reproduction & test for issue 1384 by @vados-cosmonic in #1592

- _(jco)_ add reproduction & test for issue 1383 by @vados-cosmonic in #1588

- _(jco)_ add reproduction & test for issue 1381 by @vados-cosmonic in #1587

- _(jco)_ add extended test suite for niche regression tests by @vados-cosmonic

## New Contributors

- @temporaryfix made their first contribution in [#1586](https://github.com/bytecodealliance/jco/pull/1586)

## [1.20.0] - 2026-05-27

### 🚀 Features

- _(jco)_ explicit types for jco API exports by @youngspe in #1506

- _(jco)_ add future lower tests, refactor existing by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ p2 proxy codegen test by @vados-cosmonic

- _(jco)_ p3-shim workspace dep by @vados-cosmonic

- _(jco)_ lint:fix target, lint by @vados-cosmonic

- _(jco)_ address code review by @andreiltd in #1516

- _(jco)_ fix invalid types for jco api by @youngspe

### 🧪 Testing

- _(jco)_ add trasmit tests by @vados-cosmonic in #1566

- _(jco)_ add async poll tests by @vados-cosmonic

- _(jco)_ add tests for async cancel by @vados-cosmonic

- _(jco)_ add tests for async yield by @vados-cosmonic

- _(jco)_ add async round trip tests by @vados-cosmonic

- _(jco)_ re-enable tests that are now working by @vados-cosmonic

- _(jco)_ add simple imported resource example by @vados-cosmonic in #1564

- _(jco)_ run remaining p3 http fixtures by @andreiltd in #1547

- _(jco)_ refactor runtime TS generation by @vados-cosmonic

- _(jco)_ disable codegen lint by @vados-cosmonic

- _(jco)_ increase tranpiled code char limit by @vados-cosmonic in #1493

- _(jco)_ allow JSPI for newer Node LTS versions by @vados-cosmonic in #1463

- _(jco)_ fix check for function asyncness by @vados-cosmonic

- _(jco)_ fix stream-tx.wasm reference by @vados-cosmonic

- _(jco)_ add links to float reinterpret issue by @vados-cosmonic

- _(jco)_ update tests for future lift/lower, add list<u32, 3> by @vados-cosmonic

- _(jco)_ fill in nested future stream lower test by @vados-cosmonic

- _(jco)_ skip possibly-invalid borrowing test by @vados-cosmonic in #1425

- _(jco)_ refactor tests, and explicitly shared instances by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update preview3-shim to v0.1.0 by @vados-cosmonic in #1569

- _(jco)_ reduce size of sockets test components by @vados-cosmonic in #1555

- _(jco)_ update componentize-js to 0.21.0-rc.0 by @vados-cosmonic

- _(jco)_ update generated api.d.ts by @vados-cosmonic

- _(jco)_ update git cliff config by @vados-cosmonic

- _(jco)_ add p3 fixtures test runners by @andreiltd

- _(jco)_ add p3 wasi test components by @vados-cosmonic in #1431

### 🔒️ Security

- _(jco)_ move to pnpm by @vados-cosmonic

## New Contributors

- @youngspe made their first contribution in [#1506](https://github.com/bytecodealliance/jco/pull/1506)

## [1.19.0] - 2026-04-22

### 🐛 Bug Fixes

- _(jco)_ `u64/s64` parameters and returns in `--js` mode by @QuantumSegfault in #1421

## New Contributors

- @QuantumSegfault made their first contribution in [#1421](https://github.com/bytecodealliance/jco/pull/1421)

## [1.18.1] - 2026-04-20

### 🚀 Features

- _(jco)_ added warning when using fallback ComponentizeJS by @EngoDev in #1416

## New Contributors

- @EngoDev made their first contribution in [#1416](https://github.com/bytecodealliance/jco/pull/1416)

## [1.18.0] - 2026-04-18

### 🚀 Features

- _(jco)_ detect older `wasi:http` version for older componentizejs by @vados-cosmonic

- _(jco)_ add import/export metadata getter fn to wasm-tools by @vados-cosmonic

- _(jco)_ add componentize-js v0.19.3 as dep by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ look for all old wasi versions by @vados-cosmonic

- _(jco)_ add old componentize-js checking for fetch import by @vados-cosmonic

- _(jco)_ fix older wasi test on windows by @vados-cosmonic

### 🧪 Testing

- _(jco)_ update directive test to check for 'use components' by @vados-cosmonic in #1410

### ⚙️ Miscellaneous Tasks

- _(jco)_ update componentize-js to 0.20.0 by @vados-cosmonic

## [1.17.9] - 2026-04-17

### ⚙️ Miscellaneous Tasks

- _(jco)_ update bundled preview2-shim version to v1.17.9 by @vados-cosmonic in #1408

## [1.17.9-rc.0] - 2026-04-17

## [1.17.8] - 2026-04-17

### 🚀 Features

- _(jco)_ add --strict option for enabling bindgen type checks by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ version number by @vados-cosmonic

### 🧪 Testing

- _(jco)_ add codegen test for --strict by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ remove debug code in test by @vados-cosmonic in #1403

## [1.17.7] - 2026-04-16

### 🧪 Testing

- _(jco)_ add async future lift tests future tx component by @vados-cosmonic

- _(jco)_ add test for generation determinism by @vados-cosmonic in #1373

- _(jco)_ enable test for lowered stream<string> by @vados-cosmonic

- _(jco)_ update tests for lowered resources by @vados-cosmonic

- _(jco)_ add test stubs by @vados-cosmonic

- _(jco)_ add test for stream of list<record> by @vados-cosmonic

- _(jco)_ impove fixed length list test by @vados-cosmonic in #1366

- _(jco)_ add more stream lower tests by @vados-cosmonic

- _(jco)_ add async stream lower variant test by @vados-cosmonic

- _(jco)_ move readable stream creating helper, fix test by @vados-cosmonic

- _(jco)_ adapt closed stream test to async iterator semantics by @vados-cosmonic

- _(jco)_ add async stream lower variant test by @vados-cosmonic

- _(jco)_ add async record lower test by @vados-cosmonic

- _(jco)_ fix & re-enable tests for primitives and string by @vados-cosmonic

- _(jco)_ add more lower tests by @vados-cosmonic

- _(jco)_ implement tests for stream lower values by @vados-cosmonic

- _(jco)_ async passthrough stream lower test by @vados-cosmonic

- _(jco)_ update stream lift tests by @vados-cosmonic

- _(jco)_ fix stream test by @vados-cosmonic

- _(jco)_ update tests with async itereator adoption by @vados-cosmonic

- _(jco)_ finish test for sync stream passthrough by @vados-cosmonic

- _(jco)_ add test for stream lower impl by @vados-cosmonic

- _(jco)_ add component for stream-rx tests by @vados-cosmonic

- _(jco)_ add read resource stream test by @vados-cosmonic

- _(jco)_ add inter-task comms test by @vados-cosmonic

- _(jco)_ add short reads test by @vados-cosmonic

- _(jco)_ add test for host->host, host->guest closed streams by @vados-cosmonic

- _(jco)_ ensure that last read is undefined by @vados-cosmonic

- _(jco)_ add test for sync closed stream by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ lint by @vados-cosmonic

- _(jco)_ lint by @vados-cosmonic

## [1.17.6] - 2026-03-30

### 🧪 Testing

- _(jco)_ enable nested stream test by @vados-cosmonic in #1340

- _(jco)_ use drop in resoruce lift by @vados-cosmonic in #1339

- _(jco)_ avoid recursive re-entrancy by @vados-cosmonic

- _(jco)_ enable resource test, start fixing owned stream lift test by @vados-cosmonic

## [1.17.5] - 2026-03-24

### 🧪 Testing

- _(jco)_ add regression test for bare export initialize by @vados-cosmonic in #1335

## [1.17.4] - 2026-03-23

### 🧪 Testing

- _(jco)_ re-enable all stream tests by @vados-cosmonic in #1329

- _(jco)_ run p3 stream tests in parallel w/ diff instantiations by @vados-cosmonic in #1327

- _(jco)_ add test for stream lift of list<u8> by @vados-cosmonic

- _(jco)_ remove todo on throwing for overflow by @vados-cosmonic in #1326

- _(jco)_ add list, record stream lift tests by @vados-cosmonic

- _(jco)_ add test for fixed length lists by @vados-cosmonic

- _(jco)_ enable test for stream list, fixed size list by @vados-cosmonic

- _(jco)_ add test for stream lift enum by @vados-cosmonic

- _(jco)_ enable stream tx test for flags by @vados-cosmonic

- _(jco)_ enable flat lift test for tuple<t> by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ fmt by @vados-cosmonic

## [1.17.3] - 2026-03-19

### 🧪 Testing

- _(jco)_ add tests for fixed length lists by @yannbolliger

## New Contributors

- @yannbolliger made their first contribution

## [1.17.2] - 2026-03-18

### 🧪 Testing

- _(jco)_ reverse expeted/actual values for stream testing helper by @vados-cosmonic

- _(jco)_ add record test by @vados-cosmonic

## [1.17.1] - 2026-03-17

### 🧪 Testing

- _(jco)_ add stream<string> test, refactor & uncomment existing by @vados-cosmonic in #1304

- _(jco)_ increase timeout in CI by @vados-cosmonic in #1291

- _(jco)_ update and add async tests by @vados-cosmonic

- _(jco)_ add initial, incomplete tests for returned streams by @vados-cosmonic

- _(jco)_ re-enable stream tests by @vados-cosmonic

- _(jco)_ uncomment s32 stream test by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ fmt by @vados-cosmonic in #1273

- _(jco)_ lint by @vados-cosmonic

- _(jco)_ ignore build-output TS files in lint by @vados-cosmonic

## [1.17.0] - 2026-02-13

### 🐛 Bug Fixes

- _(jco)_ eslint use in tests, avoid formatting tsc output by @vados-cosmonic

### 🚜 Refactor

- _(jco)_ comment out unminify by @vados-cosmonic

### 🧪 Testing

- _(jco)_ temporarily disable post-codegen lint by @vados-cosmonic in #1255

- _(jco)_ use assert.strictEqual in value check by @vados-cosmonic in #1256

- _(jco)_ temporarily disable s32 stream test by @vados-cosmonic

- _(jco)_ add tests for p3 streams by @vados-cosmonic

- _(jco)_ add regression test for improved mapping semantics by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ oxfmt by @vados-cosmonic

- _(jco)_ swap eslint for oxlint by @vados-cosmonic

## [1.16.1] - 2026-02-04

### ⚙️ Miscellaneous Tasks

- (update of js-component-bindgen to v1.14.1)

## [1.16.0] - 2026-02-01

### 🚀 Features

- _(jco)_ error on attempt to set async imports for sync transpile by @vados-cosmonic

- _(jco)_ enable p3 async post return test by @vados-cosmonic

### 🐛 Bug Fixes

- _(jco)_ test use of push context by @vados-cosmonic

- _(jco)_ browser tests by @vados-cosmonic

- _(jco)_ tests, async tick() behavior by @vados-cosmonic

### 🧪 Testing

- _(jco)_ test telemetry directive by @vados-cosmonic in #1228

- _(jco)_ re-add basic custom component tests by @vados-cosmonic

- _(jco)_ re-add basic backpressure test by @vados-cosmonic

- _(jco)_ update previously deleted test to use test components by @vados-cosmonic

- _(jco)_ add machinery for building local rust p3 test components by @vados-cosmonic

- _(jco)_ simply remove outdated async component tests by @vados-cosmonic

- _(jco)_ fix the post-return tests for updated upstream deps by @vados-cosmonic

- _(jco)_ update error-context tests by @vados-cosmonic

- _(jco)_ update error context to newer binaries by @vados-cosmonic

- _(jco)_ fix ts generation helper usage by @vados-cosmonic

- _(jco)_ refactor typescript fixture generation code by @vados-cosmonic

- _(jco)_ use p2-shim in strings test by @vados-cosmonic

- _(jco)_ update browser template by @vados-cosmonic

- _(jco)_ update async context test by @vados-cosmonic

- _(jco)_ re-enable skipped and excluded tests by @vados-cosmonic

- _(jco)_ add basic test for async imports by @vados-cosmonic

- _(jco)_ improve documentation for setup helper by @vados-cosmonic

- _(jco)_ add test for basic direct import async function by @vados-cosmonic

- _(jco)_ add/improve testing for direct exported async returns by @vados-cosmonic

- _(jco)_ skip hanging context.get/set test by @vados-cosmonic

- _(jco)_ print actual usage for memory leak test by @vados-cosmonic

- _(jco)_ update/fix tests with updated component bindgen by @vados-cosmonic

- _(jco)_ port p3 post-return scenario tests by @vados-cosmonic

- _(jco)_ port p3 backpressure scenario tests by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update transpile tests, replace & updatte wasm binaries by @vados-cosmonic

- _(jco)_ re-enable all error-context tests by @vados-cosmonic

- _(jco)_ update upstream p3 test binaries by @vados-cosmonic

- _(jco)_ update to latest upstream deps by @vados-cosmonic

- _(jco)_ fix lint by @vados-cosmonic

- _(jco)_ remove stale TODO by @vados-cosmonic

## New Contributors

- @molarmanful made their first contribution in [#1184](https://github.com/bytecodealliance/jco/pull/1184)
- @wffurr made their first contribution in [#1172](https://github.com/bytecodealliance/jco/pull/1172)
- @wooorm-arcjet made their first contribution in [#1156](https://github.com/bytecodealliance/jco/pull/1156)

## [1.15.4] - 2025-12-01

### 🐛 Bug Fixes

- _(jco)_ async return writing for caller memory by @vados-cosmonic in #1143

- _(jco)_ require utf8 decoder for flat string lifts by @vados-cosmonic in #1142

### 🧪 Testing

- _(jco)_ refactor vite SSR hack for vitest by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ fix imports of bare node 'url' builtin by @vados-cosmonic

## [1.15.3] - 2025-11-03

### 🚀 Features

- _(jco)_ js-component-bindgen -> v1.13.0 by @vados-cosmonic in #1090

## [1.15.2] - 2025-10-27

### 🧪 Testing

- _(jco)_ add upstream error-context caller/callee tests by @vados-cosmonic

- _(jco)_ port single-component p3 error-context scenario by @vados-cosmonic

- _(jco)_ add machinery for running upstream tests by @vados-cosmonic

- _(jco)_ fix rmdirSync use with recursive by @vados-cosmonic in #1056

### ⚙️ Miscellaneous Tasks

- _(jco)_ update componentize-js to v0.19.3 by @vados-cosmonic in #1070

- _(jco)_ update upstream wasm deps to \*.240.0 by @vados-cosmonic in #1065

- _(jco)_ update wit-bindgen to v0.47.0 by @vados-cosmonic

- _(jco)_ fix lint by @vados-cosmonic in #1061

## [1.15.1] - 2025-10-10

### 🧪 Testing

- _(jco)_ port more tests, use updated wit-bindgen-core by @vados-cosmonic

- _(jco)_ port p3-prototyping tests by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(jco)_ update componentize-js to v0.19.1 by @vados-cosmonic in #1044

- _(jco)_ update jco version in examples by @vados-cosmonic in #1045

## [1.15.0] - 2025-09-11

### 🚀 Features

- _(jco)_ add --debug, refactor feature enable/disable by @vados-cosmonic in #984

- _(jco)_ add wit & output path defaults for type generation by @vados-cosmonic in #986

### 🐛 Bug Fixes

- _(jco)_ remove missing return keys from awaitable by @vados-cosmonic in #1014

### 🚜 Refactor

- _(jco)_ remove chalk dependency by @vados-cosmonic in #1010

### 🧪 Testing

- _(jco)_ remove declare use from tests by @vados-cosmonic in #994

- _(jco)_ add test for transpile mapping by @vados-cosmonic in #987

### ⚙️ Miscellaneous Tasks

- _(jco)_ eslint fix by @vados-cosmonic

- _(jco)_ remove prettier in favor of eslint w/ fix by @vados-cosmonic

- _(jco)_ update componentize-js to v0.18.5 by @vados-cosmonic in #992

- _(jco)_ regenerate internal type declarations by @vados-cosmonic in #990

- _(jco)_ update deps (wit-bindgen 0.45.0, wasm-\* 0.238.0) by @vados-cosmonic

## [1.14.0] - 2025-08-25

### 🚀 Features

- _(jco)_ support async export generation for guest-types by @vados-cosmonic

- _(jco)_ allow configurable wasm-opt bin path by @vados-cosmonic in #957

- _(jco)_ enable memory64 by @vados-cosmonic in #941

### 🐛 Bug Fixes

- _(jco)_ asyncMode usage in transpile test by @vados-cosmonic in #959

- _(jco)_ use unsigned int for pointer load sizing by @vados-cosmonic in #949

- _(jco)_ async export type generation by @vados-cosmonic in #946

- _(jco)_ improve exec failure message during tests by @vados-cosmonic in #943

### 🧪 Testing

- _(jco)_ add memory usage test by @vados-cosmonic in #950

### ⚙️ Miscellaneous Tasks

- _(jco)_ update preview2-shim to v0.17.3 by @vados-cosmonic in #968

## New Contributors

- @lrowe made their first contribution in [#956](https://github.com/bytecodealliance/jco/pull/956)

## [1.13.3] - 2025-08-18

### 🐛 Bug Fixes

- _(jco)_ fix memory leak for async tasks on non-async fns by @vados-cosmonic

### 🚜 Refactor

- _(jco)_ use stack for global component index & task ID by @vados-cosmonic in #938

## [1.13.2] - 2025-08-12

### 🐛 Bug Fixes

- _(jco)_ const reassignment of variable in component async state (#929) by @vados-cosmonic in #929

### 🧪 Testing

- _(jco)_ allow retries on browser test (#919) by @vados-cosmonic in #919

## New Contributors

- @iamrajiv made their first contribution in [#901](https://github.com/bytecodealliance/jco/pull/901)

## [1.13.1] - 2025-08-08

### 🚀 Features

- _(jco)_ begin stabilizing p3 async task implementation (#817) by @vados-cosmonic in #817

### ⚙️ Miscellaneous Tasks

- _(jco)_ update upstream wasmtime dependencies (#897) by @vados-cosmonic in #897

## [1.13.1-rc.5] - 2025-08-08

## [1.13.1-rc.4] - 2025-08-08

## [1.13.1-rc.3] - 2025-08-08

## [1.13.1-rc.2] - 2025-08-08

## [1.13.1-rc.1] - 2025-08-08

## [1.13.1-rc.0] - 2025-08-08

### 🚀 Features

- _(jco)_ begin stabilizing p3 async task implementation (#817) by @vados-cosmonic in #817

### ⚙️ Miscellaneous Tasks

- _(jco)_ update upstream wasmtime dependencies (#897) by @vados-cosmonic in #897

## [1.13.0] - 2025-07-23

### 🚀 Features

- _(jco)_ update componentize-js to v0.18.4 (#881) by @vados-cosmonic in #881

### 🐛 Bug Fixes

- _(jco)_ optional arguments for jco and opt (#875) by @vados-cosmonic in #875

- _(jco)_ opt subcommand usage of '--' (#874) by @vados-cosmonic in #874

- _(jco)_ remove double dash option (#871) by @vados-cosmonic in #871

### ⚙️ Miscellaneous Tasks

- _(jco)_ update generated types (#864) by @vados-cosmonic in #864

## [1.13.0-rc.0] - 2025-07-23

### 🚀 Features

- _(jco)_ update componentize-js to v0.18.4 (#881) by @vados-cosmonic in #881

### 🐛 Bug Fixes

- _(jco)_ optional arguments for jco and opt (#875) by @vados-cosmonic in #875

- _(jco)_ opt subcommand usage of '--' (#874) by @vados-cosmonic in #874

- _(jco)_ remove double dash option (#871) by @vados-cosmonic in #871

### ⚙️ Miscellaneous Tasks

- _(jco)_ update generated types (#864) by @vados-cosmonic in #864

## [1.12.0] - 2025-07-17

### 🚜 Refactor

- _(jco)_ move type generation functions to separate file (#839) by @vados-cosmonic in #839

## [1.12.0-rc.1] - 2025-07-17

### 🚜 Refactor

- _(jco)_ move type generation functions to separate file (#839) by @vados-cosmonic in #839

## [1.12.0-rc.0] - 2025-07-17

### 🐛 Bug Fixes

- _(jco)_ run linter on jco package source code (#758) by @andreiltd in #758

### 🚜 Refactor

- refactor: pass more debug options to componentize by @vados-cosmonic in #607

### ⚙️ Miscellaneous Tasks

- chore(deps): update componentize-js to v0.18.3 by @vados-cosmonic in #620

## [1.11.3] - 2025-06-30

### 🐛 Bug Fixes

- _(jco)_ run linter on jco package source code (#758)

## [1.11.3-rc.1] - 2025-06-30

## [1.11.3-rc.0] - 2025-06-28

### 🐛 Bug Fixes

- _(jco)_ run linter on jco package source code (#758) by @andreiltd in #758

## [1.11.2] - 2025-05-12

### 🐛 Bug Fixes

- _(jco)_ missing stat dependency (#650) by @vados-cosmonic in #650

- _(jco)_ appending to const value raises error (#648) by @thomas9911 in #648

### 🚜 Refactor

- _(jco)_ re-arrange package.json, add contributors (#679) by @vados-cosmonic in #679

### ⚙️ Miscellaneous Tasks

- _(jco)_ update printed versions (#677) by @vados-cosmonic in #677

- _(jco)_ update printed CLI version by @vados-cosmonic

## New Contributors

- @jco-release-bot made their first contribution in [#684](https://github.com/bytecodealliance/jco/pull/684)
- @dependabot[bot] made their first contribution in [#662](https://github.com/bytecodealliance/jco/pull/662)
- @thomas9911 made their first contribution in [#648](https://github.com/bytecodealliance/jco/pull/648)

## [1.11.2-rc.2] - 2025-05-12

### 🐛 Bug Fixes

- _(jco)_ missing stat dependency (#650) by @vados-cosmonic in #650

- _(jco)_ appending to const value raises error (#648) by @thomas9911 in #648

### 🚜 Refactor

- _(jco)_ re-arrange package.json, add contributors (#679) by @vados-cosmonic in #679

### ⚙️ Miscellaneous Tasks

- _(jco)_ update printed versions (#677) by @vados-cosmonic in #677

- _(jco)_ update printed CLI version by @vados-cosmonic

## New Contributors

- @jco-release-bot made their first contribution in [#678](https://github.com/bytecodealliance/jco/pull/678)
- @dependabot[bot] made their first contribution in [#662](https://github.com/bytecodealliance/jco/pull/662)
- @thomas9911 made their first contribution in [#648](https://github.com/bytecodealliance/jco/pull/648)

## [1.11.2-rc.1] - 2025-05-12

### ⚙️ Miscellaneous Tasks

- _(jco)_ update printed versions (#677) by @vados-cosmonic in #677

- _(jco)_ update printed CLI version by @vados-cosmonic

## [1.11.2-rc.0] - 2025-05-11

### 🐛 Bug Fixes

- _(jco)_ missing stat dependency (#650) by @vados-cosmonic in #650

- _(jco)_ appending to const value raises error (#648) by @thomas9911 in #648

## New Contributors

- @dependabot[bot] made their first contribution in [#662](https://github.com/bytecodealliance/jco/pull/662)
- @thomas9911 made their first contribution in [#648](https://github.com/bytecodealliance/jco/pull/648)

## [jco-v1.11.0] - 2025-04-28

### 🚀 Features

- _(jco)_ expose comoponentizejs's debugBuild option on command line (#633) by @pchickey in #633

## New Contributors

- @tanishiking made their first contribution in [#631](https://github.com/bytecodealliance/jco/pull/631)
- @marosset made their first contribution in [#609](https://github.com/bytecodealliance/jco/pull/609)
- @MendyBerger made their first contribution in [#591](https://github.com/bytecodealliance/jco/pull/591)
