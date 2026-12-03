//! HTTP/2 servers: the accept loop, one task a session, one task a stream.
//!
//! A server owns every task it starts. Closing it stops the accept loop and tells its sessions to
//! finish (GOAWAY, then the streams already handed to the guest are answered); dropping it, which
//! is also what happens when its instance goes away, aborts them all.

use std::{
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use h2::{RecvStream, server::SendResponse};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{OwnedSemaphorePermit, Semaphore, oneshot, watch},
    task::JoinSet,
};
use tokio_rustls::TlsAcceptor;
use wash_runtime::wasmtime::{self, component::Resource};

use super::{
    BodyError, Http2Result, Task, coded, effective, fields_of, header_map, pseudo, read_body, send_all, tls_required,
};
use crate::{
    bindings::jco::node::http2::{
        Header, HostServer, Http2Settings, ListenOptions, ServerAddress, ServerOptions, TcpAddress,
    },
    callbacks::{Job, JobSender},
    errno::NodeError,
    hosts::{net, require, tls::SecureContext, tls_config},
    limits::Http2Limits,
    plugin::NodeView,
    state::{Capability, lock},
};

/// One request stream for a server's `stream-listener`.
pub struct IncomingStream {
    pub(crate) listener: u32,
    pub(crate) session_id: u32,
    pub(crate) id: u32,
    pub(crate) headers: Vec<Header>,
    pub(crate) body: Vec<u8>,
    pub(crate) remote: Option<SocketAddr>,
    pub(crate) reply: oneshot::Sender<StreamReply>,
    /// The body's share of the server's buffer budget, given back once the guest has handled it.
    pub(super) _reserved: Option<OwnedSemaphorePermit>,
}

/// What the guest answered: headers, trailers and body, or the message of its failure.
pub(crate) type StreamReply = Result<(Vec<Header>, Vec<Header>, Vec<u8>), String>;

/// What the sessions of one server share.
pub(super) struct Shared {
    pub(super) listener: u32,
    pub(super) error_listener: u32,
    pub(super) jobs: JobSender,
    /// The settings new sessions open with.
    pub(super) settings: Mutex<Http2Settings>,
    pub(super) next_session: AtomicU32,
    /// The host's bounds: the largest request body accepted, and the caps on settings.
    pub(super) limits: Http2Limits,
    /// How long a TLS handshake, and then the HTTP/2 preface, may take.
    pub(super) handshake_timeout: Duration,
    /// Request-body bytes that may still be buffered, one permit each.
    pub(super) buffered: Arc<Semaphore>,
    /// Sessions that may still be opened, one permit each.
    pub(super) slots: Arc<Semaphore>,
}

impl Shared {
    pub(super) fn new(
        listener: u32,
        error_listener: u32,
        jobs: JobSender,
        settings: Http2Settings,
        limits: &Http2Limits,
        handshake_timeout: Duration,
    ) -> Self {
        Self {
            listener,
            error_listener,
            jobs,
            settings: Mutex::new(settings),
            next_session: AtomicU32::new(0),
            limits: limits.clone(),
            handshake_timeout,
            buffered: Arc::new(Semaphore::new(limits.max_buffered_bytes.min(Semaphore::MAX_PERMITS))),
            slots: Arc::new(Semaphore::new(limits.max_sessions.min(Semaphore::MAX_PERMITS))),
        }
    }

    /// Tell the guest's error listener about a session that failed, if Node would.
    async fn report(&self, error: h2::Error) {
        if reportable(&error) {
            let failed = Job::Http2ServerError { listener: self.error_listener, error: session_error(error).into() };
            let _ = self.jobs.deliver(failed).await;
        }
    }
}

/// Whether a session ending with `error` is one Node reports as `sessionError`: a protocol
/// violation is, a peer closing its connection or saying goodbye is not.
fn reportable(error: &h2::Error) -> bool {
    if let Some(io) = error.get_io() {
        return !matches!(
            io.kind(),
            std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::BrokenPipe
                | std::io::ErrorKind::UnexpectedEof
        );
    }
    !(error.is_remote() && error.reason() == Some(h2::Reason::NO_ERROR))
}

/// A session-level failure, coded as Node codes them.
fn session_error(error: h2::Error) -> NodeError {
    if let Some(io) = error.get_io() {
        return net::socket_error(io, "read", None);
    }
    coded(
        "ERR_HTTP2_ERROR",
        match error.reason() {
            Some(reason) => format!("Protocol error: {reason:?}"),
            None => error.to_string(),
        },
    )
}

