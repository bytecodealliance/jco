//! HTTP/2 client sessions and their request streams.
//!
//! A session owns its connection task, so the connection never outlives it: `destroy` and
//! dropping the session abort it, `close` lets it end by itself once the streams still open are
//! done.

use std::{sync::Arc, time::Instant};

use bytes::Bytes;
use h2::{SendStream, client::SendRequest};
use tokio::io::{AsyncRead, AsyncWrite};
use wash_runtime::wasmtime::{self, component::Resource};

use super::{
    BodyError, Http2Result, Task, coded, default_settings, effective, fields_of, header_map, protocol, pseudo,
    read_body, send_all, tls_required,
};
use crate::{
    bindings::jco::node::http2::{
        ClientOptions, Header, HostClientSession, HostClientStream, Http2Settings, PingResponse, RequestOptions,
        Response, SessionInfo, StreamState,
    },
    errno::NodeError,
    hosts::{
        net::{self, NetworkPolicy},
        tls_config::{self, ClientSetup},
    },
    limits::{Http2Limits, Limits},
    plugin::NodeView,
    state::Capability,
};

/// An established connection: the handles onto it and the task that drives it.
pub(super) struct Connected {
    send: SendRequest<Bytes>,
    ping: Option<h2::PingPong>,
    connection: Task<()>,
}

/// Where a session is in its life.
enum State {
    Connecting(Task<Result<Connected, NodeError>>),
    Open(Connected),
    /// Closed to new streams; the connection ends when the open ones are done.
    Closing(#[allow(dead_code, reason = "held so that the connection ends with the session")] Task<()>),
    Destroyed,
    Failed(NodeError),
}

pub struct ClientSession {
    encrypted: bool,
    scheme: ::http::uri::Scheme,
    authority: ::http::uri::Authority,
    settings: Http2Settings,
    state: State,
}

impl ClientSession {
    /// The connection, once established: `Err` if it could not be, or is no longer open.
    async fn connected(&mut self) -> Result<&mut Connected, NodeError> {
        // The attempt is awaited where it is: if this call is cancelled it stays owned by the
        // session, which aborts it when dropped.
        if let State::Connecting(attempt) = &mut self.state {
            self.state = match (&mut attempt.0).await {
                Ok(Ok(connected)) => State::Open(connected),
                Ok(Err(error)) => State::Failed(error),
                Err(_) => State::Failed(coded("ERR_HTTP2_ERROR", "the connection attempt was cancelled")),
            };
        }
        match &mut self.state {
            State::Open(connected) => Ok(connected),
            State::Failed(error) => Err(error.clone()),
            _ => Err(coded("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed")),
        }
    }

    /// Take no more streams. The connection is left to end by itself, which it does as soon as
    /// the streams still open are finished or dropped: nothing here waits for that, because the
    /// guest cannot finish a stream while it is inside this call.
    fn close(&mut self) {
        self.state = match std::mem::replace(&mut self.state, State::Destroyed) {
            State::Open(connected) => State::Closing(connected.connection),
            State::Connecting(_) => State::Destroyed,
            other => other,
        };
    }
}

/// Connect to `host`, holding the TCP connect and the TLS handshake each to the instance's
/// handshake timeout.
async fn connect(
    policy: NetworkPolicy,
    host: String,
    port: u16,
    settings: Http2Settings,
    tls: Option<ClientSetup>,
    limits: Arc<Limits>,
) -> Result<Connected, NodeError> {
    let timeout = limits.tls.handshake_timeout();
    let addresses = net::resolve(&policy, &host, port).await?;
    let socket = net::connect(&policy, &addresses, Some(timeout.as_millis() as u32)).await?;
    let _ = socket.set_nodelay(true);
    match tls {
        Some(tls) => handshake(tls.connect(socket, timeout).await?, &settings, &limits.http2).await,
        None => handshake(socket, &settings, &limits.http2).await,
    }
}

pub(super) async fn handshake<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    socket: S,
    settings: &Http2Settings,
    limits: &Http2Limits,
) -> Result<Connected, NodeError> {
    let settings = effective(settings, limits);
    let mut builder = h2::client::Builder::new();
    if let Some(size) = settings.initial_window_size {
        builder.initial_window_size(size);
    }
    if let Some(size) = settings.max_frame_size {
        builder.max_frame_size(size);
    }
    if let Some(size) = settings.header_table_size {
        builder.header_table_size(size);
    }
    if let Some(size) = settings.max_header_list_size {
        builder.max_header_list_size(size);
    }
    builder.enable_push(false);
    let (send, mut connection) = builder.handshake::<_, Bytes>(socket).await.map_err(protocol)?;
    let ping = connection.ping_pong();
    let connection = Task(tokio::spawn(async move {
        let _ = connection.await;
    }));
    Ok(Connected { send, ping, connection })
}

