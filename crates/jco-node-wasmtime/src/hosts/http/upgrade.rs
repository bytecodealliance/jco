//! A connection the guest took over: `server.on('upgrade')` in Node.
//!
//! A request that asks to switch protocols (`Connection: upgrade` with an `Upgrade` header) is
//! first offered to the guest's `upgrade` listener, with whatever the client sent after the
//! head. A guest without such a listener answers no, and the request is then served as any
//! other, which is what Node does with it. A guest that answers yes owns the socket from there:
//! the bytes that arrive, its end, its idle timeout, its errors and its close reach the guest as
//! `socket-event`s, and what the guest writes to its `connection` handle goes out as it is.
//!
//! Nothing is held on a slow side's behalf. Events go through the instance's job queue and wait
//! for room in it, so a peer that sends faster than the guest runs is not read from; reading
//! also stops while the guest has the socket paused. What the guest writes is bounded by the
//! handle's queue ([`super::connection`]).

use std::time::Duration;

use tokio::{
    io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _},
    sync::oneshot,
    time::Instant,
};

use crate::{
    callbacks::{Job, JobSender},
    errno::NodeError,
    hosts::net,
};

use super::{
    connection::{Asked, ConnectionShared, Settings, Write},
    serve::{IncomingRequest, Served},
};

/// A request to switch protocols, on its way to the guest's `upgrade` listener.
pub struct IncomingUpgrade {
    /// The request, without a body: none is read before the guest decides.
    pub(crate) request: IncomingRequest,
    /// What the client sent after the request's head: the first bytes of the new protocol.
    pub(crate) head: Vec<u8>,
    /// The guest's answer: `Ok` when it took the connection, the request back when it did not.
    pub(crate) verdict: oneshot::Sender<Result<(), IncomingRequest>>,
}

/// What an upgraded connection reports to the guest's listener.
pub enum SocketEvent {
    Data(Vec<u8>),
    /// The peer finished sending.
    End,
    /// The connection is gone: the last event of a socket.
    Close,
    /// Nothing was read or written for as long as the guest's `setTimeout` allows.
    Timeout,
    /// Everything the guest wrote has been sent, after a write that answered `false`.
    Drain,
    Error(NodeError),
}

/// What became of a request that asked to switch protocols.
pub(super) enum Offer {
    /// The guest took the connection.
    Accepted,
    /// The guest has no use for the upgrade: the request is to be served as any other.
    Declined(IncomingRequest),
    /// The instance is gone.
    Gone,
}

/// Offer `request`, and the `head` that followed it, to the guest's `upgrade` listener.
pub(super) async fn offer(jobs: &JobSender, request: IncomingRequest, head: Vec<u8>) -> Offer {
    let connection = request.connection.clone();
    let (verdict, answer) = oneshot::channel();
    let upgrade = IncomingUpgrade { request, head, verdict };
    if jobs.deliver(Job::HttpUpgrade(Box::new(upgrade))).await.is_err() {
        return Offer::Gone;
    }
    match answer.await {
        Ok(Ok(())) => {
            connection.upgrade();
            Offer::Accepted
        }
        Ok(Err(request)) => Offer::Declined(request),
        Err(_) => Offer::Gone,
    }
}

/// Tells the guest that its socket closed, however the task that owned it came to end: by the
/// peer, by the guest, or aborted by `closeAllConnections` or the server's own end.
struct Closing<'a> {
    jobs: &'a JobSender,
    listener: u32,
    connection: u32,
}

impl Drop for Closing<'_> {
    fn drop(&mut self) {
        // Never waits, being in a destructor, and there is one per connection.
        let (listener, connection) = (self.listener, self.connection);
        let _ = self.jobs.send(Job::HttpSocket { listener, connection, event: SocketEvent::Close });
    }
}

/// When an idle connection is next due a `timeout`: once per stretch of silence, as Node's timer
/// fires once and is rearmed by the next read or write.
struct Idle {
    since: Instant,
    armed: bool,
}

impl Idle {
    fn active(&mut self) {
        *self = Self { since: Instant::now(), armed: true };
    }

    /// Wait out `limit` of silence; forever when there is no limit or it was already reported.
    async fn expired(&self, limit: Option<Duration>) {
        match limit.filter(|_| self.armed) {
            Some(limit) => tokio::time::sleep_until(self.since + limit).await,
            None => std::future::pending().await,
        }
    }
}

/// The next bytes from the peer, at most `size` of them; empty once it has finished sending.
async fn receive<R: AsyncRead + Unpin>(read: &mut R, size: usize) -> std::io::Result<Vec<u8>> {
    let mut data = Vec::with_capacity(size);
    read.read_buf(&mut data).await?;
    Ok(data)
}

