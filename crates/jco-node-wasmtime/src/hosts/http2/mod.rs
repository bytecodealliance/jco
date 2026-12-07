//! `jco:node/http2`: HTTP/2 servers and client sessions, over cleartext TCP (h2c) or TLS, as
//! Jco's direct Node provider (`http2-host-node.ts`) offers them.
//!
//! The contract is buffered on both sides, so this is too: a server reads a stream's whole request
//! before handing it to the guest's `stream-listener`, and a client stream returns the whole
//! response from `finish`. Because whole bodies sit in host memory, everything a peer decides is
//! capped here (see the `MAX_*` constants); a guest's HTTP/2 settings are honoured within those
//! caps. TLS sessions (`secure`, `https:`) take the `tls` grant and a secure context from
//! `jco:node/tls` as well as this interface's grant; without them they are refused with Jco's
//! code for a missing TLS provider.
//!
//! Not honoured, because h2 has no counterpart: `allow-http1`,
//! `strict-field-whitespace-validation`, `wait-for-trailers` (trailers are always awaited),
//! custom settings, a ping's payload, and changing the settings of a session that is already
//! open.

mod client;
mod server;

use std::sync::Arc;

use bytes::Bytes;
use h2::{RecvStream, SendStream};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    task::JoinHandle,
};

use crate::{
    bindings::jco::node::http2::{Errno, Error, Header, Host, Http2Settings},
    errno::NodeError,
    hosts::net,
    limits::Http2Limits,
    plugin::NodeView,
};

pub use client::{ClientSession, ClientStream};
pub use server::{Http2Server, IncomingStream};

type Http2Result<T> = wash_runtime::wasmtime::Result<Result<T, Error>>;

crate::node_error_from!(Error { errno: Errno, syscall, hostname, address, port });

/// The largest flow-control window HTTP/2 allows.
const MAX_WINDOW_SIZE: u32 = (1 << 31) - 1;

/// An error with a Node `code` and nothing from the OS.
fn coded(code: &str, message: impl Into<String>) -> NodeError {
    NodeError::coded("Error", code, message)
}

/// A protocol failure, coded as Node codes its HTTP/2 errors.
fn protocol(error: h2::Error) -> NodeError {
    if let Some(io) = error.get_io() {
        return net::socket_error(io, "read", None);
    }
    match error.reason() {
        Some(reason) => coded("ERR_HTTP2_STREAM_ERROR", format!("Stream closed with error code {reason:?}")),
        None => coded("ERR_HTTP2_ERROR", error.to_string()),
    }
}

fn tls_required() -> NodeError {
    coded(
        "ERR_JCO_TLS_ADAPTER_REQUIRED",
        "HTTP/2 over TLS needs a secure context from jco:node/tls: grant tls to the workload",
    )
}

/// A background task that ends with its owner, however the owner goes away.
struct Task<T>(JoinHandle<T>);

impl<T> Drop for Task<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// The settings Node advertises by default.
fn default_settings() -> Http2Settings {
    Http2Settings {
        header_table_size: Some(4096),
        enable_push: Some(false),
        initial_window_size: Some(65_535),
        max_frame_size: Some(16_384),
        max_concurrent_streams: Some(u32::MAX),
        max_header_list_size: Some(65_535),
        enable_connect_protocol: Some(false),
        custom_settings: Vec::new(),
    }
}

/// The settings a session is really opened with: the guest's where it gave any and Node's
/// defaults where it did not, within the host's caps. Push is never offered.
fn effective(settings: &Http2Settings, limits: &Http2Limits) -> Http2Settings {
    let defaults = default_settings();
    let within = |asked: Option<u32>, default: Option<u32>, cap: u32| asked.or(default).map(|value| value.min(cap));
    Http2Settings {
        header_table_size: within(settings.header_table_size, defaults.header_table_size, limits.max_header_table_size),
        enable_push: Some(false),
        initial_window_size: within(settings.initial_window_size, defaults.initial_window_size, MAX_WINDOW_SIZE),
        // h2 panics on a frame size outside the protocol's range.
        max_frame_size: within(settings.max_frame_size, defaults.max_frame_size, limits.max_frame_size)
            .map(|size| size.max(16_384)),
        max_concurrent_streams: within(
            settings.max_concurrent_streams,
            defaults.max_concurrent_streams,
            limits.max_concurrent_streams,
        ),
        max_header_list_size: within(
            settings.max_header_list_size,
            defaults.max_header_list_size,
            limits.max_header_list_size,
        ),
        enable_connect_protocol: Some(settings.enable_connect_protocol == Some(true)),
        custom_settings: settings.custom_settings.clone(),
    }
}

