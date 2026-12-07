//! HTTP/1.1 as it is read off the wire, kept close to what Node's `llhttp` sees: header names
//! keep their case and order, values are raw bytes, and duplicates stay separate, so the guest's
//! `rawHeaders` match a Node server's.
//!
//! `httparse` splits a head into its parts; everything a peer could use to make two parsers
//! disagree about where a message ends is decided here, as strictly as llhttp decides it: one
//! `Content-Length` of digits only, never together with `Transfer-Encoding`, `chunked` as the
//! final coding, chunk sizes of hex digits only, and CRLF line endings. Every buffer a peer
//! fills has a limit the caller passes in.

use std::io;

use tokio::io::{AsyncRead, AsyncReadExt as _};

use crate::limits::HttpLimits;

/// A chunk size is at most a `u64`.
const MAX_CHUNK_SIZE_DIGITS: usize = 16;

/// How much one read asks the socket for.
const READ_SIZE: usize = 16 * 1024;

pub(super) type Header = (String, Vec<u8>);

pub(super) struct RequestHead {
    pub method: String,
    pub target: String,
    /// The minor version: 0 for HTTP/1.0, 1 for HTTP/1.1.
    pub minor: u8,
    pub headers: Vec<Header>,
}

pub(super) struct ResponseHead {
    pub status: u16,
    pub reason: String,
    pub minor: u8,
    pub headers: Vec<Header>,
}

/// Why a message could not be read.
#[derive(Debug)]
pub(super) enum Error {
    /// The socket failed or closed mid-message.
    Io(io::Error),
    /// The peer broke the protocol: llhttp's code and reason for it.
    Invalid { code: &'static str, reason: &'static str },
    /// A head, a chunk-size line or the trailers outgrew the header limit.
    HeaderOverflow,
    /// The body outgrew the caller's limit.
    TooLarge,
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Error::Io(error)
    }
}

const fn invalid(code: &'static str, reason: &'static str) -> Error {
    Error::Invalid { code, reason }
}

/// What `httparse` refused, under the code llhttp gives the same input.
fn parse_error(error: httparse::Error) -> Error {
    match error {
        httparse::Error::HeaderName => invalid("HPE_INVALID_HEADER_TOKEN", "Invalid header token"),
        httparse::Error::HeaderValue => invalid("HPE_INVALID_HEADER_TOKEN", "Invalid header value char"),
        httparse::Error::NewLine => invalid("HPE_LF_EXPECTED", "Missing expected LF after header value"),
        httparse::Error::Status => invalid("HPE_INVALID_STATUS", "Invalid status code"),
        httparse::Error::Token => invalid("HPE_INVALID_METHOD", "Invalid method encountered"),
        httparse::Error::Version => invalid("HPE_INVALID_VERSION", "Invalid HTTP version"),
        httparse::Error::TooManyHeaders => Error::HeaderOverflow,
    }
}

fn hang_up() -> Error {
    Error::Io(io::Error::new(io::ErrorKind::ConnectionReset, "socket hang up"))
}

fn aborted() -> Error {
    Error::Io(io::Error::new(io::ErrorKind::UnexpectedEof, "aborted"))
}

pub(super) fn header<'a>(headers: &'a [Header], name: &str) -> Option<&'a [u8]> {
    headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_slice())
}

/// The comma-separated members of every `name` header, in order.
fn tokens<'a>(headers: &'a [Header], name: &'a str) -> impl Iterator<Item = &'a [u8]> {
    headers
        .iter()
        .filter(move |(key, _)| key.eq_ignore_ascii_case(name))
        .flat_map(|(_, value)| value.split(|byte| *byte == b','))
        .map(<[u8]>::trim_ascii)
}

fn has_token(headers: &[Header], name: &str, token: &str) -> bool {
    tokens(headers, name).any(|member| member.eq_ignore_ascii_case(token.as_bytes()))
}

/// `Content-Length` as llhttp takes it: at most one header, of digits only.
pub(super) fn content_length(headers: &[Header]) -> Result<Option<u64>, Error> {
    let mut values = headers.iter().filter(|(key, _)| key.eq_ignore_ascii_case("content-length"));
    let Some((_, value)) = values.next() else { return Ok(None) };
    if values.next().is_some() {
        return Err(invalid("HPE_UNEXPECTED_CONTENT_LENGTH", "Content-Length can't be present more than once"));
    }
    // `str::parse` alone would take `+5`.
    let digits = value.trim_ascii();
    let length = if digits.iter().all(u8::is_ascii_digit) {
        std::str::from_utf8(digits).ok().and_then(|digits| digits.parse().ok())
    } else {
        None
    };
    length.map(Some).ok_or(invalid("HPE_INVALID_CONTENT_LENGTH", "Invalid character in Content-Length"))
}