/// Whether the peer has closed or reset `stream`, so that nothing more can be sent on it.
fn peer_closed(stream: &mut SendStream<Bytes>) -> bool {
    stream.poll_reset(&mut std::task::Context::from_waker(std::task::Waker::noop())).is_ready()
}

pub struct ClientStream {
    id: u32,
    response: Option<h2::client::ResponseFuture>,
    send: Option<SendStream<Bytes>>,
    ended: bool,
    result: Option<Result<Response, NodeError>>,
}

impl ClientStream {
    /// Open a stream for `headers` on `connected`, where the session's own `scheme` and
    /// `authority` stand in for pseudo-headers the request leaves out.
    pub(super) async fn open(
        connected: &mut Connected,
        scheme: &::http::uri::Scheme,
        authority: &::http::uri::Authority,
        headers: &[Header],
        end: bool,
    ) -> Result<Self, NodeError> {
        // Build the request from the pseudo-headers and the fields.
        let text = |name: &str| pseudo(headers, name).map(|value| String::from_utf8_lossy(value).into_owned());
        let method = ::http::Method::from_bytes(pseudo(headers, ":method").unwrap_or(b"GET"))
            .map_err(|_| coded("ERR_HTTP2_INVALID_HEADER_VALUE", "Invalid :method"))?;
        let uri = ::http::Uri::builder()
            .scheme(text(":scheme").unwrap_or_else(|| scheme.to_string()).as_str())
            .authority(text(":authority").unwrap_or_else(|| authority.to_string()).as_str())
            .path_and_query(text(":path").unwrap_or_else(|| "/".into()).as_str())
            .build()
            .map_err(|error| coded("ERR_HTTP2_INVALID_HEADER_VALUE", error.to_string()))?;
        let mut request = ::http::Request::new(());
        *request.method_mut() = method;
        *request.uri_mut() = uri;
        *request.headers_mut() = header_map(headers)?;

        // Send it once the peer has room for another stream.
        let mut send = connected.send.clone().ready().await.map_err(protocol)?;
        let (response, stream) = send.send_request(request, end).map_err(protocol)?;
        Ok(Self {
            id: response.stream_id().as_u32(),
            response: Some(response),
            send: Some(stream),
            ended: end,
            result: None,
        })
    }

    pub(super) async fn write(&mut self, chunk: Vec<u8>) -> Result<bool, NodeError> {
        if self.ended {
            return Err(coded("ERR_STREAM_WRITE_AFTER_END", "write after end"));
        }
        let Some(send) = self.send.as_mut() else {
            return Err(coded("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed"));
        };
        match send_all(send, chunk, false).await {
            // The peer answered and closed the stream without reading the rest of the request.
            // As in Node, the unread body is dropped; the response is still there to collect.
            Err(_) if peer_closed(send) => Ok(true),
            sent => sent.map(|()| true).map_err(protocol),
        }
    }

    /// End the request and collect the whole response, at most `limit` bytes of body.
    pub(super) async fn finish(&mut self, limit: usize) -> Result<Response, NodeError> {
        if let Some(result) = &self.result {
            return result.clone();
        }
        if !self.ended {
            self.ended = true;
            // A stream the peer already closed cannot be ended again; whether that was a
            // complete answer or a failure is what the response below reports.
            if let Some(send) = self.send.as_mut() {
                let _ = send.send_data(Bytes::new(), true);
            }
        }
        let Some(response) = self.response.take() else {
            return Err(coded("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed"));
        };
        let result = async {
            let (parts, body) = response.await.map_err(protocol)?.into_parts();
            let mut headers = vec![Header { name: ":status".into(), value: parts.status.as_str().as_bytes().to_vec() }];
            headers.extend(fields_of(&parts.headers));
            // Dropping the body on a failure resets the stream, so a refused one stops arriving.
            let body = read_body(body, limit, None).await.map_err(|error| match error {
                BodyError::Protocol(error) => protocol(error),
                BodyError::TooLarge => NodeError::coded(
                    "RangeError",
                    "ERR_BUFFER_TOO_LARGE",
                    format!("Cannot create a Buffer larger than {limit} bytes"),
                ),
            })?;
            Ok(Response { headers, trailers: body.trailers, body: body.data })
        }
        .await;
        self.result = Some(result.clone());
        result
    }
}