/// Whether HTTP/2 forbids the header as one that describes an HTTP/1 connection.
fn connection_specific(name: &str, value: &[u8]) -> bool {
    match name {
        "connection" | "keep-alive" | "proxy-connection" | "transfer-encoding" | "upgrade" | "http2-settings" => true,
        "te" => value != b"trailers",
        _ => false,
    }
}

/// The fields other than pseudo-headers, refused as Node refuses the ones HTTP/2 cannot carry.
fn header_map(fields: &[Header]) -> Result<::http::HeaderMap, NodeError> {
    let mut map = ::http::HeaderMap::new();
    for field in fields.iter().filter(|field| !field.name.starts_with(':')) {
        let lower = field.name.to_ascii_lowercase();
        if connection_specific(&lower, &field.value) {
            return Err(coded(
                "ERR_HTTP2_INVALID_CONNECTION_HEADERS",
                format!("HTTP/1 Connection specific headers are forbidden: \"{lower}\""),
            ));
        }
        let name = ::http::HeaderName::from_bytes(lower.as_bytes()).map_err(|_| {
            coded("ERR_INVALID_HTTP_TOKEN", format!("Header name must be a valid HTTP token [\"{}\"]", field.name))
        })?;
        let value = ::http::HeaderValue::from_bytes(&field.value).map_err(|_| {
            coded("ERR_INVALID_CHAR", format!("Invalid character in header content [\"{}\"]", field.name))
        })?;
        map.append(name, value);
    }
    Ok(map)
}

fn pseudo<'a>(fields: &'a [Header], name: &str) -> Option<&'a [u8]> {
    fields.iter().find(|field| field.name == name).map(|field| field.value.as_slice())
}

fn fields_of(map: &::http::HeaderMap) -> Vec<Header> {
    map.iter().map(|(name, value)| Header { name: name.as_str().into(), value: value.as_bytes().to_vec() }).collect()
}

/// A whole body and its trailers.
struct Body {
    data: Vec<u8>,
    trailers: Vec<Header>,
    /// The body's share of the budget it was read against, held for as long as this is.
    reserved: Option<OwnedSemaphorePermit>,
}

/// Why a body could not be buffered.
#[derive(Debug)]
enum BodyError {
    /// It is larger than `limit`, or than what is left of the budget.
    TooLarge,
    Protocol(h2::Error),
}

/// A whole body of at most `limit` bytes, then its trailers, releasing flow-control capacity as
/// the data arrives. With a `budget` (one permit a byte), the bytes are also taken from it.
async fn read_body(mut body: RecvStream, limit: usize, budget: Option<&Arc<Semaphore>>) -> Result<Body, BodyError> {
    let mut data = Vec::new();
    let mut reserved: Option<OwnedSemaphorePermit> = None;
    while let Some(chunk) = body.data().await {
        let chunk = chunk.map_err(BodyError::Protocol)?;
        if chunk.len() > limit - data.len() {
            return Err(BodyError::TooLarge);
        }

        // Count the bytes before making room for more: a refused body stops growing here.
        if let Some(budget) = budget.filter(|_| !chunk.is_empty()) {
            let size = u32::try_from(chunk.len()).map_err(|_| BodyError::TooLarge)?;
            let more = budget.clone().try_acquire_many_owned(size).map_err(|_| BodyError::TooLarge)?;
            match &mut reserved {
                Some(reserved) => reserved.merge(more),
                None => reserved = Some(more),
            }
        }
        let _ = body.flow_control().release_capacity(chunk.len());
        data.extend_from_slice(&chunk);
    }
    let trailers = body.trailers().await.map_err(BodyError::Protocol)?;
    Ok(Body { data, trailers: trailers.as_ref().map(fields_of).unwrap_or_default(), reserved })
}

