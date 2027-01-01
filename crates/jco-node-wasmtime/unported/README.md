# Unported interfaces

Documentation for the `jco:node@0.1.0` interfaces in this directory, as written before the crate became a plain Wasmtime library.
Each section moves to the crate README with its interface.

## What a workload can reach

A grant says which `node:` modules work.
What they can touch is the workload's own sandbox, the one its WASI imports have:

- **Files.**
  Every path a guest passes (to `fs`, `sqlite`, `process.chdir`, `process.loadEnvFile`, reports, `wasi` preopens,
  trace logs, a child's or a cluster worker's `cwd`, a library `ffi` loads by path)
  resolves inside the workload's volume mounts, at their mount paths.
  A workload with no volumes can reach no file.
  A path outside the mounts fails with `EACCES`, whether it gets there by `..` or through a symbolic link,
  and a write below a read-only mount fails with `EROFS`.
  A symbolic link's target is read as a guest path:
  an absolute target names a path under the mounts (and may lead from one mount into another), never a host path.
  The check holds against another process writing to the same mount:
  each of those calls acts through a directory or file opened below the mount without following a link
  (`openat2` with `RESOLVE_BENEATH`, or a link-refusing walk on kernels before 5.6),
  so a directory swapped for a link after the check makes the call fail with `EACCES` rather than land outside.
  This needs `/proc` mounted on the host (the held directory is named as `/proc/self/fd/N`);
  without it every confined call that takes a path fails.
  The guest starts in `/` unless `JcoNode::with_identity` says otherwise.
- **Network.**
  Every connect, bind, datagram and name lookup made through `http`, `http2`, `tls`, `dgram` and `dns`
  is checked against the workload's `allowedHosts`, `allowedIpNameLookups` and `allowedHostLoopbackPorts`,
  under the host's socket policy, exactly as its `wasi:sockets` calls are.
  A refused address fails with `EACCES`; a refused name with `EACCES` from `getaddrinfo` (`EREFUSED` from `dns.resolve*`).
  Every socket made (a connection, a UDP socket, a resolver's query) also holds a place in the workload's connection quota until it closes,
  the same quota its `wasi:sockets` draw on; with no place left the socket fails with `ENOBUFS`.
  `dns.resolve*` asks the system's resolvers on the workload's behalf;
  servers the guest sets itself are destinations it must be allowed to reach.
  A component can't listen (a wasmCloud component never can; ingress is the host's),
  and `127.0.0.1` is refused with `ECONNREFUSED`:
  under wash-runtime that address is the workload's virtual network, which only `wasi:sockets` can reach.
- **TLS.**
  `wasi:tls` needs the `tls` grant.
  Without it `wasi:tls/types.is-available` answers false and every other call there traps.
  A connection that names no CA trusts Mozilla's roots (the `webpki-root-certs` crate) or what `tls.setDefaultCACertificates` set;
  a `ca` that cannot be read is an error, never a fallback to those.
- **Standard streams and terminals.**
  The host's descriptors 0 to 2 are not a workload's.
  `node:tty` finds no terminal (`isatty` is `false`, and a handle cannot be opened),
  and a child spawned with `stdio: 'inherit'` gets an empty stdin
  and has its output passed on to the component's WASI stdout and stderr.
  An embedder that runs one guest as its own program sets `ProcessIdentity::host_stdio` (`jco-node-run` does):
  then `node:tty` sees the host's terminals and such a child inherits the host's real descriptors.
- **The host process.**
  `process.kill` reaches the guest itself and the cluster workers it forked, nothing else.
  `os.setPriority`, `process.umask`, `process.chdir` and `process.env` change the instance's own state, not the host's.

## Native code

`child-process` and `ffi` run native code as the host's user, and this host cannot sandbox native code:
what a spawned program or a loaded library does is not confined to the mounts, the network policy or anything else here.
So both are disabled unless the embedder enables them, each by itself, in one of two ways:

```rust
// Only these programs and libraries (absolute host paths).
let plugin = JcoNode::new()
    .with_allowed_executables(["/usr/bin/git".into()])
    .with_allowed_libraries(["/usr/lib/x86_64-linux-gnu/libm.so.6".into()]);

// Or anything the host's user may run or load: this grants the host.
let plugin = JcoNode::new().with_any_executable().with_any_library();
```

