//! What the guest reads from a socket synchronously (addresses, certificates, the negotiated
//! cipher): a [`SocketInfo`] the socket's task keeps up to date.

use std::net::SocketAddr;

use rustls::{HandshakeKind, ProtocolVersion, pki_types::CertificateDer};

use super::wire::{Value, object};
use crate::hosts::net::family;

/// What the guest reads from a socket without waiting on it.
#[derive(Default)]
pub(crate) struct SocketInfo {
    pub(crate) connecting: bool,
    pub(crate) server: bool,
    pub(crate) authorized: bool,
    pub(crate) authorization_error: Option<String>,
    pub(crate) servername: Option<String>,
    pub(crate) alpn: Option<String>,
    pub(crate) local: Option<SocketAddr>,
    pub(crate) remote: Option<SocketAddr>,
    pub(crate) bytes_read: u64,
    pub(crate) bytes_written: u64,
    pub(crate) peer_chain: Vec<CertificateDer<'static>>,
    pub(crate) own_certificate: Option<CertificateDer<'static>>,
    pub(crate) protocol: Option<&'static str>,
    pub(crate) suite: Option<rustls::CipherSuite>,
    pub(crate) key_exchange: Option<rustls::NamedGroup>,
    pub(crate) resumed: bool,
}

/// `address()`: `{}` for a socket that is not connected.
pub(crate) fn address(address: Option<SocketAddr>) -> Value {
    match address {
        Some(address) => object([
            ("address", address.ip().to_string().into()),
            ("family", family(address).into()),
            ("port", address.port().into()),
        ]),
        None => Value::Object(Vec::new()),
    }
}

impl SocketInfo {
    /// The `SocketState` the guest's `TLSSocket` mirrors.
    pub(crate) fn state(&self) -> Value {
        let text_or_false = |value: &Option<String>| value.clone().map_or(Value::Bool(false), Value::Text);
        object([
            ("authorized", self.authorized.into()),
            ("authorizationError", self.authorization_error.clone().into()),
            ("alpnProtocol", text_or_false(&self.alpn)),
            ("servername", text_or_false(&self.servername)),
            ("localAddress", self.local.map(|local| local.ip().to_string()).into()),
            ("localPort", self.local.map(|local| local.port()).into()),
            ("localFamily", self.local.map(family).into()),
            ("remoteAddress", self.remote.map(|remote| remote.ip().to_string()).into()),
            ("remotePort", self.remote.map(|remote| remote.port()).into()),
            ("remoteFamily", self.remote.map(family).into()),
            ("bytesRead", self.bytes_read.into()),
            ("bytesWritten", self.bytes_written.into()),
            ("connecting", self.connecting.into()),
            ("pending", self.connecting.into()),
        ])
    }

    /// `getCipher()`: OpenSSL's name, the IANA name, and the protocol version.
    pub(crate) fn cipher(&self) -> Value {
        let Some(standard) = self.suite.and_then(|suite| suite.as_str()) else { return Value::Object(Vec::new()) };
        let standard = match standard.strip_prefix("TLS13_") {
            Some(rest) => format!("TLS_{rest}"),
            None => standard.to_owned(),
        };
        let name = match standard.strip_prefix("TLS_").and_then(|rest| rest.split_once("_WITH_")) {
            // TLS 1.2: ECDHE_RSA + AES_128_GCM_SHA256 is OpenSSL's ECDHE-RSA-AES128-GCM-SHA256.
            Some((exchange, cipher)) => {
                let cipher = cipher.replace("AES_128", "AES128").replace("AES_256", "AES256");
                let cipher =
                    cipher.strip_suffix("_SHA256").filter(|cipher| cipher.contains("CHACHA20")).unwrap_or(&cipher);
                format!("{}-{}", exchange, cipher).replace('_', "-")
            }
            None => standard.clone(),
        };
        object([
            ("name", name.into()),
            ("standardName", standard.into()),
            ("version", self.protocol.map(str::to_owned).into()),
        ])
    }

    /// `getEphemeralKeyInfo()`: the key exchange a client negotiated (`{}` on a server).
    pub(crate) fn ephemeral_key(&self) -> Value {
        if self.server {
            return Value::Object(Vec::new());
        }
        let Some(group) = self.key_exchange else { return Value::Null };
        let (name, size) = match group {
            rustls::NamedGroup::X25519 => ("X25519".to_owned(), Value::from(253u32)),
            rustls::NamedGroup::secp256r1 => ("prime256v1".to_owned(), Value::from(256u32)),
            rustls::NamedGroup::secp384r1 => ("secp384r1".to_owned(), Value::from(384u32)),
            rustls::NamedGroup::secp521r1 => ("secp521r1".to_owned(), Value::from(521u32)),
            other => (other.as_str().unwrap_or("unknown").to_owned(), Value::Undefined),
        };
        object([("type", "ECDH".into()), ("name", name.into()), ("size", size)])
    }

    /// Take down what a finished handshake negotiated.
    pub(crate) fn record(&mut self, common: &rustls::CommonState) {
        self.connecting = false;
        self.alpn = common.alpn_protocol().map(|protocol| String::from_utf8_lossy(protocol).into_owned());
        self.peer_chain = common
            .peer_certificates()
            .map(|chain| chain.iter().map(|certificate| certificate.clone().into_owned()).collect())
            .unwrap_or_default();
        self.protocol = common.protocol_version().map(|version| match version {
            ProtocolVersion::TLSv1_3 => "TLSv1.3",
            ProtocolVersion::TLSv1_2 => "TLSv1.2",
            _ => "unknown",
        });
        self.suite = common.negotiated_cipher_suite().map(|suite| suite.suite());
        self.key_exchange = common.negotiated_key_exchange_group().map(|group| group.name());
        self.resumed = common.handshake_kind() == Some(HandshakeKind::Resumed);
    }
}
