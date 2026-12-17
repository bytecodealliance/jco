# Changelog

## [0.15.1] - 2026-12-17

### 🚀 Features

- _(p3-shim)_ expose per-instance imports through WASIShim by @vados-cosmonic

- _(p3-shim)_ isolate CLI and filesystem hosts per instance by @vados-cosmonic

### 🐛 Bug Fixes

- _(p3-shim)_ chunk stdin and TCP, document unversioned import keys by @vados-cosmonic

### ⚡ Performance

- _(p3-shim)_ stream browser HTTP and file chunks by @cdmurph32

### 🎨 Styling

- _(p3-shim)_ format host shutdown and isolation examples by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ bump preview2-shim to 0.32.2 by @vados-cosmonic

- _(p3-shim)_ bump preview2-shim to 0.32.1 by @vados-cosmonic in #2653

### 🔒️ Security

- _(p3-shim)_ raise the minimum Vite version to 8.3.8 by @vados-cosmonic in #2654

## [0.15.0] - 2026-11-28

### 🐛 Bug Fixes

- _(p3-shim)_ prevent browser stdin from reading ahead by @vados-cosmonic in #2563

- _(p3-shim)_ stop leaking listeners on stdout and stderr by @vados-cosmonic

- _(p3-shim)_ time HTTP connect and first-byte phases with one-shot timers by @vados-cosmonic in #2550

- _(p3-shim)_ report HTTP read timeouts as connection-read-timeout by @vados-cosmonic

- _(p3-shim)_ reject descriptors whose path leads elsewhere by @vados-cosmonic

## [0.14.1] - 2026-11-13

### 🐛 Bug Fixes

- _(p3-shim)_ release files and report failures of filesystem streams by @vados-cosmonic

- _(p3-shim)_ fix filesystem streams and no-follow symlink checks by @landonxjames

### 🚜 Refactor

- _(p3-shim)_ give file handles one owner and trim repeated work by @vados-cosmonic

### 🧪 Testing

- _(p3-shim)_ run filesystem stream and symlink tests concurrently by @vados-cosmonic in #2448

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.31.1 by @vados-cosmonic

### 🔒️ Security

- _(p3-shim)_ check every level of a symlink chain in the sandbox by @vados-cosmonic

## [0.14.0] - 2026-11-12

### 🚀 Features

- _(p3-shim)_ add compatible browser output lifecycle helpers by @vados-cosmonic

### 🐛 Bug Fixes

- _(p3-shim)_ select Node declarations for Node consumers by @vados-cosmonic

- _(p3-shim)_ finish pending reads when closing stream readers by @vados-cosmonic

- _(p3-shim)_ make output shutdown explicit by @darshpatel1052

- _(p3-shim)_ drain command output before shutdown by @darshpatel1052

## [0.13.0] - 2026-10-31

### 🐛 Bug Fixes

- _(p3-shim)_ complete ready clock waits synchronously by @vados-cosmonic

## [0.12.0] - 2026-10-28

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.31.0 by @vados-cosmonic in #2334

## [0.11.0] - 2026-10-15

### 🐛 Bug Fixes

- _(p3-shim)_ strict parsing for http path-with-query by @andreiltd

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.30.0 by @vados-cosmonic

## [0.10.0] - 2026-10-14

### 🐛 Bug Fixes

- _(p3-shim)_ compile browser imports with browser conditions by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.29.0 by @vados-cosmonic

## [0.9.0] - 2026-10-06

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.28.0 by @vados-cosmonic

## [0.8.1] - 2026-10-02

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.27.1 by @vados-cosmonic

## [0.8.0] - 2026-09-28

### 🐛 Bug Fixes

- _(p3-shim)_ normalize sandbox paths before validation by @vados-cosmonic in #2160

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.27.0 by @vados-cosmonic

## [0.7.0] - 2026-09-23

### 🚀 Features

- _(p3-shim)_ adapt browser sockets by @vados-cosmonic

- _(p3-shim)_ adapt browser HTTP by @vados-cosmonic

- _(p3-shim)_ adapt browser filesystem by @vados-cosmonic

- _(p3-shim)_ implement browser CLI and clocks by @vados-cosmonic

### 🐛 Bug Fixes

- _(p3-shim)_ align browser HTTP resources by @vados-cosmonic

### 🧪 Testing

- _(p3-shim)_ organize parallel browser suites by @vados-cosmonic in #2142

- _(p3-shim)_ port browser OPFS coverage by @vados-cosmonic

- _(p3-shim)_ add browser regression coverage by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.26.0 by @vados-cosmonic in #2151

- _(p3-shim)_ update README to note browser support by @vados-cosmonic in #2145

## [0.6.1] - 2026-09-14

### 🐛 Bug Fixes

- _(p3-shim)_ keep bound TCP endpoints held via net.BoundSocket by @vados-cosmonic in #2117

### 🧪 Testing

- _(p3-shim)_ discover tests by folder instead of suffix by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.25.0 by @vados-cosmonic

