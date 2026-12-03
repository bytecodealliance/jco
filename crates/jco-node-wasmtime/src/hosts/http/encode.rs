//! HTTP/1.1 as it is written to the wire, from parts a guest supplied.
//!
//! Nothing a guest passes reaches the socket unchecked: a CR or LF in a method, a path, a status
//! message or a header would let it end the line and write a head (or a whole second message)
//! of its own. The checks and the errors are Node's (`_http_common.js`, `_http_outgoing.js`),
//! which makes the same refusals before it writes a byte.

use std::time::SystemTime;

use crate::errno::NodeError;

use super::wire::{self, Header};

/// The chunk that ends a chunked body.
pub(super) const LAST_CHUNK: &[u8] = b"0\r\n\r\n";

/// Node's `checkIsHttpToken`: the characters of an RFC 9110 token.
fn is_token(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

/// Node's `checkInvalidHeaderChar`: a tab, visible ASCII or a space, or a byte of obs-text.
fn is_field_byte(byte: u8) -> bool {
    byte == b'\t' || (0x20..=0x7e).contains(&byte) || byte >= 0x80
}

fn invalid_character(what: &str) -> NodeError {
    NodeError::coded("TypeError", "ERR_INVALID_CHAR", format!("Invalid character in {what}"))
}

/// `METHOD path HTTP/1.1`, refusing what Node's `ClientRequest` refuses.
pub(super) fn request_line(method: &str, path: &str) -> Result<Vec<u8>, NodeError> {
    if !is_token(method) {
        return Err(NodeError::coded(
            "TypeError",
            "ERR_INVALID_HTTP_TOKEN",
            format!("Method must be a valid HTTP token [\"{}\"]", method.escape_debug()),
        ));
    }

    // Node takes U+0021 to U+00FF and writes them as Latin-1.
    let target: Option<Vec<u8>> =
        path.chars().map(|character| u8::try_from(character).ok().filter(|byte| *byte > b' ')).collect();
    let target = target.filter(|target| !target.is_empty()).ok_or_else(|| {
        NodeError::coded("TypeError", "ERR_UNESCAPED_CHARACTERS", "Request path contains unescaped characters")
    })?;

    Ok([method.as_bytes(), b" ", &target, b" HTTP/1.1"].concat())
}

/// `HTTP/1.1 status reason`, refusing what Node's `writeHead` refuses. An empty `reason` is
/// the status code's standard one.
pub(super) fn status_line(status: u16, reason: &str) -> Result<Vec<u8>, NodeError> {
    if !(100..=999).contains(&status) {
        return Err(NodeError::coded(
            "RangeError",
            "ERR_HTTP_INVALID_STATUS_CODE",
            format!("Invalid status code: {status}"),
        ));
    }
    if !reason.bytes().all(is_field_byte) {
        return Err(invalid_character("statusMessage"));
    }
    let reason = match reason {
        "" => http::StatusCode::from_u16(status).ok().and_then(|code| code.canonical_reason()).unwrap_or("unknown"),
        given => given,
    };
    Ok(format!("HTTP/1.1 {status} {reason}").into_bytes())
}

/// A message head: the start line, then each header as the guest spelled it.
pub(super) fn head(start_line: Vec<u8>, headers: &[Header]) -> Result<Vec<u8>, NodeError> {
    let mut out = start_line;
    out.extend_from_slice(b"\r\n");
    for (name, value) in headers {
        if !is_token(name) {
            return Err(NodeError::coded(
                "TypeError",
                "ERR_INVALID_HTTP_TOKEN",
                format!("Header name must be a valid HTTP token [\"{}\"]", name.escape_debug()),
            ));
        }
        if !value.iter().copied().all(is_field_byte) {
            return Err(invalid_character(&format!("header content [\"{name}\"]")));
        }
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(value);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"\r\n");
    Ok(out)
}

/// `data` as one chunk of a chunked body. Nothing for no data: an empty chunk ends the body.
pub(super) fn chunk(out: &mut Vec<u8>, data: &[u8]) {
    if data.is_empty() {
        return;
    }
    out.extend_from_slice(format!("{:x}\r\n", data.len()).as_bytes());
    out.extend_from_slice(data);
    out.extend_from_slice(b"\r\n");
}

/// How the headers a guest set say its body is delimited.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Declared {
    /// `Transfer-Encoding` ending in `chunked`.
    Chunked,
    /// A `Transfer-Encoding` that does not end in `chunked`: only the connection closing ends it.
    Unframed,
    Length(u64),
    Nothing,
}

/// Read the framing off a guest's headers, and leave them saying one thing only: a sender must
/// not give a `Content-Length` next to a `Transfer-Encoding` (RFC 9112, 6.2).
pub(super) fn declared(headers: &mut Vec<Header>) -> Result<Declared, NodeError> {
    let length = wire::content_length(headers).map_err(|_| {
        NodeError::coded("TypeError", "ERR_INVALID_ARG_VALUE", "The Content-Length header must be one decimal number")
    })?;
    let Some(chunked) = wire::transfer_encoding(headers) else {
        return Ok(length.map_or(Declared::Nothing, Declared::Length));
    };
    headers.retain(|(name, _)| !name.eq_ignore_ascii_case("content-length"));
    Ok(if chunked { Declared::Chunked } else { Declared::Unframed })
}

