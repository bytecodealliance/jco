//! rustls setups built from a `jco:node/tls` secure context: the one place client and server
//! configurations are made, for every host that originates or terminates TLS itself (`tls`,
//! `http` for `node:https`, `http2`, and the `wasi:tls` provider).
//!
//! - [`client_setup`] and [`server_setup`] take everything Node's options can say. [`client`] and
//!   [`server`] are their short forms for a context and an ALPN list.
//! - [`ServerTrust`] and [`ClientTrust`] ([`trust`]) are the only certificate verifiers.
//! - [`describe`] and [`node_error`] ([`errors`]) are the only translation of a rustls failure
//!   into Node's error codes; [`within`] bounds a handshake.

mod errors;
#[cfg(test)]
pub(crate) mod testing;
#[cfg(test)]
mod tests;
mod trust;

use std::{sync::Arc, time::Duration};

use rustls::{
    ClientConfig, ServerConfig, SupportedProtocolVersion,
    crypto::CryptoProvider,
    pki_types::{CertificateDer, PrivateKeyDer, ServerName, pem::PemObject},
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::{TlsAcceptor, TlsConnector, client::TlsStream};

pub(crate) use self::{
    errors::{SetupError, describe, node_error, node_tls_error, tls_failure, within},
    trust::{ClientTrust, ServerTrust, authorities},
};
use crate::{errno::NodeError, hosts::tls::SecureContext};

/// Certificates given as PEM, or as one DER certificate.
pub(crate) fn certificates(material: &[u8]) -> Vec<CertificateDer<'static>> {
    let parsed: Vec<_> = CertificateDer::pem_slice_iter(material).filter_map(Result::ok).collect();
    if parsed.is_empty() { vec![CertificateDer::from(material.to_vec())] } else { parsed }
}

pub(crate) fn private_key(material: &[u8]) -> Option<PrivateKeyDer<'static>> {
    PrivateKeyDer::from_pem_slice(material).ok().or_else(|| PrivateKeyDer::try_from(material.to_vec()).ok())
}

pub(crate) fn crypto() -> Arc<CryptoProvider> {
    CryptoProvider::get_default().cloned().unwrap_or_else(|| Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
}

/// The certificate chain and key a context presents, if it has both.
fn identity(
    context: &SecureContext,
) -> Result<Option<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>)>, SetupError> {
    let (Some(cert), Some(key)) = (&context.cert, &context.key) else { return Ok(None) };
    let key = private_key(key)
        .ok_or_else(|| SetupError::new("ERR_OSSL_UNSUPPORTED", "the private key could not be decoded"))?;
    Ok(Some((certificates(cert), key)))
}

/// rustls refusing a certificate and key as a pair.
fn mismatch(failure: rustls::Error) -> SetupError {
    SetupError::new("ERR_OSSL_X509_KEY_VALUES_MISMATCH", failure.to_string())
}

/// ALPN names as rustls takes them. The wire format gives each a one-byte length, and rustls
/// truncates rather than refuses, so a name that does not fit is refused here, as Node does.
fn alpn_protocols(alpn: &[Vec<u8>]) -> Result<Vec<Vec<u8>>, SetupError> {
    for (index, protocol) in alpn.iter().enumerate() {
        if protocol.is_empty() {
            return Err(SetupError::new(
                "ERR_INVALID_ARG_VALUE",
                format!("The ALPN protocol at index {index} is empty"),
            ));
        }
        if protocol.len() > 255 {
            let length = protocol.len();
            return Err(SetupError::new(
                "ERR_OUT_OF_RANGE",
                format!(
                    "The byte length of the protocol at index {index} exceeds the maximum length. It must be <= 255. Received {length}"
                ),
            ));
        }
    }
    Ok(alpn.to_vec())
}

/// The protocol versions to offer: rustls's own choice unless the options made one.
fn versions<'a>(chosen: &'a Option<Vec<&'static SupportedProtocolVersion>>) -> &'a [&'static SupportedProtocolVersion] {
    chosen.as_deref().unwrap_or(rustls::DEFAULT_VERSIONS)
}

// ---- Clients ----------------------------------------------------------------------------------

