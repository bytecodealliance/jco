# Changelog

## [0.32.4] - 2026-12-21

### 🐛 Bug Fixes

- _(p2-shim)_ reject only in-flight pollable waits on disposal by @vados-cosmonic in #2672

- _(p2-shim)_ handle unhandled rejection in pollable wait race by @eduardomourar

- _(p2-shim)_ stop pollable crash on dispose after repeated polling by @eduardomourar

## [0.32.3] - 2026-12-18

### 🐛 Bug Fixes

- _(p2-shim)_ expose networkErrorCode in browser sockets by @vados-cosmonic in #2667

## [0.32.2] - 2026-12-17

### 🐛 Bug Fixes

- _(p2-shim)_ declare exitWithCode in the published types by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ drop the unused exitWithCode type suppression by @vados-cosmonic in #2656

## [0.32.1] - 2026-12-16

### 🧪 Testing

- _(p2-shim)_ load the built filesystem for Windows directory checks by @vados-cosmonic

## [0.32.0] - 2026-11-27

### 🚀 Features

- _(p2-shim)_ cache resolved directory paths on request by @vados-cosmonic

- _(p2-shim)_ serve regular files on the main thread on request by @vados-cosmonic

### 🐛 Bug Fixes

- _(p2-shim)_ bound the buffer of a large descriptor read by @vados-cosmonic

- _(p2-shim)_ make splice between worker streams work by @vados-cosmonic

- _(p2-shim)_ read the wall clock once per call by @vados-cosmonic

- _(p2-shim)_ give built-in WASI resources null-rooted prototypes by @vados-cosmonic

- _(p2-shim)_ expose only own properties in WASI import maps by @vados-cosmonic

- _(p2-shim)_ give accepted TCP sockets their own poll state by @miniex

- _(p2-shim)_ reject descriptors whose path now crosses a symlink by @vados-cosmonic

### ⚡ Performance

- _(p2-shim)_ load node:http when HTTP is first used by @vados-cosmonic

- _(p2-shim)_ post only the bytes read out of the io worker by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ add a benchmark of the filesystem performance options by @vados-cosmonic

- _(p2-shim)_ exercise TCP connections over loopback by @vados-cosmonic in #2507

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ update jco-node-fs to v0.3.3 by @vados-cosmonic in #2556

## [0.31.1] - 2026-11-12

### 🐛 Bug Fixes

- _(p2-shim)_ preserve TCP input and directional shutdown by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ restore original TCP regression setup by @vados-cosmonic in #2450

- _(p2-shim)_ run TCP stream regressions concurrently by @vados-cosmonic

## [0.31.0] - 2026-10-27

### 🐛 Bug Fixes

- _(p2-shim)_ await pending OPFS writes before teardown by @vados-cosmonic in #2297

- _(p2-shim)_ add opt-in mutate-directory support by @vados-cosmonic in #2271

## [0.30.0] - 2026-10-15

### 🐛 Bug Fixes

- _(p2-shim)_ strict parsing for http path-with-query by @andreiltd in #2262

- _(p2-shim)_ avoid leaking Node globals in IO error declarations by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ repair fixtures and expectations exposed by CI by @vados-cosmonic in #2254

## [0.29.0] - 2026-10-13

### 🚀 Features

- _(p2-shim)_ add host-side write/read helpers for browser preopens by @eduardomourar in #2237

- _(p2-shim)_ add buffered input stream helper for browser cli stdin by @eduardomourar in #2236

### 🐛 Bug Fixes

- _(p2-shim)_ export component exit and add on exit hook to browser by @eduardomourar in #2235

- _(p2-shim)_ instantiation types not exported by @eduardomourar in #2233

### 🧪 Testing

- _(p2-shim)_ regression tests for symlink by @eduardomourar in #2234

- _(p2-shim)_ exercise instantiation generic types by @eduardomourar

## [0.28.0] - 2026-10-05

### 🐛 Bug Fixes

- _(p2-shim)_ resolve entries of namespaced Windows directories by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ cover entry lookups in namespaced Windows directories by @vados-cosmonic in #2201

## [0.27.1] - 2026-10-02

### 🐛 Bug Fixes

- _(p2-shim)_ support Windows directory descriptors by @vados-cosmonic