| `JcoNode` | `child-process` / `ffi` for a workload that lists it |
| --- | --- |
| neither call (the default) | refused, as if it were not granted |
| `with_allowed_executables(list)` / `with_allowed_libraries(list)` | only the listed files |
| `with_any_executable()` / `with_any_library()` | anything: **this is granting the host** |

Enabling grants nothing by itself: a workload still has to list the interface.
With anything allowed, `child-process` starts any program the host's user may run (found through the guest's own `PATH`),
and `ffi` loads any library on the loader's search path by bare name (`libc.so.6`) and the host process's own image.

With a list set, only its entries (absolute host paths) are started or loaded.
A guest names one by that path or by its file name (`git`); no `PATH` and no loader search path is consulted,
anything else fails (`EACCES` from `spawnSync`, a failed `dlopen`), and `ffi` no longer opens the process image.
Paths are compared as spelled, without following links, so a link's target or a multi-call binary is allowed only under the names listed.
The list covers SQLite's `loadExtension` as well.
It does not make the listed code safe: a shell or an interpreter on the list runs anything,
and a library is called with whatever signatures and pointers the guest declares.
An empty list allows nothing.
With any library allowed, `ffi` still loads a library named with a directory only from inside the mounts.
A library found inside the mounts is loaded as the file the path led to, held open from the check to the load,
so the loader knows it by a descriptor rather than by its directory:
one that finds its own dependencies through `$ORIGIN` does not find them.

`sqlite` is confined to the same mounts as `fs`:
database files, `file:` URIs, `backup` destinations and extension paths resolve inside them,
and a database below a read-only mount opens read-only.
Each instance's connections open their files through a SQLite VFS of the instance's own,
so the names SQL uses (`ATTACH`, `VACUUM INTO`) are guest paths like any other:
absolute or relative to the guest's working directory, inside the mounts wherever those are mounted,
read-only below a read-only mount, and `SQLITE_CANTOPEN` outside.
The journal and write-ahead log are held to the same rule, as is any path a journal file names.
SQLite is never handed the path that was checked: each file is opened, deleted or looked for
through its directory, held open as for `fs`, and an open database keeps its directory held until it closes.
That covers a WAL database's `-shm` index too, which SQLite opens by itself beside the database.
Two things remain outside the mounts.
SQLite's temporary files (statement journals, transient indexes, `temp` tables that outgrow memory)
go to the host's temporary directory, unnamed, unlinked as they are created and limited only by its free space.
And each open database, journal and log costs the host one descriptor more than the file itself.
In SQL, a database name must be a literal (`ATTACH ?` is refused with `SQLITE_AUTH`).
A `file:` URI may carry `mode`, `cache`, `immutable`, `nolock`, `psow` and `readonly_shm`.
Any other parameter is refused: `vfs` would open the file past the instance's VFS
(and `vfs=memdb` databases are shared by the whole process), and `modeof` has SQLite `stat` a host path.
In-memory databases are private to the instance:
`file::memory:?cache=shared` and `file:name?mode=memory&cache=shared` are shared between one instance's connections,
as in Node, and never with another instance in the same host.
Loading a SQLite extension is loading native code, so it needs the `ffi` grant as well as `allowExtension`.

An embedder that runs only its own code can widen the file and network sandboxes,
and should pass the socket policy its engine was built with:

```rust
let plugin = JcoNode::new()
    .with_fs_roots(FsRoots::Confined(vec![Root::new("/data", "/srv/app-data", false)?]))
    .with_network(NetworkPolicy::Unrestricted)   // also lets guests listen
    .with_socket_policy(engine_socket_policy)    // otherwise wash-runtime's default
    .with_identity(ProcessIdentity { host_stdio: true, ..ProcessIdentity::default() });
```

## Host-side limits

What a guest or its peers make the host hold or do is bounded, whatever the guest's options ask for.
The bounds are the embedder's to set: `Limits` (`src/limits.rs`) holds them as plain numbers grouped by interface,
its default is the table below, and `JcoNode::with_limits` gives them to every instance.
Sizes are in bytes and durations in milliseconds (those fields end in `_ms`); the rest are counts.

```rust
let mut limits = Limits::default();
limits.http.max_body_size = 1 << 20;
limits.tls.handshake_timeout_ms = 10_000;
limits.set("fs.max_open_files", 64)?;          // or by name, as the command line does
let plugin = JcoNode::new().with_limits(limits);
```

`jco-node-run` takes the same names: `--limit http.max_body_size=1048576`, repeatable.
A name that is no limit is an error that lists the names there are (`Limits::names()`).

