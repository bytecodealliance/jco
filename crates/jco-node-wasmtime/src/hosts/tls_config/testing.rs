//! Certificates for the TLS tests, made as each test needs them.

use std::sync::Arc;

use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair};
use rustls::pki_types::CertificateDer;
use zeroize::Zeroizing;

use crate::hosts::tls::SecureContext;

/// A certificate and its key.
pub(crate) struct Identity {
    pub(crate) certificate: String,
    pub(crate) key: String,
    pub(crate) der: CertificateDer<'static>,
}

/// A certificate authority to issue test certificates from.
pub(crate) struct Authority {
    issuer: Issuer<'static, KeyPair>,
    pub(crate) certificate: String,
}

/// The parameters of a certificate for `name`, as its common name and only DNS name.
pub(crate) fn named(name: &str) -> CertificateParams {
    let mut params = CertificateParams::new(vec![name.to_owned()]).unwrap();
    params.distinguished_name.push(DnType::CommonName, name);
    params
}

/// A certificate signed with its own key.
pub(crate) fn self_signed(params: CertificateParams) -> Identity {
    let key = KeyPair::generate().unwrap();
    let certificate = params.self_signed(&key).unwrap();
    Identity { certificate: certificate.pem(), key: key.serialize_pem(), der: certificate.der().clone() }
}

impl Authority {
    pub(crate) fn new(name: &str) -> Self {
        let mut params = named(name);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let key = KeyPair::generate().unwrap();
        let certificate = params.self_signed(&key).unwrap().pem();
        Self { issuer: Issuer::new(params, key), certificate }
    }

    pub(crate) fn issue(&self, params: CertificateParams) -> Identity {
        let key = KeyPair::generate().unwrap();
        let certificate = params.signed_by(&key, &self.issuer).unwrap();
        Identity { certificate: certificate.pem(), key: key.serialize_pem(), der: certificate.der().clone() }
    }
}

/// A secure context presenting `identity` and trusting `ca`.
pub(crate) fn context(identity: Option<&Identity>, ca: &[&str]) -> SecureContext {
    SecureContext {
        key: identity.map(|identity| Arc::new(Zeroizing::new(identity.key.clone().into_bytes()))),
        cert: identity.map(|identity| identity.certificate.clone().into_bytes()),
        ca: ca.iter().map(|ca| ca.as_bytes().to_vec()).collect(),
        ..SecureContext::default()
    }
}
