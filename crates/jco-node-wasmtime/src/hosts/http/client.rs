//! `http.request`: one buffered exchange per request, on a connection of its own.
//!
//! The request is checked and serialized before anything touches the network, so what Node
//! would throw from `setHeader` or `end` comes back from the call that made the request. The
//! response is held to Node's header limit and to the host's body limit, and to whatever
//! timeouts the guest set; Node sets none of its own on a client.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt as _},
    task::JoinHandle,
};
use wash_runtime::wasmtime::{self, component::Resource};

use crate::{
    bindings::jco::node::http::{Error, Header, Host, HostClientRequest, RequestOptions, Response},
    errno::NodeError,
    hosts::{
        net::{self, NetworkPolicy},
        require,
        tls::SecureContext,
        tls_config::{self, ClientOptions},
    },
    limits::{HttpLimits, Limits},
    plugin::NodeView,
    state::{Capability, lock},
};

use super::{
    HttpResult,
    connection::{ConnectionShared, HttpConnection},
    encode::{self, Declared},
    wire,
};

/// A connection `exchange` speaks HTTP/1.1 over: plain TCP or TLS.
trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<S: AsyncRead + AsyncWrite + Unpin + Send> Stream for S {}

fn fields(headers: &[Header]) -> Vec<wire::Header> {
    headers.iter().map(|header| (header.name.clone(), header.value.clone())).collect()
}

fn to_fields(headers: Vec<wire::Header>) -> Vec<Header> {
    headers.into_iter().map(|(name, value)| Header { name, value }).collect()
}

/// A request that passed Node's checks, ready to send.
struct Prepared {
    options: RequestOptions,
    /// The head and the body, framed as the headers say.
    message: Vec<u8>,
    /// The secure context of an `https` request.
    context: Option<Arc<SecureContext>>,
}

/// The request as it goes on the wire, with the headers Node's agent and `end()` add.
fn serialize(options: &RequestOptions) -> Result<Vec<u8>, NodeError> {
    let start_line = encode::request_line(&options.method, &options.path_with_query)?;
    let mut headers = fields(&options.headers);
    if wire::header(&headers, "connection").is_none() {
        // Node's global agent keeps connections alive since v19.
        headers.push(("Connection".into(), b"keep-alive".to_vec()));
    }

    // The body in the framing the headers declare: a server must find it ending where they say.
    let mut body = Vec::new();
    match encode::declared(&mut headers)? {
        Declared::Chunked => {
            encode::chunk(&mut body, &options.body);
            body.extend_from_slice(encode::LAST_CHUNK);
        }
        // A request cannot end with the connection, so nothing would delimit this body.
        Declared::Unframed => {
            return Err(NodeError::coded(
                "TypeError",
                "ERR_INVALID_ARG_VALUE",
                "The Transfer-Encoding of a request must end with chunked",
            ));
        }
        Declared::Length(length) if length != options.body.len() as u64 => {
            return Err(NodeError::coded(
                "Error",
                "ERR_HTTP_CONTENT_LENGTH_MISMATCH",
                format!(
                    "Response body's content-length of {} byte(s) does not match the content-length of {length} byte(s) set in header",
                    options.body.len()
                ),
            ));
        }
        Declared::Length(_) => body.extend_from_slice(&options.body),
        Declared::Nothing => {
            if !options.body.is_empty() {
                headers.push(("Content-Length".into(), options.body.len().to_string().into_bytes()));
            }
            body.extend_from_slice(&options.body);
        }
    }

    let mut message = encode::head(start_line, &headers)?;
    message.append(&mut body);
    Ok(message)
}

/// A response that could not be read, as Node's parser and sockets report it; `max_body_size`
/// is what the host buffers of one.
fn read_error(error: wire::Error, peer: Option<SocketAddr>, max_body_size: usize) -> NodeError {
    match error {
        wire::Error::Io(error) => net::socket_error(&error, "read", peer),
        wire::Error::Invalid { code, reason } => NodeError::coded("Error", code, format!("Parse Error: {reason}")),
        wire::Error::HeaderOverflow => NodeError::coded("Error", "HPE_HEADER_OVERFLOW", "Parse Error: Header overflow"),
        // The response is one buffer by the time the guest sees it.
        wire::Error::TooLarge => NodeError::coded(
            "RangeError",
            "ERR_BUFFER_TOO_LARGE",
            format!("Cannot create a Buffer larger than {max_body_size} bytes"),
        ),
    }
}