/// What a client connection's own options say, over its secure context.
#[derive(Default)]
pub(crate) struct ClientOptions {
    /// `ALPNProtocols`.
    pub alpn: Vec<Vec<u8>>,
    /// `minVersion`/`maxVersion`; rustls's defaults (TLS 1.2 and 1.3) when `None`.
    pub versions: Option<Vec<&'static SupportedProtocolVersion>>,
    /// `servername`: the name verified and sent as SNI, over the context's and the host's.
    pub servername: Option<String>,
    /// `rejectUnauthorized`, over the context's; `true` when neither says.
    pub reject_unauthorized: Option<bool>,
    /// The guest checks the certificate's name itself (`checkServerIdentity`), so the host
    /// verifies the chain only.
    pub custom_identity: bool,
}

/// A client ready to connect: its connector, the name it verifies, and its verifier.
pub(crate) struct ClientSetup {
    pub connector: TlsConnector,
    pub name: ServerName<'static>,
    pub trust: Arc<ServerTrust>,
}

impl ClientSetup {
    /// The name being verified, as error messages show it.
    pub(crate) fn servername(&self) -> String {
        self.name.to_str().into_owned()
    }

    /// Handshake over `io`, failing as Node does, and after `limit` at the latest.
    pub(crate) async fn connect<IO>(&self, io: IO, limit: Duration) -> Result<TlsStream<IO>, NodeError>
    where
        IO: AsyncRead + AsyncWrite + Unpin,
    {
        let servername = self.servername();
        let handshake = async {
            let connecting = self.connector.connect(self.name.clone(), io);
            connecting.await.map_err(|failure| node_tls_error(&failure, &servername))
        };
        within(limit, handshake).await
    }