## [0.6.0] - 2026-09-08

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ preview2-shim -> v0.24.1, jco-node-fs -> v0.3.2 by @vados-cosmonic

- _(p3-shim)_ update preview2-shim to v0.24.0 by @vados-cosmonic

## [0.5.0] - 2026-08-23

### 🐛 Bug Fixes

- _(p3-shim)_ keep resource workers alive during operations by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update preview2-shim to v0.22.0 by @vados-cosmonic in #1963

- _(p3-shim)_ update jco-node-fs to v0.2.0 by @vados-cosmonic

- _(p3-shim)_ set jco-node-fs to workspace pre-release by @vados-cosmonic

## [0.4.0] - 2026-08-21

### 🐛 Bug Fixes

- _(p3-shim)_ mid-chunk write yielding for streams by @vados-cosmonic

- _(p3-shim)_ avoid using process.binding by @vados-cosmonic in #1915

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update p2-shim dep by @vados-cosmonic

## [0.3.2] - 2026-08-19

### 🐛 Bug Fixes

- _(p3-shim)_ clean up tcp initialization listeners by @vados-cosmonic

## [0.3.1] - 2026-08-19

### 🐛 Bug Fixes

- _(p3-shim)_ dispose initial socket resources by @vados-cosmonic in #1880

## [0.3.0] - 2026-08-11

### 🚀 Features

- _(p3-shim)_ impl browser p3 random by @MendyBerger in #1849

- _(p3-shim)_ add p3 browser shim skeleton by @MendyBerger in #1842

## [0.2.2] - 2026-08-04

### 🐛 Bug Fixes

- _(p3-shim)_ downstream worker bundling by @vados-cosmonic

## [0.2.1] - 2026-08-03

### 🐛 Bug Fixes

- _(p3-shim)_ report invalid read offsets through future by @andreiltd in #1804

- _(p3-shim)_ update p3 forbidden header list by @andreiltd in #1749

## [0.2.0] - 2026-06-24

### 🚜 Refactor

- _(p3-shim)_ migrate preview3-shim package to ts by @andreiltd in #1672

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ update to WASI 0.3.0 by @vados-cosmonic

## [0.1.2] - 2026-06-09

### 🐛 Bug Fixes

- _(p3-shim)_ handle sub milisecond waits by @andreiltd in #1612

## [0.1.1] - 2026-06-08

### 🐛 Bug Fixes

- _(p3-shim)_ align filesystem tcp and http edge cases by @andreiltd in #1597

## [0.1.0] - 2026-05-27

### 🚀 Features

- _(p3-shim)_ bump latest wasi rc to 2026-03-15 by @andreiltd in #1446

- _(p3-shim)_ back StreamReader with async iterator by @andreiltd in #1382

- _(p3-shim)_ sync with latest 0.3.0 draft by @andreiltd in #1268