/// Read part of a response, failing as a timed-out `stage` of the request after `limit`
/// milliseconds: Jco's `HTTP request timed out` and `HTTP read timed out`.
async fn timed<T>(
    limit: Option<u32>,
    stage: &str,
    peer: Option<SocketAddr>,
    max_body_size: usize,
    work: impl Future<Output = Result<T, wire::Error>>,
) -> Result<T, NodeError> {
    match net::with_timeout(limit, stage, async { Ok(work.await) }).await {
        Ok(read) => read.map_err(|error| read_error(error, peer, max_body_size)),
        Err(timeout) => Err(net::socket_error(&timeout, stage, None)),
    }
}

/// Connect to the request's authority, with TLS for an `https` request.
async fn open(
    policy: &NetworkPolicy,
    prepared: &Prepared,
    handshake_timeout: Duration,
) -> Result<(Box<dyn Stream>, Option<SocketAddr>), NodeError> {
    let options = &prepared.options;
    let secure = prepared.context.is_some();
    let (host, port) = net::split_authority(&options.authority, if secure { 443 } else { 80 });
    let addresses = net::resolve(policy, &host, port).await?;
    let tcp = net::connect(policy, &addresses, options.connect_timeout_ms).await?;
    let peer = tcp.peer_addr().ok();
    let _ = tcp.set_nodelay(true);
    let Some(context) = &prepared.context else { return Ok((Box::new(tcp), peer)) };

    // The handshake is part of connecting, as far as the guest's connect timeout goes; without
    // one it still ends at Node's `handshakeTimeout`.
    let tls = ClientOptions { alpn: vec![b"http/1.1".to_vec()], ..ClientOptions::default() };
    let setup = tls_config::client_setup(Some(context), &host, &tls)?;
    let handshake = async { Ok(setup.connect(tcp, handshake_timeout).await) };
    match net::with_timeout(options.connect_timeout_ms, "connect", handshake).await {
        Ok(stream) => Ok((Box::new(stream?), peer)),
        Err(timeout) => Err(net::socket_error(&timeout, "connect", None)),
    }
}

/// Send the request and read the whole response, within the guest's timeouts.
async fn converse(
    stream: Box<dyn Stream>,
    prepared: &Prepared,
    peer: Option<SocketAddr>,
    limits: &HttpLimits,
) -> Result<Response, NodeError> {
    let options = &prepared.options;
    let max_body_size = limits.max_body_size;
    let (read, mut write) = tokio::io::split(stream);
    write.write_all(&prepared.message).await.map_err(|error| net::socket_error(&error, "write", peer))?;
    let mut reader = wire::Reader::new(read, limits);

    // Informational responses other than a protocol switch precede the real one. Each is a head
    // within the header limit, read and dropped.
    let first_byte = timed(options.first_byte_timeout_ms, "request", peer, max_body_size, async {
        loop {
            match reader.response_head(limits.max_header_size).await {
                Ok(head) if (100..200).contains(&head.status) && head.status != 101 => {}
                head => return head,
            }
        }
    });
    let head = first_byte.await?;

    let mut framing =
        wire::response_framing(&options.method, &head).map_err(|error| read_error(error, peer, max_body_size))?;
    let mut body = Vec::new();
    loop {
        let room = max_body_size - body.len();
        let reading = reader.body_chunk(&mut framing, room);
        let chunk = timed(options.between_bytes_timeout_ms, "read", peer, max_body_size, reading);
        match chunk.await? {
            Some(chunk) => body.extend_from_slice(&chunk),
            None => break,
        }
    }

    Ok(Response {
        status_code: head.status,
        status_message: head.reason,
        http_version: format!("1.{}", head.minor),
        headers: to_fields(head.headers),
        body,
    })
}