fn builder(settings: &Http2Settings, limits: &Http2Limits) -> h2::server::Builder {
    let settings = effective(settings, limits);
    let mut builder = h2::server::Builder::new();
    if let Some(size) = settings.header_table_size {
        builder.header_table_size(size);
    }
    if let Some(size) = settings.initial_window_size {
        builder.initial_window_size(size);
    }
    if let Some(size) = settings.max_frame_size {
        builder.max_frame_size(size);
    }
    if let Some(streams) = settings.max_concurrent_streams {
        builder.max_concurrent_streams(streams);
    }
    if let Some(size) = settings.max_header_list_size {
        builder.max_header_list_size(size);
    }
    if settings.enable_connect_protocol == Some(true) {
        builder.enable_connect_protocol();
    }
    builder
}

/// One accepted connection: its TLS handshake, for a secure server, then its session.
async fn accepted(
    shared: Arc<Shared>,
    tls: Option<TlsAcceptor>,
    socket: net::Stream,
    remote: SocketAddr,
    closing: watch::Receiver<bool>,
) {
    let Some(tls) = tls else {
        return session(shared, socket, remote, closing).await;
    };
    match tls_config::accept(&tls, socket, shared.handshake_timeout).await {
        Ok(socket) => session(shared, socket, remote, closing).await,
        // As in Node, a failed TLS handshake is that client's error and not a session's.
        Err(error) => tracing::debug!(%remote, error = error.message, "jco:node http2 TLS handshake failed"),
    }
}

/// One session: every stream the peer opens is answered by the guest, until the peer leaves or,
/// once `closing` says the server closed, until the streams it already has are answered.
pub(super) async fn session<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    shared: Arc<Shared>,
    socket: S,
    remote: SocketAddr,
    mut closing: watch::Receiver<bool>,
) {
    let handshake = builder(&lock(&shared.settings), &shared.limits).handshake::<_, Bytes>(socket);
    let session_id = shared.next_session.fetch_add(1, Ordering::SeqCst) + 1;
    let mut connection = match tokio::time::timeout(shared.handshake_timeout, handshake).await {
        Ok(Ok(connection)) => connection,
        Ok(Err(error)) => return shared.report(error).await,
        Err(_) => return,
    };

    // The streams being answered end with the session: dropping the set aborts them.
    let mut streams = JoinSet::new();
    let stream_closing = closing.clone();
    let mut open = true;
    loop {
        let next = tokio::select! {
            next = connection.accept() => next,
            // A server that is dropped rather than closed aborts this task instead.
            _ = async { closing.wait_for(|closed| *closed).await.is_ok() }, if open => {
                open = false;
                connection.graceful_shutdown();
                continue;
            }
            Some(_) = streams.join_next() => continue,
        };
        match next {
            Some(Ok((request, respond))) => {
                streams.spawn(answer(shared.clone(), session_id, remote, request, respond, stream_closing.clone()));
            }
            Some(Err(error)) => return shared.report(error).await,
            None => return,
        }
    }
}

/// What goes back on a stream.
struct Outgoing {
    head: ::http::Response<()>,
    body: Vec<u8>,
    trailers: Option<::http::HeaderMap>,
}

impl Outgoing {
    /// The guest's answer, refused as Node's `respond` refuses what HTTP/2 cannot carry.
    fn new(headers: &[Header], trailers: &[Header], body: Vec<u8>) -> Result<Self, NodeError> {
        let status = match pseudo(headers, ":status") {
            None => ::http::StatusCode::OK,
            Some(status) => std::str::from_utf8(status)
                .ok()
                .and_then(|status| status.parse::<u16>().ok())
                .filter(|status| (200..=599).contains(status))
                .and_then(|status| ::http::StatusCode::from_u16(status).ok())
                .ok_or_else(|| {
                    let status = String::from_utf8_lossy(status);
                    coded("ERR_HTTP2_STATUS_INVALID", format!("Invalid status code: {status}"))
                })?,
        };
        let mut head = ::http::Response::new(());
        *head.status_mut() = status;
        *head.headers_mut() = header_map(headers)?;
        let trailers = if trailers.is_empty() { None } else { Some(header_map(trailers)?) };
        Ok(Self { head, body, trailers })
    }

    /// As Jco's provider answers for a listener that throws.
    fn failure(message: String) -> Self {
        let mut head = ::http::Response::new(());
        *head.status_mut() = ::http::StatusCode::INTERNAL_SERVER_ERROR;
        head.headers_mut()
            .insert(::http::header::CONTENT_TYPE, ::http::HeaderValue::from_static("text/plain; charset=utf-8"));
        Self { head, body: message.into_bytes(), trailers: None }
    }