/// Whether the message has a `Transfer-Encoding` and, if so, whether `chunked` is its final
/// coding, the only position in which it delimits the body.
pub(super) fn transfer_encoding(headers: &[Header]) -> Option<bool> {
    tokens(headers, "transfer-encoding").last().map(|last| last.eq_ignore_ascii_case(b"chunked"))
}

/// How a message's body is delimited.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Framing {
    Length(u64),
    Chunked,
    /// Read until the peer closes; only responses can be framed this way.
    Close,
}

const BOTH_FRAMINGS: Error =
    invalid("HPE_UNEXPECTED_CONTENT_LENGTH", "Content-Length can't be present with Transfer-Encoding");

pub(super) fn request_framing(headers: &[Header]) -> Result<Framing, Error> {
    match (transfer_encoding(headers), content_length(headers)?) {
        // A proxy in front may have picked the other of the two: the smuggling case.
        (Some(_), Some(_)) => Err(BOTH_FRAMINGS),
        (Some(true), None) => Ok(Framing::Chunked),
        // A request cannot end with the connection, so its body would be read as the next request.
        (Some(false), None) => Err(invalid("HPE_INVALID_TRANSFER_ENCODING", "Request has invalid `Transfer-Encoding`")),
        (None, length) => Ok(Framing::Length(length.unwrap_or(0))),
    }
}

pub(super) fn response_framing(method: &str, head: &ResponseHead) -> Result<Framing, Error> {
    if method.eq_ignore_ascii_case("HEAD") || (100..200).contains(&head.status) || matches!(head.status, 204 | 304) {
        return Ok(Framing::Length(0));
    }
    match (transfer_encoding(&head.headers), content_length(&head.headers)?) {
        (Some(_), Some(_)) => Err(BOTH_FRAMINGS),
        (Some(true), None) => Ok(Framing::Chunked),
        (Some(false), None) | (None, None) => Ok(Framing::Close),
        (None, Some(length)) => Ok(Framing::Length(length)),
    }
}

/// Whether the connection stays open after this exchange, by HTTP/1.x's rules.
pub(super) fn keep_alive(minor: u8, headers: &[Header]) -> bool {
    if has_token(headers, "connection", "close") {
        return false;
    }
    minor >= 1 || has_token(headers, "connection", "keep-alive")
}

pub(super) fn closes(headers: &[Header]) -> bool {
    has_token(headers, "connection", "close")
}

/// Whether a request asks to switch protocols, as llhttp decides it: `Connection: upgrade`
/// together with an `Upgrade` header naming what to.
pub(super) fn upgrades(headers: &[Header]) -> bool {
    has_token(headers, "connection", "upgrade") && header(headers, "upgrade").is_some()
}

pub(super) fn wants_continue(headers: &[Header]) -> bool {
    header(headers, "expect").is_some_and(|value| value.eq_ignore_ascii_case(b"100-continue"))
}

