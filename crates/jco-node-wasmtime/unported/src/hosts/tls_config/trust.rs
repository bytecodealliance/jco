//! Whom a secure context trusts, and the two verifiers built on it: [`ServerTrust`] for a client
//! checking servers, [`ClientTrust`] for a server checking clients (`requestCert`).
//!
//! Both follow Node's OpenSSL: a peer presenting one of the context's `ca` certificates itself (a
//! self-signed certificate given as its own CA) is trusted while it is within its validity period;
//! anything else goes through webpki against the CAs as roots. With `rejectUnauthorized: false`
//! the handshake goes on regardless and the verdict is only reported, so both keep a `check` that
//! says what the verdict really is.

use std::sync::{Arc, OnceLock};

use rustls::{
    CertificateError, DigitallySignedStruct, DistinguishedName, Error as Tls, RootCertStore, SignatureScheme,
    client::{
        WebPkiServerVerifier,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        verify_server_name,
    },
    crypto::CryptoProvider,
    pki_types::{CertificateDer, ServerName, UnixTime, pem, pem::PemObject},
    server::{
        ParsedCertificate, WebPkiClientVerifier,
        danger::{ClientCertVerified, ClientCertVerifier},
    },
};
use x509_parser::prelude::{FromDer, X509Certificate};

use super::errors::{SetupError, refine};

/// Mozilla's roots, which a context naming no CA of its own trusts. Parsed once per process.
fn web_roots() -> Arc<RootCertStore> {
    static ROOTS: OnceLock<Arc<RootCertStore>> = OnceLock::new();
    ROOTS
        .get_or_init(|| {
            let mut roots = RootCertStore::empty();
            roots.add_parsable_certificates(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().cloned());
            Arc::new(roots)
        })
        .clone()
}

/// OpenSSL's errors for `ca` material it cannot read, as Node passes them on.
const NO_START_LINE: (&str, &str) = ("ERR_OSSL_PEM_NO_START_LINE", "error:0480006C:PEM routines::no start line");
const NESTED_ASN1_ERROR: (&str, &str) =
    ("ERR_OSSL_ASN1_NESTED_ASN1_ERROR", "error:0688010A:asn1 encoding routines::nested asn1 error");

fn unreadable(failure: &pem::Error) -> SetupError {
    match failure {
        pem::Error::Base64Decode(_) => {
            SetupError::new("ERR_OSSL_PEM_BAD_BASE64_DECODE", "error:04800064:PEM routines::bad base64 decode")
        }
        pem::Error::MissingSectionEnd { .. } => {
            SetupError::new("ERR_OSSL_PEM_BAD_END_LINE", "error:04800066:PEM routines::bad end line")
        }
        _ => SetupError::new(NO_START_LINE.0, NO_START_LINE.1),
    }
}

/// A context's CAs as the verifiers use them.
struct Authorities {
    /// The `ca` certificates themselves, trusted when a peer presents one as its own.
    pinned: Vec<CertificateDer<'static>>,
    /// The same as trust anchors; the web roots for a context without `ca`.
    roots: Arc<RootCertStore>,
}

impl Authorities {
    /// Each `ca` entry is PEM (any number of certificates) or one DER certificate. An entry that
    /// is neither, or holds a certificate that cannot be a trust anchor, is an error: skipping it
    /// would leave a context that meant to pin a private CA trusting something else, and with
    /// every entry skipped, the public web roots.
    fn new(ca: &[Vec<u8>]) -> Result<Self, SetupError> {
        let mut pinned = Vec::new();
        let mut roots = RootCertStore::empty();
        for material in ca {
            let blocks = CertificateDer::pem_slice_iter(material)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|failure| unreadable(&failure))?;
            let (certificates, refusal) = match blocks.is_empty() {
                true => (vec![CertificateDer::from(material.clone())], NO_START_LINE),
                false => (blocks, NESTED_ASN1_ERROR),
            };
            for certificate in certificates {
                roots.add(certificate.clone()).map_err(|_| SetupError::new(refusal.0, refusal.1))?;
                pinned.push(certificate);
            }
        }
        let roots = if pinned.is_empty() { web_roots() } else { Arc::new(roots) };
        Ok(Self { pinned, roots })
    }
}

/// The certificates of a context's `ca`, or why it cannot be used.
pub(crate) fn authorities(ca: &[Vec<u8>]) -> Result<Vec<CertificateDer<'static>>, SetupError> {
    Authorities::new(ca).map(|authorities| authorities.pinned)
}

/// What webpki checks of a chain's dates, for a certificate trusted without one.
fn valid_at(certificate: &CertificateDer<'_>, now: UnixTime) -> Result<(), Tls> {
    let (_, parsed) = X509Certificate::from_der(certificate).map_err(|_| CertificateError::BadEncoding)?;
    let now = i64::try_from(now.as_secs()).unwrap_or(i64::MAX);
    if now < parsed.validity().not_before.timestamp() {
        return Err(CertificateError::NotValidYet.into());
    }
    if now > parsed.validity().not_after.timestamp() {
        return Err(CertificateError::Expired.into());
    }
    Ok(())
}