/// Carry an upgraded connection between its peer and the guest until both directions are done,
/// it fails, or the guest destroys it.
pub(super) async fn tunnel<R, W>(
    served: &Served<'_>,
    mut read: R,
    mut write: W,
    connection: &ConnectionShared,
    asked: Asked,
) where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let (jobs, listener) = (served.jobs, served.listener);
    let _closing = Closing { jobs, listener, connection: connection.id };
    let tell = |event| jobs.deliver(Job::HttpSocket { listener, connection: connection.id, event });
    let failed = |error: &std::io::Error, syscall: &str| SocketEvent::Error(net::socket_error(error, syscall, None));

    let Asked { mut writes, settings: mut asked } = asked;
    let mut settings: Settings = *asked.borrow_and_update();
    settings.tune(served.socket);

    // What the guest wrote and the socket has not taken all of yet, and how much it has.
    let mut sending: Option<(Vec<u8>, usize)> = None;
    let (mut reading, mut writing) = (true, true);
    let mut idle = Idle { since: Instant::now(), armed: true };

    let carry = async {
        while reading || writing {
            tokio::select! {
                // What the guest asks of the socket.
                Ok(()) = asked.changed() => {
                    let previous = std::mem::replace(&mut settings, *asked.borrow_and_update());
                    settings.tune(served.socket);
                    if settings.timeout != previous.timeout {
                        idle.active();
                    }
                }

                // From the guest to the peer, one write at a time and in order. A write is
                // sent piece by piece from here, so the peer is still read from meanwhile.
                Some(written) = writes.recv(), if writing && sending.is_none() => match written {
                    Write::Data(data) => sending = Some((data, 0)),
                    Write::End => {
                        let _ = write.shutdown().await;
                        writing = false;
                    }
                },
                sent = async {
                    let (data, taken) = sending.as_ref().expect("polled only while sending");
                    write.write(&data[*taken..]).await
                }, if sending.is_some() => {
                    let (data, taken) = sending.as_mut().expect("this branch ran");
                    match sent {
                        Ok(0) => return,
                        Ok(count) => *taken += count,
                        Err(error) => {
                            let _ = tell(failed(&error, "write")).await;
                            return;
                        }
                    }
                    idle.active();
                    if *taken == data.len() {
                        let drained = connection.taken(data.len());
                        sending = None;
                        if drained && tell(SocketEvent::Drain).await.is_err() {
                            return;
                        }
                    }
                }

                // From the peer to the guest, while the guest wants it.
                received = receive(&mut read, served.limits.host.upgrade_read_size), if reading && settings.flowing => {
                    let event = match received {
                        Ok(data) if data.is_empty() => {
                            reading = false;
                            SocketEvent::End
                        }
                        Ok(data) => SocketEvent::Data(data),
                        Err(error) => {
                            let _ = tell(failed(&error, "read")).await;
                            return;
                        }
                    };
                    idle.active();
                    if tell(event).await.is_err() {
                        return;
                    }
                }

                // Silence, for as long as the guest's `setTimeout` allows. The guest decides
                // what follows: Node only reports it.
                () = idle.expired(settings.timeout) => {
                    idle.armed = false;
                    if tell(SocketEvent::Timeout).await.is_err() {
                        return;
                    }
                }
            }
        }
    };
    tokio::select! {
        () = carry => {}
        () = connection.destroyed() => {}
    }
}

#[cfg(test)]
mod tests {
    use super::{
        super::{
            response::tests::response,
            serve::tests::{Peer, options},
        },
        *,
    };

    const UPGRADE: &[u8] = b"GET /chat HTTP/1.1\r\nHost: x\r\nConnection: keep-alive, Upgrade\r\nUpgrade: echo\r\n\r\n";
    const SWITCHING: &[u8] = b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n";

    impl Peer {
        /// The upgrade the server offers the guest next.
        async fn upgrade(&mut self) -> IncomingUpgrade {
            match self.job().await {
                Job::HttpUpgrade(upgrade) => *upgrade,
                _ => panic!("the server should have offered an upgrade"),
            }
        }

        /// The next event of the upgraded connection, which the guest's listener 7 took.
        async fn event(&mut self, connection: &ConnectionShared) -> SocketEvent {
            match self.job().await {
                Job::HttpSocket { listener: 7, connection: id, event } if id == connection.id => event,
                _ => panic!("the server should have delivered a socket event"),
            }
        }

        /// A connection the guest has just taken, answered with `101`, and not yet resumed.
        async fn upgraded(head: &[u8]) -> (Self, std::sync::Arc<ConnectionShared>) {
            let mut peer = Peer::connect(options());
            peer.send(&[UPGRADE, head].concat()).await;
            let upgrade = peer.upgrade().await;
            assert_eq!((upgrade.request.url.as_str(), upgrade.head.as_slice()), ("/chat", head));
            assert!(upgrade.request.body.is_empty());

            let connection = upgrade.request.connection.clone();
            connection.write(SWITCHING.to_vec()).unwrap();
            upgrade.verdict.send(Ok(())).ok().unwrap();
            assert_eq!(peer.read(SWITCHING.len()).await.as_bytes(), SWITCHING);
            (peer, connection)
        }
    }