    async fn send(self, respond: &mut SendResponse<Bytes>) -> Result<(), h2::Error> {
        let end = self.body.is_empty() && self.trailers.is_none();
        let mut stream = respond.send_response(self.head, end)?;
        if end {
            return Ok(());
        }
        send_all(&mut stream, self.body, self.trailers.is_none()).await?;
        match self.trailers {
            Some(trailers) => stream.send_trailers(trailers),
            None => Ok(()),
        }
    }
}

/// The request's fields as Node's raw headers list them: pseudo-headers first.
fn request_headers(parts: &::http::request::Parts) -> Vec<Header> {
    let field = |name: &str, value: &str| Header { name: name.into(), value: value.as_bytes().to_vec() };
    let mut headers = vec![field(":method", parts.method.as_str())];
    if let Some(path) = parts.uri.path_and_query() {
        headers.push(field(":path", path.as_str()));
    }
    if let Some(scheme) = parts.uri.scheme_str() {
        headers.push(field(":scheme", scheme));
    }
    if let Some(authority) = parts.uri.authority() {
        headers.push(field(":authority", authority.as_str()));
    }
    headers.extend(fields_of(&parts.headers));
    headers
}

/// One stream: buffer its request, have the guest answer it, send the answer.
async fn answer(
    shared: Arc<Shared>,
    session_id: u32,
    remote: SocketAddr,
    request: ::http::Request<RecvStream>,
    mut respond: SendResponse<Bytes>,
    closing: watch::Receiver<bool>,
) {
    // Buffer the request, within the server's limits.
    let id = respond.stream_id().as_u32();
    let (parts, body) = request.into_parts();
    let body = match read_body(body, shared.limits.max_body_size, Some(&shared.buffered)).await {
        Ok(body) => body,
        // What Node answers a peer that makes a session hold too much.
        Err(BodyError::TooLarge) => return respond.send_reset(h2::Reason::ENHANCE_YOUR_CALM),
        Err(BodyError::Protocol(_)) => return,
    };

    // A server that closed while the request arrived has released its listener: say so in the
    // way that tells the client nothing was processed, rather than answer for the guest.
    if *closing.borrow() {
        return respond.send_reset(h2::Reason::REFUSED_STREAM);
    }

    // Hand it to the guest and wait for the answer.
    let (reply, answered) = oneshot::channel();
    let incoming = IncomingStream {
        listener: shared.listener,
        session_id,
        id,
        headers: request_headers(&parts),
        body: body.data,
        remote: Some(remote),
        reply,
        _reserved: body.reserved,
    };
    if shared.jobs.deliver(Job::Http2Stream(Box::new(incoming))).await.is_err() {
        return;
    }
    let Ok(reply) = answered.await else { return };

    // Send it, or a 500 saying why it cannot be sent.
    let outgoing = reply
        .and_then(|(headers, trailers, body)| {
            Outgoing::new(&headers, &trailers, body).map_err(|refused| refused.message)
        })
        .unwrap_or_else(Outgoing::failure);
    let _ = outgoing.send(&mut respond).await;
}

fn tcp_address(address: SocketAddr) -> ServerAddress {
    ServerAddress::Tcp(TcpAddress {
        address: address.ip().to_string(),
        family: net::family(address).into(),
        port: address.port(),
    })
}

/// A listening socket's accept loop and the signal that closes the sessions it started.
struct Listening {
    address: ServerAddress,
    closing: watch::Sender<bool>,
    _accept: Task<()>,
}

pub struct Http2Server {
    shared: Arc<Shared>,
    secure: bool,
    /// The secure context the server was constructed with, for `secure` servers.
    context: Option<Arc<SecureContext>>,
    listening: Option<Listening>,
    /// Every session still open, from this and earlier calls to `listen`.
    sessions: Arc<Mutex<JoinSet<()>>>,
}

impl Drop for Http2Server {
    fn drop(&mut self) {
        self.stop();
        lock(&self.sessions).abort_all();
    }
}

impl Http2Server {
    pub(super) fn new(shared: Shared, secure: bool, context: Option<Arc<SecureContext>>) -> Self {
        Self { shared: Arc::new(shared), secure, context, listening: None, sessions: Arc::default() }
    }

    /// The TLS setup of a secure server, which takes the `tls` grant (`granted`) and a context.
    fn tls(&self, granted: bool) -> Result<Option<TlsAcceptor>, NodeError> {
        if !self.secure {
            return Ok(None);
        }
        let context = self.context.as_deref().filter(|_| granted).ok_or_else(tls_required)?;
        let acceptor = tls_config::server(context, &[b"h2"])?;
        Ok(Some(acceptor))
    }

