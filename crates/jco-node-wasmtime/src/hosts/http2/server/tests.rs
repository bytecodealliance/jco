//! Sessions and servers against an in-process h2 client, with the test standing in for the pump.

use std::time::Duration;

use h2::client::SendRequest;
use tokio::{net::TcpStream, sync::mpsc::UnboundedReceiver, task::JoinHandle};

use super::*;
use crate::{
    callbacks::Queued,
    hosts::tls_config::{
        ClientOptions, client_setup,
        testing::{Authority, Identity, context, named},
    },
    limits::TlsLimits,
};

/// Long enough for anything that is going to happen in-process to have happened.
const SOON: Duration = Duration::from_secs(10);

type Queue = UnboundedReceiver<Queued>;

/// What a server's sessions share, for a server held to `limits`.
fn limited(jobs: JobSender, limits: &Http2Limits) -> Shared {
    Shared::new(1, 2, jobs, default(), limits, TlsLimits::default().handshake_timeout())
}

fn shared(max_body_size: usize, max_buffered_bytes: usize) -> (Arc<Shared>, Queue) {
    let (jobs, queue) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
    let limits = Http2Limits { max_body_size, max_buffered_bytes, ..Http2Limits::default() };
    (Arc::new(limited(jobs, &limits)), queue)
}

/// An h2 client over `socket`, its connection driven in the background.
async fn client<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(socket: S) -> (SendRequest<Bytes>, JoinHandle<()>) {
    let (send, connection) = h2::client::handshake(socket).await.unwrap();
    let connection = tokio::spawn(async move {
        let _ = connection.await;
    });
    (send, connection)
}

/// A session of `shared` over an in-memory pipe, and a client on its other end.
async fn pair(shared: &Arc<Shared>) -> (SendRequest<Bytes>, watch::Sender<bool>, JoinHandle<()>) {
    let (near, far) = tokio::io::duplex(1 << 16);
    let (closing, closed) = watch::channel(false);
    let remote = SocketAddr::from(([127, 0, 0, 1], 4000));
    let session = tokio::spawn(session(shared.clone(), far, remote, closed));
    (client(near).await.0, closing, session)
}

fn post(path: &str) -> ::http::Request<()> {
    ::http::Request::post(format!("http://localhost{path}")).body(()).unwrap()
}

/// The next stream handed to the guest.
async fn incoming(queue: &mut Queue) -> IncomingStream {
    let job = tokio::time::timeout(SOON, queue.recv()).await.unwrap().unwrap().into_job();
    let Job::Http2Stream(stream) = job else { panic!("expected a stream") };
    *stream
}

fn field(name: &str, value: &str) -> Header {
    Header { name: name.into(), value: value.as_bytes().to_vec() }
}

async fn reason(response: h2::client::ResponseFuture) -> Option<h2::Reason> {
    tokio::time::timeout(SOON, response).await.unwrap().unwrap_err().reason()
}

#[tokio::test]
async fn a_request_is_handed_to_the_guest_and_its_answer_sent() {
    let (shared, mut queue) = shared(1024, 1024);
    let (mut send, _closing, _session) = pair(&shared).await;
    let (response, mut body) = send.send_request(post("/a?b"), false).unwrap();
    body.send_data(Bytes::from_static(b"hello"), true).unwrap();

    let stream = incoming(&mut queue).await;
    assert_eq!((stream.listener, stream.session_id, stream.body.as_slice()), (1, 1, &b"hello"[..]));
    assert_eq!(stream.headers[0].name, ":method");
    assert_eq!(pseudo(&stream.headers, ":path"), Some(&b"/a?b"[..]));
    let answer = (vec![field(":status", "201"), field("X-A", "b")], vec![field("x-t", "done")], b"answer".to_vec());
    stream.reply.send(Ok(answer)).unwrap();

    let mut response = response.await.unwrap();
    assert_eq!(response.status(), 201);
    assert_eq!(response.headers()["x-a"], "b");
    assert_eq!(response.body_mut().data().await.unwrap().unwrap(), "answer");
    assert_eq!(response.body_mut().trailers().await.unwrap().unwrap()["x-t"], "done");
}

