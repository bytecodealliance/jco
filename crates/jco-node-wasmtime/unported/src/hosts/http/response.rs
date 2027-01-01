//! A response on its way from the guest to the socket, written as Node's `ServerResponse`
//! writes one.
//!
//! The guest's headers decide the framing and the body is then made to fit it, so the message
//! always ends where its head says it does: an explicit `Transfer-Encoding: chunked` is chunked,
//! a `Content-Length` is kept to, and anything else either gets chunked framing added or ends
//! with the connection. A response the head of which Node's `writeHead` would have thrown on is
//! answered as a failed listener.

use std::time::SystemTime;

use tokio::{
    io::{AsyncWrite, AsyncWriteExt as _},
    sync::mpsc,
};

use crate::errno::NodeError;

use super::{
    encode::{self, Declared},
    wire::{self, Header},
};

/// A response the guest produced, on its way to the socket.
pub(crate) struct OutgoingResponse {
    pub status: u16,
    pub message: String,
    pub headers: Vec<Header>,
    pub body: Vec<u8>,
    /// Chunks of a streamed body; `None` ends it.
    pub stream: Option<mpsc::Receiver<Option<Vec<u8>>>>,
}

/// What the guest's listener made of a request.
pub(crate) type Reply = Result<OutgoingResponse, String>;

/// What a request says about how its response may be written.
#[derive(Clone, Copy)]
pub(super) struct Exchange {
    /// A `HEAD` request: the response describes a body and carries none.
    pub head_only: bool,
    /// The request's minor HTTP version.
    pub minor: u8,
    /// Whether the connection may outlive the response.
    pub keep_alive: bool,
    pub advertised_idle: u64,
}

/// How a response body goes onto the wire.
#[derive(Debug, PartialEq, Eq)]
enum Body {
    /// The response has none (`HEAD`, 1xx, 204, 304), whatever the guest wrote.
    Omitted,
    Chunked,
    /// As many bytes as `Content-Length` announced, and whether the guest kept to that.
    Counted {
        remaining: u64,
        exact: bool,
    },
    /// Raw, ended by closing the connection.
    UntilClose,
}

impl Body {
    /// Append `data` to `out` in this framing.
    fn frame(&mut self, out: &mut Vec<u8>, data: &[u8]) {
        match self {
            Body::Omitted => {}
            Body::Chunked => encode::chunk(out, data),
            Body::Counted { remaining, exact } => {
                // Bytes past the announced length would be read as the start of the next response.
                let take = (*remaining).min(data.len() as u64) as usize;
                *remaining -= take as u64;
                *exact &= take == data.len();
                out.extend_from_slice(&data[..take]);
            }
            Body::UntilClose => out.extend_from_slice(data),
        }
    }

    /// End the body. `false` when only closing the connection tells the client where it ended.
    fn finish(&self, out: &mut Vec<u8>) -> bool {
        match self {
            Body::Omitted => true,
            Body::Chunked => {
                out.extend_from_slice(encode::LAST_CHUNK);
                true
            }
            Body::Counted { remaining, exact } => *remaining == 0 && *exact,
            Body::UntilClose => false,
        }
    }
}

/// A response head ready to write, and what follows it.
struct Planned {
    head: Vec<u8>,
    body: Body,
    keep_alive: bool,
}

/// Decide a response's framing and write its head as Node's `_storeHeader` does: the guest's
/// headers as given, then `Date`, `Connection`, `Keep-Alive` and `Transfer-Encoding` where the
/// guest left them out.
fn plan(status: u16, message: &str, mut headers: Vec<Header>, exchange: &Exchange) -> Result<Planned, NodeError> {
    let start_line = encode::status_line(status, message)?;
    let has_body = !(exchange.head_only || matches!(status, 204 | 304) || status < 200);

    // The framing the guest chose, or chunked where the client can read it. HTTP/1.0 has no
    // chunked framing, so an unframed body there ends with the connection.
    let declared = encode::declared(&mut headers)?;
    let add_chunked = has_body && declared == Declared::Nothing && exchange.minor >= 1;
    let body = match declared {
        _ if !has_body => Body::Omitted,
        Declared::Chunked => Body::Chunked,
        Declared::Length(length) => Body::Counted { remaining: length, exact: true },
        Declared::Nothing if add_chunked => Body::Chunked,
        Declared::Unframed | Declared::Nothing => Body::UntilClose,
    };
    let keep_alive = exchange.keep_alive && body != Body::UntilClose && !wire::closes(&headers);

    // The headers Node adds.
    if wire::header(&headers, "date").is_none() {
        headers.push(("Date".into(), encode::date(SystemTime::now())));
    }
    if wire::header(&headers, "connection").is_none() {
        if keep_alive {
            headers.push(("Connection".into(), b"keep-alive".to_vec()));
            if exchange.advertised_idle > 0 {
                headers.push(("Keep-Alive".into(), format!("timeout={}", exchange.advertised_idle).into_bytes()));
            }
        } else {
            headers.push(("Connection".into(), b"close".to_vec()));
        }
    }
    if add_chunked {
        headers.push(("Transfer-Encoding".into(), b"chunked".to_vec()));
    }

    Ok(Planned { head: encode::head(start_line, &headers)?, body, keep_alive })
}

