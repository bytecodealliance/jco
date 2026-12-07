//! Tests of the TLS setups, over in-process connections.

use std::time::Duration;

use rcgen::date_time_ymd;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

use super::{
    testing::{Authority, Identity, context, named, self_signed},
    *,
};
use crate::wasi_tls::NodeTlsProvider;

const LIMIT: Duration = Duration::from_secs(5);

fn client_for(context: &SecureContext, options: &ClientOptions) -> ClientSetup {
    client_setup(Some(context), "localhost", options).unwrap()
}

/// Handshake `client` with `server` in process, returning what the server made of it: the
/// client's chain, or the failure as Node reports it. With TLS 1.3 a client learns that its
/// certificate was refused only when it next reads, so the server's view is the one to assert on.
async fn handshake(acceptor: &TlsAcceptor, client: &ClientSetup) -> Outcome {
    let (near, far): (DuplexStream, DuplexStream) = tokio::io::duplex(64 * 1024);
    let accepting = async {
        let mut stream = acceptor.accept(far).await.map_err(|failure| node_error(&failure, "accept", ""))?;
        stream.write_all(b"hi").await.map_err(|failure| node_error(&failure, "write", ""))?;
        let chain = stream.get_ref().1.peer_certificates().unwrap_or_default();
        Ok(chain.iter().map(|certificate| certificate.clone().into_owned()).collect())
    };
    let connecting = async {
        if let Ok(mut stream) = client.connect(near, LIMIT).await {
            let _ = stream.read_exact(&mut [0u8; 2]).await;
        }
    };
    tokio::join!(accepting, connecting).0
}

type Outcome = Result<Vec<CertificateDer<'static>>, NodeError>;

fn code(outcome: &Outcome) -> Option<&str> {
    outcome.as_ref().err().and_then(|failure| failure.code.as_deref())
}

/// A server and three clients: one with a certificate the server's CA issued, one with a
/// certificate from elsewhere, one with none.
struct Parties {
    authority: Authority,
    server: Identity,
    known: ClientSetup,
    stranger: ClientSetup,
    anonymous: ClientSetup,
}

fn parties() -> Parties {
    let (authority, elsewhere) = (Authority::new("test ca"), Authority::new("another ca"));
    let server = authority.issue(named("localhost"));
    let trusting = |identity: Option<&Identity>| {
        client_for(&context(identity, &[&authority.certificate]), &ClientOptions::default())
    };
    let known = trusting(Some(&authority.issue(named("client"))));
    let stranger = trusting(Some(&elsewhere.issue(named("client"))));
    let anonymous = trusting(None);
    Parties { authority, server, known, stranger, anonymous }
}

#[tokio::test]
async fn a_server_requiring_certificates_refuses_clients_without_a_good_one() {
    let parties = parties();
    let mut context = context(Some(&parties.server), &[&parties.authority.certificate]);
    let options = ServerOptions { request_cert: Some(true), ..ServerOptions::default() };
    let server = server_setup(&context, &options).unwrap();
    let acceptor = server.acceptor();

    let chain = handshake(&acceptor, &parties.known).await.unwrap();
    assert_eq!(chain.len(), 1);
    assert_eq!(server.authorization_error(&chain), None);
    assert_eq!(
        code(&handshake(&acceptor, &parties.anonymous).await),
        Some("ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE")
    );
    assert_eq!(code(&handshake(&acceptor, &parties.stranger).await), Some("UNABLE_TO_VERIFY_LEAF_SIGNATURE"));

    // `https` and `http2` have only the context to say it with, and the short form to build with.
    context.request_cert = Some(true);
    let acceptor = super::server(&context, &[b"http/1.1"]).unwrap();
    assert!(handshake(&acceptor, &parties.known).await.is_ok());
    assert_eq!(
        code(&handshake(&acceptor, &parties.anonymous).await),
        Some("ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE")
    );
}

#[tokio::test]
async fn a_server_only_asking_for_certificates_lets_every_client_in_and_reports_the_verdict() {
    let parties = parties();
    let context = context(Some(&parties.server), &[&parties.authority.certificate]);
    let options =
        ServerOptions { request_cert: Some(true), reject_unauthorized: Some(false), ..ServerOptions::default() };
    let server = server_setup(&context, &options).unwrap();
    let acceptor = server.acceptor();

    let known = handshake(&acceptor, &parties.known).await.unwrap();
    assert_eq!(server.authorization_error(&known), None);
    let stranger = handshake(&acceptor, &parties.stranger).await.unwrap();
    assert_eq!(server.authorization_error(&stranger), Some("UNABLE_TO_VERIFY_LEAF_SIGNATURE"));
    let anonymous = handshake(&acceptor, &parties.anonymous).await.unwrap();
    assert_eq!(server.authorization_error(&anonymous), Some("ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE"));
}

#[tokio::test]
async fn a_server_not_asking_for_certificates_gets_none() {
    let parties = parties();
    let server = server_setup(&context(Some(&parties.server), &[]), &ServerOptions::default()).unwrap();
    let acceptor = server.acceptor();
    assert!(!server.trust.requested());
    assert_eq!(handshake(&acceptor, &parties.known).await.unwrap(), Vec::new());
    assert_eq!(server.authorization_error(&[]), None);
}

