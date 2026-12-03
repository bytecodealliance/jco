//! Node's TLS options, read out of the wire graph.

use std::time::Duration;

use rustls::SupportedProtocolVersion;

use super::wire::Value;
use crate::{
    errno::NodeError,
    hosts::tls_config::{ClientOptions, ServerOptions},
};

/// The protocol versions `minVersion`/`maxVersion` allow, of the two rustls speaks.
fn versions(options: &Value) -> Result<Vec<&'static SupportedProtocolVersion>, NodeError> {
    let invalid = |message: String| NodeError::coded("TypeError", "ERR_TLS_INVALID_PROTOCOL_VERSION", message);
    let rank = |key: &str, default: u8| -> Result<u8, NodeError> {
        match options.get(key).and_then(Value::text) {
            None => Ok(default),
            Some("TLSv1") => Ok(10),
            Some("TLSv1.1") => Ok(11),
            Some("TLSv1.2") => Ok(12),
            Some("TLSv1.3") => Ok(13),
            Some(other) => Err(invalid(format!("{other} is not a valid TLS protocol version"))),
        }
    };
    let (min, max) = (rank("minVersion", 12)?, rank("maxVersion", 13)?);
    let mut allowed = Vec::new();
    if min <= 12 && max >= 12 {
        allowed.push(&rustls::version::TLS12);
    }
    if max >= 13 {
        allowed.push(&rustls::version::TLS13);
    }
    if allowed.is_empty() {
        return Err(invalid("no TLS protocol version this host supports is allowed".into()));
    }
    Ok(allowed)
}

/// `ALPNProtocols`: names as strings or bytes, or one buffer in wire format (length-prefixed).
fn alpn(value: Option<&Value>) -> Vec<Vec<u8>> {
    match value {
        Some(Value::Array(items)) => items.iter().filter_map(Value::material).collect(),
        Some(Value::Bytes(wire)) => {
            let mut protocols = Vec::new();
            let mut rest = wire.as_slice();
            while let Some((&length, tail)) = rest.split_first() {
                let length = usize::from(length).min(tail.len());
                protocols.push(tail[..length].to_vec());
                rest = &tail[length..];
            }
            protocols
        }
        _ => Vec::new(),
    }
}

/// What `tls.connect`'s options say beyond their secure context.
pub(crate) fn client(options: &Value) -> Result<ClientOptions, NodeError> {
    Ok(ClientOptions {
        alpn: alpn(options.get("ALPNProtocols")),
        versions: Some(versions(options)?),
        servername: options.get("servername").and_then(Value::text).map(str::to_owned),
        reject_unauthorized: options.get("rejectUnauthorized").and_then(Value::boolean),
        custom_identity: options.get("customIdentity").and_then(Value::boolean) == Some(true),
    })
}

/// What `tls.createServer`'s options say beyond their secure context.
pub(crate) fn server(options: &Value) -> Result<ServerOptions, NodeError> {
    Ok(ServerOptions {
        alpn: alpn(options.get("ALPNProtocols")),
        versions: Some(versions(options)?),
        request_cert: options.get("requestCert").and_then(Value::boolean),
        reject_unauthorized: options.get("rejectUnauthorized").and_then(Value::boolean),
    })
}

/// `port`, a number or its digits: at least `least`, which is 0 to listen (any free port, also
/// when there is none) and 1 to connect.
pub(crate) fn port(options: &Value, least: u16) -> Result<u16, NodeError> {
    let port = match options.get("port") {
        Some(Value::Number(port)) => *port,
        Some(Value::Text(port)) => port.parse().unwrap_or(-1.0),
        _ => 0.0,
    };
    if port.fract() != 0.0 || !(f64::from(least)..=65_535.0).contains(&port) {
        let bound = if least == 0 { ">=" } else { ">" };
        return Err(NodeError::coded(
            "RangeError",
            "ERR_SOCKET_BAD_PORT",
            format!("Port should be {bound} 0 and < 65536."),
        ));
    }
    Ok(port as u16)
}

/// A positive number of milliseconds under `key`, as the idle `timeout` Node gives a socket.
pub(crate) fn milliseconds(options: &Value, key: &str) -> Option<u32> {
    let value = options.get(key).and_then(Value::number).filter(|value| *value >= 1.0)?;
    Some(value.min(f64::from(u32::MAX)) as u32)
}

/// `handshakeTimeout`: how long a server waits for a client to finish its handshake, which is
/// `default` when the options do not say.
pub(crate) fn handshake_timeout(options: &Value, default: Duration) -> Duration {
    milliseconds(options, "handshakeTimeout").map_or(default, |limit| Duration::from_millis(limit.into()))
}