#[tokio::test]
async fn a_request_body_over_the_limit_resets_its_stream() {
    let (shared, mut queue) = shared(1024, 1 << 20);
    let (mut send, _closing, _session) = pair(&shared).await;
    let (response, mut body) = send.send_request(post("/"), false).unwrap();
    body.send_data(Bytes::from(vec![0; 2048]), true).unwrap();

    assert_eq!(reason(response).await, Some(h2::Reason::ENHANCE_YOUR_CALM));
    assert!(queue.try_recv().is_err(), "the guest never sees the request");

    // The session carries on.
    let (_response, mut body) = send.send_request(post("/"), false).unwrap();
    body.send_data(Bytes::from(vec![0; 1024]), true).unwrap();
    assert_eq!(incoming(&mut queue).await.body.len(), 1024);
}

#[tokio::test]
async fn request_bodies_are_counted_against_the_server_until_handled() {
    let (shared, mut queue) = shared(1000, 1000);
    let (mut send, _closing, _session) = pair(&shared).await;

    // One body is held for the guest; a second that does not fit beside it is refused.
    let (_first, mut body) = send.send_request(post("/first"), false).unwrap();
    body.send_data(Bytes::from(vec![0; 800]), true).unwrap();
    let held = incoming(&mut queue).await;
    assert_eq!(shared.buffered.available_permits(), 200);
    let (second, mut body) = send.send_request(post("/second"), false).unwrap();
    body.send_data(Bytes::from(vec![0; 800]), true).unwrap();
    assert_eq!(reason(second).await, Some(h2::Reason::ENHANCE_YOUR_CALM));

    // Once the guest is done with the first, there is room again.
    drop(held);
    assert_eq!(shared.buffered.available_permits(), 1000);
}

#[tokio::test]
async fn a_peer_is_told_how_many_streams_it_may_open() {
    let (shared, mut queue) = shared(1024, 1024);
    lock(&shared.settings).max_concurrent_streams = Some(3);
    let (mut send, _closing, _session) = pair(&shared).await;

    // The limit is known once the server's settings have arrived, as they have after an answer.
    let (response, _) = send.send_request(post("/"), true).unwrap();
    incoming(&mut queue).await.reply.send(Ok((Vec::new(), Vec::new(), Vec::new()))).unwrap();
    assert_eq!(response.await.unwrap().status(), 200);
    assert_eq!(send.current_max_send_streams(), 3);
}

#[tokio::test]
async fn an_answer_http2_cannot_carry_becomes_a_500() {
    let (shared, mut queue) = shared(1024, 1024);
    let (mut send, _closing, _session) = pair(&shared).await;
    let answers = [
        (Ok((vec![field(":status", "abc")], Vec::new(), b"x".to_vec())), "Invalid status code: abc"),
        (Ok((vec![field(":status", "99")], Vec::new(), Vec::new())), "Invalid status code: 99"),
        (
            Ok((vec![field("Connection", "close")], Vec::new(), Vec::new())),
            "HTTP/1 Connection specific headers are forbidden: \"connection\"",
        ),
        (
            Ok((Vec::new(), vec![field("bad name", "x")], Vec::new())),
            "Header name must be a valid HTTP token [\"bad name\"]",
        ),
        (Err("guest stream failed".to_owned()), "guest stream failed"),
    ];
    for (answer, message) in answers {
        let (response, _) = send.send_request(post("/"), true).unwrap();
        incoming(&mut queue).await.reply.send(answer).unwrap();
        let mut response = tokio::time::timeout(SOON, response).await.unwrap().unwrap();
        assert_eq!(response.status(), 500, "{message}");
        assert_eq!(response.body_mut().data().await.unwrap().unwrap(), message);
    }
}