/// How a client verifies servers: against the context's CAs (or the web roots), the name checked
/// unless the guest checks it itself (`checkServerIdentity`).
#[derive(Debug)]
pub(crate) struct ServerTrust {
    pinned: Vec<CertificateDer<'static>>,
    webpki: Arc<WebPkiServerVerifier>,
    reject: bool,
    check_name: bool,
}

impl ServerTrust {
    pub(crate) fn new(
        ca: &[Vec<u8>],
        provider: Arc<CryptoProvider>,
        reject: bool,
        check_name: bool,
    ) -> Result<Self, SetupError> {
        let Authorities { pinned, roots } = Authorities::new(ca)?;
        let webpki = WebPkiServerVerifier::builder_with_provider(roots, provider)
            .build()
            .map_err(SetupError::invalid_context)?;
        Ok(Self { pinned, webpki, reject, check_name })
    }

    /// The verdict on a server's chain, whatever `rejectUnauthorized` says.
    fn check(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<(), Tls> {
        let pinned = self.pinned.iter().any(|pinned| pinned.as_ref() == end_entity.as_ref());
        let verdict = if pinned {
            valid_at(end_entity, now).and_then(|()| verify_server_name(&ParsedCertificate::try_from(end_entity)?, name))
        } else {
            self.webpki.verify_server_cert(end_entity, intermediates, name, ocsp, now).map(|_| ())
        };
        match verdict {
            Err(Tls::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) if !self.check_name => Ok(()),
            verdict => verdict.map_err(|failure| refine(failure, end_entity, intermediates)),
        }
    }

    /// The verdict on the chain a finished handshake left: what `authorized` and
    /// `authorizationError` report.
    pub(crate) fn verdict(&self, chain: &[CertificateDer<'_>], name: &ServerName<'_>) -> Result<(), Tls> {
        let Some((end_entity, intermediates)) = chain.split_first() else { return Err(Tls::NoCertificatesPresented) };
        self.check(end_entity, intermediates, name, &[], UnixTime::now())
    }
}

impl ServerCertVerifier for ServerTrust {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Tls> {
        match self.check(end_entity, intermediates, server_name, ocsp, now) {
            Err(failure) if self.reject => Err(failure),
            _ => Ok(ServerCertVerified::assertion()),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Tls> {
        self.webpki.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Tls> {
        self.webpki.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.webpki.supported_verify_schemes()
    }
}

/// How a server verifies clients. Without `requestCert` it asks for no certificate at all.
#[derive(Debug)]
pub(crate) struct ClientTrust {
    authorities: Vec<CertificateDer<'static>>,
    webpki: Arc<dyn ClientCertVerifier>,
    request: bool,
    reject: bool,
    /// The names of the context's own CAs, sent with the request as OpenSSL does. Empty for the
    /// web roots, which would add their hundred-odd names to every handshake.
    hints: Vec<DistinguishedName>,
}

impl ClientTrust {
    pub(crate) fn new(
        ca: &[Vec<u8>],
        provider: Arc<CryptoProvider>,
        request: bool,
        reject: bool,
    ) -> Result<Self, SetupError> {
        let Authorities { pinned, roots } = Authorities::new(ca)?;
        let hints = if pinned.is_empty() { Vec::new() } else { roots.subjects() };
        let webpki = WebPkiClientVerifier::builder_with_provider(roots, provider)
            .build()
            .map_err(SetupError::invalid_context)?;
        Ok(Self { authorities: pinned, webpki, request, reject, hints })
    }

    /// Whether the server asks clients for a certificate.
    pub(crate) fn requested(&self) -> bool {
        self.request
    }

    /// The verdict on a client's chain, whatever `rejectUnauthorized` says.
    fn check(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        now: UnixTime,
    ) -> Result<(), Tls> {
        if self.authorities.iter().any(|pinned| pinned.as_ref() == end_entity.as_ref()) {
            return valid_at(end_entity, now);
        }
        self.webpki
            .verify_client_cert(end_entity, intermediates, now)
            .map(|_| ())
            .map_err(|failure| refine(failure, end_entity, intermediates))
    }

    /// The verdict on the chain a finished handshake left (none, if the client sent none).
    pub(crate) fn verdict(&self, chain: &[CertificateDer<'_>]) -> Result<(), Tls> {
        let Some((end_entity, intermediates)) = chain.split_first() else { return Err(Tls::NoCertificatesPresented) };
        self.check(end_entity, intermediates, UnixTime::now())
    }
}

impl ClientCertVerifier for ClientTrust {
    fn offer_client_auth(&self) -> bool {
        self.request
    }

    fn client_auth_mandatory(&self) -> bool {
        self.request && self.reject
    }

    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &self.hints
    }

    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        now: UnixTime,
    ) -> Result<ClientCertVerified, Tls> {
        match self.check(end_entity, intermediates, now) {
            Err(failure) if self.reject => Err(failure),
            _ => Ok(ClientCertVerified::assertion()),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Tls> {
        self.webpki.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Tls> {
        self.webpki.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.webpki.supported_verify_schemes()
    }
}
