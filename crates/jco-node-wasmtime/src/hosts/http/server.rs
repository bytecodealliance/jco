//! `http.Server`: the listening socket, the connections accepted from it, and their end.
//!
//! Closing follows Node. `close()` stops accepting and closes the connections that are idle;
//! one in the middle of a request finishes it and then closes. `closeIdleConnections()` and
//! `closeAllConnections()` do what they say, and dropping the server (or the instance that owns
//! it) ends every connection at once. The guest's listener is released only when the last
//! connection that could still call it is gone, so a request never finds it missing.

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    task::{AbortHandle, JoinHandle},
    time::Instant,
};
use tokio_rustls::TlsAcceptor;
use wash_runtime::wasmtime::{self, component::Resource};

use crate::{
    bindings::jco::node::http::{HostServer, ListenOptions, ServerAddress, ServerOptions, TcpAddress},
    callbacks::{Job, JobSender},
    errno::NodeError,
    hosts::{net, tls::SecureContext, tls_config},
    limits::HttpLimits,
    plugin::NodeView,
    state::{Capability, lock},
};

use super::{
    HttpResult,
    serve::{Limits, Served, serve},
};

/// One span of listening, from `listen()` to `close()`.
#[derive(Default)]
struct Session {
    /// The server stopped listening: its connections finish the request they are in and close.
    closed: AtomicBool,
    /// The guest's listener has been released for this span.
    retired: AtomicBool,
}

struct Listening {
    accept: JoinHandle<()>,
    address: ServerAddress,
    session: Arc<Session>,
}

/// A connection the server can still close.
struct Tracked {
    task: AbortHandle,
    idle: Arc<AtomicBool>,
    session: Arc<Session>,
}

struct ServerShared {
    listener: u32,
    jobs: JobSender,
    /// Whether this is a `node:https` server, and the secure context it terminates TLS with.
    secure: bool,
    context: Option<Arc<SecureContext>>,
    limits: Limits,
    /// How long a TLS handshake may take.
    handshake_timeout: Duration,
    no_delay: bool,
    /// `keepAlive`: TCP keep-alive probes after this long (0 for the system's default).
    tcp_keep_alive: Option<Duration>,
    /// One permit per open connection.
    slots: Arc<Semaphore>,
    listening: Mutex<Option<Listening>>,
    connections: Mutex<HashMap<u64, Tracked>>,
    next: AtomicU64,
}

pub struct HttpServer {
    shared: Arc<ServerShared>,
}

/// A connection's place in its server, given up when its task ends, however it ends.
struct Slot {
    server: Arc<ServerShared>,
    id: u64,
    session: Arc<Session>,
    _permit: OwnedSemaphorePermit,
}

impl Drop for Slot {
    fn drop(&mut self) {
        lock(&self.server.connections).remove(&self.id);
        self.server.retire_if_drained(&self.session);
    }
}

impl ServerShared {
    /// A server that is not listening yet. The options this host does not read change nothing
    /// it does: header joining and body write checks happen in the guest's `node:http`, and
    /// timeouts are exact timers here, so there is no `connectionsCheckingInterval`.
    fn new(
        listener: u32,
        jobs: JobSender,
        context: Option<Arc<SecureContext>>,
        options: &ServerOptions,
        host: &HttpLimits,
        handshake_timeout: Duration,
    ) -> Self {
        Self {
            listener,
            jobs,
            secure: options.tls.is_some(),
            context,
            limits: Limits::new(options, host),
            handshake_timeout,
            no_delay: options.no_delay.unwrap_or(true),
            tcp_keep_alive: (options.keep_alive == Some(true))
                .then(|| Duration::from_millis(u64::from(options.keep_alive_initial_delay.unwrap_or(0)))),
            slots: Arc::new(Semaphore::new(host.max_connections.min(Semaphore::MAX_PERMITS))),
            listening: Mutex::new(None),
            connections: Mutex::default(),
            next: AtomicU64::new(0),
        }
    }

    /// Stop accepting. The accept task is returned for a caller that can wait for it to end.
    fn stop_listening(&self) -> Option<Listening> {
        let listening = lock(&self.listening).take()?;
        listening.session.closed.store(true, Ordering::SeqCst);
        listening.accept.abort();
        Some(listening)
    }