    #[tokio::test]
    async fn a_guest_that_takes_an_upgrade_owns_the_socket_until_both_sides_end() {
        let (mut peer, connection) = Peer::upgraded(b"early").await;

        // Handed over paused: nothing is read until the guest asks.
        peer.send(b"ping").await;
        let quiet = tokio::time::timeout(Duration::from_millis(50), peer.jobs.recv()).await;
        assert!(quiet.is_err(), "a paused socket delivers nothing");
        connection.ask(|settings| settings.flowing = true);
        assert!(matches!(peer.event(&connection).await, SocketEvent::Data(data) if data == b"ping"));

        // The guest's writes go out as they are, and neither side is HTTP any more.
        connection.write(b"pong".to_vec()).unwrap();
        assert_eq!(peer.read(4).await, "pong");
        peer.send(b"GET / HTTP/1.1\r\n\r\n").await;
        assert!(matches!(peer.event(&connection).await, SocketEvent::Data(data) if data.starts_with(b"GET /")));

        // The peer finishes; the socket stays writable until the guest ends it too.
        peer.socket.shutdown().await.unwrap();
        assert!(matches!(peer.event(&connection).await, SocketEvent::End));
        connection.write(b"bye".to_vec()).unwrap();
        connection.end();
        assert!(matches!(peer.event(&connection).await, SocketEvent::Close));
        assert_eq!(peer.rest().await, "bye");
    }

    #[tokio::test]
    async fn a_guest_without_an_upgrade_listener_is_asked_as_for_any_request() {
        let mut peer = Peer::connect(options());
        let request =
            b"POST /chat HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: echo\r\nContent-Length: 2\r\n\r\nhi";
        peer.send(request).await;

        // Offered with what followed the head, which is still the request's body when declined.
        let upgrade = peer.upgrade().await;
        assert_eq!(upgrade.head, b"hi");
        let IncomingUpgrade { request, verdict, .. } = upgrade;
        verdict.send(Err(request)).ok().unwrap();

        let request = peer.request().await;
        assert_eq!(
            (request.method.as_str(), request.url.as_str(), request.body.as_slice()),
            ("POST", "/chat", &b"hi"[..])
        );
        let _ = request.reply.send(Ok(response(200, &[("Content-Length", "2"), ("Connection", "close")], "ok")));
        let text = peer.rest().await;
        assert!(text.starts_with("HTTP/1.1 200 OK\r\n") && text.ends_with("\r\n\r\nok"), "{text}");
    }

    #[tokio::test]
    async fn only_a_request_that_names_a_protocol_is_an_upgrade() {
        for request in [
            &b"GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n\r\n"[..],
            b"GET / HTTP/1.1\r\nHost: x\r\nUpgrade: echo\r\n\r\n",
        ] {
            let mut peer = Peer::connect(options());
            peer.send(request).await;
            assert_eq!(peer.request().await.url, "/");
        }
    }

    #[tokio::test]
    async fn an_idle_upgraded_socket_reports_its_timeout_once_per_silence() {
        let (mut peer, connection) = Peer::upgraded(b"").await;
        connection.ask(|settings| {
            settings.flowing = true;
            settings.timeout = Some(Duration::from_millis(40));
        });
        assert!(matches!(peer.event(&connection).await, SocketEvent::Timeout));
        let again = tokio::time::timeout(Duration::from_millis(120), peer.jobs.recv()).await;
        assert!(again.is_err(), "reported once, and the socket is left open");

        // Traffic starts the wait over.
        peer.send(b"x").await;
        assert!(matches!(peer.event(&connection).await, SocketEvent::Data(_)));
        assert!(matches!(peer.event(&connection).await, SocketEvent::Timeout));
    }

    #[tokio::test]
    async fn an_upgraded_socket_closes_when_destroyed_or_when_its_server_drops_it() {
        // Destroyed by the guest, with a write the peer is not reading still in the way.
        let (mut peer, connection) = Peer::upgraded(b"").await;
        connection.write(vec![0; 512 * 1024]).unwrap();
        connection.destroy();
        assert!(matches!(peer.event(&connection).await, SocketEvent::Close));
        peer.task.await.unwrap();

        // Aborted, as `closeAllConnections` and a dropped server do it.
        let (mut peer, connection) = Peer::upgraded(b"").await;
        peer.task.abort();
        assert!(matches!(peer.event(&connection).await, SocketEvent::Close));
    }

    #[tokio::test]
    async fn a_peer_that_outruns_the_guest_is_not_read_from() {
        let (peer, connection) = Peer::upgraded(b"").await;
        connection.ask(|settings| settings.flowing = true);

        // Far more than the queue may hold; the pipe between the two holds 64 KiB.
        let flood = tokio::spawn(async move {
            let mut socket = peer.socket;
            let _ = socket.write_all(&vec![7; 64 * 1024 * 1024]).await;
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!flood.is_finished(), "the peer is held back");
        assert!(
            peer.jobs.len() <= crate::limits::CallbackLimits::default().backlog + 1,
            "{} events queued",
            peer.jobs.len()
        );
        flood.abort();
    }
}
