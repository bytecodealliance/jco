//! One server connection: read a request within the server's limits, hand it to the guest, and
//! write the answer as Node's `ServerResponse` would.
//!
//! A peer is given no more than Node gives it: `headersTimeout` to send a head,
//! `requestTimeout` to send the whole request, `keepAliveTimeout` between requests, and a body
//! no larger than the host is willing to buffer. A request that breaks a limit or the protocol
//! is answered the way Node's `socketOnError` answers it and the connection is closed.

use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt as _},
    sync::oneshot,
    time::Instant,
};

use crate::{
    bindings::jco::node::http::ServerOptions,
    callbacks::{Job, JobSender},
    limits::HttpLimits,
};

use super::{
    connection::{Asked, ConnectionShared, Write},
    response::{Exchange, Reply, respond},
    upgrade::{Offer, offer, tunnel},
    wire::{self, Header},
};

/// A request on its way to the guest's listener.
pub struct IncomingRequest {
    pub(crate) listener: u32,
    pub(crate) method: String,
    pub(crate) url: String,
    pub(crate) http_version: String,
    pub(crate) headers: Vec<Header>,
    pub(crate) body: Vec<u8>,
    pub(crate) remote: Option<SocketAddr>,
    pub(crate) connection: Arc<ConnectionShared>,
    pub(crate) reply: oneshot::Sender<Reply>,
}

/// What a server allows each of its connections, from its options, Node's defaults and the
/// host's limits.
pub(super) struct Limits {
    /// How long a head may take to arrive: `headersTimeout`.
    pub headers: Option<Duration>,
    /// How long a whole request may take to arrive: `requestTimeout`.
    pub request: Option<Duration>,
    /// How long a connection may sit between requests: `keepAliveTimeout`, plus the
    /// `keepAliveTimeoutBuffer` that keeps the server from closing just as a client reuses it.
    pub idle: Option<Duration>,
    /// The seconds `Keep-Alive: timeout=` tells a client; 0 leaves the header out.
    pub advertised_idle: u64,
    /// A head: `maxHeaderSize`, or the host's.
    pub max_header_size: usize,
    /// The host's own bounds, which no option moves.
    pub host: HttpLimits,
    /// Whether an HTTP/1.1 request without `Host` is refused: `requireHostHeader`.
    pub require_host: bool,
}

impl Limits {
    pub(super) fn new(options: &ServerOptions, host: &HttpLimits) -> Self {
        // Node reads 0 as "no timeout" for each of these.
        let timeout = |given: Option<u32>, default: u32| match given.unwrap_or(default) {
            0 => None,
            milliseconds => Some(Duration::from_millis(u64::from(milliseconds))),
        };
        let keep_alive = timeout(options.keep_alive_timeout, 5_000);
        let buffer = Duration::from_millis(u64::from(options.keep_alive_timeout_buffer.unwrap_or(1_000)));

        Self {
            headers: timeout(options.headers_timeout, 60_000),
            request: timeout(options.request_timeout, 300_000),
            idle: keep_alive.map(|limit| limit + buffer),
            advertised_idle: keep_alive.map_or(0, |limit| limit.as_secs()),
            // A head is buffered like a body, so a guest cannot ask for more of one than of the other.
            max_header_size: match options.max_header_size {
                None | Some(0) => host.max_header_size,
                Some(size) => (size as usize).min(host.max_body_size),
            },
            host: host.clone(),
            require_host: options.require_host_header.unwrap_or(true),
        }
    }
}

/// What a connection needs of the server it was accepted by.
pub(super) struct Served<'a> {
    pub listener: u32,
    pub jobs: &'a JobSender,
    pub limits: &'a Limits,
    /// Set while no request is being read or answered, for `closeIdleConnections`.
    pub idle: &'a AtomicBool,
    /// Set once the server stops listening: the request in progress is the connection's last.
    pub closing: &'a AtomicBool,
    /// A handle on the connection's descriptor, for the socket options a guest sets through
    /// its `connection`; `None` where there is no descriptor to set them on.
    pub socket: Option<&'a socket2::Socket>,
}