    /// Serve the connections `listener` accepts until [`stop`](Self::stop).
    pub(super) fn listen_on(&mut self, mut listener: net::Acceptor, tls: Option<TlsAcceptor>, address: SocketAddr) {
        let (closing, closed) = watch::channel(false);
        let shared = self.shared.clone();
        let sessions = self.sessions.clone();
        let accept = tokio::spawn(async move {
            loop {
                // A session's slot before its socket: at the cap, connections wait in the backlog.
                let Ok(slot) = shared.slots.clone().acquire_owned().await else { return };
                let failed = |error: &std::io::Error| {
                    tracing::warn!(%error, "jco:node http2 server cannot accept connections");
                };
                let (socket, remote) = listener.accept(failed).await;
                let _ = socket.set_nodelay(true);
                let session = accepted(shared.clone(), tls.clone(), socket, remote, closed.clone());

                // Track the session, forgetting the ones that have ended.
                let mut sessions = lock(&sessions);
                while sessions.try_join_next().is_some() {}
                sessions.spawn(async move {
                    session.await;
                    drop(slot);
                });
            }
        });
        self.listening = Some(Listening { address: tcp_address(address), closing, _accept: Task(accept) });
    }

    /// Stop listening and have the guest's listeners released. Open sessions take no new streams
    /// and end once the ones the guest already has are answered. Returns whether it was listening.
    pub(super) fn stop(&mut self) -> bool {
        let Some(listening) = self.listening.take() else { return false };
        listening.closing.send_replace(true);
        let shared = &self.shared;
        let _ = shared.jobs.send(Job::Http2Retire { listener: shared.listener, error_listener: shared.error_listener });
        true
    }
}

impl HostServer for NodeView<'_> {
    async fn new(
        &mut self,
        options: ServerOptions,
        listener: u32,
        error_listener: u32,
    ) -> wasmtime::Result<Resource<Http2Server>> {
        // A constructor cannot refuse: a server made without the grant is refused at `listen`,
        // the only place it touches the network.
        // Jco releases the secure context as soon as the server is constructed, so it is
        // resolved now rather than at `listen`.
        let context = options.tls_context.and_then(|id| self.secure_context(id));
        let limits = &self.node.limits;
        let (jobs, handshake_timeout) = (self.node.jobs.clone(), limits.tls.handshake_timeout());
        let shared = Shared::new(listener, error_listener, jobs, options.settings, &limits.http2, handshake_timeout);
        Ok(self.table.push(Http2Server::new(shared, options.secure, context))?)
    }

    async fn listen(&mut self, self_: Resource<Http2Server>, options: ListenOptions) -> Http2Result<ServerAddress> {
        require!(self, Capability::Http2);

        // Refuse what cannot be served before binding anything.
        let server = self.table.get(&self_)?;
        let tls = match server.tls(self.node.allows(Capability::Tls)) {
            Ok(tls) => tls,
            Err(error) => return Ok(Err(error.into())),
        };
        if server.listening.is_some() {
            let message = "Listen method has been called more than once without closing.";
            return Ok(Err(coded("ERR_SERVER_ALREADY_LISTEN", message).into()));
        }
        if let Some(path) = options.path {
            let unsupported = NodeError::unsupported(&format!("listening on the pipe {path}"), "use a TCP port");
            return Ok(Err(unsupported.into()));
        }

        // Bind, then serve.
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
            Ok(address) => address,
            Err(error) => return Ok(Err(net::socket_error(&error, "listen", None).into())),
        };
        self.table.get_mut(&self_)?.listen_on(listener, tls, address);
        Ok(Ok(tcp_address(address)))
    }

    async fn close(&mut self, self_: Resource<Http2Server>) -> Http2Result<bool> {
        Ok(Ok(self.table.get_mut(&self_)?.stop()))
    }

    async fn address(&mut self, self_: Resource<Http2Server>) -> wasmtime::Result<Option<ServerAddress>> {
        Ok(self.table.get(&self_)?.listening.as_ref().map(|listening| listening.address.clone()))
    }

    async fn update_settings(&mut self, self_: Resource<Http2Server>, settings: Http2Settings) -> Http2Result<()> {
        // New sessions use them; h2 does not renegotiate settings on open ones.
        *lock(&self.table.get(&self_)?.shared.settings) = settings;
        Ok(Ok(()))
    }

    async fn ref_(&mut self, _self_: Resource<Http2Server>) -> wasmtime::Result<()> {
        Ok(())
    }

    async fn unref(&mut self, _self_: Resource<Http2Server>) -> wasmtime::Result<()> {
        Ok(())
    }

    async fn drop(&mut self, rep: Resource<Http2Server>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