    /// End the connections, or the idle ones. Each stays tracked until its task is gone and its
    /// `Slot` with it: an upgraded connection has a `close` to tell the guest first, which the
    /// listener must still be there to hear.
    fn close_connections(&self, idle_only: bool) {
        let closing: Vec<AbortHandle> = lock(&self.connections)
            .values()
            .filter(|tracked| !idle_only || tracked.idle.load(Ordering::SeqCst))
            .map(|tracked| tracked.task.clone())
            .collect();
        // Outside the lock: a task's `Slot` takes it as the task goes.
        for task in closing {
            task.abort();
        }
    }

    /// Release the guest's listener once a closed session has no connection left to call it.
    /// Exactly once: the guest registers the listener anew when it listens again, and a second
    /// release would take that registration from under the new session.
    fn retire_if_drained(&self, session: &Arc<Session>) {
        if !session.closed.load(Ordering::SeqCst) {
            return;
        }
        let in_use = lock(&self.connections).values().any(|tracked| Arc::ptr_eq(&tracked.session, session));
        if !in_use && !session.retired.swap(true, Ordering::SeqCst) {
            let _ = self.jobs.send(Job::HttpRetire { listener: self.listener });
        }
    }

    /// Apply the server's socket options to a connection.
    fn tune(&self, stream: &net::Stream) {
        let _ = stream.set_nodelay(self.no_delay);
        if let Some(delay) = self.tcp_keep_alive {
            let probes = socket2::TcpKeepalive::new();
            let probes = if delay.is_zero() { probes } else { probes.with_time(delay) };
            let _ = socket2::SockRef::from(stream).set_tcp_keepalive(&probes);
        }
    }
}

impl Drop for HttpServer {
    fn drop(&mut self) {
        let listening = self.shared.stop_listening();
        self.shared.close_connections(false);
        if let Some(listening) = listening {
            self.shared.retire_if_drained(&listening.session);
        }
    }
}

fn tcp_address(address: SocketAddr) -> ServerAddress {
    ServerAddress::Tcp(TcpAddress {
        address: address.ip().to_string(),
        family: net::family(address).into(),
        port: address.port(),
    })
}

/// Accept connections for one session until the task is aborted.
async fn accept(
    server: Arc<ServerShared>,
    mut listener: net::Acceptor,
    tls: Option<TlsAcceptor>,
    session: Arc<Session>,
) {
    loop {
        // A slot first: a full server leaves new connections in the kernel's backlog instead of
        // taking sockets it has no room to serve.
        let Ok(permit) = server.slots.clone().acquire_owned().await else { return };
        let (stream, remote) = listener
            .accept(|error| tracing::warn!(%error, listener = server.listener, "an http server could not accept a connection"))
            .await;
        server.tune(&stream);

        let id = server.next.fetch_add(1, Ordering::Relaxed);
        let idle = Arc::new(AtomicBool::new(true));
        let slot = Slot { server: server.clone(), id, session: session.clone(), _permit: permit };
        let connection = connection(slot, stream, remote, tls.clone(), idle.clone());

        // Tracked before the task can end, so its `Slot` always finds the entry to remove; and
        // not at all once the session closed, which a dropped server cannot wait for this task
        // to notice.
        let mut connections = lock(&server.connections);
        if !session.closed.load(Ordering::SeqCst) {
            let task = tokio::spawn(connection).abort_handle();
            connections.insert(id, Tracked { task, idle, session: session.clone() });
        }
    }
}

/// One accepted connection, from its TLS handshake (if any) to its end.
async fn connection(
    slot: Slot,
    stream: net::Stream,
    remote: SocketAddr,
    tls: Option<TlsAcceptor>,
    idle: Arc<AtomicBool>,
) {
    // The connection's descriptor a second time: the stream itself goes to the code that reads
    // and writes it, possibly under TLS, and the socket options a guest sets later need a way
    // in. Both close with this task.
    let options = socket2::SockRef::from(&stream).try_clone().ok();
    let server = &slot.server;
    let served = Served {
        listener: server.listener,
        jobs: &server.jobs,
        limits: &server.limits,
        idle: &idle,
        closing: &slot.session.closed,
        socket: options.as_ref(),
    };
    match tls {
        None => serve(served, stream, Some(remote), Instant::now()).await,
        // A handshake that fails or stalls is the client's problem; Node reports it as a
        // `tlsClientError` the guest's server does not see here.
        Some(acceptor) => {
            if let Ok(stream) = tls_config::accept(&acceptor, stream, server.handshake_timeout).await {
                serve(served, stream, Some(remote), Instant::now()).await;
            }
        }
    }
}