/// Why a request was turned away before the guest saw it.
enum Rejection {
    /// The peer is gone, or cannot be answered.
    Closed,
    /// Answered with this status line, as Node answers a `clientError`.
    Status(&'static str),
}

const BAD_REQUEST: Rejection = Rejection::Status("400 Bad Request");
const REQUEST_TIMEOUT: Rejection = Rejection::Status("408 Request Timeout");
const PAYLOAD_TOO_LARGE: Rejection = Rejection::Status("413 Payload Too Large");
const HEADERS_TOO_LARGE: Rejection = Rejection::Status("431 Request Header Fields Too Large");

impl From<wire::Error> for Rejection {
    fn from(error: wire::Error) -> Self {
        match error {
            wire::Error::Io(_) => Rejection::Closed,
            wire::Error::Invalid { .. } => BAD_REQUEST,
            wire::Error::HeaderOverflow => HEADERS_TOO_LARGE,
            wire::Error::TooLarge => PAYLOAD_TOO_LARGE,
        }
    }
}

impl From<std::io::Error> for Rejection {
    fn from(_: std::io::Error) -> Self {
        Rejection::Closed
    }
}

/// `work`, unless `limit` passes first, counted from `since`.
async fn within<T>(since: Instant, limit: Option<Duration>, work: impl Future<Output = T>) -> Option<T> {
    match limit {
        Some(limit) => tokio::time::timeout_at(since + limit, work).await.ok(),
        None => Some(work.await),
    }
}

/// Serve one connection, opened at `opened`, until it closes or stops being kept alive.
pub(super) async fn serve<S: AsyncRead + AsyncWrite + Unpin>(
    served: Served<'_>,
    stream: S,
    remote: Option<SocketAddr>,
    opened: Instant,
) {
    let limits = served.limits;
    let (read, mut write) = tokio::io::split(stream);
    let mut reader = wire::Reader::new(read, &limits.host);
    let mut first = true;

    loop {
        // Between requests. Node gives the first request's head `headersTimeout` from the moment
        // the connection opens, and answers 408 when it runs out; a connection kept alive is
        // simply closed after `keepAliveTimeout`.
        served.idle.store(true, Ordering::SeqCst);
        let (since, limit) = if first { (opened, limits.headers) } else { (Instant::now(), limits.idle) };
        match within(since, limit, reader.ready()).await {
            Some(Ok(true)) => {}
            None if first => return reject(&mut write, REQUEST_TIMEOUT).await,
            _ => return,
        }
        served.idle.store(false, Ordering::SeqCst);

        // The request's head, and like all of the request within `requestTimeout` of its start.
        let started = if first { opened } else { Instant::now() };
        first = false;
        let received = within(started, limits.request, receive_head(&mut reader, limits, started)).await;
        let (head, framing) = match received.unwrap_or(Err(REQUEST_TIMEOUT)) {
            Ok(request) => request,
            Err(rejection) => return reject(&mut write, rejection).await,
        };

        // What the head says about the rest of the exchange, before it goes to the guest.
        let exchange = Exchange {
            head_only: head.method.eq_ignore_ascii_case("HEAD"),
            minor: head.minor,
            keep_alive: wire::keep_alive(head.minor, &head.headers),
            advertised_idle: limits.advertised_idle,
        };
        let (upgrades, expects_continue) = (wire::upgrades(&head.headers), wire::wants_continue(&head.headers));
        let (connection, mut asked) = ConnectionShared::new(&limits.host);
        let (reply, answer) = oneshot::channel();
        let mut request = IncomingRequest {
            listener: served.listener,
            method: head.method,
            url: head.target,
            http_version: format!("1.{}", head.minor),
            headers: head.headers,
            body: Vec::new(),
            remote,
            connection: connection.clone(),
            reply,
        };

        // A request to switch protocols is the guest's to take, socket and all, before any body
        // is read: what follows the head belongs to the new protocol. If the guest has no use
        // for it, it is a request like any other, as it is to a Node server nobody listens for
        // `upgrade` on.
        if upgrades {
            request = match offer(served.jobs, request, reader.buffered().to_vec()).await {
                Offer::Accepted => return tunnel(&served, reader.into_inner(), write, &connection, asked).await,
                Offer::Declined(request) => request,
                Offer::Gone => return,
            };
        }

        // The body, then to the guest, and back.
        let body = receive_body(&mut reader, &mut write, limits, framing, expects_continue);
        request.body = match within(started, limits.request, body).await.unwrap_or(Err(REQUEST_TIMEOUT)) {
            Ok(body) => body,
            Err(rejection) => return reject(&mut write, rejection).await,
        };
        if served.jobs.deliver(Job::HttpRequest(Box::new(request))).await.is_err() {
            // The instance is gone, and with it anyone who could answer.
            return;
        }
        let Some(reply) = answered(&mut write, answer, &connection, &mut asked, served.socket).await else {
            let _ = write.shutdown().await;
            return;
        };

        // A server that stopped listening while the guest worked lets this response finish and
        // says it is the last, as Node does for the connections `close()` finds active.
        let exchange =
            Exchange { keep_alive: exchange.keep_alive && !served.closing.load(Ordering::SeqCst), ..exchange };
        let reusable = respond(&mut write, reply, &exchange).await;
        if !reusable || served.closing.load(Ordering::SeqCst) {
            let _ = write.shutdown().await;
            return;
        }
    }
}

/// Read one request's head, within `headersTimeout` of `started`, and how it frames its body.
async fn receive_head<R: AsyncRead + Unpin>(
    reader: &mut wire::Reader<R>,
    limits: &Limits,
    started: Instant,
) -> Result<(wire::RequestHead, wire::Framing), Rejection> {
    let head =
        within(started, limits.headers, reader.request_head(limits.max_header_size)).await.ok_or(REQUEST_TIMEOUT)??;
    if limits.require_host && head.minor >= 1 && wire::header(&head.headers, "host").is_none() {
        return Err(BAD_REQUEST);
    }
    let framing = wire::request_framing(&head.headers)?;
    Ok((head, framing))
}

/// Read the body `framing` describes, after telling a client that waits to be asked for it.
async fn receive_body<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    reader: &mut wire::Reader<R>,
    write: &mut W,
    limits: &Limits,
    framing: wire::Framing,
    expects_continue: bool,
) -> Result<Vec<u8>, Rejection> {
    // Refuse a body that announces itself as too long before asking for it.
    if matches!(framing, wire::Framing::Length(length) if length > limits.host.max_body_size as u64) {
        return Err(PAYLOAD_TOO_LARGE);
    }
    if expects_continue {
        // Node answers `Expect: 100-continue` itself when no `checkContinue` listener exists.
        write.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
    }
    Ok(reader.body(framing, limits.host.max_body_size).await?)
}