    /// Node's `authorizationError` for the chain a finished handshake left: `None` when the
    /// server is authorized. Only with `rejectUnauthorized: false` can it be anything else.
    pub(crate) fn authorization_error(&self, chain: &[CertificateDer<'_>]) -> Option<&'static str> {
        self.trust.verdict(chain, &self.name).err().map(|failure| describe(&failure, &self.servername()).0)
    }
}

fn client_config(
    context: Option<&SecureContext>,
    options: &ClientOptions,
) -> Result<(ClientConfig, Arc<ServerTrust>), SetupError> {
    // Trust: the context's CAs, the handshake going on regardless with `rejectUnauthorized: false`.
    let provider = crypto();
    let reject = options.reject_unauthorized.or(context.and_then(|context| context.reject_unauthorized));
    let ca = context.map(|context| context.ca.as_slice()).unwrap_or_default();
    let trust = Arc::new(ServerTrust::new(ca, provider.clone(), reject.unwrap_or(true), !options.custom_identity)?);
    let builder = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(versions(&options.versions))
        .map_err(SetupError::invalid_context)?
        .dangerous()
        .with_custom_certificate_verifier(trust.clone());

    // The client's own certificate, for a server that asks for one.
    let mut config = match context.map(identity).transpose()?.flatten() {
        Some((chain, key)) => builder.with_client_auth_cert(chain, key).map_err(mismatch)?,
        None => builder.with_no_client_auth(),
    };
    config.alpn_protocols = alpn_protocols(&options.alpn)?;
    Ok((config, trust))
}

/// A client's whole TLS setup for a connection to `host`.
///
/// The name verified, and sent as SNI unless it is an IP address, is the options' `servername`,
/// else the context's, else `host`. A context with `cert` and `key` presents them when the server
/// asks. Trust is the context's `ca`, or the public web roots without one; `ca` that cannot be
/// read is an error rather than a reason to fall back.
pub(crate) fn client_setup(
    context: Option<&SecureContext>,
    host: &str,
    options: &ClientOptions,
) -> Result<ClientSetup, SetupError> {
    let chosen = options.servername.as_deref().filter(|name| !name.is_empty());
    let contexts = context.and_then(|context| context.servername.as_deref()).filter(|name| !name.is_empty());
    let name = chosen.or(contexts).unwrap_or(host);
    let name = ServerName::try_from(name.to_owned())
        .map_err(|_| SetupError::new("ERR_INVALID_ARG_VALUE", format!("{name} is not a valid server name")))?;
    let (config, trust) = client_config(context, options)?;
    Ok(ClientSetup { connector: TlsConnector::from(Arc::new(config)), name, trust })
}

/// A client's connector from its secure context alone, offering `alpn`. The caller names the
/// server when it connects; [`client_setup`] works the name out as Node does.
pub(crate) fn client(context: Option<&SecureContext>, alpn: &[&[u8]]) -> Result<TlsConnector, SetupError> {
    let options = ClientOptions { alpn: alpn.iter().map(|protocol| protocol.to_vec()).collect(), ..Default::default() };
    let (config, _) = client_config(context, &options)?;
    Ok(TlsConnector::from(Arc::new(config)))
}

// ---- Servers ----------------------------------------------------------------------------------

/// What a server's own options say, over its secure context.
#[derive(Clone, Default)]
pub(crate) struct ServerOptions {
    /// `ALPNProtocols`.
    pub alpn: Vec<Vec<u8>>,
    /// `minVersion`/`maxVersion`; rustls's defaults (TLS 1.2 and 1.3) when `None`.
    pub versions: Option<Vec<&'static SupportedProtocolVersion>>,
    /// `requestCert`, over the context's; `false` when neither says.
    pub request_cert: Option<bool>,
    /// `rejectUnauthorized`, over the context's; `true` when neither says. It only matters with
    /// `requestCert`: a client without a certificate the context's `ca` vouches for is refused.
    pub reject_unauthorized: Option<bool>,
}

/// A server ready to accept: its configuration, how it verifies clients, and the certificate it
/// presents.
#[derive(Clone)]
pub(crate) struct ServerSetup {
    pub config: Arc<ServerConfig>,
    pub trust: Arc<ClientTrust>,
    pub certificate: Option<CertificateDer<'static>>,
}

impl ServerSetup {
    pub(crate) fn acceptor(&self) -> TlsAcceptor {
        TlsAcceptor::from(self.config.clone())
    }

    /// Node's `authorizationError` for the chain a finished handshake left: `None` when the
    /// client is authorized, or was never asked for a certificate (when `authorized` is `false`
    /// all the same: see [`ClientTrust::requested`]).
    pub(crate) fn authorization_error(&self, chain: &[CertificateDer<'_>]) -> Option<&'static str> {
        if !self.trust.requested() {
            return None;
        }
        self.trust.verdict(chain).err().map(|failure| describe(&failure, "").0)
    }
}

/// A server's whole TLS setup from its secure context: its certificate and key, and, with
/// `requestCert`, the verification of clients against the context's `ca`.
pub(crate) fn server_setup(context: &SecureContext, options: &ServerOptions) -> Result<ServerSetup, SetupError> {
    // Whether clients are asked for a certificate, and refused without a good one.
    let provider = crypto();
    let request = options.request_cert.or(context.request_cert).unwrap_or(false);
    let reject = options.reject_unauthorized.or(context.reject_unauthorized).unwrap_or(true);
    let trust = Arc::new(ClientTrust::new(&context.ca, provider.clone(), request, reject)?);
    let builder = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(versions(&options.versions))
        .map_err(SetupError::invalid_context)?;
    let builder =
        if request { builder.with_client_cert_verifier(trust.clone()) } else { builder.with_no_client_auth() };

    // The server's own certificate.
    let (chain, key) = identity(context)?
        .ok_or_else(|| SetupError::new("ERR_SSL_NO_PRIVATE_KEY", "A TLS server needs a certificate and private key"))?;
    let certificate = chain.first().cloned();
    let mut config = builder.with_single_cert(chain, key).map_err(mismatch)?;
    config.alpn_protocols = alpn_protocols(&options.alpn)?;
    Ok(ServerSetup { config: Arc::new(config), trust, certificate })
}

/// Handshake with a client over `io`, failing as Node does, and after `limit` at the latest.
pub(crate) async fn accept<IO>(
    acceptor: &TlsAcceptor,
    io: IO,
    limit: Duration,
) -> Result<tokio_rustls::server::TlsStream<IO>, NodeError>
where
    IO: AsyncRead + AsyncWrite + Unpin,
{
    let handshake = async { acceptor.accept(io).await.map_err(|failure| node_error(&failure, "accept", "")) };
    within(limit, handshake).await
}

/// A server's acceptor from its secure context alone, offering `alpn`. The context's own
/// `requestCert` and `rejectUnauthorized` apply, as they do in [`server_setup`].
pub(crate) fn server(context: &SecureContext, alpn: &[&[u8]]) -> Result<TlsAcceptor, SetupError> {
    let options = ServerOptions { alpn: alpn.iter().map(|protocol| protocol.to_vec()).collect(), ..Default::default() };
    server_setup(context, &options).map(|setup| setup.acceptor())
}
