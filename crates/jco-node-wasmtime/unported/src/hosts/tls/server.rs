//! Node TLS servers (`tls.createServer`) on rustls: the certificates a server presents, by the
//! name a client asks for, and its accept loop.

use std::{
    collections::VecDeque,
    io,
    net::SocketAddr,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use rustls::server::Acceptor;
use tokio::{sync::watch, task::AbortHandle};
use tokio_rustls::{LazyConfigAcceptor, TlsStream};

use super::{
    SecureContext,
    events::{Events, error_value},
    info::{SocketInfo, address},
    options,
    registry::Registry,
    socket::{self, Idle},
    wire::{Value, object},
};
use crate::{
    callbacks::JobSender,
    errno::NodeError,
    hosts::{
        net::{self, NetworkPolicy, family},
        tls_config::{self, ServerOptions, ServerSetup},
    },
    limits::TlsLimits,
    state::lock,
};

/// How long an `addContext` name may be: a DNS name's limit.
const MAX_NAME: usize = 255;

// ---- Certificates -------------------------------------------------------------------------------

/// Whether `name` is one an `addContext` `pattern` covers. As in Node, a `*` stands for any run
/// of characters within a label, wherever in the pattern it is: `*.example.com`, `a*.b*.c`, `*`.
fn sni_matches(pattern: &str, name: &str) -> bool {
    let name = name.as_bytes();
    // `reach[n]`: the pattern so far covers exactly the first `n` bytes of the name.
    let mut reach = vec![false; name.len() + 1];
    reach[0] = true;
    for expected in pattern.bytes() {
        if expected == b'*' {
            for at in 0..name.len() {
                reach[at + 1] |= reach[at] && name[at] != b'.';
            }
        } else {
            for at in (0..name.len()).rev() {
                reach[at + 1] = reach[at] && name[at] == expected;
            }
            reach[0] = false;
        }
    }
    reach[name.len()]
}

/// The TLS setup for a context, if it has a certificate and key to present. A context without
/// them is no error, as in Node: its handshakes fail instead.
fn setup(context: &SecureContext, options: &ServerOptions) -> Result<Option<ServerSetup>, NodeError> {
    if context.cert.is_none() || context.key.is_none() {
        return Ok(None);
    }
    Ok(Some(tls_config::server_setup(context, options)?))
}

/// A `tls.Server`'s certificates and verification: its own secure context and those `addContext`
/// named, each with the certificate it presents and the CAs it verifies clients against.
pub(crate) struct Identities {
    options: ServerOptions,
    handshake_timeout: Duration,
    default: Option<ServerSetup>,
    named: Vec<(String, Option<ServerSetup>)>,
    /// How many `addContext` names the server may hold.
    max_named: usize,
}

impl Identities {
    pub(crate) fn new(context: &SecureContext, options: &Value, limits: &TlsLimits) -> Result<Self, NodeError> {
        let handshake_timeout = options::handshake_timeout(options, limits.handshake_timeout());
        let options = options::server(options)?;
        let (default, max_named) = (setup(context, &options)?, limits.max_named_contexts);
        Ok(Self { default, named: Vec::new(), options, handshake_timeout, max_named })
    }

    /// `setSecureContext`.
    pub(crate) fn set_default(&mut self, context: &SecureContext) -> Result<(), NodeError> {
        self.default = setup(context, &self.options)?;
        Ok(())
    }

    /// `addContext`: clients asking for a name `pattern` covers get `context`.
    pub(crate) fn add(&mut self, pattern: &str, context: &SecureContext) -> Result<(), NodeError> {
        if pattern.is_empty() {
            let message = "\"servername\" is required parameter for Server.addContext";
            return Err(NodeError::coded("Error", "ERR_TLS_REQUIRED_SERVER_NAME", message));
        }
        if pattern.len() > MAX_NAME || self.named.len() >= self.max_named {
            let message = format!("a server takes {} contexts, for names of up to {MAX_NAME} bytes", self.max_named);
            return Err(NodeError::coded("RangeError", "ERR_OUT_OF_RANGE", message));
        }
        self.named.push((pattern.to_ascii_lowercase(), setup(context, &self.options)?));
        Ok(())
    }

    /// The setup for a client asking for `servername`: the context most recently added for a
    /// matching name, as Node consults them, else the server's own.
    fn pick(&self, servername: Option<&str>) -> Option<ServerSetup> {
        let name = servername.map(str::to_ascii_lowercase);
        let named = name.and_then(|name| self.named.iter().rev().find(|(pattern, _)| sni_matches(pattern, &name)));
        match named {
            Some((_, setup)) => setup.clone(),
            None => self.default.clone(),
        }
    }
}

// ---- Servers ------------------------------------------------------------------------------------

#[derive(Default)]
pub(crate) struct ServerState {
    pub(crate) address: Option<SocketAddr>,
    pub(crate) max_connections: Option<f64>,
    pub(crate) drop_max_connection: bool,
    accept: Option<AbortHandle>,
}

impl ServerState {
    pub(crate) fn listening(&self) -> bool {
        self.accept.is_some()
    }
}

pub(crate) struct ServerShared {
    pub(crate) events: Events,
    pub(crate) identities: Mutex<Identities>,
    pub(crate) state: Mutex<ServerState>,
    /// Connections accepted and not yet closed.
    live: watch::Sender<usize>,
    /// The host's bounds: the connections held open and each one's waiting writes.
    limits: TlsLimits,
}

/// Counts a connection as live until its task ends, however it ends.
struct Live(Arc<ServerShared>);

impl Drop for Live {
    fn drop(&mut self) {
        self.0.live.send_modify(|live| *live -= 1);
    }
}

impl ServerShared {
    pub(crate) fn new(events: Events, identities: Identities, limits: &TlsLimits) -> Arc<Self> {
        let (identities, state) = (Mutex::new(identities), Mutex::default());
        Arc::new(Self { events, identities, state, live: watch::channel(0).0, limits: limits.clone() })
    }

    /// Bind, announce `listening`, and accept until closed.
    pub(crate) async fn listen(
        self: &Arc<Self>,
        host: Option<&str>,
        port: u16,
        policy: &NetworkPolicy,
        registry: Weak<Mutex<Registry>>,
        jobs: JobSender,
    ) -> Result<(), NodeError> {
        if lock(&self.state).listening() {
            return Err(NodeError::coded(
                "Error",
                "ERR_SERVER_ALREADY_LISTEN",
                "Listen method has been called more than once without closing.",
            ));
        }
        let listener = net::bind_tcp(policy, host, port, &net::Listen::default()).await?;
        let local = listener.local_addr().map_err(|failure| net::socket_error(&failure, "listen", None))?;
        let task = tokio::spawn(self.clone().accept(listener, registry, jobs));
        {
            let mut state = lock(&self.state);
            state.address = Some(local);
            state.accept = Some(task.abort_handle());
        }
        self.events.send("listening", address(Some(local)));
        Ok(())
    }

    async fn accept(self: Arc<Self>, mut listener: net::Acceptor, registry: Weak<Mutex<Registry>>, jobs: JobSender) {
        loop {
            // Reported once per pause, so a host out of descriptors does not flood the guest.
            let report = |failure: &io::Error| {
                self.events.send("error", error_value(net::socket_error(failure, "accept", None)));
            };
            // Room first: a full server leaves new connections in the kernel's backlog instead
            // of taking sockets it would only hold. The guest's own `maxConnections`, which
            // drops them, applies below this.
            self.room(self.limits.max_connections).await;
            let (tcp, remote) = listener.accept(report).await;
            let (max, drop) = {
                let state = lock(&self.state);
                (state.max_connections, state.drop_max_connection)
            };
            if max.is_some_and(|max| *self.live.borrow() as f64 >= max) {
                if drop && self.dropped(&tcp, remote).await.is_err() {
                    return;
                }
                continue;
            }
            self.live.send_modify(|live| *live += 1);
            tokio::spawn(self.clone().accept_one(tcp, registry.clone(), jobs.clone()));
        }
    }

    /// Wait until fewer than `limit` connections are live.
    pub(super) async fn room(&self, limit: usize) {
        let _ = self.live.subscribe().wait_for(|live| *live < limit).await;
    }

    /// The `drop` event for a connection refused over `maxConnections`.
    async fn dropped(&self, tcp: &net::Stream, remote: SocketAddr) -> Result<(), crate::callbacks::Closed> {
        let local = tcp.local_addr().ok();
        let details = object([
            ("localAddress", local.map(|local| local.ip().to_string()).into()),
            ("localPort", local.map(|local| local.port()).into()),
            ("localFamily", local.map(family).into()),
            ("remoteAddress", remote.ip().to_string().into()),
            ("remotePort", remote.port().into()),
            ("remoteFamily", family(remote).into()),
        ]);
        self.events.deliver("drop", details, Vec::new()).await
    }

    /// Handshake with one client, by the context its `servername` selects, within the server's
    /// `handshakeTimeout`.
    async fn handshake(
        &self,
        tcp: net::Stream,
    ) -> Result<(tokio_rustls::server::TlsStream<net::Stream>, ServerSetup), NodeError> {
        let failed = |failure: io::Error| tls_config::node_error(&failure, "accept", "");
        let limit = lock(&self.identities).handshake_timeout;
        let handshake = async {
            let start = LazyConfigAcceptor::new(Acceptor::default(), tcp).await.map_err(failed)?;
            let chosen = lock(&self.identities).pick(start.client_hello().server_name()).ok_or_else(|| {
                NodeError::coded("Error", "ERR_SSL_NO_PRIVATE_KEY", "A TLS server needs a certificate and private key")
            })?;
            let stream = start.into_stream(chosen.config.clone()).await.map_err(failed)?;
            Ok((stream, chosen))
        };
        tls_config::within(limit, handshake).await
    }

    async fn accept_one(self: Arc<Self>, tcp: net::Stream, registry: Weak<Mutex<Registry>>, jobs: JobSender) {
        let _live = Live(self.clone());
        let mut info = SocketInfo {
            connecting: true,
            server: true,
            local: tcp.local_addr().ok(),
            remote: tcp.peer_addr().ok(),
            ..SocketInfo::default()
        };

        // A failed handshake is the server's to report; its socket gets an id all the same, as
        // Jco's provider gives it one.
        let (stream, chosen) = match self.handshake(tcp).await {
            Ok(accepted) => accepted,
            Err(failure) => {
                let Some(id) = registry.upgrade().map(|registry| lock(&registry).next_accepted()) else { return };
                let socket = object([("id", id.into()), ("state", info.state())]);
                let details = object([("error", error_value(failure)), ("socket", socket)]);
                let _ = self.events.deliver("tlsClientError", details, Vec::new()).await;
                return;
            }
        };

        // What the handshake settled, and with `requestCert` the verdict on the client: with
        // `rejectUnauthorized: false` the connection stands either way.
        let connection = stream.get_ref().1;
        info.record(connection);
        info.servername = connection.server_name().map(str::to_owned);
        info.own_certificate = chosen.certificate.clone();
        if chosen.trust.requested() {
            let refusal = chosen.authorization_error(&info.peer_chain);
            info.authorized = refusal.is_none();
            info.authorization_error = refusal.map(str::to_owned);
        }
        let state = info.state();

        // Registered before it is announced, so the guest's first operation on it finds it.
        let registered = registry.upgrade().map(|registry| {
            let mut registry = lock(&registry);
            let id = registry.next_accepted();
            (id, registry.register(id, Arc::new(Mutex::new(info)), self.limits.write_backlog))
        });
        let Some((id, link)) = registered else { return };
        let announced = object([("id", id.into()), ("state", state)]);
        if self.events.deliver("secureConnection", announced, Vec::new()).await.is_err() {
            return;
        }
        let events = Events::new(id, jobs);
        socket::serve(TlsStream::Server(stream), link, events, String::new(), Idle::default(), VecDeque::new()).await;
    }

    /// Stop accepting. `false` if the server was not listening.
    pub(crate) fn stop(&self) -> bool {
        let accept = {
            let mut state = lock(&self.state);
            state.address = None;
            state.accept.take()
        };
        accept.inspect(AbortHandle::abort).is_some()
    }

    /// Stop accepting; `close` and `close-complete` follow once every connection has closed.
    pub(crate) fn close(self: &Arc<Self>, token: Value) {
        if !self.stop() {
            let failure = NodeError::coded("Error", "ERR_SERVER_NOT_RUNNING", "Server is not running.");
            self.events.send("close-complete", object([("token", token), ("error", error_value(failure))]));
            return;
        }
        let server = self.clone();
        tokio::spawn(async move {
            let mut live = server.live.subscribe();
            let _ = live.wait_for(|live| *live == 0).await;
            server.events.send("close", Value::Undefined);
            server.events.send("close-complete", object([("token", token)]));
        });
    }

    pub(crate) fn connections(&self) -> usize {
        *self.live.borrow()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hosts::tls_config::testing::{context, named, self_signed};

    #[test]
    fn a_wildcard_stands_for_part_of_a_label_anywhere() {
        assert!(sni_matches("a.example.com", "a.example.com"));
        assert!(sni_matches("*.example.com", "a.example.com"));
        assert!(sni_matches("*.com", "example.com"));
        assert!(sni_matches("*", "localhost"));
        assert!(sni_matches("a*.b*.c", "ax.by.c"));
        assert!(sni_matches("*a*.example", "banana.example"));
        assert!(sni_matches("a*", "a"));
        // Not across a dot, and not part of a name.
        assert!(!sni_matches("*", "example.com"));
        assert!(!sni_matches("*.example.com", "a.b.example.com"));
        assert!(!sni_matches("*.example.com", "example.com"));
        assert!(!sni_matches("example", "example.com"));
        assert!(!sni_matches("a.example.com", "xa.example.com"));
    }

    #[test]
    fn the_context_added_last_for_a_name_wins() {
        let (first, second) = (self_signed(named("a.example")), self_signed(named("a.example")));
        let limits = TlsLimits { max_named_contexts: 4, ..TlsLimits::default() };
        let mut identities = Identities::new(&SecureContext::default(), &Value::Object(Vec::new()), &limits).unwrap();
        let presented = |identities: &Identities, name: Option<&str>| identities.pick(name)?.certificate;

        // No certificate of its own, and none for the name: nothing to present.
        assert_eq!(presented(&identities, Some("a.example")), None);
        identities.add("*.example", &context(Some(&first), &[])).unwrap();
        identities.add("A.example", &context(Some(&second), &[])).unwrap();
        assert_eq!(presented(&identities, Some("a.example")), Some(second.der));
        assert_eq!(presented(&identities, Some("b.example")), Some(first.der));
        assert_eq!(presented(&identities, None), None);

        // A context without a key is kept: clients asking for its name get no certificate,
        // rather than another name's.
        identities.add("b.example", &context(None, &[])).unwrap();
        assert_eq!(presented(&identities, Some("b.example")), None);

        // Limits.
        assert!(identities.add("", &SecureContext::default()).is_err());
        assert!(identities.add(&"a".repeat(MAX_NAME + 1), &SecureContext::default()).is_err());
        identities.add("c.example", &SecureContext::default()).unwrap();
        let full = identities.add("d.example", &SecureContext::default()).unwrap_err();
        assert_eq!(full.message, "a server takes 4 contexts, for names of up to 255 bytes");
    }
}