- _(p3-shim)_ generate types for preview3-shim package (#755) by @andreiltd in #755

- _(p3-shim)_ implement wasi preview3 http API (#733) by @andreiltd in #733

- _(p3-shim)_ close socket's server explicitly on symbol dispose (#748) by @andreiltd in #748

- _(p3-shim)_ implement wasi preview3 sockets API (#735) by @andreiltd in #735

- _(p3-shim)_ implement wasi preview3 cli API (#731) by @andreiltd in #731

- _(p3-shim)_ implement wasi preview3 random API (#734) by @andreiltd in #734

- _(p3-shim)_ implement wasi preview3 nodejs clocks API (#732) by @andreiltd in #732

- _(p3-shim)_ implement wasi preview3 nodejs filesystem API (#724) by @andreiltd in #724

### 🐛 Bug Fixes

- _(p3-shim)_ resume socket on the stream write fail by @andreiltd in #1563

- _(p3-shim)_ serialize errors from worker by @andreiltd in #1562

- _(p3-shim)_ enforce outbound request content length by @andreiltd in #1560

- _(p3-shim)_ make tcp send/recv streams survive parent socket disposal by @andreiltd in #1548

- _(p3-shim)_ drop unconsumed body streams by @andreiltd in #1519

- _(p3-shim)_ lint:fix target by @vados-cosmonic

- _(p3-shim)_ complete http transmit futures from worker by @andreiltd in #1504

- _(p3-shim)_ address code review by @andreiltd in #1484

- _(p3-shim)_ align socket behavior with WASI tests by @andreiltd

- _(p3-shim)_ handle filesystem stream edge cases by @andreiltd in #1483

- _(p3-shim)_ cache text encoder for byte stream by @andreiltd in #1441

- _(p3-shim)_ export types namespace by @andreiltd in #1442

- _(p3-shim)_ address code review by @andreiltd in #1435

- _(p3-shim)_ adapt shim to newest bindings by @andreiltd

- _(p3-shim)_ destroy request on timeout by @andreiltd in #1267

- _(p3-shim)_ flaky http client test server creation by @vados-cosmonic

- _(p3-shim)_ avoid flakiness in http test (#761) by @vados-cosmonic in #761

- _(p3-shim)_ relax timestamp test asserts (#751) by @andreiltd in #751

- _(p3-shim)_ remove UUID from udp worker (#746) by @andreiltd in #746

- _(p3-shim)_ avoid side effects when loading filesystem API (#738) by @andreiltd in #738

### 🚜 Refactor

- _(p3-shim)_ break apart http tests by @vados-cosmonic in #1100

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ add CHANGELOG.md by @vados-cosmonic in #1553

- _(p3-shim)_ downgrade to 0.0.1 before first release by @vados-cosmonic in #1551

- _(p3-shim)_ update git cliff config by @vados-cosmonic

- _(p3-shim)_ oxfmt by @vados-cosmonic

- _(p3-shim)_ swap eslint for oxlint by @vados-cosmonic

- _(p3-shim)_ update package.json by @vados-cosmonic in #1108

- _(p3-shim)_ require vite ^7.1.5 by @vados-cosmonic in #1097

- _(p3-shim)_ eslint fix by @vados-cosmonic in #993

- _(p3-shim)_ update preview2-shim to v0.17.3 by @vados-cosmonic in #966

- _(p3-shim)_ add release automation, docs for p3-shim (#740) by @vados-cosmonic in #740

### 🔒️ Security

- _(p3-shim)_ move to pnpm by @vados-cosmonic

## [0.1.0-rc.0] - 2026-05-26

### 🚀 Features

- _(p3-shim)_ bump latest wasi rc to 2026-03-15 by @andreiltd in #1446

- _(p3-shim)_ back StreamReader with async iterator by @andreiltd in #1382

- _(p3-shim)_ sync with latest 0.3.0 draft by @andreiltd in #1268

- _(p3-shim)_ generate types for preview3-shim package (#755) by @andreiltd in #755

- _(p3-shim)_ implement wasi preview3 http API (#733) by @andreiltd in #733

- _(p3-shim)_ close socket's server explicitly on symbol dispose (#748) by @andreiltd in #748

- _(p3-shim)_ implement wasi preview3 sockets API (#735) by @andreiltd in #735

- _(p3-shim)_ implement wasi preview3 cli API (#731) by @andreiltd in #731

- _(p3-shim)_ implement wasi preview3 random API (#734) by @andreiltd in #734

- _(p3-shim)_ implement wasi preview3 nodejs clocks API (#732) by @andreiltd in #732

- _(p3-shim)_ implement wasi preview3 nodejs filesystem API (#724) by @andreiltd in #724

### 🐛 Bug Fixes

- _(p3-shim)_ drop unconsumed body streams by @andreiltd in #1519

- _(p3-shim)_ lint:fix target by @vados-cosmonic

- _(p3-shim)_ complete http transmit futures from worker by @andreiltd in #1504

- _(p3-shim)_ address code review by @andreiltd in #1484

- _(p3-shim)_ align socket behavior with WASI tests by @andreiltd

- _(p3-shim)_ handle filesystem stream edge cases by @andreiltd in #1483

- _(p3-shim)_ cache text encoder for byte stream by @andreiltd in #1441

- _(p3-shim)_ export types namespace by @andreiltd in #1442

- _(p3-shim)_ address code review by @andreiltd in #1435

- _(p3-shim)_ adapt shim to newest bindings by @andreiltd

- _(p3-shim)_ destroy request on timeout by @andreiltd in #1267

- _(p3-shim)_ flaky http client test server creation by @vados-cosmonic

- _(p3-shim)_ avoid flakiness in http test (#761) by @vados-cosmonic in #761

- _(p3-shim)_ relax timestamp test asserts (#751) by @andreiltd in #751

- _(p3-shim)_ remove UUID from udp worker (#746) by @andreiltd in #746

- _(p3-shim)_ avoid side effects when loading filesystem API (#738) by @andreiltd in #738

### 🚜 Refactor

- _(p3-shim)_ break apart http tests by @vados-cosmonic in #1100

### ⚙️ Miscellaneous Tasks

- _(p3-shim)_ add CHANGELOG.md by @vados-cosmonic in #1553

- _(p3-shim)_ downgrade to 0.0.1 before first release by @vados-cosmonic in #1551

- _(p3-shim)_ update git cliff config by @vados-cosmonic

- _(p3-shim)_ oxfmt by @vados-cosmonic

- _(p3-shim)_ swap eslint for oxlint by @vados-cosmonic

- _(p3-shim)_ update package.json by @vados-cosmonic in #1108

- _(p3-shim)_ require vite ^7.1.5 by @vados-cosmonic in #1097

- _(p3-shim)_ eslint fix by @vados-cosmonic in #993

- _(p3-shim)_ update preview2-shim to v0.17.3 by @vados-cosmonic in #966

- _(p3-shim)_ add release automation, docs for p3-shim (#740) by @vados-cosmonic in #740

### 🔒️ Security

- _(p3-shim)_ move to pnpm by @vados-cosmonic