#[test]
fn unreadable_ca_is_an_error_and_never_the_web_roots() {
    let authority = Authority::new("test ca");
    let truncated = &authority.certificate[..authority.certificate.len() / 2];
    let key = self_signed(named("localhost")).key;
    let options = ClientOptions::default();
    for (ca, expected) in [
        ("not a certificate", "ERR_OSSL_PEM_NO_START_LINE"),
        (truncated, "ERR_OSSL_PEM_BAD_END_LINE"),
        // PEM, but of something else.
        (key.as_str(), "ERR_OSSL_PEM_NO_START_LINE"),
        ("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n", "ERR_OSSL_ASN1_NESTED_ASN1_ERROR"),
    ] {
        // One bad entry spoils the list, whatever else is in it.
        let context = context(None, &[&authority.certificate, ca]);
        let refused = |failure: SetupError| failure.code;
        assert_eq!(client_setup(Some(&context), "localhost", &options).map(drop).map_err(refused), Err(expected));
        assert_eq!(client(Some(&context), &[]).map(drop).map_err(refused), Err(expected));
        assert_eq!(server_setup(&context, &ServerOptions::default()).map(drop).map_err(refused), Err(expected));
        assert!(NodeTlsProvider::new(&context.ca, LIMIT).is_err());
    }

    // No `ca` at all is the web roots; `ca` that reads is itself.
    assert!(client_setup(None, "localhost", &options).is_ok());
    assert!(client_setup(Some(&context(None, &[&authority.certificate])), "localhost", &options).is_ok());
}

#[test]
fn verdicts_are_openssls() {
    let (authority, elsewhere) = (Authority::new("test ca"), Authority::new("another ca"));
    let trusting = context(None, &[&authority.certificate]);
    let client = client_for(&trusting, &ClientOptions::default());
    let verdict =
        |client: &ClientSetup, identity: &Identity| client.authorization_error(std::slice::from_ref(&identity.der));

    // Who signed it.
    assert_eq!(verdict(&client, &authority.issue(named("localhost"))), None);
    assert_eq!(verdict(&client, &elsewhere.issue(named("localhost"))), Some("UNABLE_TO_VERIFY_LEAF_SIGNATURE"));
    assert_eq!(verdict(&client, &self_signed(named("localhost"))), Some("DEPTH_ZERO_SELF_SIGNED_CERT"));
    let mut own_authority = named("localhost");
    own_authority.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    assert_eq!(verdict(&client, &self_signed(own_authority)), Some("DEPTH_ZERO_SELF_SIGNED_CERT"));

    // When, and for whom.
    let mut expired = named("localhost");
    (expired.not_before, expired.not_after) = (date_time_ymd(2001, 1, 1), date_time_ymd(2002, 1, 1));
    assert_eq!(verdict(&client, &authority.issue(expired.clone())), Some("CERT_HAS_EXPIRED"));
    let mut early = named("localhost");
    (early.not_before, early.not_after) = (date_time_ymd(2999, 1, 1), date_time_ymd(3000, 1, 1));
    assert_eq!(verdict(&client, &authority.issue(early)), Some("CERT_NOT_YET_VALID"));
    let other = authority.issue(named("other.example"));
    assert_eq!(verdict(&client, &other), Some("ERR_TLS_CERT_ALTNAME_INVALID"));

    // A guest checking names itself leaves the host the chain only.
    let options = ClientOptions { custom_identity: true, ..ClientOptions::default() };
    assert_eq!(verdict(&client_for(&trusting, &options), &other), None);

    // A certificate given as its own CA is trusted as it stands, but not past its dates.
    let (pinned, expired) = (self_signed(named("localhost")), self_signed(expired));
    let pinning = context(None, &[&pinned.certificate, &expired.certificate]);
    let client = client_for(&pinning, &ClientOptions::default());
    assert_eq!(verdict(&client, &pinned), None);
    assert_eq!(verdict(&client, &expired), Some("CERT_HAS_EXPIRED"));
}

#[test]
fn the_name_verified_is_the_options_then_the_contexts_then_the_hosts() {
    let mut context = context(None, &[]);
    let name = |context: &SecureContext, servername: Option<&str>| {
        let options = ClientOptions { servername: servername.map(str::to_owned), ..ClientOptions::default() };
        client_setup(Some(context), "127.0.0.1", &options)
            .map(|setup| setup.servername())
            .map_err(|failure| failure.code)
    };
    assert_eq!(name(&context, None).as_deref(), Ok("127.0.0.1"));
    context.servername = Some("context.example".into());
    assert_eq!(name(&context, None).as_deref(), Ok("context.example"));
    assert_eq!(name(&context, Some("")).as_deref(), Ok("context.example"));
    assert_eq!(name(&context, Some("options.example")).as_deref(), Ok("options.example"));
    assert_eq!(name(&context, Some("not a name")), Err("ERR_INVALID_ARG_VALUE"));
}

#[test]
fn alpn_names_must_fit_their_length_byte() {
    let refused = |alpn: Vec<u8>| {
        let options = ClientOptions { alpn: vec![b"h2".to_vec(), alpn], ..ClientOptions::default() };
        client_setup(None, "localhost", &options).err().map(|failure| failure.code)
    };
    assert_eq!(refused(vec![b'a'; 255]), None);
    assert_eq!(refused(vec![b'a'; 256]), Some("ERR_OUT_OF_RANGE"));
    assert_eq!(refused(Vec::new()), Some("ERR_INVALID_ARG_VALUE"));
}

#[tokio::test(start_paused = true)]
async fn a_handshake_with_a_silent_server_times_out() {
    // The far end stays open and never answers the ClientHello.
    let (near, _far) = tokio::io::duplex(64 * 1024);
    let client = client_setup(None, "localhost", &ClientOptions::default()).unwrap();
    let started = tokio::time::Instant::now();
    let Err(failure) = client.connect(near, LIMIT).await else { panic!("the handshake cannot finish") };
    assert_eq!(failure.code.as_deref(), Some("ERR_TLS_HANDSHAKE_TIMEOUT"));
    assert_eq!(started.elapsed(), LIMIT);
}