/// One buffered client exchange: what `http.request` does once the guest ends the request.
async fn exchange(
    policy: NetworkPolicy,
    prepared: Prepared,
    connection: Arc<ConnectionShared>,
    limits: Arc<Limits>,
) -> Result<Response, Error> {
    let work = async {
        let (stream, peer) = open(&policy, &prepared, limits.tls.handshake_timeout()).await?;
        converse(stream, &prepared, peer, &limits.http).await
    };
    let outcome = tokio::select! {
        result = work => result,
        () = connection.destroyed() => Err(NodeError::coded("Error", "ECONNRESET", "socket hang up")),
    };
    outcome.map_err(Into::into)
}

/// An `http.ClientRequest` the guest is still writing, or whose response it is waiting for.
pub struct ClientRequest {
    connection: Arc<ConnectionShared>,
    handed_out: bool,
    /// The options, until `finish` sends the request.
    pending: Option<RequestOptions>,
    result: Arc<Mutex<Option<Result<Response, Error>>>>,
    task: Option<JoinHandle<()>>,
}

impl Drop for ClientRequest {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

impl NodeView<'_> {
    /// Check a request as Node does before it sends one, and resolve its secure context. The
    /// guest releases the context when its call returns, so this cannot wait for the exchange.
    fn prepare(&self, options: RequestOptions) -> Result<Prepared, Error> {
        let context = match options.scheme.as_str() {
            "http" => None,
            "https" => Some(self.http_context(options.tls.as_ref())?),
            other => {
                let message = format!("Protocol \"{other}:\" not supported. Expected \"http:\"");
                return Err(NodeError::coded("TypeError", "ERR_INVALID_PROTOCOL", message).into());
            }
        };
        let message = serialize(&options)?;
        Ok(Prepared { options, message, context })
    }
}