/// The response Node's host sends when the guest's listener fails.
fn failure(message: String) -> OutgoingResponse {
    OutgoingResponse {
        status: 500,
        message: String::new(),
        headers: vec![("content-type".into(), b"text/plain; charset=utf-8".to_vec())],
        body: message.into_bytes(),
        stream: None,
    }
}

/// Write what the guest answered. `false` when the connection cannot be reused.
pub(super) async fn respond<W: AsyncWrite + Unpin>(write: &mut W, reply: Reply, exchange: &Exchange) -> bool {
    // A response Node's `writeHead` would have thrown on is a failed listener.
    let mut response = reply.unwrap_or_else(failure);
    let headers = std::mem::take(&mut response.headers);
    let planned = plan(response.status, &response.message, headers, exchange).or_else(|error| {
        response = failure(error.message);
        plan(response.status, &response.message, std::mem::take(&mut response.headers), exchange)
    });
    let Ok(Planned { head: mut out, mut body, keep_alive }) = planned else { return false };

    // The head and what there is of the body, then the rest as the guest produces it.
    body.frame(&mut out, &response.body);
    if let Some(mut stream) = response.stream {
        loop {
            if write.write_all(&out).await.is_err() {
                return false;
            }
            out.clear();
            match stream.recv().await {
                Some(Some(chunk)) => body.frame(&mut out, &chunk),
                Some(None) => break,
                // The body failed: Node destroys the response, so the message never completes.
                None => return false,
            }
        }
    }
    let complete = body.finish(&mut out);
    write.write_all(&out).await.is_ok() && write.flush().await.is_ok() && complete && keep_alive
}

#[cfg(test)]
pub(super) mod tests {
    use crate::limits::HttpLimits;

    use super::*;

    const HTTP_1_1: Exchange = Exchange { head_only: false, minor: 1, keep_alive: true, advertised_idle: 5 };

    pub(in crate::hosts::http) fn response(status: u16, headers: &[(&str, &str)], body: &str) -> OutgoingResponse {
        OutgoingResponse {
            status,
            message: String::new(),
            headers: headers.iter().map(|(name, value)| ((*name).to_owned(), value.as_bytes().to_vec())).collect(),
            body: body.as_bytes().to_vec(),
            stream: None,
        }
    }

    /// What `respond` writes for `reply`, without its `Date`, and whether the connection is reusable.
    async fn written(reply: Reply, exchange: Exchange) -> (String, bool) {
        let mut out = Vec::new();
        let reusable = respond(&mut out, reply, &exchange).await;
        let text = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = text.split("\r\n").filter(|line| !line.starts_with("Date: ")).collect();
        (lines.join("\r\n"), reusable)
    }

    #[tokio::test]
    async fn a_body_without_framing_is_chunked() {
        let (text, reusable) = written(Ok(response(200, &[("X-A", "b")], "hello")), HTTP_1_1).await;
        assert_eq!(
            text,
            "HTTP/1.1 200 OK\r\nX-A: b\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n"
        );
        assert!(reusable);
    }

    #[tokio::test]
    async fn an_explicit_chunked_encoding_is_framed() {
        // The header is the guest's, sent once, and the body is framed to match it.
        let headers = [("Transfer-Encoding", "chunked"), ("Content-Length", "5")];
        let (text, reusable) = written(Ok(response(200, &headers, "hello")), HTTP_1_1).await;
        assert_eq!(
            text,
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\n\r\n5\r\nhello\r\n0\r\n\r\n"
        );
        assert!(reusable);

        // A coding the host cannot frame leaves the end of the connection as the end of the body.
        let (text, reusable) = written(Ok(response(200, &[("Transfer-Encoding", "gzip")], "zz")), HTTP_1_1).await;
        assert_eq!(text, "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\nConnection: close\r\n\r\nzz");
        assert!(!reusable);
    }