/// Send `body` as flow control allows, ending the stream after it when `end`.
async fn send_all(stream: &mut SendStream<Bytes>, body: Vec<u8>, end: bool) -> Result<(), h2::Error> {
    let mut body = Bytes::from(body);
    if body.is_empty() {
        return if end { stream.send_data(Bytes::new(), true) } else { Ok(()) };
    }
    while !body.is_empty() {
        stream.reserve_capacity(body.len());
        let granted = match std::future::poll_fn(|context| stream.poll_capacity(context)).await {
            Some(granted) => granted?,
            None => return Err(h2::Error::from(h2::Reason::STREAM_CLOSED)),
        };
        if granted == 0 {
            continue;
        }
        let chunk = body.split_to(granted.min(body.len()));
        stream.send_data(chunk, end && body.is_empty())?;
    }
    Ok(())
}

impl Host for NodeView<'_> {}

#[cfg(test)]
mod tests {
    use super::*;

    fn asking(change: impl FnOnce(&mut Http2Settings)) -> Http2Settings {
        let mut settings = Http2Settings { custom_settings: Vec::new(), ..default_settings() };
        settings.max_concurrent_streams = None;
        change(&mut settings);
        effective(&settings, &Http2Limits::default())
    }

    #[test]
    fn settings_default_to_the_host_caps_where_node_has_no_limit() {
        let asked = Http2Settings {
            header_table_size: None,
            enable_push: Some(true),
            initial_window_size: None,
            max_frame_size: None,
            max_concurrent_streams: None,
            max_header_list_size: None,
            enable_connect_protocol: None,
            custom_settings: Vec::new(),
        };
        let settings = effective(&asked, &Http2Limits::default());
        assert_eq!(settings.max_concurrent_streams, Some(128));
        assert_eq!(settings.max_header_list_size, Some(65_535));
        assert_eq!(settings.initial_window_size, Some(65_535));
        assert_eq!(settings.max_frame_size, Some(16_384));
        assert_eq!(settings.enable_push, Some(false));
    }

    #[test]
    fn a_guest_setting_is_honoured_within_the_host_caps() {
        assert_eq!(asking(|s| s.max_concurrent_streams = Some(5)).max_concurrent_streams, Some(5));
        assert_eq!(asking(|s| s.max_concurrent_streams = Some(u32::MAX)).max_concurrent_streams, Some(128));
        assert_eq!(asking(|s| s.max_header_list_size = Some(u32::MAX)).max_header_list_size, Some(1 << 20));
        assert_eq!(asking(|s| s.max_header_list_size = Some(100)).max_header_list_size, Some(100));
        assert_eq!(asking(|s| s.initial_window_size = Some(u32::MAX)).initial_window_size, Some(MAX_WINDOW_SIZE));
        assert_eq!(asking(|s| s.header_table_size = Some(u32::MAX)).header_table_size, Some(64 << 10));

        // Outside the protocol's range in either direction, where h2 would panic.
        assert_eq!(asking(|s| s.max_frame_size = Some(1)).max_frame_size, Some(16_384));

        // The caps are the embedder's to move.
        let limits = Http2Limits { max_concurrent_streams: 4, ..Http2Limits::default() };
        assert_eq!(effective(&default_settings(), &limits).max_concurrent_streams, Some(4));
        assert_eq!(asking(|s| s.max_frame_size = Some(u32::MAX)).max_frame_size, Some(1 << 20));
    }

    #[test]
    fn connection_headers_are_refused_as_node_refuses_them() {
        let field = |name: &str, value: &str| Header { name: name.into(), value: value.as_bytes().to_vec() };
        for refused in [field("Connection", "close"), field("transfer-encoding", "chunked"), field("te", "gzip")] {
            let error = header_map(&[refused]).unwrap_err();
            assert_eq!(error.code.as_deref(), Some("ERR_HTTP2_INVALID_CONNECTION_HEADERS"));
        }
        let allowed = header_map(&[field(":status", "200"), field("TE", "trailers"), field("x-a", "b")]).unwrap();
        assert_eq!(allowed.len(), 2);
        assert_eq!(header_map(&[field("bad name", "x")]).unwrap_err().code.as_deref(), Some("ERR_INVALID_HTTP_TOKEN"));
        assert_eq!(header_map(&[field("x", "a\nb")]).unwrap_err().code.as_deref(), Some("ERR_INVALID_CHAR"));
    }
}
