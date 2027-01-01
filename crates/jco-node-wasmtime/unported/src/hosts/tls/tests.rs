//! Tests of sockets and servers together, over loopback connections.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{net::TcpStream, sync::oneshot};

use super::{
    events::Events,
    registry::Registry,
    server::{Identities, ServerShared},
    socket::{Command, Control},
    wire::Value,
};
use crate::{
    callbacks::JobSender,
    hosts::{
        net::NetworkPolicy,
        tls_config::{
            self, ClientOptions,
            testing::{Identity, context, named, self_signed},
        },
    },
    limits::TlsLimits,
    state::lock,
};

const LIMIT: Duration = Duration::from_secs(10);
const SERVER: u32 = 1;
const FIRST_ACCEPTED: u32 = 0x7fff_ffff;

/// A listening server presenting `identity`, in a registry of its own, with its instance's job queue:
/// the tests read the registry rather than the events, but a queue nobody holds is an instance gone.
async fn listening(identity: &Identity) -> (Arc<Mutex<Registry>>, Arc<ServerShared>, std::net::SocketAddr, impl Sized) {
    let (jobs, queue) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
    let registry = Arc::new(Mutex::new(Registry::default()));
    let limits = TlsLimits::default();
    let identities = Identities::new(&context(Some(identity), &[]), &Value::Object(Vec::new()), &limits).unwrap();
    let server = ServerShared::new(Events::new(SERVER, jobs.clone()), identities, &limits);
    lock(&registry).add_server(SERVER, server.clone());
    let listen = server.listen(Some("127.0.0.1"), 0, &NetworkPolicy::Unrestricted, Arc::downgrade(&registry), jobs);
    listen.await.unwrap();
    let address = lock(&server.state).address.unwrap();
    (registry, server, address, queue)
}

/// Connect to `address` as a client that trusts `identity` for `servername`.
async fn connect(
    address: std::net::SocketAddr,
    identity: &Identity,
    servername: &str,
) -> tokio_rustls::client::TlsStream<TcpStream> {
    let trusting = context(None, &[&identity.certificate]);
    let client = tls_config::client_setup(Some(&trusting), servername, &ClientOptions::default()).unwrap();
    client.connect(TcpStream::connect(address).await.unwrap(), LIMIT).await.unwrap()
}

/// Wait for `condition`, which something in the background is about to make true.
async fn eventually<T>(mut condition: impl FnMut() -> Option<T>) -> T {
    let waiting = async {
        loop {
            if let Some(found) = condition() {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(LIMIT, waiting).await.expect("the condition comes true")
}

async fn accepted(registry: &Arc<Mutex<Registry>>, id: u32) -> Control {
    eventually(|| lock(registry).socket(id)).await
}

#[tokio::test]
async fn a_server_stops_listening_when_its_instance_goes_away() {
    let identity = self_signed(named("localhost"));
    let (registry, _server, address, _queue) = listening(&identity).await;
    let _client = connect(address, &identity, "localhost").await;
    let socket = accepted(&registry, FIRST_ACCEPTED).await;

    // Nothing but the instance holds the registry, so dropping it is the instance going away.
    drop(registry);
    eventually(|| std::net::TcpStream::connect(address).is_err().then_some(())).await;
    eventually(|| socket.send(Command::Pause).is_err().then_some(())).await;
}

#[tokio::test]
async fn a_full_server_waits_for_a_connection_to_close() {
    let identity = self_signed(named("localhost"));
    let (registry, server, address, _queue) = listening(&identity).await;
    let client = connect(address, &identity, "localhost").await;
    let _socket = accepted(&registry, FIRST_ACCEPTED).await;

    // With one connection live there is room below a limit of two and none below one, until
    // the connection has gone.
    assert_eq!(server.connections(), 1);
    server.room(2).await;
    assert!(tokio::time::timeout(Duration::from_millis(50), server.room(1)).await.is_err());
    drop(client);
    tokio::time::timeout(LIMIT, server.room(1)).await.expect("the closed connection frees its place");
}

#[tokio::test]
async fn a_peer_that_stops_reading_cannot_pin_a_socket() {
    let identity = self_signed(named("localhost"));
    let (registry, _server, address, _queue) = listening(&identity).await;
    let _client = connect(address, &identity, "localhost").await;
    let socket = accepted(&registry, FIRST_ACCEPTED).await;

    // More than the connection's buffers hold, to a client that reads none of it.
    socket.send(Command::Write { token: 1, data: vec![0u8; TlsLimits::default().write_backlog + 1] }).unwrap();

    // The socket's task still answers the guest ...
    let (reply, answer) = oneshot::channel();
    let export = Command::ExportKeyingMaterial { length: 16, label: b"test".to_vec(), context: None, reply };
    socket.send(export).unwrap();
    let material = tokio::time::timeout(LIMIT, answer).await.expect("the stalled write does not block the task");
    assert_eq!(material.unwrap().unwrap().len(), 16);

    // ... takes no more writes than its backlog ...
    let refused = socket.send(Command::Write { token: 2, data: vec![0u8; 1] }).unwrap_err();
    assert_eq!(refused.code.as_deref(), Some("ENOBUFS"));

    // ... and ends when the guest releases it.
    lock(&registry).release(FIRST_ACCEPTED);
    eventually(|| socket.send(Command::Pause).is_err().then_some(())).await;
}

#[tokio::test]
async fn a_named_context_presents_its_own_certificate() {
    let (default, named_identity) = (self_signed(named("localhost")), self_signed(named("a.example.com")));
    let (registry, server, address, _queue) = listening(&default).await;
    lock(&server.identities).add("*.Example.com", &context(Some(&named_identity), &[])).unwrap();

    let _first = connect(address, &named_identity, "a.example.com").await;
    let first = accepted(&registry, FIRST_ACCEPTED).await;
    assert_eq!(lock(&first.info).own_certificate.as_ref(), Some(&named_identity.der));
    assert_eq!(lock(&first.info).servername.as_deref(), Some("a.example.com"));

    let _second = connect(address, &default, "localhost").await;
    let second = accepted(&registry, FIRST_ACCEPTED - 1).await;
    assert_eq!(lock(&second.info).own_certificate.as_ref(), Some(&default.der));
}

#[test]
fn ids_are_the_guests_below_and_the_hosts_above() {
    let mut registry = Registry::default();
    assert!(registry.available(1));
    assert!(!registry.available(FIRST_ACCEPTED));
    assert_eq!(registry.next_accepted(), FIRST_ACCEPTED);
    let _link = registry.register(FIRST_ACCEPTED - 1, Arc::default(), 0);
    // Past one still in use.
    assert_eq!(registry.next_accepted(), FIRST_ACCEPTED - 2);
    let _link = registry.register(7, Arc::default(), 0);
    assert!(!registry.available(7));
}