#[tokio::test]
async fn a_closed_server_answers_what_the_guest_has_and_refuses_the_rest() {
    let (shared, mut queue) = shared(1024, 1024);
    let (mut send, closing, session) = pair(&shared).await;

    // One request is with the guest and another still arriving when the server closes.
    let (with_guest, _) = send.send_request(post("/with-guest"), true).unwrap();
    let held = incoming(&mut queue).await;
    let (arriving, mut body) = send.send_request(post("/arriving"), false).unwrap();
    body.send_data(Bytes::from_static(b"start"), false).unwrap();
    closing.send_replace(true);
    body.send_data(Bytes::from_static(b"end"), true).unwrap();

    assert_eq!(reason(arriving).await, Some(h2::Reason::REFUSED_STREAM));
    assert!(queue.try_recv().is_err(), "the released listener is not asked");
    held.reply.send(Ok((Vec::new(), Vec::new(), Vec::new()))).unwrap();
    assert_eq!(with_guest.await.unwrap().status(), 200);

    // With nothing left to answer, the session ends by itself.
    tokio::time::timeout(SOON, session).await.unwrap().unwrap();
}

#[tokio::test]
async fn a_session_that_is_aborted_takes_its_streams_with_it() {
    let (shared, mut queue) = shared(1024, 1024);
    let (mut send, _closing, session) = pair(&shared).await;
    let (_response, _) = send.send_request(post("/"), true).unwrap();
    let mut held = incoming(&mut queue).await;

    session.abort();
    // The stream's task is gone once nobody waits for the guest's answer any more.
    tokio::time::timeout(SOON, held.reply.closed()).await.unwrap();
}

#[tokio::test]
async fn a_session_that_breaks_the_protocol_is_reported_and_one_that_hangs_up_is_not() {
    use tokio::io::AsyncWriteExt;

    let (shared, mut queue) = shared(1024, 1024);
    let (closing, closed) = watch::channel(false);
    let remote = SocketAddr::from(([127, 0, 0, 1], 4000));

    let (mut near, far) = tokio::io::duplex(1 << 16);
    let broken = tokio::spawn(session(shared.clone(), far, remote, closed.clone()));
    near.write_all(b"invalid HTTP/2 preface\r\n\r\n").await.unwrap();
    let job = tokio::time::timeout(SOON, queue.recv()).await.unwrap().unwrap().into_job();
    let Job::Http2ServerError { listener, error } = job else { panic!("expected a session error") };
    assert_eq!((listener, error.code.as_deref()), (2, Some("ERR_HTTP2_ERROR")));
    broken.await.unwrap();

    let (near, far) = tokio::io::duplex(1 << 16);
    let hung_up = tokio::spawn(session(shared.clone(), far, remote, closed));
    drop(near);
    hung_up.await.unwrap();
    assert!(queue.try_recv().is_err());
    drop(closing);
}

/// A server listening on a loopback port, as `listen` sets one up.
async fn listening(shared: Shared) -> (Http2Server, SocketAddr) {
    let listener = net::Acceptor::uncounted(tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap());
    let address = listener.local_addr().unwrap();
    let mut server = Http2Server::new(shared, false, None);
    server.listen_on(listener, None, address);
    (server, address)
}

fn retired(queue: &mut Queue) -> bool {
    matches!(queue.try_recv().map(Queued::into_job), Ok(Job::Http2Retire { listener: 1, error_listener: 2 }))
}

#[tokio::test]
async fn closing_a_server_stops_it_listening_and_retires_its_listeners_once() {
    let (jobs, mut queue) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
    let (mut server, address) = listening(limited(jobs, &Http2Limits::default())).await;
    let (mut send, connection) = client(TcpStream::connect(address).await.unwrap()).await;
    let (response, _) = send.send_request(post("/"), true).unwrap();
    incoming(&mut queue).await.reply.send(Ok((Vec::new(), Vec::new(), Vec::new()))).unwrap();
    assert_eq!(response.await.unwrap().status(), 200);

    assert!(server.stop());
    assert!(retired(&mut queue));
    assert!(!server.stop());
    assert!(queue.try_recv().is_err());

    // The idle session is told to go and the port is free.
    tokio::time::timeout(SOON, connection).await.unwrap().unwrap();
    assert!(TcpStream::connect(address).await.is_err());
}

