//! `jco:node/http`: HTTP/1.1 clients and servers on the host's sockets.
//!
//! Servers hand each request to the guest's `http-callbacks` listener through the instance's
//! job queue ([`crate::callbacks`]), never from inside a guest call. Request bodies and client
//! responses are buffered, as Jco's Node provider buffers them; server responses may stream.
//! What reaches the guest follows Node: raw header names and order, Node's error shapes, and the
//! headers a Node `ServerResponse` adds (`Date`, `Connection`, `Keep-Alive`, chunked framing).
//!
//! The protocol is spoken by hand on `httparse` rather than through `hyper`, because a guest's
//! `rawHeaders` are the header names exactly as they were sent, which `hyper` does not hand
//! out. What `hyper` would otherwise have brought is here instead: [`wire`] reads messages as
//! strictly as Node's parser does, [`encode`] refuses to write what Node refuses to write, and
//! [`serve`] holds every connection to the server's timeouts and to the host's
//! [`HttpLimits`](crate::limits::HttpLimits).
//!
//! - [`client`]: `http.request`, buffered and as a `client-request` resource.
//! - [`server`]: listening, accepting, and the life of a server's connections.
//! - [`serve`]: one server connection, request by request.
//! - [`response`]: a guest's response, framed and written.
//! - [`connection`]: the guest's handle on the socket under a request.
//! - [`upgrade`]: a connection the guest took over for another protocol.

mod client;
mod connection;
mod encode;
mod response;
mod serve;
mod server;
mod upgrade;
mod wire;

use std::sync::Arc;

use wash_runtime::wasmtime;

use crate::{
    bindings::jco::node::http::{Errno, Error, TlsOptions},
    errno::NodeError,
    hosts::tls::SecureContext,
    plugin::NodeView,
    state::Capability,
};

pub use client::ClientRequest;
pub use connection::HttpConnection;
pub(crate) use response::{OutgoingResponse, Reply};
pub use serve::IncomingRequest;
pub use server::HttpServer;
pub use upgrade::{IncomingUpgrade, SocketEvent};

type HttpResult<T> = wasmtime::Result<Result<T, Error>>;

crate::node_error_from!(Error { errno: Errno, syscall, hostname, address, port });

/// `https` without the `tls` grant or without TLS options: Jco's refusal when no TLS provider is
/// bound to the HTTP host.
fn tls_required() -> Error {
    NodeError::coded(
        "Error",
        "ERR_JCO_TLS_ADAPTER_REQUIRED",
        "HTTPS requires the same jco:node/tls provider passed to createHttpHost(callbacks, tls)",
    )
    .into()
}

/// TLS options naming a secure context the guest already released.
fn context_released() -> Error {
    NodeError::coded("TypeError", "ERR_INVALID_ARG_VALUE", "the secure context has been released").into()
}

impl NodeView<'_> {
    /// The secure context an `https` request's options name. Jco's guest sends one with every
    /// `https` request, made from the request's own TLS options. TLS is TLS whichever module
    /// opens it, so it takes the `tls` grant too, as it does in `http2`.
    fn http_context(&self, tls: Option<&TlsOptions>) -> Result<Arc<SecureContext>, Error> {
        let tls = tls.filter(|_| self.node.allows(Capability::Tls)).ok_or_else(tls_required)?;
        self.secure_context(tls.context_id).ok_or_else(context_released)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connect_failures_read_like_node() {
        let error: Error = crate::hosts::net::socket_error(
            &std::io::Error::from_raw_os_error(libc::ECONNREFUSED),
            "connect",
            Some("127.0.0.1:1".parse().unwrap()),
        )
        .into();
        assert_eq!(error.message, "connect ECONNREFUSED 127.0.0.1:1");
        assert_eq!((error.address.as_deref(), error.port), (Some("127.0.0.1"), Some(1)));
        assert!(matches!(error.errno, Some(Errno::Number(-111))));
    }
}
