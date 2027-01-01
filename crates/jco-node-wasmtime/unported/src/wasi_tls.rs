//! A `wasi:tls` client provider that behaves as Jco's Node provider (`tls-host-node`), for hosts
//! whose components reach TLS through `wasi:tls` or `jco:node/tls.start-tls` (`node:https` built
//! over `wasi:sockets`).
//!
//! Like Jco's, it offers ALPN `http/1.1`, sends SNI only for a name that isn't an IP address,
//! verifies the server against the CAs it is given (or the public web roots), gives up on a
//! handshake after a timeout, and reports failures with Node's messages.
//!
//! The provider is the host's to install, as with any `wasi:tls` backend:
//!
//! ```ignore
//! let provider = NodeTlsProvider::new(&[ca_pem], Duration::from_secs(10))?;
//! Engine::builder().with_tls_provider(SharedTlsProvider::new(provider))
//! ```

use std::{future::Future, pin::Pin, time::Duration};

use rustls::pki_types::ServerName;
use tokio_rustls::TlsConnector;
use wasmtime_wasi_tls::{Error, TlsProvider, TlsStream, TlsTransport};

use crate::{
    errno::NodeError,
    hosts::{tls::SecureContext, tls_config},
};

/// See the [module documentation](self).
#[derive(Clone)]
pub struct NodeTlsProvider {
    connector: TlsConnector,
    handshake_timeout: Duration,
}

impl NodeTlsProvider {
    /// A provider trusting `ca` (PEM or DER certificates), or the public web roots when it is
    /// empty, and failing handshakes that take longer than `handshake_timeout` (Jco's is ten
    /// seconds). `ca` that cannot be read is an error, not a reason to trust the web roots.
    pub fn new(ca: &[Vec<u8>], handshake_timeout: Duration) -> anyhow::Result<Self> {
        let context = SecureContext { ca: ca.to_vec(), ..SecureContext::default() };
        let connector = tls_config::client(Some(&context), &[b"http/1.1"])
            .map_err(|failure| anyhow::anyhow!("{}: {}", failure.code, failure.message))?;
        Ok(Self { connector, handshake_timeout })
    }
}

type Connecting = Pin<Box<dyn Future<Output = Result<Box<dyn TlsStream>, Error>> + Send>>;

impl TlsProvider for NodeTlsProvider {
    fn connect(&self, server_name: String, transport: Box<dyn TlsTransport>) -> Connecting {
        let connector = self.connector.clone();
        let timeout = self.handshake_timeout;
        Box::pin(async move {
            let name = ServerName::try_from(server_name.clone())
                .map_err(|_| Error::msg(format!("invalid server name {server_name}")))?;
            let failed = |failure: std::io::Error| match tls_config::tls_failure(&failure) {
                Some(_) => tls_config::node_tls_error(&failure, &server_name),
                // The transport is the guest's stream, not a host socket: its failure is
                // whatever that stream said, with no errno to word as Node would.
                None => NodeError { message: failure.to_string(), ..NodeError::default() },
            };
            let handshake = async { connector.connect(name, transport).await.map_err(failed) };
            match tls_config::within(timeout, handshake).await {
                Ok(stream) => Ok(Box::new(stream) as Box<dyn TlsStream>),
                // `wasi:tls` errors are a message and nothing else, so Node's code leads it.
                Err(NodeError { code: Some(code), message, .. }) => Err(Error::msg(format!("{code}: {message}"))),
                Err(failure) => Err(Error::msg(failure.message)),
            }
        })
    }
}