    #[tokio::test]
    async fn a_content_length_is_kept_to() {
        let (text, reusable) = written(Ok(response(200, &[("Content-Length", "5")], "hello")), HTTP_1_1).await;
        assert!(text.ends_with("Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n\r\nhello"), "{text}");
        assert!(reusable);

        // A longer body is cut at the announced length, a shorter one cannot be made up: either
        // way the connection is not reused.
        let (text, reusable) = written(Ok(response(200, &[("Content-Length", "2")], "hello")), HTTP_1_1).await;
        assert!(text.ends_with("\r\n\r\nhe"), "{text}");
        assert!(!reusable);
        let (_, reusable) = written(Ok(response(200, &[("Content-Length", "9")], "hello")), HTTP_1_1).await;
        assert!(!reusable);
    }

    #[tokio::test]
    async fn streamed_bodies_are_chunked_as_they_come() {
        let (sink, stream) = mpsc::channel(HttpLimits::default().stream_backlog);
        for chunk in [Some(b"ab".to_vec()), Some(Vec::new()), Some(b"cde".to_vec()), None] {
            sink.try_send(chunk).unwrap();
        }
        let reply = OutgoingResponse { stream: Some(stream), ..response(200, &[], "") };
        let (text, reusable) = written(Ok(reply), HTTP_1_1).await;
        assert!(text.ends_with("\r\n\r\n2\r\nab\r\n3\r\ncde\r\n0\r\n\r\n"), "{text}");
        assert!(reusable);

        // A stream that ends without its end marker failed: the message is left incomplete.
        let (sink, stream) = mpsc::channel(HttpLimits::default().stream_backlog);
        sink.try_send(Some(b"ab".to_vec())).unwrap();
        drop(sink);
        let reply = OutgoingResponse { stream: Some(stream), ..response(200, &[], "") };
        let (text, reusable) = written(Ok(reply), HTTP_1_1).await;
        assert!(text.ends_with("\r\n\r\n2\r\nab\r\n"), "{text}");
        assert!(!reusable);
    }

    #[tokio::test]
    async fn responses_without_a_body_carry_none() {
        let head = Exchange { head_only: true, ..HTTP_1_1 };
        let (text, reusable) = written(Ok(response(200, &[("Content-Length", "5")], "hello")), head).await;
        assert!(text.ends_with("Keep-Alive: timeout=5\r\n\r\n"), "{text}");
        assert!(reusable);

        let (text, reusable) = written(Ok(response(204, &[], "ignored")), HTTP_1_1).await;
        assert_eq!(text, "HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\n\r\n");
        assert!(reusable);
    }

    #[tokio::test]
    async fn connections_close_when_either_side_says_so() {
        // HTTP/1.0 cannot read chunks, so the body ends with the connection.
        let old = Exchange { minor: 0, ..HTTP_1_1 };
        let (text, reusable) = written(Ok(response(200, &[], "hi")), old).await;
        assert_eq!(text, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nhi");
        assert!(!reusable);

        // The request asked, or the server is closing.
        let closing = Exchange { keep_alive: false, ..HTTP_1_1 };
        let (text, reusable) = written(Ok(response(200, &[("Content-Length", "2")], "hi")), closing).await;
        assert_eq!(text, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi");
        assert!(!reusable);

        // The guest asked.
        let headers = [("Content-Length", "2"), ("Connection", "close")];
        let (_, reusable) = written(Ok(response(200, &headers, "hi")), HTTP_1_1).await;
        assert!(!reusable);

        // No timeout to advertise.
        let unadvertised = Exchange { advertised_idle: 0, ..HTTP_1_1 };
        let (text, _) = written(Ok(response(200, &[("Content-Length", "0")], "")), unadvertised).await;
        assert_eq!(text, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n");
    }

    #[tokio::test]
    async fn a_response_that_would_split_is_a_failed_listener() {
        let injected = [
            response(200, &[("X-A", "b\r\nSet-Cookie: stolen")], "body"),
            response(200, &[("X-A\r\nSet-Cookie", "stolen")], "body"),
            OutgoingResponse { message: "OK\r\nSet-Cookie: stolen".into(), ..response(200, &[], "body") },
            response(42, &[], "body"),
            response(200, &[("Content-Length", "4"), ("Content-Length", "1")], "body"),
        ];
        for reply in injected {
            let (text, _) = written(Ok(reply), HTTP_1_1).await;
            assert!(text.starts_with("HTTP/1.1 500 Internal Server Error\r\ncontent-type: text/plain"), "{text}");
            assert!(!text.contains("stolen"), "{text}");
        }

        let (text, reusable) = written(Err("the listener threw".into()), HTTP_1_1).await;
        assert!(text.ends_with("\r\n\r\n12\r\nthe listener threw\r\n0\r\n\r\n"), "{text}");
        assert!(reusable);
    }
}
