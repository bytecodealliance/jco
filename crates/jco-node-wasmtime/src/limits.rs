//! What a guest, or the peers of its sockets, can make the host hold or do.
//!
//! Every interface bounds what it keeps on a guest's behalf. The bounds are the embedder's to
//! set: [`Limits`] holds them all, with the defaults this crate has always applied, and
//! [`JcoNode::with_limits`](crate::JcoNode::with_limits) gives every instance its own.
//!
//! The fields are plain numbers, grouped by interface. Sizes are in bytes and durations in
//! milliseconds (their names end in `_ms`); everything else is a count. A limit is named
//! `group.field` (`http.max_body_size`), which is what [`Limits::set`] takes and what
//! `jco-node-run --limit http.max_body_size=1048576` spells.
//!
//! Any value is taken. Zero means what it says where it can (no open files, no workers); a
//! queue is at least one long, and a count past what a semaphore holds is that many.
//!
//! Not here, because they are not the host's to choose: the bounds a protocol or Node itself
//! defines (a DNS name's 255 bytes, Node's 2 GiB - 1 read, the 40 links Linux follows in one
//! path, HTTP/2's largest window), Node's own default timeouts, which a guest may change, and
//! the workload's connection quota, which is wash-runtime's. One bound is the whole process's
//! and so not an instance's either: key derivations running at once, one per core.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Declare one group of limits: a struct of numbers, each with its default.
macro_rules! limits {
    ($(#[$group_doc:meta])* $group:ident { $($(#[$doc:meta])* $field:ident: $kind:ty = $default:expr,)* }) => {
        $(#[$group_doc])*
        #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(default, deny_unknown_fields)]
        #[non_exhaustive]
        pub struct $group {
            $($(#[$doc])* pub $field: $kind,)*
        }

        impl Default for $group {
            fn default() -> Self {
                Self { $($field: $default,)* }
            }
        }
    };
}

limits! {
    /// The queue of events waiting for the guest's callback exports.
    CallbackLimits {
        /// Events caused by the network or by timers that may wait undelivered on one instance.
        /// Past it, whatever produces them (a socket, a timer) waits. A datagram is the largest
        /// such event, at up to 64 KiB.
        backlog: usize = 256,
    }
}

limits! {
    /// `jco:node/http`.
    HttpLimits {
        /// A request or response body, which is buffered whole: Node streams and so sets no
        /// such limit, but here a body is host memory the guest is not charged for. Also the
        /// most a server's `maxHeaderSize` can raise
        /// [`max_header_size`](Self::max_header_size) to.
        max_body_size: usize = 64 << 20,
        /// A message head, unless a server's `maxHeaderSize` says otherwise; also a line of
        /// chunked framing, and a message's trailers together. The default is Node's.
        max_header_size: usize = 16 << 10,
        /// Headers in one message head. The default is Node's `maxHeadersCount`.
        max_headers: usize = 2000,
        /// Connections one server holds open; more wait in the listen backlog. Node has no
        /// such limit, but each costs the host a socket and up to a buffered request.
        max_connections: usize = 512,
        /// Chunks of a streamed response waiting for the socket. The guest is not asked for
        /// the next while this many are unwritten, so a slow client slows its own response.
        stream_backlog: usize = 16,
        /// Bytes the guest wrote to a request's socket or an upgraded connection that the
        /// socket has not taken. Jco's guest does not wait for `drain`, so past this its
        /// writes fail.
        max_queued_writes: usize = 1 << 20,
        /// Queued bytes past which an upgraded connection's `write` returns `false`. The
        /// default is Node's `writableHighWaterMark`.
        high_water_mark: usize = 64 << 10,
        /// What one `data` event of an upgraded connection carries.
        upgrade_read_size: usize = 64 << 10,
    }
}

limits! {
    /// `jco:node/http2`.
    Http2Limits {
        /// A request or response body, which is buffered whole, as `http`'s is.
        max_body_size: usize = 64 << 20,
        /// Request bodies one server holds for its guest, across its sessions, between reading
        /// them and the guest having handled them; past it streams wait.
        max_buffered_bytes: usize = 256 << 20,
        /// Sessions one server keeps open; more wait in the listen backlog.
        max_sessions: usize = 256,
        /// The most a guest's settings may allow a peer: concurrent streams, each a task and a
        /// buffered body,
        max_concurrent_streams: u32 = 128,
        /// the size of a header list,
        max_header_list_size: u32 = 1 << 20,
        /// the size of a frame, which h2 buffers whole before any of it counts against a body,
        max_frame_size: u32 = 1 << 20,
        /// and the size of the HPACK table.
        max_header_table_size: u32 = 64 << 10,
    }
}

limits! {
    /// `jco:node/tls`, and the TLS that `http` and `http2` do themselves.
    TlsLimits {
        /// A TLS handshake when the guest names no `handshakeTimeout`; for `http2` also the
        /// connect and the preface. The default is Node's.
        handshake_timeout_ms: u64 = 120_000,
        /// Connections one server holds open, whatever its `maxConnections`. Node has no such
        /// limit, but each costs the host a socket, a task and its buffers.
        max_connections: usize = 512,
        /// Secure contexts per instance; each keeps its key material on the host.
        max_contexts: usize = 4096,
        /// `addContext` names per server.
        max_named_contexts: usize = 1024,
        /// Bytes of writes one socket has waiting before the next is refused. Node's streams
        /// write a chunk at a time, so only a guest ignoring them parks more behind a slow peer.
        write_backlog: usize = 16 << 20,
        /// The longest `exportKeyingMaterial` output.
        max_export: usize = 64 << 10,
    }
}

limits! {
    /// `jco:node/dns`.
    DnsLimits {
        /// The longest a resolver's `timeout` may be,
        max_timeout_ms: u64 = 30_000,
        /// the most `tries` (never fewer than one),
        max_tries: u32 = 16,
        /// and the most servers.
        max_servers: usize = 32,
        /// One `resolve*` query, all rounds together, whatever the resolver's options say: a
        /// host call holds its instance until it returns.
        query_deadline_ms: u64 = 60_000,
    }
}

limits! {
    /// `jco:node/dgram`.
    DgramLimits {
        /// Bytes of datagrams one socket has queued to send, each counted with some overhead so
        /// that empty ones are bounded too. Past it `send` fails with `ENOBUFS`, as the kernel
        /// fails a send it has no room for.
        send_queue_bytes: usize = 1 << 20,
        /// Peers a confined socket remembers having addressed, to accept their replies; the
        /// oldest is forgotten first.
        max_peers: usize = 1024,
    }
}

limits! {
    /// `jco:node/fs`.
    FsLimits {
        /// Open files per instance. The host's own limit is shared by every workload on it;
        /// this keeps one guest from using it up.
        max_open_files: usize = 512,
        /// Entries of one recursive `readdir`: a whole tree in one list has to end somewhere
        /// short of the host's memory.
        max_readdir_entries: usize = 1 << 20,
        /// A glob pattern's length (no path one could match is longer than `PATH_MAX`),
        glob_max_pattern_bytes: usize = 4096,
        /// the patterns one call comes to once its braces are expanded, intermediate steps of
        /// the expansion included,
        glob_max_patterns: usize = 256,
        /// and the directory entries and walk states one call looks at.
        glob_max_steps: usize = 1 << 20,
    }
}

limits! {
    /// `jco:node/zlib`.
    ZlibLimits {
        /// What one call returns, whatever `maxOutputLength` says: a few kilobytes of input
        /// can expand without end, and all of it is held before the guest sees any.
        max_output: usize = 512 << 20,
        /// Streams an instance holds open. Each owns its library's state (a window, hash
        /// tables, a chunk) until the guest closes it.
        max_engines: usize = 1024,
        /// A stream's window, as the logarithm of its size. The default is zstd's own for
        /// decoding; beyond it one stream's tables run to gigabytes.
        max_window_log: u32 = 27,
        /// The buffer a stream is worked through, whatever `chunkSize` says: the guest sees
        /// the chunks joined, so a bigger one is honoured without being allocated.
        max_chunk: usize = 1 << 20,
    }
}

limits! {
    /// `jco:node/crypto-kdf`.
    KdfLimits {
        /// A derived key. Node's own limit is 2^31 - 1 bytes, which no guest can use.
        max_key_length: u32 = 64 << 20,
        /// PBKDF2 iterations times output blocks. The default is some tens of seconds of one
        /// core, two orders of magnitude past what password hashing is advised to use.
        max_pbkdf2_work: u64 = 1 << 26,
        /// scrypt's memory, whatever `maxmem` says (Node's default for that is 32 MiB),
        max_scrypt_memory: u64 = 256 << 20,
        /// and its `N * r * p`: by default a few seconds of one core.
        max_scrypt_work: u64 = 1 << 24,
    }
}

limits! {
    /// `jco:node/v8`.
    V8Limits {
        /// Nesting of a serialized value. The walks recurse on the guest call's own stack, at
        /// under 800 bytes a level unoptimized: raise it only with a stack to match. Node gives
        /// up between two and three thousand levels.
        max_depth: usize = 1000,
        /// A serialized buffer, written or read.
        max_serialized_len: usize = 256 << 20,
        /// Nodes and references one session holds, counting the entries that link them: each
        /// costs the host tens of bytes however little of the guest's input it took.
        max_nodes: usize = 1 << 22,
        /// A BigInt, in 64-bit words. Converting one is quadratic in its length; the default is
        /// 2^18 bits, about 79 000 decimal digits.
        max_bigint_words: usize = 4096,
    }
}

limits! {
    /// `jco:node/sqlite`.
    SqliteLimits {
        /// The longest busy `timeout`: a connection sleeps on another's lock in host code,
        /// where nothing can interrupt it.
        max_busy_timeout_ms: u64 = 600_000,
        /// A backup's wait on a locked database, for the same reason; Node retries for as long
        /// as it takes.
        backup_patience_ms: u64 = 30_000,
    }
}

limits! {
    /// `jco:node/child-process`.
    ChildProcessLimits {
        /// Output kept for one stream of one child, whatever `maxBuffer` says: it is held in
        /// host memory until the call returns.
        max_output: u64 = 64 << 20,
    }
}

limits! {
    /// `jco:node/cluster`.
    ClusterLimits {
        /// Workers one instance has running: each is a host process.
        max_workers: usize = 64,
        /// One IPC message, as a line of JSON. A peer that sends more without a newline is
        /// disconnected.
        max_message_size: usize = 16 << 20,
        /// Messages queued for a worker that is not reading,
        outbox: usize = 64,
        /// and how long `send` waits for room among them.
        send_timeout_ms: u64 = 30_000,
        /// Events waiting for the guest to drain; past it the workers' channels are not read,
        /// so a guest that does not drain makes its workers wait.
        max_events: usize = 1024,
    }
}

limits! {
    /// `jco:node/trace-events`.
    TraceEventsLimits {
        /// Events in an instance's log; past it later events are not recorded.
        max_events: usize = 10_000,
        /// Sessions running at once, each holding a list of the guest's choosing.
        max_sessions: usize = 256,
        /// One session's category names, together.
        max_categories: usize = 64 << 10,
    }
}

limits! {
    /// `jco:node/process`.
    ProcessLimits {
        /// The environment, names and values and some overhead a variable, and the file
        /// `loadEnvFile` reads. The default is far above what any `execve` accepts.
        max_environment: usize = 32 << 20,
    }
}

limits! {
    /// `jco:node/tty`.
    TtyLimits {
        /// One read, whatever the guest asks for: its buffer is allocated up front.
        max_read: u32 = 64 << 10,
    }
}

/// Every host-side limit of an instance. The default is what this crate has always applied.
///
/// ```
/// use jco_node_wasmtime::limits::Limits;
///
/// let mut limits = Limits::default();
/// limits.http.max_body_size = 1 << 20;
/// limits.set("tls.handshake_timeout_ms", 10_000).unwrap();
/// assert_eq!(limits.tls.handshake_timeout().as_secs(), 10);
/// ```
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
#[non_exhaustive]
pub struct Limits {
    pub callbacks: CallbackLimits,
    pub http: HttpLimits,
    pub http2: Http2Limits,
    pub tls: TlsLimits,
    pub dns: DnsLimits,
    pub dgram: DgramLimits,
    pub fs: FsLimits,
    pub zlib: ZlibLimits,
    pub kdf: KdfLimits,
    pub v8: V8Limits,
    pub sqlite: SqliteLimits,
    pub child_process: ChildProcessLimits,
    pub cluster: ClusterLimits,
    pub trace_events: TraceEventsLimits,
    pub process: ProcessLimits,
    pub tty: TtyLimits,
}

impl Limits {
    /// The name of every limit, as [`set`](Self::set) takes it: `group.field`.
    pub fn names() -> Vec<String> {
        let Ok(Value::Object(groups)) = serde_json::to_value(Self::default()) else { return Vec::new() };
        let fields = |(group, fields): (&String, &Value)| {
            let names: Vec<String> = fields.as_object()?.keys().map(|field| format!("{group}.{field}")).collect();
            Some(names)
        };
        groups.iter().filter_map(fields).flatten().collect()
    }

    /// Set the limit called `name` (`group.field`) to `value`: bytes for a size, milliseconds
    /// for a duration, a count otherwise. Fails for a name that is no limit, listing those
    /// that are, and for a value its limit cannot hold.
    pub fn set(&mut self, name: &str, value: u64) -> Result<(), String> {
        let unknown = || format!("{name} is not a limit; the limits are: {}", Self::names().join(", "));
        let (group, field) = name.split_once('.').ok_or_else(unknown)?;
        let mut all = serde_json::to_value(&*self).map_err(|error| error.to_string())?;
        let slot = all.get_mut(group).and_then(|group| group.get_mut(field)).ok_or_else(unknown)?;
        *slot = Value::from(value);
        *self = serde_json::from_value(all).map_err(|_| format!("{value} is too large for {name}"))?;
        Ok(())
    }
}

// Durations are kept as the milliseconds they are configured in; these read them back.

impl TlsLimits {
    pub fn handshake_timeout(&self) -> Duration {
        Duration::from_millis(self.handshake_timeout_ms)
    }
}

impl DnsLimits {
    pub fn max_timeout(&self) -> Duration {
        Duration::from_millis(self.max_timeout_ms)
    }

    pub fn query_deadline(&self) -> Duration {
        Duration::from_millis(self.query_deadline_ms)
    }
}

impl SqliteLimits {
    pub fn backup_patience(&self) -> Duration {
        Duration::from_millis(self.backup_patience_ms)
    }
}

impl ClusterLimits {
    pub fn send_timeout(&self) -> Duration {
        Duration::from_millis(self.send_timeout_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_are_set_by_name() {
        let mut limits = Limits::default();
        limits.set("http.max_body_size", 1024).unwrap();
        limits.set("cluster.send_timeout_ms", 250).unwrap();
        assert_eq!(limits.http.max_body_size, 1024);
        assert_eq!(limits.cluster.send_timeout(), Duration::from_millis(250));
        // Nothing else moved.
        limits.http.max_body_size = HttpLimits::default().max_body_size;
        limits.cluster.send_timeout_ms = ClusterLimits::default().send_timeout_ms;
        assert_eq!(limits, Limits::default());
    }

    #[test]
    fn a_name_that_is_no_limit_lists_those_that_are() {
        let mut limits = Limits::default();
        for unknown in ["http.nope", "nope.max_body_size", "http", "http.max_body_size.more", ""] {
            let error = limits.set(unknown, 1).unwrap_err();
            assert!(error.starts_with(&format!("{unknown} is not a limit")), "{error}");
            assert!(error.contains("http.max_body_size") && error.contains("tty.max_read"), "{error}");
        }
        assert_eq!(
            limits.set("tty.max_read", u64::MAX).unwrap_err(),
            format!("{} is too large for tty.max_read", u64::MAX)
        );
        assert_eq!(limits, Limits::default());
    }

    #[test]
    fn every_limit_has_a_name() {
        let names = Limits::names();
        assert!(names.len() >= 50, "{names:?}");
        assert!(names.iter().all(|name| name.split('.').count() == 2));
    }
}