The last column names each limit's field. A row without one is not this plugin's choice:
a protocol's or Node's own bound, a Node default the guest may change, or the whole host's.

| Interface | What is limited | Default | Past it | `Limits` field |
| --- | --- | --- | --- | --- |
| callbacks | undelivered events from the network and timers, per instance | 256 | the socket or timer producing them waits | `callbacks.backlog` |
| paths | symbolic links one path passes through | 40 | `ELOOP` | fixed: what Linux follows |
| `http` | a request or response body, buffered whole | 64 MiB | `413` to a client; `ERR_BUFFER_TOO_LARGE` for a response | `http.max_body_size` |
| `http` | a message head (`maxHeaderSize` can raise a server's, to 64 MiB) and its header count | 16 KiB, 2000 | `431`; `HPE_HEADER_OVERFLOW` for a response | `http.max_header_size`, `http.max_headers` (and `http.max_body_size`) |
| `http`, `http2`, `tls`, `dgram`, `dns` | sockets a workload holds open, with its `wasi:sockets` (the host's connection quota) | 256 by default | `ENOBUFS` | wash-runtime's, not this plugin's |
| `http` | connections one server holds open | 512 | more wait in the listen backlog | `http.max_connections` |
| `http` | a head, a whole request, an idle kept-alive connection (Node's defaults; the guest can change them) | 60 s, 300 s, 5 s + 1 s | `408`, or the connection is closed | Node's defaults, the guest's to change |
| `http` | chunks of a streamed response waiting for the socket | 16 | the guest is not asked for more | `http.stream_backlog` |
| `http` | bytes the guest wrote to a request's socket or an upgraded connection that the socket has not taken | 1 MiB | `ENOBUFS` (past 64 KiB an upgraded connection's `write` returns `false`, and `drain` follows) | `http.max_queued_writes`, `http.high_water_mark` |
| `http` | what one `data` event of an upgraded connection carries | 64 KiB | the rest follows; a paused socket, or a full callback queue, is not read from | `http.upgrade_read_size` |
| `http2` | a request or response body, buffered whole | 64 MiB | the stream is reset or fails | `http2.max_body_size` |
| `http2` | request bodies one server holds for its guest | 256 MiB | streams wait | `http2.max_buffered_bytes` |
| `http2` | sessions one server keeps open | 256 | more wait in the listen backlog | `http2.max_sessions` |
| `http2` | a peer's concurrent streams, header list, frame and HPACK table, over the guest's settings | 128, 1 MiB, 1 MiB, 64 KiB | the settings are lowered | `http2.max_concurrent_streams`, `http2.max_header_list_size`, `http2.max_frame_size`, `http2.max_header_table_size` |
| `http`, `http2`, `tls` | a TLS handshake (`tls` takes `handshakeTimeout`); for `http2` also the connect and the preface | 120 s | `ERR_TLS_HANDSHAKE_TIMEOUT`, or the connection is dropped | `tls.handshake_timeout_ms` |
| `tls` | connections one server holds open, whatever its `maxConnections` | 512 | more wait in the listen backlog | `tls.max_connections` |
| `tls` | secure contexts per instance | 4096 | `ERR_OUT_OF_RANGE` | `tls.max_contexts` |
| `tls` | `addContext` names per server, and a name's length | 1024, 255 bytes | `ERR_OUT_OF_RANGE` | `tls.max_named_contexts`; the length is a DNS name's, fixed |
| `tls` | bytes of writes one socket has waiting | 16 MiB | `ENOBUFS` | `tls.write_backlog` |
| `tls` | `exportKeyingMaterial` length | 64 KiB | `ERR_OUT_OF_RANGE` | `tls.max_export` |
| `dns` | a resolver's `timeout`, `tries` and servers | 30 s, 16, 32 | clamped; `ERR_OUT_OF_RANGE` for the servers | `dns.max_timeout_ms`, `dns.max_tries`, `dns.max_servers` |
| `dns` | one `resolve*` query, all rounds together | 60 s | `ETIMEOUT` | `dns.query_deadline_ms` |
| `dgram` | datagrams one socket has queued to send | 1 MiB | `ENOBUFS` | `dgram.send_queue_bytes` |
| `dgram` | peers a confined socket remembers having addressed, to accept their replies | 1024 | the oldest is forgotten | `dgram.max_peers` |
| `fs` | open files per instance | 512 | `EMFILE` | `fs.max_open_files` |
| `fs` | entries of one recursive `readdir` | 2^20 | `ENOMEM` | `fs.max_readdir_entries` |
| `fs` | a glob's pattern length, patterns after brace expansion, and entries walked | 4096 bytes, 256, 2^20 | `ERR_OUT_OF_RANGE` | `fs.glob_max_pattern_bytes`, `fs.glob_max_patterns`, `fs.glob_max_steps` |
| `fs` | one read into memory | 2 GiB - 1 | as Node (`ERR_FS_FILE_TOO_LARGE`) | fixed: Node's own limit |
| `zlib` | what one call returns, whatever `maxOutputLength` says | 512 MiB | `ERR_BUFFER_TOO_LARGE` | `zlib.max_output` |
| `zlib` | streams an instance holds open | 1024 | `ERR_ZLIB_INITIALIZATION_FAILED` | `zlib.max_engines` |
| `zlib` | a stream's window, and the buffer it is worked through | 2^27 bytes, 1 MiB | refused; a larger `chunkSize` is honoured in effect | `zlib.max_window_log`, `zlib.max_chunk` |
| `crypto-kdf` | a derived key | 64 MiB | `ERR_OUT_OF_RANGE` | `kdf.max_key_length` |
| `crypto-kdf` | PBKDF2 iterations times output blocks | 2^26 | `ERR_OUT_OF_RANGE` | `kdf.max_pbkdf2_work` |
| `crypto-kdf` | scrypt memory, whatever `maxmem` says, and `N * r * p` | 256 MiB, 2^24 | invalid scrypt parameters | `kdf.max_scrypt_memory`, `kdf.max_scrypt_work` |
| `crypto-kdf` | derivations running at once, on the whole host | one per core | the next waits | fixed: the host's cores, not an instance's to set |
| `v8` | nesting of a serialized value | 1000 | `RangeError: Maximum call stack size exceeded` | `v8.max_depth` |
| `v8` | a serialized buffer, written or read | 256 MiB | `ERR_BUFFER_TOO_LARGE` | `v8.max_serialized_len` |
| `v8` | nodes and references one session holds | 2^22 | `ERR_MEMORY_ALLOCATION_FAILED` | `v8.max_nodes` |
| `v8` | a BigInt | 2^18 bits | `RangeError: Maximum BigInt size exceeded` | `v8.max_bigint_words` (64-bit words) |
| `sqlite` | the busy `timeout` | 10 min | clamped | `sqlite.max_busy_timeout_ms` |
| `sqlite` | a backup's wait on a locked database | 30 s | the backup fails as busy | `sqlite.backup_patience_ms` |
| `child-process` | output kept for one stream of one child, whatever `maxBuffer` says | 64 MiB | `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` | `child_process.max_output` |
| `cluster` | workers one instance has running | 64 | `fork` fails | `cluster.max_workers` |
| `cluster` | one IPC message | 16 MiB | the peer is disconnected | `cluster.max_message_size` |
| `cluster` | messages queued for a worker that is not reading | 64, for 30 s | `send` fails | `cluster.outbox`, `cluster.send_timeout_ms` |
| `cluster` | events waiting for the guest to drain | 1024 | the workers' channels are not read | `cluster.max_events` |
| `trace-events` | events in the log, sessions, and one session's category names | 10 000, 256, 64 KiB | not recorded; the session is not started | `trace_events.max_events`, `trace_events.max_sessions`, `trace_events.max_categories` |
| `process` | the environment, and the file `loadEnvFile` reads | 32 MiB | `E2BIG` | `process.max_environment` |
| `tty` | one read | 64 KiB | a short read | `tty.max_read` |

## Callbacks need an embedder

Callbacks (timer fires, incoming HTTP requests, datagrams, TLS socket events, cluster events) are queued by the host
and must be delivered between guest calls with `callbacks::Pump`, by whoever owns the instance's store:

```rust
use jco_node_wasmtime::callbacks::Pump;

// `store` and `instance` come from a workload resolved with the plugin.
let mut pump = Pump::attach(&mut store, &instance)?;   // one per instance: it takes the job queue

// The guest's own call first: it sets timers and starts servers. What they report is queued.
let run = instance.get_typed_func::<(), ()>(&mut store, "run")?;
run.call_async(&mut store, ()).await?;

// Then the queue, one job at a time, on the same store, for as long as the instance is wanted.
tokio::pin!(shutdown);
loop {
    tokio::select! {
        () = &mut shutdown => break,
        job = pump.next() => {
            let Some(job) = job else { break };
            // An error is a trap or the guest's process.exit (an I32Exit): do not enter it again.
            pump.deliver(&mut store, job).await?;
        }
    }
}
```

`pump.next()` waits while nothing is queued, so an idle instance costs nothing;
only the embedder knows when it is no longer wanted (`shutdown` above).
Before another call of its own, an embedder delivers what is already due (`pump.try_next()`), so the call sees its effects.
The same code is the example in the `callbacks` module's documentation, where it is compiled,
and `src/bin/jco-node-run/session.rs` is the full version.
The queue holds 256 undelivered events; past that, whatever produces them (a socket, a timer) waits.

The plugin can't drive the pump itself, so
under a stock `wash-runtime` host an instance's queued callbacks are never delivered,
and timers, servers and sockets with listeners only work under an embedder that owns the store.
`wash-runtime` does let a plugin start a guest call:
`ResolvedWorkload::dispatch_target`, resolved in `on_workload_resolved`.
It cannot be used for callbacks, for two reasons:

- For a component, the host picks the instance a dispatched call runs in: a fresh one for the call, or one from a warm pool.
  A callback has to reach the one instance that set the timer or registered the listener,
  whose store also has to stay alive while work is pending for it.
- The case with one long-lived instance, a service, refuses dispatch into p2 services
  ("a p2 service has no concurrent driver" to run a call alongside its `cli/run`),
  and Jco emits p2 components.

`wasi:tls`, and `jco:node/tls`'s `start-tls` that `node:https` over `wasi:sockets` uses,
run on the engine's `wasi:tls` provider.
To have them behave as under Jco's Node provider
(ALPN `http/1.1`, chosen CAs, a handshake timeout, Node's error messages),
install `wasi_tls::NodeTlsProvider`:

```rust
// PEM or DER certificates to trust; none trusts the public web roots. Then the handshake timeout (Jco's is ten seconds).
let ca: Vec<Vec<u8>> = vec![std::fs::read("ca.pem")?];
let provider = NodeTlsProvider::new(&ca, Duration::from_secs(10))?;
let engine = Engine::builder().with_tls_provider(SharedTlsProvider::new(provider));
```

`NodeTlsProvider::new` fails when a certificate in `ca` cannot be read, rather than trusting the web roots instead.


## Status

Every `jco:node@0.1.0` interface is implemented.
Where the host can't match Node, it says so in the same terms Jco's providers use:

- `http`: a server's `upgrade` event hands the guest the connection, as in Node
  (a request with `Connection: upgrade` and an `Upgrade` header; a WebSocket server is the usual listener):
  the socket's `data`, `end`, `timeout`, `drain`, `error` and `close` reach the guest, it can be paused and resumed, and what the guest writes goes out as it is.
  With no `upgrade` listener such a request is served like any other.
  The contract has no callback for `CONNECT` (Node's `connect` event) or for a client request's `upgrade`,
  so a `CONNECT` request reaches the `request` listener and a `101` answer is returned to the client as its response.
  `listen`'s `reusePort` sets `SO_REUSEPORT` (for `http2` servers too);
  `exclusive` is always so, because cluster workers are separate processes that share no handles.
- `inspector`: no inspector protocol backend.
  `open` and `session.connect` are refused as unavailable.
- `worker-threads`: a worker's body is JavaScript, and this host has no engine outside the component,
  so `new Worker()` fails with `ERR_JCO_UNSUPPORTED_NODE_API`.
- `tls`: TLS sockets and servers run on rustls.
  This covers client certificates, ALPN, SNI contexts, `checkServerIdentity`,
  peer certificates (with the self-signed `issuerCertificate` cycle) and keying-material export.
  So do secure contexts and `startTLS` upgrades over `wasi:tls`.
  Unsupported, as rustls has no equivalent:
  - session export and resumption (`getSession` and `getTLSTicket` return `undefined`, and `setSession` is refused)
  - renegotiation (it fails)
  - `enableTrace`, and `setKeyCert` on a live socket
  - `getFinished` and `getPeerFinished` (they return `undefined`)

  `getCACertificates("bundled")` lists Mozilla's roots and `getCACertificates("system")` the operating system's store.
  `https` and `http2` serve and connect over TLS themselves, with the same setups, client-certificate checks and error codes.
- `cluster`: forking needs an embedder-supplied `WorkerLauncher`.
  `jco-node-run` re-runs itself on the same component, as Node re-runs its entry,
  and talks to the worker over a socket pair.
  Without a launcher, `fork` is unsupported.
  Of `setupPrimary`'s settings:
  - `args` and `cwd` reach the launcher (`WorkerLauncher::command_with`).
    `cwd` is a guest path, which must be a directory inside the forking instance's mounts or `fork` fails.
    `jco-node-run` gives a worker `args` as its `process.argv` after the first two entries, and `cwd` as its starting directory.
    A launcher that only implements `command` starts the worker's process in that directory and does not pass `args` on.
  - `silent` discards the worker's output, since the contract has no way to hand it to the primary.
  - `schedulingPolicy` is kept and read back, and schedules nothing: workers do not share a listening socket.
  - `exec`, `execArgv`, `stdio`, `uid`, `gid`, `inspectPort` and `serialization` never reach the host:
    Jco's guest refuses them, as the worker is the host running the same component.
- `ffi`: calls go through libffi, with any number of arguments of the declared types.
  Variadic functions can't be declared.
- Imports block, so a guest can't be a client of a server in its own instance.

## Known limitations

What a host should know before granting, each explained where it is linked:

- **Callbacks are not delivered under a stock wasmCloud host.**
  Timers, servers and sockets with listeners need an embedder that drives the pump
  ([Callbacks need an embedder](#callbacks-need-an-embedder)).
- **A workload cannot listen through `jco:node`.**
  Under the workload network policy every `listen` fails with `EACCES`; ingress is the host's.
  Only an embedder's `NetworkPolicy::Unrestricted` lets a guest listen
  ([What a workload can reach](#what-a-workload-can-reach)).
- **`child-process` and `ffi` are native execution**, off until the host operator enables them.
  An allowlist narrows which programs and libraries run; it does not sandbox what they do.
- **An `http2` server cannot ask for client certificates through Jco's guest.**
  The host verifies clients when a server's secure context carries `requestCert` and a `ca`,
  as it does for `https` and `tls`; Jco's `http2` module passes the context only `key` and `cert`,
  so mutual TLS over `http2` waits for the guest to send them.
- **`CONNECT` and a client's `101` have no callback** in the contract (see `http` above).
- **`sqlite` temporary files are the host's**, in its temporary directory and not in a mount,
  and every open database file holds one more descriptor than itself.
- **Confinement of paths needs `/proc`**, and fails closed without it.
  A library loaded from inside the mounts loses `$ORIGIN`.

## Coverage

Run here, all passing:
every `jco:node` interface's fixture granted and refused
(child-process, cluster, console, dgram, dns, ffi, fs, http, http2, https, inspector, os, process, sqlite,
tls, trace-events, tty, v8, wasi, worker-threads, zlib),
`node:https` over `wasi:sockets` with `wasi:tls` (https-wasi-tls),
Express, the VFS in direct and WASI modes,
the guest-side builtins (assert, buffer, errors, events, globals, module, path, querystring, readline,
repl, stream, string_decoder, url's cwd case, vm),
and the examples node-mcp-server, node-grpc-server, node-sveltekit-server and nodejs-platform
through their own e2e tests.

Marked todo, by design:
inspector `eval` (no protocol backend),
real worker threads (JavaScript bodies),
and http over `wasi:sockets` alone (see below).
https-wasi-tls's public-network case runs only with `JCO_NODE_PUBLIC_NETWORK=1`.
Its resource-counter assertions read internals of Jco's JS provider.
They're replaced by what they stand for, observed from outside:
the peer server's handshakes and connections, and the host exiting cleanly.
Under wash-runtime, a guest's `127.0.0.1` is its own virtual network,
so the guest reaches the test's servers as `host.wasmcloud.internal`
on ports granted with `jco-node-run --allow-host-loopback`.

Not ported:
url's comparison against native Node 24;
and fixtures Jco builds with bespoke bundling and no `jco:node` imports
(net, path-p3, perf-hooks, stream-classic, test, timers, util).

Jco's WASI WIT differs from upstream in two places the plugin papers over
for components that import `jco:node`:
`wasi:tls/types@0.2.0-draft` gains `is-available`,
and `wasi:sockets/network@0.2.10` gains `network.noop`.
A component that imports neither `jco:node` nor a plugin-bound interface
needs its host's WASI to provide them.
