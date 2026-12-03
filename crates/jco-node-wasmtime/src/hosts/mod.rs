//! One module per `jco:node` interface, plus what they share: the grant check ([`require!`]) and
//! the sockets and network policy under the network interfaces ([`net`]).

pub mod child_process;
pub mod cluster;
pub mod console;
pub mod crypto_kdf;
pub mod dgram;
pub mod dns;
pub mod ffi;
pub mod fs;
pub mod http;
pub mod http2;
pub mod inspector;
pub mod net;
pub mod os;
pub mod process;
pub mod sqlite;
pub mod timers;
pub mod tls;
pub(crate) mod tls_config;
pub mod trace_events;
pub mod tty;
pub mod v8;
pub mod wasi;
pub mod worker_threads;
pub mod zlib;

/// Refuse a host function's call unless `capability` was granted, with the error Jco's default
/// provider raises for that interface. For functions returning `wasmtime::Result<Result<_, E>>`
/// where `E: From<Denied>`; the body continues when the grant is there:
///
/// ```ignore
/// async fn hostname(&mut self) -> wasmtime::Result<Result<String, Error>> {
///     require!(self, Capability::Os);
///     ...
/// }
/// ```
///
/// A function with no error case traps instead: `self.node.require(Capability::Console)?`.
macro_rules! require {
    ($view:expr, $capability:expr) => {
        if let Err(denied) = $view.node.require($capability) {
            return Ok(Err(denied.into()));
        }
    };
}

pub(crate) use require;
