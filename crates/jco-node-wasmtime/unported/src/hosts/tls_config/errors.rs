//! TLS failures as Node reports them: the one place a rustls error becomes a Node error code.

use std::{fmt, future::Future, io, sync::Arc, time::Duration};

use rustls::{CertificateError, Error as Tls, OtherError, pki_types::CertificateDer};
use x509_parser::prelude::{FromDer, X509Certificate};

use crate::{errno::NodeError, hosts::net};

/// Why a TLS setup could not be built, as a Node error code and message.
#[derive(Debug)]
pub(crate) struct SetupError {
    pub code: &'static str,
    pub message: String,
}

impl SetupError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    /// rustls refusing a configuration as a whole.
    pub(super) fn invalid_context(failure: impl fmt::Display) -> Self {
        Self::new("ERR_SSL_INVALID_CONTEXT", failure.to_string())
    }
}

impl From<SetupError> for NodeError {
    fn from(failure: SetupError) -> Self {
        // Node raises a protocol list entry that is too long as a `RangeError`.
        let name = if failure.code == "ERR_OUT_OF_RANGE" { "RangeError" } else { "Error" };
        NodeError::coded(name, failure.code, failure.message)
    }
}

/// OpenSSL's verdict on a chain nobody trusts, which depends on the shape of the chain and so
/// cannot be read off webpki's error alone. It travels inside the rustls error the verifier
/// returns, for [`describe`] to find.
#[derive(Debug)]
struct Refusal {
    code: &'static str,
    message: &'static str,
}

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

impl std::error::Error for Refusal {}

fn self_issued(der: &CertificateDer<'_>) -> bool {
    X509Certificate::from_der(der)
        .is_ok_and(|(_, certificate)| certificate.subject().as_raw() == certificate.issuer().as_raw())
}

/// Tell OpenSSL's cases of an untrusted chain apart, with the chain in hand: a self-signed
/// certificate, a chain ending in one, a chain whose root is missing, or a lone certificate
/// whose issuer is.
pub(super) fn refine(failure: Tls, end_entity: &CertificateDer<'_>, intermediates: &[CertificateDer<'_>]) -> Tls {
    let unknown_issuer = matches!(failure, Tls::InvalidCertificate(CertificateError::UnknownIssuer));
    // webpki refuses a self-signed CA certificate offered as a server's own before it looks
    // for a trust path, with an error of its own that rustls passes on as `Other`.
    let unclassified = matches!(failure, Tls::InvalidCertificate(CertificateError::Other(_)));
    let (code, message) = if (unknown_issuer || unclassified) && self_issued(end_entity) {
        ("DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate")
    } else if !unknown_issuer || intermediates.is_empty() {
        return failure;
    } else if intermediates.last().is_some_and(self_issued) {
        ("SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain")
    } else {
        ("UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "unable to get local issuer certificate")
    };
    Tls::InvalidCertificate(CertificateError::Other(OtherError(Arc::new(Refusal { code, message }))))
}

/// A rustls failure as the OpenSSL verification code and message Node reports for it.
pub(crate) fn describe(failure: &Tls, servername: &str) -> (&'static str, String) {
    use CertificateError as Certificate;
    let certificate = match failure {
        Tls::InvalidCertificate(certificate) => certificate,
        Tls::NoCertificatesPresented => {
            return ("ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE", "peer did not return a certificate".to_owned());
        }
        other => return ("ERR_SSL_HANDSHAKE_FAILURE", other.to_string()),
    };
    let (code, message) = match certificate {
        Certificate::NotValidForName | Certificate::NotValidForNameContext { .. } => {
            return (
                "ERR_TLS_CERT_ALTNAME_INVALID",
                format!(
                    "Hostname/IP does not match certificate's altnames: Host: {servername}. is not in the cert's altnames"
                ),
            );
        }
        Certificate::Other(other) => match other.0.downcast_ref::<Refusal>() {
            Some(refusal) => (refusal.code, refusal.message),
            None => return ("ERR_SSL_HANDSHAKE_FAILURE", failure.to_string()),
        },
        Certificate::UnknownIssuer => ("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate"),
        Certificate::Expired | Certificate::ExpiredContext { .. } => ("CERT_HAS_EXPIRED", "certificate has expired"),
        Certificate::NotValidYet | Certificate::NotValidYetContext { .. } => {
            ("CERT_NOT_YET_VALID", "certificate is not yet valid")
        }
        Certificate::Revoked => ("CERT_REVOKED", "certificate revoked"),
        Certificate::UnknownRevocationStatus => ("UNABLE_TO_GET_CRL", "unable to get certificate CRL"),
        Certificate::BadSignature => ("CERT_SIGNATURE_FAILURE", "certificate signature failure"),
        Certificate::InvalidPurpose | Certificate::InvalidPurposeContext { .. } => {
            ("INVALID_PURPOSE", "unsupported certificate purpose")
        }
        _ => return ("ERR_SSL_HANDSHAKE_FAILURE", failure.to_string()),
    };
    (code, message.to_owned())
}

/// The rustls failure behind a failed read, write or handshake, if that is what failed it.
pub(crate) fn tls_failure(failure: &io::Error) -> Option<&Tls> {
    failure.get_ref().and_then(|inner| inner.downcast_ref())
}

/// A failure on a TLS connection as Node's error: what [`describe`] says of a rustls failure,
/// else the socket error of the failed `syscall`.
pub(crate) fn node_error(failure: &io::Error, syscall: &str, servername: &str) -> NodeError {
    match tls_failure(failure) {
        Some(tls) => {
            let (code, message) = describe(tls, servername);
            NodeError::coded("Error", code, message)
        }
        None => net::socket_error(failure, syscall, None),
    }
}

/// A failed client handshake as Node's error, for the hosts that connect by themselves.
pub(crate) fn node_tls_error(failure: &io::Error, servername: &str) -> NodeError {
    node_error(failure, "connect", servername)
}

/// Run a handshake, giving up with Node's `ERR_TLS_HANDSHAKE_TIMEOUT` after `limit`: a peer that
/// completes the TCP connection and then says nothing would otherwise hold it open for good.
pub(crate) async fn within<S>(
    limit: Duration,
    handshake: impl Future<Output = Result<S, NodeError>>,
) -> Result<S, NodeError> {
    match tokio::time::timeout(limit, handshake).await {
        Ok(outcome) => outcome,
        Err(_) => Err(NodeError::coded("Error", "ERR_TLS_HANDSHAKE_TIMEOUT", "TLS handshake timeout")),
    }
}