impl HostServer for NodeView<'_> {
    async fn new(&mut self, options: ServerOptions, listener: u32) -> wasmtime::Result<Resource<HttpServer>> {
        self.node.require(Capability::Http)?;
        // Jco releases the secure context once the server is constructed, so it is resolved now;
        // a context that is already gone is reported by `listen`, which can return an error.
        let context = options.tls.as_ref().and_then(|tls| self.secure_context(tls.context_id));
        let limits = &self.node.limits;
        let (jobs, handshake_timeout) = (self.node.jobs.clone(), limits.tls.handshake_timeout());
        let shared = ServerShared::new(listener, jobs, context, &options, &limits.http, handshake_timeout);
        Ok(self.table.push(HttpServer { shared: Arc::new(shared) })?)
    }

    async fn listen(&mut self, self_: Resource<HttpServer>, options: ListenOptions) -> HttpResult<ServerAddress> {
        let shared = self.table.get(&self_)?.shared.clone();
        let tls = match (shared.secure, &shared.context) {
            (false, _) => None,
            // An `https` server takes the `tls` grant too, as a secure `http2` server does.
            (true, _) if !self.node.allows(Capability::Tls) => return Ok(Err(super::tls_required())),
            (true, None) => return Ok(Err(super::context_released())),
            (true, Some(context)) => match tls_config::server(context, &[b"http/1.1"]) {
                Ok(acceptor) => Some(acceptor),
                Err(error) => return Ok(Err(NodeError::from(error).into())),
            },
        };
        if lock(&shared.listening).is_some() {
            let message = "Listen method has been called more than once without closing.";
            return Ok(Err(NodeError::coded("Error", "ERR_SERVER_ALREADY_LISTEN", message).into()));
        }
        if let Some(path) = options.path {
            return Ok(Err(NodeError::unsupported(&format!("listening on the pipe {path}"), "use a TCP port").into()));
        }

        // `exclusive` needs nothing done: no listener here is ever shared (see `net::Listen`).
        let socket = net::Listen {
            backlog: options.backlog,
            ipv6_only: options.ipv6_only == Some(true),
            reuse_port: options.reuse_port == Some(true),
        };
        let (host, port) = (options.host.as_deref(), options.port.unwrap_or(0));
        let bound = net::bind_tcp(&self.node.network, host, port, &socket).await;
        let listener = match bound {
            Ok(listener) => listener,
            Err(error) => return Ok(Err(error.into())),
        };
        let address = match listener.local_addr() {
            Ok(address) => tcp_address(address),
            Err(error) => return Ok(Err(net::socket_error(&error, "listen", None).into())),
        };

        let session = Arc::new(Session::default());
        let accept = tokio::spawn(accept(shared.clone(), listener, tls, session.clone()));
        *lock(&shared.listening) = Some(Listening { accept, address: address.clone(), session });
        Ok(Ok(address))
    }

    async fn close(&mut self, self_: Resource<HttpServer>) -> HttpResult<bool> {
        let shared = self.table.get(&self_)?.shared.clone();
        let Some(listening) = shared.stop_listening() else { return Ok(Ok(false)) };
        // The port is free again once the accept task is gone, which a guest that listens anew
        // right after closing relies on.
        let _ = listening.accept.await;

        // Since Node 19, closing a server also closes its idle keep-alive connections. Requests
        // in flight are the guest's to answer, so `close` cannot wait for them here without
        // blocking the very callbacks that answer them: their connections close as they finish.
        shared.close_connections(true);
        shared.retire_if_drained(&listening.session);
        Ok(Ok(true))
    }

    async fn close_all_connections(&mut self, self_: Resource<HttpServer>) -> HttpResult<()> {
        self.table.get(&self_)?.shared.close_connections(false);
        Ok(Ok(()))
    }

    async fn close_idle_connections(&mut self, self_: Resource<HttpServer>) -> HttpResult<()> {
        self.table.get(&self_)?.shared.close_connections(true);
        Ok(Ok(()))
    }

    async fn get_connections(&mut self, self_: Resource<HttpServer>) -> HttpResult<u64> {
        Ok(Ok(lock(&self.table.get(&self_)?.shared.connections).len() as u64))
    }

    async fn address(&mut self, self_: Resource<HttpServer>) -> wasmtime::Result<Option<ServerAddress>> {
        let listening = lock(&self.table.get(&self_)?.shared.listening);
        Ok(listening.as_ref().map(|listening| listening.address.clone()))
    }

    // A host has no event loop for a server to keep alive.
    async fn ref_(&mut self, _self_: Resource<HttpServer>) -> wasmtime::Result<()> {
        Ok(())
    }

    async fn unref(&mut self, _self_: Resource<HttpServer>) -> wasmtime::Result<()> {
        Ok(())
    }

    async fn drop(&mut self, rep: Resource<HttpServer>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use tokio::{
        io::{AsyncReadExt as _, AsyncWriteExt as _},
        net::{TcpListener, TcpStream},
        sync::mpsc,
    };

    use crate::{
        callbacks::Queued,
        hosts::http::{SocketEvent, response::tests::response, serve::tests::options},
        limits::TlsLimits,
    };

    use super::*;

    /// A server listening on a loopback port, and the queue its jobs arrive on.
    struct Fixture {
        server: HttpServer,
        jobs: mpsc::UnboundedReceiver<Queued>,
        address: SocketAddr,
    }

    impl Fixture {
        async fn listen(max_connections: usize) -> Self {
            let (sender, jobs) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
            let options = ServerOptions { keep_alive: Some(true), keep_alive_initial_delay: Some(1000), ..options() };
            let limits = HttpLimits { max_connections, ..HttpLimits::default() };
            let handshake_timeout = TlsLimits::default().handshake_timeout();
            let shared = Arc::new(ServerShared::new(3, sender, None, &options, &limits, handshake_timeout));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let session = Arc::new(Session::default());
            let task = tokio::spawn(accept(shared.clone(), net::Acceptor::uncounted(listener), None, session.clone()));
            *lock(&shared.listening) = Some(Listening { accept: task, address: tcp_address(address), session });
            Self { server: HttpServer { shared }, jobs, address }
        }

        async fn connect(&self) -> TcpStream {
            TcpStream::connect(self.address).await.unwrap()
        }

        fn connections(&self) -> usize {
            lock(&self.server.shared.connections).len()
        }

        /// Wait until the server tracks `count` connections.
        async fn settle(&self, count: usize) {
            for _ in 0..500 {
                if self.connections() == count {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("expected {count} connections, the server has {}", self.connections());
        }

        /// What `close()` does, short of the resource table.
        async fn close(&self) {
            let shared = &self.server.shared;
            let listening = shared.stop_listening().unwrap();
            let _ = listening.accept.await;
            shared.close_connections(true);
            shared.retire_if_drained(&listening.session);
        }

        fn next_job(&mut self) -> Option<Job> {
            self.jobs.try_recv().ok().map(Queued::into_job)
        }

        /// The next request, answered with a body of `ok`.
        async fn answer(&mut self) {
            let Some(Job::HttpRequest(request)) = self.jobs.recv().await.map(Queued::into_job) else {
                panic!("the server should have delivered a request")
            };
            let _ = request.reply.send(Ok(response(200, &[("Content-Length", "2")], "ok")));
        }
    }

    const REQUEST: &[u8] = b"GET / HTTP/1.1\r\nHost: x\r\n\r\n";

    /// Read to the end of the connection.
    async fn rest(mut stream: TcpStream) -> String {
        let mut received = String::new();
        stream.read_to_string(&mut received).await.unwrap();
        received
    }

    #[tokio::test]
    async fn close_ends_idle_connections_and_lets_the_active_one_finish() {
        let mut fixture = Fixture::listen(8).await;
        let idle = fixture.connect().await;
        let mut active = fixture.connect().await;
        active.write_all(REQUEST).await.unwrap();
        fixture.settle(2).await;
        let Some(Job::HttpRequest(request)) = fixture.jobs.recv().await.map(Queued::into_job) else { panic!() };

        // Closing: the idle connection goes at once, the listener stays for the active one.
        fixture.close().await;
        assert_eq!(rest(idle).await, "");
        fixture.settle(1).await;
        assert!(fixture.next_job().is_none(), "the listener is still needed");
        assert!(TcpStream::connect(fixture.address).await.is_err(), "the port is closed");

        // The active one gets its answer, told it is the last, and only then is the listener retired.
        let _ = request.reply.send(Ok(response(200, &[("Content-Length", "2")], "ok")));
        let text = rest(active).await;
        assert!(text.contains("Connection: close\r\n") && text.ends_with("\r\n\r\nok"), "{text}");
        fixture.settle(0).await;
        assert!(matches!(fixture.next_job(), Some(Job::HttpRetire { listener: 3 })));
        assert!(fixture.next_job().is_none(), "the listener is retired once");
    }

    #[tokio::test]
    async fn close_without_connections_retires_the_listener_at_once() {
        let mut fixture = Fixture::listen(8).await;
        fixture.close().await;
        assert!(matches!(fixture.next_job(), Some(Job::HttpRetire { listener: 3 })));
        drop(fixture.server);
        assert!(fixture.jobs.try_recv().is_err(), "the listener is retired once");
    }

    #[tokio::test]
    async fn idle_and_all_connections_can_be_closed_while_listening() {
        let mut fixture = Fixture::listen(8).await;
        let idle = fixture.connect().await;
        let mut active = fixture.connect().await;
        active.write_all(REQUEST).await.unwrap();
        fixture.settle(2).await;
        let Some(Job::HttpRequest(_request)) = fixture.jobs.recv().await.map(Queued::into_job) else { panic!() };

        fixture.server.shared.close_connections(true);
        assert_eq!(rest(idle).await, "");
        fixture.settle(1).await;

        fixture.server.shared.close_connections(false);
        assert_eq!(rest(active).await, "");
        fixture.settle(0).await;

        // Still listening, with its listener.
        assert!(fixture.next_job().is_none());
        let mut again = fixture.connect().await;
        again.write_all(REQUEST).await.unwrap();
        fixture.answer().await;
        let mut received = [0; 15];
        again.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"HTTP/1.1 200 OK");
    }

    #[tokio::test]
    async fn dropping_the_server_ends_everything() {
        let mut fixture = Fixture::listen(8).await;
        let idle = fixture.connect().await;
        let mut active = fixture.connect().await;
        active.write_all(REQUEST).await.unwrap();
        fixture.settle(2).await;
        let Some(Job::HttpRequest(request)) = fixture.jobs.recv().await.map(Queued::into_job) else { panic!() };

        let shared = fixture.server.shared.clone();
        drop(fixture.server);
        assert_eq!(rest(idle).await, "");
        assert_eq!(rest(active).await, "");
        assert!(request.reply.is_closed(), "nobody waits for the answer");
        for _ in 0..500 {
            if lock(&shared.connections).is_empty() && shared.slots.available_permits() == 8 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!((lock(&shared.connections).len(), shared.slots.available_permits()), (0, 8));
        let retired = std::iter::from_fn(|| fixture.jobs.try_recv().ok().map(Queued::into_job))
            .filter(|job| matches!(job, Job::HttpRetire { listener: 3 }))
            .count();
        assert_eq!(retired, 1);
    }

    #[tokio::test]
    async fn an_upgraded_connection_hears_of_its_close_before_the_listener_is_retired() {
        let mut fixture = Fixture::listen(8).await;
        let mut peer = fixture.connect().await;
        peer.write_all(b"GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n").await.unwrap();
        let Some(Job::HttpUpgrade(upgrade)) = fixture.jobs.recv().await.map(Queued::into_job) else { panic!() };
        let connection = upgrade.request.connection.id;
        upgrade.verdict.send(Ok(())).ok().unwrap();

        // Closing the server leaves the guest's socket alone, and the listener with it.
        fixture.close().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(fixture.next_job().is_none());
        assert_eq!(fixture.connections(), 1);

        // `closeAllConnections` ends it: the socket's last word, then the listener's release.
        fixture.server.shared.close_connections(false);
        assert_eq!(rest(peer).await, "");
        fixture.settle(0).await;
        assert!(matches!(
            fixture.next_job(),
            Some(Job::HttpSocket { listener: 3, connection: id, event: SocketEvent::Close }) if id == connection
        ));
        assert!(matches!(fixture.next_job(), Some(Job::HttpRetire { listener: 3 })));
    }

    #[tokio::test]
    async fn connections_past_the_cap_wait_their_turn() {
        let mut fixture = Fixture::listen(1).await;
        let mut first = fixture.connect().await;
        first.write_all(REQUEST).await.unwrap();
        fixture.settle(1).await;

        // The second is connected as far as the kernel goes, and not served.
        let mut second = fixture.connect().await;
        second.write_all(REQUEST).await.unwrap();
        fixture.answer().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fixture.connections(), 1);
        assert!(fixture.next_job().is_none(), "the second request waits for a slot");

        // It is once the first is gone.
        drop(first);
        fixture.answer().await;
        let mut received = [0; 15];
        second.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"HTTP/1.1 200 OK");
    }
}