impl HostClientRequest for NodeView<'_> {
    async fn new(&mut self, options: RequestOptions) -> wasmtime::Result<Resource<ClientRequest>> {
        self.node.require(Capability::Http)?;
        let (connection, _) = ConnectionShared::new(&self.node.limits.http);
        let request =
            ClientRequest { connection, handed_out: false, pending: Some(options), result: Arc::default(), task: None };
        Ok(self.table.push(request)?)
    }

    async fn socket(&mut self, self_: Resource<ClientRequest>) -> wasmtime::Result<Option<Resource<HttpConnection>>> {
        let request = self.table.get_mut(&self_)?;
        if request.handed_out {
            return Ok(None);
        }
        // The socket exists from the guest's point of view as soon as it asks; the connect itself
        // happens when the request is finished, as Node's agent assigns a socket before connecting.
        request.handed_out = true;
        let shared = request.connection.clone();
        Ok(Some(self.table.push(HttpConnection { shared })?))
    }

    async fn finish(
        &mut self,
        self_: Resource<ClientRequest>,
        headers: Vec<Header>,
        body: Vec<u8>,
    ) -> HttpResult<bool> {
        let request = self.table.get_mut(&self_)?;
        let Some(options) = request.pending.take() else {
            let error = NodeError::coded("Error", "ERR_STREAM_WRITE_AFTER_END", "write after end");
            return Ok(Err(error.into()));
        };
        let (result, connection) = (request.result.clone(), request.connection.clone());

        let prepared = match self.prepare(RequestOptions { headers, body, ..options }) {
            Ok(prepared) => prepared,
            Err(error) => return Ok(Err(error)),
        };
        let (policy, limits) = (self.node.network.clone(), self.node.limits.clone());
        let task = tokio::spawn(async move {
            let outcome = exchange(policy, prepared, connection, limits).await;
            *lock(&result) = Some(outcome);
        });
        self.table.get_mut(&self_)?.task = Some(task);
        Ok(Ok(true))
    }

    async fn response(&mut self, self_: Resource<ClientRequest>) -> HttpResult<Option<Response>> {
        let request = self.table.get_mut(&self_)?;
        let taken = lock(&request.result).take();
        Ok(taken.transpose())
    }

    async fn close(&mut self, self_: Resource<ClientRequest>) -> wasmtime::Result<()> {
        let request = self.table.get_mut(&self_)?;
        request.connection.destroy();
        if let Some(task) = request.task.take() {
            task.abort();
        }
        Ok(())
    }

    async fn drop(&mut self, rep: Resource<ClientRequest>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

impl Host for NodeView<'_> {
    async fn request(&mut self, options: RequestOptions) -> HttpResult<Response> {
        require!(self, Capability::Http);
        let prepared = match self.prepare(options) {
            Ok(prepared) => prepared,
            Err(error) => return Ok(Err(error)),
        };
        let (connection, _) = ConnectionShared::new(&self.node.limits.http);
        Ok(exchange(self.node.network.clone(), prepared, connection, self.node.limits.clone()).await)
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::AsyncReadExt as _;

    use super::*;

    fn options(method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> RequestOptions {
        RequestOptions {
            method: method.into(),
            scheme: "http".into(),
            authority: "example.test".into(),
            path_with_query: path.into(),
            headers: headers
                .iter()
                .map(|(name, value)| Header { name: (*name).into(), value: value.as_bytes().to_vec() })
                .collect(),
            body: body.as_bytes().to_vec(),
            connect_timeout_ms: None,
            first_byte_timeout_ms: None,
            between_bytes_timeout_ms: None,
            tls: None,
        }
    }

    fn serialized(method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> Result<String, String> {
        serialize(&options(method, path, headers, body))
            .map(|message| String::from_utf8(message).unwrap())
            .map_err(|error| error.code.unwrap_or_default())
    }

    /// What `converse` makes of a server that reads the request and sends `response`.
    async fn answered(request: RequestOptions, response: &'static [u8]) -> Result<Response, NodeError> {
        let (ours, mut theirs) = tokio::io::duplex(64 * 1024);
        let server = tokio::spawn(async move {
            let mut head = [0; 1024];
            let _ = theirs.read(&mut head).await;
            let _ = theirs.write_all(response).await;
        });
        let prepared = Prepared { message: serialize(&request).unwrap(), options: request, context: None };
        let outcome = converse(Box::new(ours), &prepared, None, &HttpLimits::default()).await;
        server.await.unwrap();
        outcome
    }

    fn get() -> RequestOptions {
        options("GET", "/", &[("Host", "example.test")], "")
    }

    #[test]
    fn requests_get_the_headers_node_adds() {
        assert_eq!(
            serialized("POST", "/items", &[("Host", "example.test")], "hello").unwrap(),
            "POST /items HTTP/1.1\r\nHost: example.test\r\nConnection: keep-alive\r\nContent-Length: 5\r\n\r\nhello"
        );
        assert_eq!(
            serialized("GET", "/", &[("connection", "close")], "").unwrap(),
            "GET / HTTP/1.1\r\nconnection: close\r\n\r\n"
        );
    }

    #[test]
    fn request_bodies_are_framed_as_their_headers_say() {
        // Chunked by the guest's choice: framed, and without a second opinion on the length.
        let headers = [("Transfer-Encoding", "chunked"), ("Content-Length", "5"), ("Connection", "close")];
        assert_eq!(
            serialized("POST", "/", &headers, "hello").unwrap(),
            "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n"
        );

        // A length that is not the body's, or a coding that leaves it undelimited.
        assert_eq!(
            serialized("POST", "/", &[("Content-Length", "3")], "hello").unwrap_err(),
            "ERR_HTTP_CONTENT_LENGTH_MISMATCH"
        );
        assert_eq!(serialized("POST", "/", &[("Content-Length", "+5")], "hello").unwrap_err(), "ERR_INVALID_ARG_VALUE");
        assert_eq!(
            serialized("POST", "/", &[("Transfer-Encoding", "gzip")], "hello").unwrap_err(),
            "ERR_INVALID_ARG_VALUE"
        );
    }

    #[test]
    fn requests_that_would_smuggle_a_second_one_are_refused() {
        let smuggled = "/ HTTP/1.1\r\nHost: internal\r\n\r\nGET /admin";
        assert_eq!(serialized("GET", smuggled, &[], "").unwrap_err(), "ERR_UNESCAPED_CHARACTERS");
        assert_eq!(serialized("GET\r\nX: y", "/", &[], "").unwrap_err(), "ERR_INVALID_HTTP_TOKEN");
        assert_eq!(serialized("GET", "/", &[("X-A", "b\r\nHost: internal")], "").unwrap_err(), "ERR_INVALID_CHAR");
        assert_eq!(serialized("GET", "/", &[("X-A\r\nHost", "internal")], "").unwrap_err(), "ERR_INVALID_HTTP_TOKEN");
    }

    #[tokio::test]
    async fn responses_are_read_whole() {
        let response =
            answered(get(), b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 Fine\r\nX-A: b\r\nContent-Length: 2\r\n\r\nok")
                .await
                .unwrap();
        assert_eq!((response.status_code, response.status_message.as_str()), (200, "Fine"));
        assert_eq!((response.http_version.as_str(), response.body.as_slice()), ("1.1", &b"ok"[..]));
        assert_eq!(response.headers[0].name, "X-A");

        let chunked = answered(get(), b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n")
            .await
            .unwrap();
        assert_eq!(chunked.body, b"ok");
    }

    #[tokio::test]
    async fn broken_responses_fail_with_nodes_parser_codes() {
        let cases: [(&[u8], &str); 5] = [
            (
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n",
                "HPE_UNEXPECTED_CONTENT_LENGTH",
            ),
            (b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\nok", "HPE_UNEXPECTED_CONTENT_LENGTH"),
            (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n+2\r\nok\r\n0\r\n\r\n", "HPE_INVALID_CHUNK_SIZE"),
            (b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nok", "ECONNRESET"),
            (b"", "ECONNRESET"),
        ];
        for (response, code) in cases {
            let error = answered(get(), response).await.unwrap_err();
            assert_eq!(error.code.as_deref(), Some(code), "{}", error.message);
        }
    }

    #[tokio::test]
    async fn a_response_past_the_limits_is_refused() {
        // A head longer than Node's `maxHeaderSize`.
        let long: &'static [u8] =
            format!("HTTP/1.1 200 OK\r\nX-Long: {}\r\n\r\n", "x".repeat(HttpLimits::default().max_header_size))
                .leak()
                .as_bytes();
        assert_eq!(answered(get(), long).await.unwrap_err().code.as_deref(), Some("HPE_HEADER_OVERFLOW"));

        // A body announced as longer than the host buffers: refused before it is read.
        let big: &'static [u8] =
            format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", HttpLimits::default().max_body_size + 1)
                .leak()
                .as_bytes();
        let error = answered(get(), big).await.unwrap_err();
        assert_eq!((error.name.as_str(), error.code.as_deref()), ("RangeError", Some("ERR_BUFFER_TOO_LARGE")));
    }

    #[tokio::test]
    async fn a_silent_server_runs_into_the_guests_timeouts() {
        let (ours, _theirs) = tokio::io::duplex(1024);
        let request = RequestOptions { first_byte_timeout_ms: Some(30), ..get() };
        let prepared = Prepared { message: serialize(&request).unwrap(), options: request, context: None };
        let error = converse(Box::new(ours), &prepared, None, &HttpLimits::default()).await.unwrap_err();
        assert_eq!((error.code.as_deref(), error.syscall.as_deref()), (Some("ETIMEDOUT"), Some("request")));

        // A body that stalls after its first bytes.
        let (ours, mut theirs) = tokio::io::duplex(1024);
        theirs.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\npart").await.unwrap();
        let request = RequestOptions { between_bytes_timeout_ms: Some(30), ..get() };
        let prepared = Prepared { message: serialize(&request).unwrap(), options: request, context: None };
        let error = converse(Box::new(ours), &prepared, None, &HttpLimits::default()).await.unwrap_err();
        assert_eq!((error.code.as_deref(), error.syscall.as_deref()), (Some("ETIMEDOUT"), Some("read")));
    }
}