/// `Date` as Node's `utcDate()` writes it.
pub(super) fn date(at: SystemTime) -> Vec<u8> {
    httpdate::fmt_http_date(at).into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &[u8])]) -> Vec<Header> {
        pairs.iter().map(|(name, value)| ((*name).to_owned(), value.to_vec())).collect()
    }

    fn code(error: &NodeError) -> &str {
        error.code.as_deref().unwrap_or_default()
    }

    #[test]
    fn heads_are_written_as_given() {
        let start = request_line("POST", "/items?q=1").unwrap();
        let written = head(start, &headers(&[("X-Mixed-Case", b"a\tb"), ("x-mixed-case", b"caf\xe9")])).unwrap();
        assert_eq!(written, b"POST /items?q=1 HTTP/1.1\r\nX-Mixed-Case: a\tb\r\nx-mixed-case: caf\xe9\r\n\r\n");
    }

    #[test]
    fn header_injection_is_refused() {
        // A value that would end its line and start another header, or another message.
        for value in [&b"a\r\nSet-Cookie: x"[..], b"a\nb", b"a\rb", b"a\0b", b"\x7f", b"\x1b[0m"] {
            let error = head(Vec::new(), &headers(&[("X-Value", value)])).unwrap_err();
            assert_eq!(error.message, "Invalid character in header content [\"X-Value\"]");
            assert_eq!((error.name.as_str(), code(&error)), ("TypeError", "ERR_INVALID_CHAR"));
        }

        // A name that would do the same, or is not a token at all.
        for name in ["X-A: b\r\nX-B", "X A", "X:A", "", "X-\u{e9}", "(x)"] {
            let error = head(Vec::new(), &headers(&[(name, b"v")])).unwrap_err();
            assert_eq!((error.name.as_str(), code(&error)), ("TypeError", "ERR_INVALID_HTTP_TOKEN"), "{name:?}");
        }
    }

    #[test]
    fn request_lines_cannot_be_split() {
        for method in ["GET / HTTP/1.1\r\nX: y\r\n\r\nGET", "GE T", "", "G\u{e9}T"] {
            assert_eq!(code(&request_line(method, "/").unwrap_err()), "ERR_INVALID_HTTP_TOKEN", "{method:?}");
        }
        for path in ["/ HTTP/1.1\r\nHost: evil\r\n\r\n", "/a b", "/a\tb", "/a\r\n", "/\0", "", "/\u{2603}"] {
            let error = request_line("GET", path).unwrap_err();
            assert_eq!(error.message, "Request path contains unescaped characters");
            assert_eq!(code(&error), "ERR_UNESCAPED_CHARACTERS", "{path:?}");
        }

        // Node writes the path as Latin-1.
        assert_eq!(request_line("GET", "/caf\u{e9}").unwrap(), b"GET /caf\xe9 HTTP/1.1");
    }

    #[test]
    fn status_lines_cannot_be_split() {
        assert_eq!(status_line(404, "").unwrap(), b"HTTP/1.1 404 Not Found");
        assert_eq!(status_line(299, "").unwrap(), b"HTTP/1.1 299 unknown");
        assert_eq!(status_line(200, "Fine by me").unwrap(), b"HTTP/1.1 200 Fine by me");
        for reason in ["OK\r\nSet-Cookie: x", "OK\n", "O\0K"] {
            let error = status_line(200, reason).unwrap_err();
            assert_eq!(error.message, "Invalid character in statusMessage");
            assert_eq!(code(&error), "ERR_INVALID_CHAR");
        }
        for status in [0, 99, 1000] {
            let error = status_line(status, "").unwrap_err();
            assert_eq!((error.name.as_str(), code(&error)), ("RangeError", "ERR_HTTP_INVALID_STATUS_CODE"));
        }
    }

    #[test]
    fn chunks_carry_their_size_in_hex() {
        let mut out = Vec::new();
        chunk(&mut out, &[b'x'; 26]);
        chunk(&mut out, b"");
        out.extend_from_slice(LAST_CHUNK);
        assert_eq!(out, b"1a\r\nxxxxxxxxxxxxxxxxxxxxxxxxxx\r\n0\r\n\r\n");
    }

    #[test]
    fn declared_framing_is_single_valued() {
        assert_eq!(declared(&mut headers(&[])).unwrap(), Declared::Nothing);
        assert_eq!(declared(&mut headers(&[("content-length", b"12")])).unwrap(), Declared::Length(12));
        assert_eq!(declared(&mut headers(&[("Transfer-Encoding", b"gzip, chunked")])).unwrap(), Declared::Chunked);
        assert_eq!(declared(&mut headers(&[("Transfer-Encoding", b"gzip")])).unwrap(), Declared::Unframed);

        // Both: the length goes, as it would be the one a second parser might believe.
        let mut both = headers(&[("Content-Length", b"3"), ("Transfer-Encoding", b"chunked"), ("X", b"y")]);
        assert_eq!(declared(&mut both).unwrap(), Declared::Chunked);
        assert_eq!(both, headers(&[("Transfer-Encoding", b"chunked"), ("X", b"y")]));

        // Lengths no parser agrees on.
        for length in [&b"+3"[..], b"3, 3", b"three"] {
            assert_eq!(
                code(&declared(&mut headers(&[("Content-Length", length)])).unwrap_err()),
                "ERR_INVALID_ARG_VALUE"
            );
        }
        let twice = declared(&mut headers(&[("Content-Length", b"3"), ("Content-Length", b"3")]));
        assert_eq!(code(&twice.unwrap_err()), "ERR_INVALID_ARG_VALUE");
    }

    #[test]
    fn dates_are_imf_fixdate() {
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(784_111_777);
        assert_eq!(date(at), b"Sun, 06 Nov 1994 08:49:37 GMT");
    }
}