impl HostClientSession for NodeView<'_> {
    async fn new(&mut self, authority: String, options: ClientOptions) -> wasmtime::Result<Resource<ClientSession>> {
        let parsed = authority.parse::<::http::Uri>().ok();
        let scheme = parsed.as_ref().and_then(|uri| uri.scheme().cloned()).unwrap_or(::http::uri::Scheme::HTTP);
        let target = parsed.as_ref().and_then(|uri| uri.authority().cloned());
        let encrypted = scheme == ::http::uri::Scheme::HTTPS;

        // A constructor cannot refuse, so a session that may not or cannot connect is made
        // already failed and says why from its first call.
        let attempt = || {
            self.node.require(Capability::Http2)?;
            let target =
                target.as_ref().ok_or_else(|| coded("ERR_INVALID_URL", format!("Invalid URL: {authority}")))?;
            // The host alone, without any `user@`, and unbracketed if it is an IPv6 literal.
            let host = target.host().trim_start_matches('[').trim_end_matches(']').to_owned();
            let port = target.port_u16().unwrap_or(if encrypted { 443 } else { 80 });
            let tls = if encrypted {
                // A TLS session is TLS whichever module opens it: it takes the `tls` grant too,
                // and its trust settings come from a context of that interface.
                let context = options.tls_context.and_then(|id| self.secure_context(id));
                let context = context.filter(|_| self.node.allows(Capability::Tls)).ok_or_else(tls_required)?;
                let tls = tls_config::ClientOptions { alpn: vec![b"h2".to_vec()], ..Default::default() };
                Some(tls_config::client_setup(Some(&context), &host, &tls)?)
            } else {
                None
            };
            let (policy, limits) = (self.node.network.clone(), self.node.limits.clone());
            Ok(tokio::spawn(connect(policy, host, port, options.settings.clone(), tls, limits)))
        };
        let state = match attempt() {
            Ok(connecting) => State::Connecting(Task(connecting)),
            Err(error) => State::Failed(error),
        };

        let session = ClientSession {
            encrypted,
            scheme,
            authority: target.unwrap_or_else(|| ::http::uri::Authority::from_static("localhost")),
            settings: options.settings,
            state,
        };
        Ok(self.table.push(session)?)
    }

    async fn ready(&mut self, self_: Resource<ClientSession>) -> Http2Result<SessionInfo> {
        let session = self.table.get_mut(&self_)?;
        let local_settings = effective(&session.settings, &self.node.limits.http2);
        let encrypted = session.encrypted;
        Ok(session
            .connected()
            .await
            .map(|connected| SessionInfo {
                alpn_protocol: Some(if encrypted { "h2" } else { "h2c" }.into()),
                encrypted,
                local_settings,
                // h2 tells of the peer's settings only how many streams it takes; the rest are
                // the protocol's defaults.
                remote_settings: Http2Settings {
                    max_concurrent_streams: u32::try_from(connected.send.current_max_send_streams()).ok(),
                    ..default_settings()
                },
            })
            .map_err(Into::into))
    }

    async fn request(
        &mut self,
        self_: Resource<ClientSession>,
        headers: Vec<Header>,
        options: RequestOptions,
    ) -> Http2Result<Resource<ClientStream>> {
        let session = self.table.get_mut(&self_)?;
        let (scheme, authority) = (session.scheme.clone(), session.authority.clone());
        let end = options.end_stream == Some(true);
        let opened = match session.connected().await {
            Ok(connected) => ClientStream::open(connected, &scheme, &authority, &headers, end).await,
            Err(error) => Err(error),
        };
        Ok(match opened {
            Ok(stream) => Ok(self.table.push(stream)?),
            Err(error) => Err(error.into()),
        })
    }

    async fn close(&mut self, self_: Resource<ClientSession>) -> Http2Result<()> {
        self.table.get_mut(&self_)?.close();
        Ok(Ok(()))
    }

    async fn destroy(&mut self, self_: Resource<ClientSession>, _code: u32) -> Http2Result<()> {
        // Dropping the old state aborts the connection, or the attempt to make one.
        self.table.get_mut(&self_)?.state = State::Destroyed;
        Ok(Ok(()))
    }

    async fn settings(
        &mut self,
        self_: Resource<ClientSession>,
        settings: Http2Settings,
    ) -> Http2Result<Http2Settings> {
        // h2 settles settings at the handshake; report them back as Node reports the ones it
        // sent.
        let session = self.table.get_mut(&self_)?;
        Ok(session.connected().await.map(|_| settings).map_err(Into::into))
    }

    async fn ping(&mut self, self_: Resource<ClientSession>, payload: Vec<u8>) -> Http2Result<PingResponse> {
        let session = self.table.get_mut(&self_)?;
        let connected = match session.connected().await {
            Ok(connected) => connected,
            Err(error) => return Ok(Err(error.into())),
        };
        let Some(ping) = connected.ping.as_mut() else {
            return Ok(Err(coded("ERR_HTTP2_PING_CANCEL", "HTTP2 ping cancelled").into()));
        };
        // h2 chooses a ping's payload itself. A peer echoes whatever it is sent, so the guest
        // gets back the payload it asked for, as it would had that been the one on the wire.
        let started = Instant::now();
        Ok(match ping.ping(h2::Ping::opaque()).await {
            Ok(_) => Ok(PingResponse { duration_ms: started.elapsed().as_secs_f64() * 1000.0, payload }),
            Err(error) => Err(protocol(error).into()),
        })
    }

    async fn goaway(
        &mut self,
        self_: Resource<ClientSession>,
        _code: u32,
        _last: Option<u32>,
        _data: Vec<u8>,
    ) -> Http2Result<()> {
        // A client cannot send GOAWAY through h2; closing has the same effect on new streams.
        self.table.get_mut(&self_)?.close();
        Ok(Ok(()))
    }

    async fn ref_(&mut self, _self_: Resource<ClientSession>) -> wasmtime::Result<()> {
        Ok(())
    }

    async fn unref(&mut self, _self_: Resource<ClientSession>) -> wasmtime::Result<()> {
        Ok(())
    }

    async fn drop(&mut self, rep: Resource<ClientSession>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

impl HostClientStream for NodeView<'_> {
    async fn write(&mut self, self_: Resource<ClientStream>, chunk: Vec<u8>) -> Http2Result<bool> {
        Ok(self.table.get_mut(&self_)?.write(chunk).await.map_err(Into::into))
    }

    async fn finish(&mut self, self_: Resource<ClientStream>) -> Http2Result<Response> {
        Ok(self.table.get_mut(&self_)?.finish(self.node.limits.http2.max_body_size).await.map_err(Into::into))
    }

    async fn close(&mut self, self_: Resource<ClientStream>, code: u32) -> Http2Result<()> {
        let stream = self.table.get_mut(&self_)?;
        if let Some(send) = stream.send.as_mut() {
            send.send_reset(h2::Reason::from(code));
        }
        stream.ended = true;
        stream.response = None;
        Ok(Ok(()))
    }

    async fn id(&mut self, self_: Resource<ClientStream>) -> wasmtime::Result<Option<u32>> {
        Ok(Some(self.table.get(&self_)?.id))
    }

    async fn state(&mut self, self_: Resource<ClientStream>) -> wasmtime::Result<StreamState> {
        let stream = self.table.get(&self_)?;
        let window = stream.send.as_ref().map(|send| send.capacity() as u32);
        Ok(StreamState {
            state: None,
            local_window_size: window,
            local_close: Some(u32::from(stream.ended)),
            remote_close: Some(u32::from(stream.result.is_some())),
        })
    }

    async fn drop(&mut self, rep: Resource<ClientStream>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