/// Turn a request away as Node's `socketOnError` does, and close the connection.
async fn reject<W: AsyncWrite + Unpin>(write: &mut W, rejection: Rejection) {
    if let Rejection::Status(status) = rejection {
        let _ = write.write_all(format!("HTTP/1.1 {status}\r\nConnection: close\r\n\r\n").as_bytes()).await;
    }
    let _ = write.shutdown().await;
}

/// Wait for the guest's answer, writing through what it writes straight to the socket in the
/// meantime and setting the socket options it asks for. `None` when the guest destroyed or ended
/// the socket instead of answering.
async fn answered<W: AsyncWrite + Unpin>(
    write: &mut W,
    mut answer: oneshot::Receiver<Reply>,
    connection: &ConnectionShared,
    asked: &mut Asked,
    socket: Option<&socket2::Socket>,
) -> Option<Reply> {
    loop {
        tokio::select! {
            reply = &mut answer => {
                return Some(reply.unwrap_or_else(|_| Err("HTTP request was not answered".to_owned())));
            }
            () = connection.destroyed() => return None,
            Some(written) = asked.writes.recv() => {
                let Write::Data(data) = written else { return None };
                connection.taken(data.len());
                if write.write_all(&data).await.is_err() {
                    return None;
                }
            }
            Ok(()) = asked.settings.changed() => asked.settings.borrow_and_update().tune(socket),
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use tokio::{
        io::{AsyncReadExt as _, DuplexStream},
        sync::mpsc,
    };

    use super::{super::response::tests::response, *};

    pub(in crate::hosts::http) fn options() -> ServerOptions {
        ServerOptions {
            request_timeout: None,
            headers_timeout: None,
            keep_alive_timeout: None,
            keep_alive_timeout_buffer: None,
            connections_checking_interval: None,
            max_header_size: None,
            join_duplicate_headers: None,
            no_delay: None,
            require_host_header: None,
            keep_alive: None,
            keep_alive_initial_delay: None,
            reject_non_standard_body_writes: None,
            optimize_empty_requests: None,
            tls: None,
        }
    }

    #[test]
    fn limits_default_to_nodes() {
        let host = HttpLimits::default();
        let limits = Limits::new(&options(), &host);
        assert_eq!(limits.headers, Some(Duration::from_secs(60)));
        assert_eq!(limits.request, Some(Duration::from_secs(300)));
        assert_eq!((limits.idle, limits.advertised_idle), (Some(Duration::from_secs(6)), 5));
        assert_eq!((limits.max_header_size, limits.require_host), (16 * 1024, true));

        // 0 turns a timeout off, as it does in Node.
        let off = ServerOptions {
            headers_timeout: Some(0),
            request_timeout: Some(0),
            keep_alive_timeout: Some(0),
            max_header_size: Some(u32::MAX),
            ..options()
        };
        let limits = Limits::new(&off, &host);
        assert_eq!((limits.headers, limits.request, limits.idle, limits.advertised_idle), (None, None, None, 0));
        assert_eq!(limits.max_header_size, host.max_body_size);
    }

    /// A connection being served with `options`, as its peer sees it, and the server's side of it.
    pub(in crate::hosts::http) struct Peer {
        pub socket: DuplexStream,
        pub jobs: mpsc::UnboundedReceiver<crate::callbacks::Queued>,
        closing: Arc<AtomicBool>,
        idle: Arc<AtomicBool>,
        pub task: tokio::task::JoinHandle<()>,
    }

    impl Peer {
        pub fn connect(options: ServerOptions) -> Self {
            let (socket, theirs) = tokio::io::duplex(64 * 1024);
            let (sender, jobs) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
            let (closing, idle) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(true)));
            let (task_closing, task_idle) = (closing.clone(), idle.clone());
            let task = tokio::spawn(async move {
                let host = HttpLimits { max_body_size: 64, ..HttpLimits::default() };
                let limits = Limits::new(&options, &host);
                let served = Served {
                    listener: 7,
                    jobs: &sender,
                    limits: &limits,
                    idle: &task_idle,
                    closing: &task_closing,
                    socket: None,
                };
                serve(served, theirs, None, Instant::now()).await;
            });
            Self { socket, jobs, closing, idle, task }
        }

        pub async fn send(&mut self, bytes: &[u8]) {
            self.socket.write_all(bytes).await.unwrap();
        }

        /// What the server queues for the guest next.
        pub async fn job(&mut self) -> Job {
            self.jobs.recv().await.map(crate::callbacks::Queued::into_job).expect("the server is gone")
        }

        /// The request the server hands the guest next.
        pub async fn request(&mut self) -> IncomingRequest {
            match self.job().await {
                Job::HttpRequest(request) => *request,
                _ => panic!("the server should have delivered a request"),
            }
        }

        /// Everything the server writes until it closes the connection.
        pub async fn rest(mut self) -> String {
            let mut received = Vec::new();
            self.socket.read_to_end(&mut received).await.unwrap();
            self.task.await.unwrap();
            String::from_utf8(received).unwrap()
        }

        /// What the server has written so far, at least `length` bytes of it.
        pub async fn read(&mut self, length: usize) -> String {
            let mut received = vec![0; length];
            self.socket.read_exact(&mut received).await.unwrap();
            String::from_utf8(received).unwrap()
        }
    }

    const QUICK: Duration = Duration::from_millis(60);

    /// Options with one timeout set to [`QUICK`] and the others off, so only it can fire.
    fn only(set: impl FnOnce(&mut ServerOptions)) -> ServerOptions {
        let mut options = ServerOptions {
            headers_timeout: Some(0),
            request_timeout: Some(0),
            keep_alive_timeout: Some(0),
            ..options()
        };
        set(&mut options);
        options
    }

    #[tokio::test]
    async fn requests_are_served_and_the_connection_kept_alive() {
        let mut peer = Peer::connect(options());
        assert!(peer.idle.load(Ordering::SeqCst));
        peer.send(b"POST /a HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nhiGET /b HTTP/1.1\r\nHost: x\r\n\r\n")
            .await;

        let first = peer.request().await;
        assert_eq!((first.listener, first.method.as_str(), first.url.as_str()), (7, "POST", "/a"));
        assert_eq!((first.http_version.as_str(), first.body.as_slice()), ("1.1", &b"hi"[..]));
        assert!(!peer.idle.load(Ordering::SeqCst));
        let _ = first.reply.send(Ok(response(200, &[("Content-Length", "1")], "A")));

        let second = peer.request().await;
        assert_eq!(second.url, "/b");
        let _ = second.reply.send(Ok(response(200, &[("Content-Length", "1"), ("Connection", "close")], "B")));

        let text = peer.rest().await;
        assert_eq!(text.matches("HTTP/1.1 200 OK").count(), 2, "{text}");
        assert!(text.contains("Connection: close\r\n") && text.ends_with("\r\n\r\nB"), "{text}");
    }

    #[tokio::test]
    async fn malformed_requests_get_nodes_answers() {
        let cases: [(&[u8], &str); 6] = [
            (
                b"POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n",
                "400 Bad Request",
            ),
            (b"POST / HTTP/1.1\r\nHost: x\r\nContent-Length: +3\r\n\r\nabc", "400 Bad Request"),
            (b"GET / HTTP/1.1\r\n\r\n", "400 Bad Request"),
            (b"GET / HTTP/3.0\r\nHost: x\r\n\r\n", "400 Bad Request"),
            (b"POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 65\r\n\r\n", "413 Payload Too Large"),
            (b"POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n41\r\n", "413 Payload Too Large"),
        ];
        for (request, status) in cases {
            let mut peer = Peer::connect(options());
            peer.send(request).await;
            assert_eq!(peer.rest().await, format!("HTTP/1.1 {status}\r\nConnection: close\r\n\r\n"));
        }

        // A head past `maxHeaderSize`, complete or not.
        let mut peer = Peer::connect(ServerOptions { max_header_size: Some(64), ..options() });
        peer.send(format!("GET / HTTP/1.1\r\nHost: x\r\nX-Long: {}\r\n\r\n", "x".repeat(64)).as_bytes()).await;
        assert!(peer.rest().await.starts_with("HTTP/1.1 431 Request Header Fields Too Large\r\n"));

        // HTTP/1.0 has no `Host` to require, and `requireHostHeader: false` requires none.
        let mut peer = Peer::connect(options());
        peer.send(b"GET /old HTTP/1.0\r\n\r\n").await;
        assert_eq!(peer.request().await.http_version, "1.0");
        let mut peer = Peer::connect(ServerOptions { require_host_header: Some(false), ..options() });
        peer.send(b"GET /lax HTTP/1.1\r\n\r\n").await;
        assert_eq!(peer.request().await.url, "/lax");
    }

    #[tokio::test]
    async fn a_head_that_does_not_arrive_in_time_is_answered_408() {
        // Nothing sent at all, and a head that stalls half-way.
        for sent in [&b""[..], b"GET / HTTP/1.1\r\nHost:"] {
            let mut peer = Peer::connect(only(|options| options.headers_timeout = Some(QUICK.as_millis() as u32)));
            peer.send(sent).await;
            let started = Instant::now();
            assert_eq!(peer.rest().await, "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n");
            assert!(started.elapsed() >= QUICK / 2);
        }
    }

    #[tokio::test]
    async fn a_body_that_does_not_arrive_in_time_is_answered_408() {
        let mut peer = Peer::connect(only(|options| options.request_timeout = Some(QUICK.as_millis() as u32)));
        peer.send(b"POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nhalf").await;
        assert_eq!(peer.rest().await, "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n");
    }

    #[tokio::test]
    async fn an_idle_kept_alive_connection_is_closed_quietly() {
        let mut peer = Peer::connect(only(|options| {
            options.keep_alive_timeout = Some(QUICK.as_millis() as u32);
            options.keep_alive_timeout_buffer = Some(0);
        }));
        peer.send(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        let _ = peer.request().await.reply.send(Ok(response(204, &[], "")));

        // The response, then nothing but the close.
        let text = peer.rest().await;
        assert!(
            text.starts_with("HTTP/1.1 204 No Content\r\n") && text.ends_with("Connection: keep-alive\r\n\r\n"),
            "{text}"
        );
    }

    #[tokio::test]
    async fn a_closing_server_finishes_the_request_in_progress_and_no_more() {
        let mut peer = Peer::connect(options());
        peer.send(b"GET /a HTTP/1.1\r\nHost: x\r\n\r\nGET /b HTTP/1.1\r\nHost: x\r\n\r\n").await;
        let request = peer.request().await;

        // `close()` arrives while the guest is still working on the first request.
        peer.closing.store(true, Ordering::SeqCst);
        let _ = request.reply.send(Ok(response(200, &[("Content-Length", "2")], "ok")));
        assert_eq!(peer.rest().await.matches("HTTP/1.1 200 OK").count(), 1);
    }

    #[tokio::test]
    async fn a_guest_can_write_to_destroy_or_end_the_socket_instead_of_answering() {
        // Raw bytes go out ahead of the response.
        let mut peer = Peer::connect(options());
        peer.send(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        let request = peer.request().await;
        request.connection.write(b"HTTP/1.1 103 Early Hints\r\n\r\n".to_vec()).unwrap();
        assert_eq!(peer.read(28).await, "HTTP/1.1 103 Early Hints\r\n\r\n");

        // Destroyed: the connection closes with no response, not a 500.
        request.connection.destroy();
        assert_eq!(peer.rest().await, "");

        // A listener that goes away without answering is a failed one.
        let mut peer = Peer::connect(options());
        peer.send(b"GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
        drop(peer.request().await.reply);
        assert!(peer.rest().await.starts_with("HTTP/1.1 500 Internal Server Error\r\n"));
    }

    #[tokio::test]
    async fn a_connection_ends_with_its_instance() {
        let mut peer = Peer::connect(options());
        peer.jobs.close();
        peer.send(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(peer.rest().await, "");
    }
}
