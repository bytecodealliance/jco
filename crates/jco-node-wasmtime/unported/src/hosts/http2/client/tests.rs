//! Client sessions and streams against an in-process h2 server.

use std::time::Duration;

use h2::server::Connection;
use tokio::{io::DuplexStream, sync::oneshot};

use super::*;

/// Long enough for anything that is going to happen in-process to have happened.
const SOON: Duration = Duration::from_secs(10);

type Server = Connection<DuplexStream, Bytes>;

fn session(state: State) -> ClientSession {
    ClientSession {
        encrypted: false,
        scheme: ::http::uri::Scheme::HTTP,
        authority: ::http::uri::Authority::from_static("localhost"),
        settings: default_settings(),
        state,
    }
}

/// An open session over an in-memory pipe, and the server end of its connection.
async fn pair() -> (ClientSession, Server) {
    let (near, far) = tokio::io::duplex(1 << 16);
    let (settings, limits) = (default_settings(), Http2Limits::default());
    let (connected, server) = tokio::join!(handshake(near, &settings, &limits), h2::server::handshake(far));
    (session(State::Open(connected.unwrap())), server.unwrap())
}

async fn open(session: &mut ClientSession, method: &str, end: bool) -> Result<ClientStream, NodeError> {
    let (scheme, authority) = (session.scheme.clone(), session.authority.clone());
    let headers = [Header { name: ":method".into(), value: method.as_bytes().to_vec() }];
    ClientStream::open(session.connected().await?, &scheme, &authority, &headers, end).await
}

/// Serve `connection` until it ends, answering every request with `body` without reading it.
async fn serve(mut connection: Server, body: &'static [u8]) {
    while let Some(Ok((request, mut respond))) = connection.accept().await {
        drop(request);
        let Ok(mut stream) = respond.send_response(::http::Response::new(()), body.is_empty()) else { continue };
        if !body.is_empty() {
            let _ = stream.send_data(Bytes::from_static(body), true);
        }
    }
}

fn status(response: &Response) -> &[u8] {
    pseudo(&response.headers, ":status").unwrap()
}

#[tokio::test]
async fn a_request_survives_a_peer_that_answers_before_reading_it() {
    let (mut session, server) = pair().await;
    tokio::spawn(serve(server, b"early"));
    let mut stream = open(&mut session, "POST", false).await.unwrap();

    // More than the peer's window: without the answer, this write would wait for room for ever.
    let written = tokio::time::timeout(SOON, stream.write(vec![0; 1 << 20])).await.unwrap();
    assert_eq!(written, Ok(true));
    assert_eq!(stream.write(vec![0; 16]).await, Ok(true));
    let response = stream.finish(Http2Limits::default().max_body_size).await.unwrap();
    assert_eq!((status(&response), response.body.as_slice()), (&b"200"[..], &b"early"[..]));
}

#[tokio::test]
async fn a_response_body_over_the_limit_fails_the_stream() {
    let (mut session, server) = pair().await;
    tokio::spawn(serve(server, &[b'x'; 100]));

    let mut stream = open(&mut session, "GET", true).await.unwrap();
    let error = stream.finish(10).await.unwrap_err();
    assert_eq!((error.name.as_str(), error.code.as_deref()), ("RangeError", Some("ERR_BUFFER_TOO_LARGE")));
    assert_eq!(stream.finish(10).await.unwrap_err(), error);

    // At the limit is within it, and the session is still good.
    let mut stream = open(&mut session, "GET", true).await.unwrap();
    assert_eq!(stream.finish(100).await.unwrap().body.len(), 100);
}

#[tokio::test]
async fn closing_an_idle_session_ends_its_connection_at_once() {
    let (mut session, mut server) = pair().await;
    session.close();
    // However the server comes to hear of it (a GOAWAY, or the socket closing), it does at once.
    let ended = tokio::time::timeout(SOON, server.accept()).await.unwrap();
    assert!(!matches!(ended, Some(Ok(_))));
    assert_eq!(open(&mut session, "GET", true).await.err().unwrap().code.as_deref(), Some("ERR_HTTP2_INVALID_SESSION"));
}

#[tokio::test]
async fn closing_a_session_does_not_wait_for_its_streams_and_lets_them_finish() {
    let (mut session, mut server) = pair().await;
    let mut stream = open(&mut session, "GET", true).await.unwrap();
    let (_request, mut respond) = server.accept().await.unwrap().unwrap();

    // Returns with the stream unanswered, and takes no new stream.
    session.close();
    assert!(matches!(session.state, State::Closing(_)));
    assert!(open(&mut session, "GET", true).await.is_err());

    // The open stream is still answered; the connection ends when it is done with.
    let serving = tokio::spawn(async move {
        respond.send_response(::http::Response::new(()), true).unwrap();
        !matches!(server.accept().await, Some(Ok(_)))
    });
    assert_eq!(status(&stream.finish(Http2Limits::default().max_body_size).await.unwrap()), b"200");
    drop(stream);
    assert!(tokio::time::timeout(SOON, serving).await.unwrap().unwrap());
}

#[tokio::test]
async fn a_session_that_is_destroyed_or_dropped_takes_its_connection_with_it() {
    for destroy in [true, false] {
        let (mut session, mut server) = pair().await;
        let stream = open(&mut session, "POST", false).await.unwrap();
        let _request = server.accept().await.unwrap().unwrap();

        // The stream is still open, which alone would keep the connection going.
        if destroy {
            session.state = State::Destroyed;
        } else {
            drop(session);
        }
        let ended = tokio::time::timeout(SOON, server.accept()).await.unwrap();
        assert!(!matches!(ended, Some(Ok(_))));
        drop(stream);
    }
}

#[tokio::test]
async fn a_cancelled_wait_for_the_connection_keeps_the_attempt() {
    let (near, _far) = tokio::io::duplex(1 << 16);
    let (go, gate) = oneshot::channel::<()>();
    let attempt = tokio::spawn(async move {
        let _ = gate.await;
        handshake(near, &default_settings(), &Http2Limits::default()).await
    });
    let mut session = session(State::Connecting(Task(attempt)));

    // The guest's call is cancelled while the attempt is under way: the session still owns it.
    assert!(tokio::time::timeout(Duration::from_millis(20), session.connected()).await.is_err());
    assert!(matches!(session.state, State::Connecting(_)));
    go.send(()).unwrap();
    assert!(session.connected().await.is_ok());
    assert!(matches!(session.state, State::Open(_)));
}

#[tokio::test]
async fn a_failed_attempt_is_reported_by_every_later_call() {
    let failed = coded("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:1");
    let attempt = tokio::spawn({
        let failed = failed.clone();
        async move { Err(failed) }
    });
    let mut session = session(State::Connecting(Task(attempt)));
    assert_eq!(session.connected().await.err(), Some(failed.clone()));
    assert_eq!(session.connected().await.err(), Some(failed.clone()));

    // Closing it changes nothing about why it never worked.
    session.close();
    assert_eq!(session.connected().await.err(), Some(failed));
}