#[tokio::test]
async fn dropping_a_server_aborts_its_sessions_and_retires_its_listeners() {
    let (jobs, mut queue) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
    let (server, address) = listening(limited(jobs, &Http2Limits::default())).await;
    let (mut send, connection) = client(TcpStream::connect(address).await.unwrap()).await;
    let (response, _) = send.send_request(post("/"), true).unwrap();
    let mut held = incoming(&mut queue).await;

    // Dropped with a request still with the guest: nothing waits for the answer.
    drop(server);
    assert!(retired(&mut queue));
    tokio::time::timeout(SOON, held.reply.closed()).await.unwrap();
    assert!(tokio::time::timeout(SOON, response).await.unwrap().is_err());
    tokio::time::timeout(SOON, connection).await.unwrap().unwrap();
    assert!(TcpStream::connect(address).await.is_err());
}

#[tokio::test]
async fn a_server_keeps_no_more_sessions_than_it_has_slots() {
    let (jobs, mut queue) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
    let shared = limited(jobs, &Http2Limits { max_sessions: 1, ..Http2Limits::default() });
    let slots = shared.slots.clone();
    let (_server, address) = listening(shared).await;

    // The second connection is taken by the kernel but not served while the first is open.
    let (mut first, first_connection) = client(TcpStream::connect(address).await.unwrap()).await;
    let (mut second, _second_connection) = client(TcpStream::connect(address).await.unwrap()).await;
    let (response, _) = first.send_request(post("/first"), true).unwrap();
    incoming(&mut queue).await.reply.send(Ok((Vec::new(), Vec::new(), Vec::new()))).unwrap();
    assert_eq!(response.await.unwrap().status(), 200);
    let (response, _) = second.send_request(post("/second"), true).unwrap();
    assert!(tokio::time::timeout(Duration::from_millis(200), queue.recv()).await.is_err());
    assert_eq!(slots.available_permits(), 0);

    // It is served once the first has gone.
    drop(first);
    first_connection.await.unwrap();
    incoming(&mut queue).await.reply.send(Ok((Vec::new(), Vec::new(), Vec::new()))).unwrap();
    assert_eq!(response.await.unwrap().status(), 200);
}

#[tokio::test]
async fn a_secure_server_that_requests_certificates_serves_only_clients_with_one_its_ca_issued() {
    // The server's context asks for client certificates; nothing at the call site does.
    let authority = Authority::new("test ca");
    let identity = authority.issue(named("localhost"));
    let secure = SecureContext { request_cert: Some(true), ..context(Some(&identity), &[&authority.certificate]) };
    let (jobs, mut queue) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
    let mut server = Http2Server::new(limited(jobs, &Http2Limits::default()), true, Some(Arc::new(secure)));
    let required = server.tls(false).err().and_then(|error| error.code);
    assert_eq!(required.as_deref(), Some("ERR_JCO_TLS_ADAPTER_REQUIRED"));
    let listener = net::Acceptor::uncounted(tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap());
    let address = listener.local_addr().unwrap();
    let tls = server.tls(true).unwrap();
    server.listen_on(listener, tls, address);

    let connect = async |identity: Option<&Identity>| {
        let options = ClientOptions { alpn: vec![b"h2".to_vec()], ..ClientOptions::default() };
        let trusting = context(identity, &[&authority.certificate]);
        let setup = client_setup(Some(&trusting), "localhost", &options).unwrap();
        setup.connect(TcpStream::connect(address).await.unwrap(), SOON).await.unwrap()
    };

    // A client with a certificate from the server's CA is served.
    let known = authority.issue(named("client"));
    let (mut send, _connection) = client(connect(Some(&known)).await).await;
    let (response, _) = send.send_request(post("/"), true).unwrap();
    incoming(&mut queue).await.reply.send(Ok((Vec::new(), Vec::new(), Vec::new()))).unwrap();
    assert_eq!(response.await.unwrap().status(), 200);

    // One without is refused in the handshake, which with TLS 1.3 it learns when it next reads.
    let refused = match h2::client::handshake(connect(None).await).await {
        Ok((_send, connection)) => tokio::time::timeout(SOON, connection).await.unwrap().is_err(),
        Err(_) => true,
    };
    assert!(refused);
    assert!(queue.try_recv().is_err());
}

fn default() -> Http2Settings {
    crate::hosts::http2::default_settings()
}