- _(p2-shim)_ allow blocking writes beyond Node buffer by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ cover Windows directory descriptors by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ update componentize-js dep to v0.23.0 by @vados-cosmonic

## [0.27.0] - 2026-09-28

### 🐛 Bug Fixes

- _(p2-shim)_ deny sandboxed outgoing HTTP by @vados-cosmonic

- _(p2-shim)_ reject rooted symlink targets by @vados-cosmonic in #2162

- _(p2-shim)_ confine symlink path resolution by @vados-cosmonic

- _(p2-shim)_ remove implicit root preopen by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ cover guest-created symlink escapes by @vados-cosmonic in #2161

## [0.26.1] - 2026-09-28

This release fixes the following security advisories filed against Jco:

[GHSA-pc9g-42c5-hg8v](https://github.com/bytecodealliance/jco/security/advisories/GHSA-pc9g-42c5-hg8v)
[GHSA-hfj5-4mfw-mqj5](https://github.com/bytecodealliance/jco/security/advisories/GHSA-hfj5-4mfw-mqj5)
[GHSA-3fm6-wmq7-56g3](https://github.com/bytecodealliance/jco/security/advisories/GHSA-3fm6-wmq7-56g3)
[GHSA-wqvm-q6qr-j86c](https://github.com/bytecodealliance/jco/security/advisories/GHSA-wqvm-q6qr-j86c)
[GHSA-mpxw-mw8j-fcmr](https://github.com/bytecodealliance/jco/security/advisories/GHSA-mpxw-mw8j-fcmr)

### 🐛 Bug Fixes

- _(p2-shim)_ deny sandboxed outgoing HTTP by @vados-cosmonic

- _(p2-shim)_ reject rooted symlink targets by @vados-cosmonic in #2162

- _(p2-shim)_ confine symlink path resolution by @vados-cosmonic

- _(p2-shim)_ remove implicit root preopen by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ cover guest-created symlink escapes by @vados-cosmonic in #2161

## [0.26.0] - 2026-09-23

This release contains a fix to supprot VFS host paths
on Windows which changes those semantics meaningfully.

While not completely a breaking change, users that may
depend on the previous functionality should check before
updating.

## [0.25.0] - 2026-09-14

### 🚀 Features

- _(p2-shim)_ add preopen with adapter for filesystem by @eduardomourar

- _(p2-shim)_ allow opt-in cross-tab locking by @eduardomourar

- _(p2-shim)_ support symlink in opfs filesystem by @eduardomourar

- _(p2-shim)_ add browser advisory file-locking by @eduardomourar

- _(p2-shim)_ add core opfs filesystem adapter by @eduardomourar

- _(p2-shim)_ add opt-in TLS over owned IO streams by @vados-cosmonic

### 🐛 Bug Fixes

- _(p2-shim)_ error thrown in lock-wrapped descriptor by @eduardomourar in #2095

- _(p2-shim)_ correct DNS records and network exports by @vados-cosmonic

### 🚜 Refactor

- _(p2-shim)_ expose generic IO integration for host providers by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ include e2e for opfs filesystem by @eduardomourar

- _(p2-shim)_ cover host IO extension failure and ownership by @vados-cosmonic

- _(p2-shim)_ remove the filesystem test filename suffix by @vados-cosmonic

- _(p2-shim)_ cover TLS ownership and DNS address records by @vados-cosmonic

## [0.24.1] - 2026-09-07

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ update jco-node-fs to v0.3.2 by @vados-cosmonic in #2071

## [0.24.0] - 2026-09-07

### 🚀 Features

- _(p2-shim)_ support symlink for the browser in-memory filesystem by @eduardomourar

- _(p2-shim)_ add missing socket error-code mapping by @eduardomourar in #2055

- _(p2-shim)_ support follow symlink for node get-full-path by @eduardomourar

- _(p2-shim)_ implement advise method for in memory filesystem by @eduardomourar in #2047

- _(p2-shim)_ add in-memory browser transports by @vados-cosmonic

- _(p2-shim)_ accept Web incoming HTTP handlers by @vados-cosmonic

- _(p2-shim)_ allow custom browser UDP sockets by @vados-cosmonic

- _(p2-shim)_ allow custom browser TCP sockets by @vados-cosmonic

- _(p2-shim)_ delegate custom filesystem preopens by @vados-cosmonic

- _(p2-shim)_ allow browser request streaming by @vados-cosmonic

- _(p2-shim)_ improve browser support by @vados-cosmonic

### 🐛 Bug Fixes

- _(p2-shim)_ preserve symlinks during browser path resolution by @vados-cosmonic

- _(p2-shim)_ handle Windows release conformance failures by @vados-cosmonic

- _(p2-shim)_ normalize numeric socket address families in Deno by @vados-cosmonic

- _(p2-shim)_ retain HTTP bodies after response future disposal by @vados-cosmonic

- _(p2-shim)_ preserve browser HTTP input stream semantics by @vados-cosmonic

- _(p2-shim)_ throw invalid would-block from browser incoming-body read by @eduardomourar

- _(p2-shim)_ preserve filesystem symlink error semantics by @vados-cosmonic in #2048

- _(p2-shim)_ remove obsolete body helper by @vados-cosmonic

- _(p2-shim)_ yield browser tasks from ready polls by @vados-cosmonic

- _(p2-shim)_ delegate preopens to filesystem factories by @vados-cosmonic

- _(p2-shim)_ isolate sandbox network capabilities by @vados-cosmonic

- _(p2-shim)_ expose browser incoming HTTP handlers by @vados-cosmonic

- _(p2-shim)_ align browser HTTP request options by @vados-cosmonic

- _(p2-shim)_ await browser HTTP request bodies by @vados-cosmonic

- _(p2-shim)_ wake invalidated browser pollables by @vados-cosmonic

- _(p2-shim)_ share browser filesystem identity by @vados-cosmonic

- _(p2-shim)_ preserve filesystem rename invariants by @vados-cosmonic

- _(p2-shim)_ create only final filesystem paths by @vados-cosmonic

- _(p2-shim)_ close browser io and clock gaps by @vados-cosmonic

### 🚜 Refactor

- _(p2-shim)_ extract HTTP future browser fixture by @vados-cosmonic in #2045

- _(p2-shim)_ delegate browser filesystem descriptors by @vados-cosmonic

- _(p2-shim)_ separate in-memory filesystem adapter by @vados-cosmonic

- _(p2-shim)_ share browser u64 validation by @vados-cosmonic

- _(p2-shim)_ name HTTP authority patterns by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ exercise browser symlinks through a component by @vados-cosmonic in #2057

- _(p2-shim)_ clean up browser HTTP regressions on failure by @vados-cosmonic

- _(p2-shim)_ regress delayed browser HTTP reads through JSPI by @vados-cosmonic

- _(p2-shim)_ cover browser HTTP stream readiness and lifecycles by @vados-cosmonic

- _(p2-shim)_ cover settled HTTP future disposal by @vados-cosmonic

- _(p2-shim)_ group browser tests by interface by @vados-cosmonic

- _(p2-shim)_ split browser suites by @vados-cosmonic

- _(p2-shim)_ separate browser and node suites by @vados-cosmonic

- _(p2-shim)_ reuse browser TLS fixtures by @vados-cosmonic

- _(p2-shim)_ add Map filesystem example by @vados-cosmonic

- _(p2-shim)_ exercise Chromium request streaming by @vados-cosmonic

- _(p2-shim)_ release browser harness resources by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ reproducing error in test by @eduardomourar

- _(p2-shim)_ reproducing error in test by @eduardomourar

## [0.23.0] - 2026-08-24

### 🐛 Bug Fixes

- _(p2-shim)_ correct TCP socket state transitions by @vados-cosmonic in #1975

## [0.22.0] - 2026-08-23

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ update jco-node-fs to v0.2.0 by @vados-cosmonic

- _(p2-shim)_ set jco-node-fs to workspace pre-release by @vados-cosmonic

## [0.21.0] - 2026-08-21

### 🐛 Bug Fixes

- _(p2-shim)_ avoid using process.binding by @vados-cosmonic

## [0.20.2] - 2026-08-19

### 🐛 Bug Fixes

- _(p2-shim)_ keep file descriptors in I/O worker by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ group Deno tests in directory by @vados-cosmonic in #1889

## [0.20.1] - 2026-08-04

### 🐛 Bug Fixes

- _(p2-shim)_ downstream worker bundling by @vados-cosmonic

## [0.20.0] - 2026-08-03

### 🚀 Features

- _(p2-shim)_ add empty HTTP trailers by @vados-cosmonic in #1774

### ⚡ Performance

- _(p2-shim)_ reuse browser filesystem buffers by @subotac in #1795

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ update componentize-js to v0.22.0 by @vados-cosmonic

- _(p2-shim)_ fmt by @vados-cosmonic in #1773

- _(p2-shim)_ update jco to v1.25.2 by @vados-cosmonic

## New Contributors

- @subotac made their first contribution in [#1795](https://github.com/bytecodealliance/jco/pull/1795)

## [0.19.0] - 2026-06-19

### 🚀 Features

- _(p2-shim)_ migrate to typescript by @eduardomourar

### 🐛 Bug Fixes

- _(p2-shim)_ export io interface namespaces as runtime values by @SAY-5

### 🚜 Refactor

- _(p2-shim)_ restore type exports in io.d.ts by @vados-cosmonic in #1600

### 🧪 Testing

- _(p2-shim)_ add test to ensure exposed iface namespace at runtime by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ lint by @vados-cosmonic

- _(p2-shim)_ update vitest config by @vados-cosmonic

## New Contributors

- @SAY-5 made their first contribution

## [0.18.1] - 2026-06-01

### 🐛 Bug Fixes

- _(p2-shim)_ coerce browser file read bounds to numbers

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ add helper function for coercing read args by @vados-cosmonic in #1574

## [0.18.0] - 2026-05-22

### 🚀 Features

- _(p2-shim)_ implement browser HTTP fetch support via JSPI by @danbopes in #1249

- _(p2-shim)_ add sandboxing configuration to WASIShim by @andreiltd

- _(p2-shim)_ add support for retrieving HTTP server address by @vados-cosmonic in #1001

- _(p2-shim)_ accomodate versioned WASI import objects by @vados-cosmonic

- _(p2-shim)_ add easy to use p2 shim object (#599) by @vados-cosmonic in #599

### 🐛 Bug Fixes

- _(p2-shim)_ accept valid input in Fields.set by @glassmonkey

- _(p2-shim)_ lint:fix target by @vados-cosmonic

- _(p2-shim)_ ip dns lookup mapping return by @vados-cosmonic in #1453

- _(p2-shim)_ incorrect ns magnitude by @vados-cosmonic

- _(p2-shim)_ return protocol from stream subscribe by @molarmanful in #1184

- _(p2-shim)_ missing browser shim bits by @vados-cosmonic in #1155

- _(p2-shim)_ undeclared var assignment for \_cwd by @vados-cosmonic

- _(p2-shim)_ circular dependency warning by @vados-cosmonic in #978

- _(p2-shim)_ typo in filesystems imports in WASIShim object by @vados-cosmonic in #981

- _(p2-shim)_ types and instantiation code for shim object by @vados-cosmonic in #963

- _(p2-shim)_ nsToDateTime by @lrowe in #956

- _(p2-shim)_ throw exception on exceeding stream buffer limit error (#756) by @emmanuel-ferdman in #756

### 🧪 Testing

- _(p2-shim)_ set retry for pollable tests by @vados-cosmonic

- _(p2-shim)_ avoid tight monotonic test in CI by @vados-cosmonic in #1099

- _(p2-shim)_ increase tolerance for pollable ready testing by @vados-cosmonic

- _(p2-shim)_ support puppeteer launch args by @vados-cosmonic in #1075

- _(p2-shim)_ add test machinery for browsers by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ update componentize-js to 0.21.0-rc.0 by @vados-cosmonic

- _(p2-shim)_ update git cliff config by @vados-cosmonic

- _(p2-shim)_ update componentize-js to 0.20.0 by @vados-cosmonic

- _(p2-shim)_ oxfmt by @vados-cosmonic

- _(p2-shim)_ swap eslint for oxlint by @vados-cosmonic

- _(p2-shim)_ remove unused eslint rule by @vados-cosmonic

- _(p2-shim)_ eslint fix by @vados-cosmonic

- _(p2-shim)_ remove mocha (#671) by @vados-cosmonic in #671

### 🔒️ Security

- _(p2-shim)_ move to pnpm by @vados-cosmonic

## [0.17.9] - 2026-04-17

### 🐛 Bug Fixes

- _(p2-shim)_ incorrect ns magnitude by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ oxfmt by @vados-cosmonic

- _(p2-shim)_ swap eslint for oxlint by @vados-cosmonic

## [0.17.8] - 2026-02-08

### 🚀 Features

- _(p2-shim)_ implement browser HTTP fetch support via JSPI by @danbopes in #1249

## New Contributors

- @danbopes made their first contribution in [#1249](https://github.com/bytecodealliance/jco/pull/1249)

## [0.17.7] - 2026-01-30

### 🚀 Features

- _(p2-shim)_ add sandboxing configuration to WASIShim by @andreiltd

## [0.17.6] - 2025-12-30

### 🐛 Bug Fixes

- _(p2-shim)_ return protocol from stream subscribe by @molarmanful in #1184

- _(p2-shim)_ missing browser shim bits by @vados-cosmonic in #1155

### 🧪 Testing

- _(p2-shim)_ set retry for pollable tests by @vados-cosmonic

- _(p2-shim)_ avoid tight monotonic test in CI by @vados-cosmonic in #1099

- _(p2-shim)_ increase tolerance for pollable ready testing by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ remove unused eslint rule by @vados-cosmonic

## New Contributors

- @molarmanful made their first contribution in [#1184](https://github.com/bytecodealliance/jco/pull/1184)

## [0.17.5] - 2025-11-03

### 🐛 Bug Fixes

- _(p2-shim)_ run build in CI to enable browser tests by @vados-cosmonic

- _(p2-shim)_ undeclared var assignment for \_cwd by @vados-cosmonic

### 🧪 Testing

- _(p2-shim)_ support puppeteer launch args by @vados-cosmonic in #1075

- _(p2-shim)_ add test machinery for browsers by @vados-cosmonic

## [0.17.4] - 2025-09-04

### 🚀 Features

- _(p2-shim)_ add support for retrieving HTTP server address by @vados-cosmonic in #1001

- _(p2-shim)_ accomodate versioned WASI import objects by @vados-cosmonic

### 🐛 Bug Fixes

- _(p2-shim)_ circular dependency warning by @vados-cosmonic in #978

- _(p2-shim)_ typo in filesystems imports in WASIShim object by @vados-cosmonic in #981

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ eslint fix by @vados-cosmonic

## [0.17.3] - 2025-08-25

### 🚀 Features

- _(p2-shim)_ add easy to use p2 shim object (#599) by @vados-cosmonic in #599

### 🐛 Bug Fixes

- _(p2-shim)_ types and instantiation code for shim object by @vados-cosmonic in #963

- _(p2-shim)_ nsToDateTime by @lrowe in #956

- _(p2-shim)_ throw exception on exceeding stream buffer limit error (#756) by @emmanuel-ferdman in #756

### ⚙️ Miscellaneous Tasks

- _(p2-shim)_ remove mocha (#671) by @vados-cosmonic in #671

## New Contributors

- @lrowe made their first contribution in [#956](https://github.com/bytecodealliance/jco/pull/956)
- @dependabot[bot] made their first contribution in [#958](https://github.com/bytecodealliance/jco/pull/958)
- @jco-release-bot made their first contribution in [#930](https://github.com/bytecodealliance/jco/pull/930)
- @iamrajiv made their first contribution in [#901](https://github.com/bytecodealliance/jco/pull/901)
- @elmerbulthuis made their first contribution in [#859](https://github.com/bytecodealliance/jco/pull/859)
- @andreiltd made their first contribution in [#764](https://github.com/bytecodealliance/jco/pull/764)
- @thomas9911 made their first contribution in [#765](https://github.com/bytecodealliance/jco/pull/765)
- @emmanuel-ferdman made their first contribution in [#756](https://github.com/bytecodealliance/jco/pull/756)
- @tanishiking made their first contribution in [#631](https://github.com/bytecodealliance/jco/pull/631)
- @marosset made their first contribution in [#609](https://github.com/bytecodealliance/jco/pull/609)
- @MendyBerger made their first contribution in [#591](https://github.com/bytecodealliance/jco/pull/591)