fn collect(parsed: &[httparse::Header<'_>]) -> Vec<Header> {
    parsed.iter().map(|header| (header.name.to_owned(), header.value.to_vec())).collect()
}

/// Room for the headers of a head of `length` bytes. The shortest header line is four bytes, so
/// the room is in proportion to what the peer actually sent, and it is made once per message.
fn header_room<'a>(length: usize, max_headers: usize) -> Vec<httparse::Header<'a>> {
    vec![httparse::EMPTY_HEADER; max_headers.min(length / 4)]
}

/// llhttp ends lines with CRLF only. `httparse` also takes a bare LF, and a proxy that does not
/// would see different headers than this parser.
fn strict_line_endings(head: &[u8]) -> Result<(), Error> {
    let bare = head.iter().enumerate().any(|(at, byte)| *byte == b'\n' && (at == 0 || head[at - 1] != b'\r'));
    if bare { Err(invalid("HPE_CR_EXPECTED", "Missing expected CR after header value")) } else { Ok(()) }
}

/// The size a chunk's first line announces: hex digits, then optional extensions.
/// `from_str_radix` alone would take a sign.
fn chunk_size(line: &[u8]) -> Result<u64, Error> {
    let digits = line.split(|byte| *byte == b';').next().unwrap_or_default();
    let valid = !digits.is_empty() && digits.len() <= MAX_CHUNK_SIZE_DIGITS && digits.iter().all(u8::is_ascii_hexdigit);
    valid
        .then(|| std::str::from_utf8(digits).ok().and_then(|digits| u64::from_str_radix(digits, 16).ok()))
        .flatten()
        .ok_or(invalid("HPE_INVALID_CHUNK_SIZE", "Invalid character in chunk size"))
}

/// A connection's unread bytes, kept across messages.
pub(super) struct Reader<R> {
    inner: R,
    buffer: Vec<u8>,
    /// The host's bound on a line of chunked framing, and on a message's trailers together.
    max_header_size: usize,
    /// The host's bound on the headers of one head.
    max_headers: usize,
}

impl<R: AsyncRead + Unpin> Reader<R> {
    pub fn new(inner: R, limits: &HttpLimits) -> Self {
        let (max_header_size, max_headers) = (limits.max_header_size, limits.max_headers);
        Self { inner, buffer: Vec::new(), max_header_size, max_headers }
    }

    /// What has been read past the last message taken.
    pub fn buffered(&self) -> &[u8] {
        &self.buffer
    }

    /// The connection itself, for a protocol other than HTTP; what is buffered goes unread.
    pub fn into_inner(self) -> R {
        self.inner
    }

    /// Read more bytes; `false` at the end of input.
    async fn fill(&mut self) -> io::Result<bool> {
        self.buffer.reserve(READ_SIZE);
        Ok(self.inner.read_buf(&mut self.buffer).await? > 0)
    }

    /// Wait for the first byte of a message, past the blank lines llhttp allows before one.
    /// `false` when the peer closed instead.
    pub async fn ready(&mut self) -> io::Result<bool> {
        loop {
            let blank = self.buffer.iter().take_while(|byte| matches!(byte, b'\r' | b'\n')).count();
            self.buffer.drain(..blank);
            if !self.buffer.is_empty() {
                return Ok(true);
            }
            if !self.fill().await? {
                return Ok(false);
            }
        }
    }

    /// Read until `end` is buffered and return the length up to and including it, which may not
    /// pass `max`. Each byte is searched once, however slowly the peer sends.
    async fn through(&mut self, end: &[u8], max: usize) -> Result<usize, Error> {
        let mut searched = 0usize;
        loop {
            // Back up far enough to find an `end` split across two reads.
            let from = searched.saturating_sub(end.len() - 1);
            let found = self.buffer[from..].windows(end.len()).position(|window| window == end);
            if let Some(at) = found {
                let length = from + at + end.len();
                return if length > max { Err(Error::HeaderOverflow) } else { Ok(length) };
            }
            searched = self.buffer.len();
            if searched >= max {
                return Err(Error::HeaderOverflow);
            }
            if !self.fill().await? {
                return Err(if self.buffer.is_empty() { hang_up() } else { aborted() });
            }
        }
    }

    /// The length of the head at the front of the buffer, once all of it has arrived.
    async fn head(&mut self, max: usize) -> Result<usize, Error> {
        let length = self.through(b"\r\n\r\n", max).await?;
        strict_line_endings(&self.buffer[..length])?;
        Ok(length)
    }

    /// The next request head, of at most `max` bytes.
    pub async fn request_head(&mut self, max: usize) -> Result<RequestHead, Error> {
        let length = self.head(max).await?;
        let mut headers = header_room(length, self.max_headers);
        let mut request = httparse::Request::new(&mut headers);
        let parsed = request.parse(&self.buffer[..length]).map_err(parse_error)?;
        if parsed != httparse::Status::Complete(length) {
            return Err(invalid("HPE_INVALID_CONSTANT", "Expected HTTP/"));
        }
        let head = RequestHead {
            method: request.method.unwrap_or("GET").to_owned(),
            target: request.path.unwrap_or("/").to_owned(),
            minor: request.version.unwrap_or(1),
            headers: collect(request.headers),
        };
        self.buffer.drain(..length);
        Ok(head)
    }

    /// The next response head, of at most `max` bytes.
    pub async fn response_head(&mut self, max: usize) -> Result<ResponseHead, Error> {
        let length = self.head(max).await?;
        let mut headers = header_room(length, self.max_headers);
        let mut response = httparse::Response::new(&mut headers);
        let parsed = response.parse(&self.buffer[..length]).map_err(parse_error)?;
        if parsed != httparse::Status::Complete(length) {
            return Err(invalid("HPE_INVALID_CONSTANT", "Expected HTTP/"));
        }
        let head = ResponseHead {
            status: response.code.unwrap_or(0),
            reason: response.reason.unwrap_or("").to_owned(),
            minor: response.version.unwrap_or(1),
            headers: collect(response.headers),
        };
        self.buffer.drain(..length);
        Ok(head)
    }

    async fn exact(&mut self, length: usize) -> Result<Vec<u8>, Error> {
        while self.buffer.len() < length {
            if !self.fill().await? {
                return Err(aborted());
            }
        }
        Ok(self.buffer.drain(..length).collect())
    }

    /// One CRLF-terminated line of chunked framing, without its ending, of at most `max` bytes.
    async fn line(&mut self, max: usize) -> Result<Vec<u8>, Error> {
        let length = self.through(b"\r\n", max).await?;
        let line: Vec<u8> = self.buffer.drain(..length).take(length - 2).collect();
        // A stray CR or LF inside a line is where lenient parsers disagree about its end.
        if line.iter().any(|byte| byte.is_ascii_control() && *byte != b'\t') {
            return Err(invalid("HPE_INVALID_CHUNK_SIZE", "Invalid character in chunk size"));
        }
        Ok(line)
    }

    /// The next piece of a body, of at most `room` bytes: `None` once the body is complete.
    pub async fn body_chunk(&mut self, framing: &mut Framing, room: usize) -> Result<Option<Vec<u8>>, Error> {
        match framing {
            Framing::Length(0) => Ok(None),
            Framing::Length(remaining) => {
                if *remaining > room as u64 {
                    return Err(Error::TooLarge);
                }
                if self.buffer.is_empty() && !self.fill().await? {
                    return Err(aborted());
                }
                let take = (*remaining).min(self.buffer.len() as u64) as usize;
                *remaining -= take as u64;
                Ok(Some(self.buffer.drain(..take).collect()))
            }
            Framing::Chunked => {
                let size = chunk_size(&self.line(self.max_header_size).await?)?;
                if size == 0 {
                    // Trailers, up to the blank line that ends the message; together they are
                    // held to the size of a head.
                    let mut allowed = self.max_header_size;
                    loop {
                        // The blank line itself always fits.
                        let trailer = self.line(allowed.max(2)).await?;
                        if trailer.is_empty() {
                            break;
                        }
                        allowed = allowed.saturating_sub(trailer.len() + 2);
                    }
                    *framing = Framing::Length(0);
                    return Ok(None);
                }
                // Checked before the chunk is read, so the buffer never grows past the limit.
                if size > room as u64 {
                    return Err(Error::TooLarge);
                }
                let data = self.exact(size as usize).await?;
                if self.exact(2).await? != b"\r\n" {
                    return Err(invalid("HPE_STRICT", "Expected LF after chunk data"));
                }
                Ok(Some(data))
            }
            Framing::Close => {
                if self.buffer.is_empty() && !self.fill().await? {
                    *framing = Framing::Length(0);
                    return Ok(None);
                }
                if self.buffer.len() > room {
                    return Err(Error::TooLarge);
                }
                Ok(Some(std::mem::take(&mut self.buffer)))
            }
        }
    }

    /// A whole body of at most `limit` bytes.
    pub async fn body(&mut self, mut framing: Framing, limit: usize) -> Result<Vec<u8>, Error> {
        let mut body = Vec::new();
        while let Some(chunk) = self.body_chunk(&mut framing, limit - body.len()).await? {
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::AsyncWriteExt as _;

    use super::*;

    const LIMIT: usize = 1024;

    /// A reader held to the host's default limits.
    fn reader<R: AsyncRead + Unpin>(inner: R) -> Reader<R> {
        Reader::new(inner, &HttpLimits::default())
    }

    /// The host's default limit on a head.
    fn head_size() -> usize {
        HttpLimits::default().max_header_size
    }

    fn headers(pairs: &[(&str, &str)]) -> Vec<Header> {
        pairs.iter().map(|(name, value)| ((*name).to_owned(), value.as_bytes().to_vec())).collect()
    }

    fn code(error: Error) -> &'static str {
        match error {
            Error::Invalid { code, .. } => code,
            Error::HeaderOverflow => "overflow",
            Error::TooLarge => "too large",
            Error::Io(_) => "io",
        }
    }

    /// The request `wire` holds, read to the end of its body.
    async fn request(wire: &[u8]) -> Result<(RequestHead, Vec<u8>), Error> {
        let mut reader = reader(wire);
        let head = reader.request_head(head_size()).await?;
        let framing = request_framing(&head.headers)?;
        let body = reader.body(framing, LIMIT).await?;
        Ok((head, body))
    }

    async fn rejected(wire: &[u8]) -> &'static str {
        code(request(wire).await.err().expect("the request should be refused"))
    }

    #[tokio::test]
    async fn requests_keep_raw_headers_and_read_chunked_bodies() {
        let wire: &[u8] =
            b"POST /items HTTP/1.1\r\nHost: x\r\nX-Twice: a\r\nx-twice: b\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n0\r\nTrailer: t\r\n\r\n";
        let mut reader = reader(wire);
        let head = reader.request_head(head_size()).await.unwrap();
        assert_eq!((head.method.as_str(), head.target.as_str(), head.minor), ("POST", "/items", 1));
        assert_eq!(head.headers[1], ("X-Twice".to_owned(), b"a".to_vec()));
        assert_eq!(head.headers[2], ("x-twice".to_owned(), b"b".to_vec()));
        let framing = request_framing(&head.headers).unwrap();
        assert_eq!(reader.body(framing, LIMIT).await.unwrap(), b"hello");
        assert!(!reader.ready().await.unwrap());
    }

    #[tokio::test]
    async fn pipelined_requests_are_read_one_at_a_time() {
        let wire: &[u8] = b"\r\nPOST /a HTTP/1.1\r\nContent-Length: 2\r\n\r\nhi\r\nGET /b HTTP/1.1\r\n\r\n";
        let mut reader = reader(wire);
        assert!(reader.ready().await.unwrap());
        let first = reader.request_head(head_size()).await.unwrap();
        assert_eq!(reader.body(request_framing(&first.headers).unwrap(), LIMIT).await.unwrap(), b"hi");
        assert!(reader.ready().await.unwrap());
        assert_eq!(reader.request_head(head_size()).await.unwrap().target, "/b");
        assert!(!reader.ready().await.unwrap());
    }

    #[tokio::test]
    async fn a_head_arriving_byte_by_byte_parses() {
        let (mut peer, ours) = tokio::io::duplex(1);
        let sender = tokio::spawn(async move {
            for byte in b"GET /slow HTTP/1.1\r\nHost: x\r\n\r\n" {
                peer.write_all(&[*byte]).await.unwrap();
            }
        });
        let head = reader(ours).request_head(head_size()).await.unwrap();
        assert_eq!((head.target.as_str(), head.headers.len()), ("/slow", 1));
        sender.await.unwrap();
    }

    #[tokio::test]
    async fn smuggling_vectors_are_refused() {
        // Both framings at once, in either order.
        let both =
            rejected(b"POST / HTTP/1.1\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n").await;
        assert_eq!(both, "HPE_UNEXPECTED_CONTENT_LENGTH");
        let both =
            rejected(b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n0\r\n\r\n").await;
        assert_eq!(both, "HPE_UNEXPECTED_CONTENT_LENGTH");

        // Two lengths, even when they agree.
        let twice = rejected(b"POST / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nab").await;
        assert_eq!(twice, "HPE_UNEXPECTED_CONTENT_LENGTH");
        let twice = rejected(b"POST / HTTP/1.1\r\nContent-Length: 1\r\ncontent-length: 1\r\n\r\na").await;
        assert_eq!(twice, "HPE_UNEXPECTED_CONTENT_LENGTH");

        // Lengths that are not plain digits.
        for length in ["+5", "-5", "5, 5", "0x5", "5 5", "", "five", "99999999999999999999999"] {
            let wire = format!("POST / HTTP/1.1\r\nContent-Length: {length}\r\n\r\nhello");
            assert_eq!(rejected(wire.as_bytes()).await, "HPE_INVALID_CONTENT_LENGTH", "{length:?}");
        }

        // `chunked` anywhere but last does not delimit the body.
        for coding in ["gzip", "chunked, gzip", "chunked, identity", "xchunked"] {
            let wire = format!("POST / HTTP/1.1\r\nTransfer-Encoding: {coding}\r\n\r\n0\r\n\r\n");
            assert_eq!(rejected(wire.as_bytes()).await, "HPE_INVALID_TRANSFER_ENCODING", "{coding:?}");
        }
        let split = rejected(b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: gzip\r\n\r\n").await;
        assert_eq!(split, "HPE_INVALID_TRANSFER_ENCODING");

        // Header names a lenient parser would read differently.
        assert_eq!(rejected(b"POST / HTTP/1.1\r\nContent-Length : 5\r\n\r\nhello").await, "HPE_INVALID_HEADER_TOKEN");
        assert_eq!(rejected(b"POST / HTTP/1.1\r\n Content-Length: 5\r\n\r\nhello").await, "HPE_INVALID_HEADER_TOKEN");
        assert_eq!(rejected(b"GET / HTTP/1.1\r\nX: a\r\n folded\r\n\r\n").await, "HPE_INVALID_HEADER_TOKEN");

        // Bare line feeds as line endings.
        assert_eq!(rejected(b"GET / HTTP/1.1\nHost: x\r\n\r\n").await, "HPE_CR_EXPECTED");
        assert_eq!(rejected(b"GET / HTTP/1.1\r\nHost: x\nX: y\r\n\r\n").await, "HPE_CR_EXPECTED");
    }

    #[tokio::test]
    async fn chunked_coding_is_accepted_as_the_final_coding_only() {
        let (_, body) =
            request(b"POST / HTTP/1.1\r\nTransfer-Encoding: gzip, Chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n").await.unwrap();
        assert_eq!(body, b"ok");
        let (_, body) =
            request(b"POST / HTTP/1.1\r\nTransfer-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n")
                .await
                .unwrap();
        assert_eq!(body, b"");
    }

    #[tokio::test]
    async fn chunk_framing_is_strict() {
        let chunked = |body: &str| format!("POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n{body}").into_bytes();

        // Sizes are hex digits and nothing else.
        for size in ["+5", "-5", " 5", "5 ", "0x5", "", "g", "11111111111111111"] {
            let wire = chunked(&format!("{size}\r\nhello\r\n0\r\n\r\n"));
            assert_eq!(rejected(&wire).await, "HPE_INVALID_CHUNK_SIZE", "{size:?}");
        }

        // A bare LF does not end the size line, and chunk data ends with CRLF.
        assert_eq!(rejected(&chunked("5\nhello\r\n0\r\n\r\n")).await, "HPE_INVALID_CHUNK_SIZE");
        assert_eq!(rejected(&chunked("5;a=\rb\r\nhello\r\n0\r\n\r\n")).await, "HPE_INVALID_CHUNK_SIZE");
        assert_eq!(rejected(&chunked("5\r\nhelloXX0\r\n\r\n")).await, "HPE_STRICT");

        // A body cut short is an error, not a short body.
        assert_eq!(rejected(&chunked("5\r\nhel")).await, "io");
        assert_eq!(rejected(&chunked("5\r\nhello\r\n")).await, "io");
    }

    #[tokio::test]
    async fn bodies_stop_at_the_limit() {
        // An announced length is refused before a byte of it is read.
        let long = format!("POST / HTTP/1.1\r\nContent-Length: {}\r\n\r\n", LIMIT + 1);
        assert_eq!(rejected(long.as_bytes()).await, "too large");
        let huge = b"POST / HTTP/1.1\r\nContent-Length: 18446744073709551615\r\n\r\n";
        assert_eq!(rejected(huge).await, "too large");

        // So is one chunk past it, and many small chunks adding up past it.
        let chunk = b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nffffffffffffffff\r\n";
        assert_eq!(rejected(chunk).await, "too large");
        let mut drip = b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        drip.extend(b"10\r\n0123456789abcdef\r\n".repeat(LIMIT / 16 + 1));
        assert_eq!(rejected(&drip).await, "too large");

        // A body of exactly the limit is taken.
        let mut exact = format!("POST / HTTP/1.1\r\nContent-Length: {LIMIT}\r\n\r\n").into_bytes();
        exact.extend(vec![b'x'; LIMIT]);
        assert_eq!(request(&exact).await.unwrap().1.len(), LIMIT);
    }

    #[tokio::test]
    async fn responses_read_to_close_stop_at_the_limit() {
        let mut wire = b"HTTP/1.1 200 OK\r\n\r\n".to_vec();
        wire.extend(vec![b'x'; LIMIT + 1]);
        let mut reader = reader(wire.as_slice());
        let head = reader.response_head(head_size()).await.unwrap();
        let framing = response_framing("GET", &head).unwrap();
        assert_eq!(code(reader.body(framing, LIMIT).await.unwrap_err()), "too large");
    }

    #[tokio::test]
    async fn heads_stop_at_the_limit_however_they_arrive() {
        // Complete in one read, but longer than the limit.
        let wire = b"GET / HTTP/1.1\r\nX-Long: 0123456789012345678901234567890123456789\r\n\r\n";
        let error = reader(wire.as_slice()).request_head(32).await.err().unwrap();
        assert_eq!(code(error), "overflow");

        // Never completing.
        let endless = vec![b'a'; 4 * head_size()];
        let error = reader(endless.as_slice()).request_head(head_size()).await.err().unwrap();
        assert_eq!(code(error), "overflow");

        // More headers than Node counts.
        let mut many = b"GET / HTTP/1.1\r\n".to_vec();
        many.extend(b"a:\r\n".repeat(HttpLimits::default().max_headers + 1));
        many.extend(b"\r\n");
        let error = reader(many.as_slice()).request_head(usize::MAX).await.err().unwrap();
        assert_eq!(code(error), "overflow");
    }

    #[tokio::test]
    async fn trailers_and_chunk_extensions_are_bounded() {
        let mut trailers = b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n".to_vec();
        trailers.extend(b"X-Trailer: 0123456789\r\n".repeat(head_size() / 16));
        trailers.extend(b"\r\n");
        assert_eq!(rejected(&trailers).await, "overflow");

        let mut extension = b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n1;".to_vec();
        extension.extend(vec![b'e'; 2 * head_size()]);
        assert_eq!(rejected(&extension).await, "overflow");
    }

    #[tokio::test]
    async fn responses_without_length_read_to_close() {
        let wire: &[u8] = b"HTTP/1.0 200 Fine\r\nContent-Type: text/plain\r\n\r\nall of it";
        let mut reader = reader(wire);
        let head = reader.response_head(head_size()).await.unwrap();
        assert_eq!((head.status, head.reason.as_str(), head.minor), (200, "Fine", 0));
        let framing = response_framing("GET", &head).unwrap();
        assert_eq!(reader.body(framing, LIMIT).await.unwrap(), b"all of it");
    }

    #[test]
    fn response_framing_follows_the_same_rules() {
        let head = |pairs: &[(&str, &str)]| ResponseHead {
            status: 200,
            reason: "OK".into(),
            minor: 1,
            headers: headers(pairs),
        };
        assert_eq!(response_framing("GET", &head(&[("Content-Length", "7")])).unwrap(), Framing::Length(7));
        assert_eq!(response_framing("GET", &head(&[("Transfer-Encoding", "chunked")])).unwrap(), Framing::Chunked);
        // Not chunked last: the body runs to the end of the connection.
        assert_eq!(response_framing("GET", &head(&[("Transfer-Encoding", "chunked, gzip")])).unwrap(), Framing::Close);
        assert_eq!(response_framing("HEAD", &head(&[("Content-Length", "7")])).unwrap(), Framing::Length(0));
        let both = head(&[("Content-Length", "7"), ("Transfer-Encoding", "chunked")]);
        assert_eq!(code(response_framing("GET", &both).unwrap_err()), "HPE_UNEXPECTED_CONTENT_LENGTH");
        assert_eq!(
            code(response_framing("GET", &head(&[("Content-Length", "+7")])).unwrap_err()),
            "HPE_INVALID_CONTENT_LENGTH"
        );
    }

    #[test]
    fn connections_persist_by_version_and_header() {
        assert!(keep_alive(1, &headers(&[])));
        assert!(!keep_alive(1, &headers(&[("Connection", "Keep-Alive, Close")])));
        assert!(!keep_alive(0, &headers(&[])));
        assert!(keep_alive(0, &headers(&[("connection", "keep-alive")])));
    }
}
