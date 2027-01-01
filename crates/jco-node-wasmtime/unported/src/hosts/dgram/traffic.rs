//! What a bound socket's two tasks do: receive the datagrams the policy admits, and send the
//! ones the guest queued.
//!
//! Both report to the guest through the instance's job queue with `deliver`, which waits while
//! the guest is behind. Receiving then backs up into the kernel's buffer, where a flood is
//! dropped as UDP drops it; sending backs up into the socket's own queue, which has a byte
//! budget, so a guest that sends without reading its callbacks runs out of budget.

use std::{
    collections::{HashSet, VecDeque},
    io,
    net::SocketAddr,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use tokio::{
    net::UdpSocket,
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
    task::JoinHandle,
};

use super::errors::{send_error, socket_error};
use crate::{
    callbacks::{DgramEvent, Job, JobSender},
    hosts::net::{self, NetworkPolicy, SocketAddrUse},
};

/// The largest datagram there is, which is what each receive must have room for.
const MAX_DATAGRAM: usize = 65_536;

/// What each queued datagram counts for against its socket's send queue beyond its own bytes,
/// so that empty ones are bounded too.
const SEND_OVERHEAD: usize = 128;

/// The pause after a failed receive, so an error that persists cannot spin the receiving task.
const RECEIVE_ERROR_PAUSE: Duration = Duration::from_millis(10);

// ---- Receiving --------------------------------------------------------------------------------

/// The peers a socket has addressed, most recent last: at most `max`, the oldest forgotten first.
struct Peers {
    known: HashSet<SocketAddr>,
    order: VecDeque<SocketAddr>,
    max: usize,
}

impl Peers {
    fn new(max: usize) -> Self {
        Self { known: HashSet::new(), order: VecDeque::new(), max }
    }

    fn insert(&mut self, peer: SocketAddr) {
        if !self.known.insert(peer) {
            return;
        }
        self.order.push_back(peer);
        if self.order.len() > self.max
            && let Some(oldest) = self.order.pop_front()
        {
            self.known.remove(&oldest);
        }
    }
}

/// Which arriving datagrams a socket passes on to the guest.
///
/// A workload's socket is bound to the unspecified address (the only bind its policy grants),
/// so it hears from anyone who can reach the machine. As for `wasi:sockets`, it is given only
/// what answers something it sent: a reply is what makes it a client, and anything else would
/// make it a server on a real interface, which a workload never is. The policy then has its
/// own say over the source. An embedder's unrestricted socket hears everything.
#[derive(Clone)]
pub(super) struct Inbound {
    policy: NetworkPolicy,
    /// The peers addressed so far; `None` when the socket is not confined to replies.
    peers: Option<Arc<Mutex<Peers>>>,
}

impl Inbound {
    /// What a socket under `policy` may receive; one confined to replies remembers `max_peers`.
    pub(super) fn new(policy: &NetworkPolicy, max_peers: usize) -> Self {
        let peers = matches!(policy, NetworkPolicy::Workload(_)).then(|| Arc::new(Mutex::new(Peers::new(max_peers))));
        Self { policy: policy.clone(), peers }
    }

    /// Note that the socket addressed `peer`, whose replies it may now receive.
    pub(super) fn addressed(&self, peer: SocketAddr) {
        if let Some(peers) = &self.peers {
            peers.lock().unwrap_or_else(PoisonError::into_inner).insert(peer);
        }
    }

    fn admits(&self, from: SocketAddr) -> bool {
        let solicited = self
            .peers
            .as_ref()
            .is_none_or(|peers| peers.lock().unwrap_or_else(PoisonError::into_inner).known.contains(&from));
        solicited && self.policy.check(from, SocketAddrUse::UdpReceive).is_ok()
    }
}

/// The next thing to tell the guest about what `socket` received: a datagram the policy admits,
/// or a failure. A datagram it does not admit is dropped unseen, as one that never arrived.
async fn receive(socket: &UdpSocket, inbound: &Inbound, buffer: &mut [u8]) -> DgramEvent {
    loop {
        match socket.recv_from(buffer).await {
            Ok((read, from)) if inbound.admits(from) => {
                return DgramEvent::Message { data: buffer[..read].to_vec(), remote: from };
            }
            Ok(_) => {}
            // An ICMP error from an earlier send surfaces here on Linux; Node reports those
            // through `recvmsg` errors, which it emits as `error` events.
            Err(error) => return DgramEvent::Error(socket_error(&error, "recvmsg", None)),
        }
    }
}

/// The receiving task of a bound socket.
async fn receive_all(socket: Arc<net::Udp>, inbound: Inbound, jobs: JobSender, listener: u32) {
    let mut buffer = vec![0u8; MAX_DATAGRAM];
    loop {
        let event = receive(&socket, &inbound, &mut buffer).await;
        let failed = matches!(event, DgramEvent::Error(_));
        // Waits while the guest is behind: the kernel's buffer then fills and drops, as UDP
        // does, instead of the host queueing a flood.
        if jobs.deliver(Job::Dgram { listener, event }).await.is_err() {
            return;
        }
        if failed {
            tokio::time::sleep(RECEIVE_ERROR_PAUSE).await;
        }
    }
}

// ---- Sending ----------------------------------------------------------------------------------

/// A datagram waiting for the kernel.
struct Outgoing {
    data: Vec<u8>,
    /// Where to; `None` on a connected socket.
    target: Option<SocketAddr>,
    /// The guest callback that hears how the send went.
    callback: Option<u32>,
    /// Its share of the socket's send budget, held until the result is reported.
    _room: OwnedSemaphorePermit,
}

/// The sending half of a bound socket: a queue the sending task empties in order.
pub(super) struct SendQueue {
    queue: mpsc::UnboundedSender<Outgoing>,
    /// What is left of the socket's send queue, which is what bounds the queue.
    room: Arc<Semaphore>,
}

impl SendQueue {
    /// Queue a datagram, unless the socket already holds as much as it may.
    pub(super) fn push(&self, data: Vec<u8>, target: Option<SocketAddr>, callback: Option<u32>) -> io::Result<()> {
        let full = || io::Error::from_raw_os_error(libc::ENOBUFS);
        let cost = u32::try_from(data.len() + SEND_OVERHEAD).map_err(|_| full())?;
        let room = self.room.clone().try_acquire_many_owned(cost).map_err(|_| full())?;
        self.queue.send(Outgoing { data, target, callback, _room: room }).map_err(|_| full())
    }
}

/// The sending task of a bound socket: send what is queued, in order, and report each result.
/// It ends when the socket closes, after what was already queued, so the socket's last word to
/// the guest follows every finished send.
async fn send_all(socket: Arc<net::Udp>, mut queue: mpsc::UnboundedReceiver<Outgoing>, jobs: JobSender, listener: u32) {
    while let Some(Outgoing { data, target, callback, _room }) = queue.recv().await {
        let result = match target {
            Some(target) => socket.send_to(&data, target).await,
            None => socket.send(&data).await,
        };
        drop(data);
        let event = match (callback, result) {
            (Some(id), result) => {
                let result = result.map(|sent| sent as u32).map_err(|error| send_error(&error, target));
                DgramEvent::Sent { id, result }
            }
            // A failed send nobody asked to hear about is an `error` event, as Node emits it.
            (None, Err(error)) => DgramEvent::Error(send_error(&error, target)),
            (None, Ok(_)) => continue,
        };
        // Waits while the guest is behind, holding the datagram's share of the budget: a guest
        // that sends without reading its callbacks runs out of budget, not the host of memory.
        if jobs.deliver(Job::Dgram { listener, event }).await.is_err() {
            return;
        }
    }
    let _ = jobs.deliver(Job::DgramRetire { listener }).await;
}

/// Start the two tasks of a socket just bound: the handle that stops its receiving, and the
/// queue whose closing ends its sending, which holds `send_queue_bytes` of datagrams.
pub(super) fn start(
    socket: &Arc<net::Udp>,
    inbound: &Inbound,
    jobs: &JobSender,
    listener: u32,
    send_queue_bytes: usize,
) -> (JoinHandle<()>, SendQueue) {
    let (queue, queued) = mpsc::unbounded_channel();
    let receiver = tokio::spawn(receive_all(socket.clone(), inbound.clone(), jobs.clone(), listener));
    tokio::spawn(send_all(socket.clone(), queued, jobs.clone(), listener));
    (receiver, SendQueue { queue, room: Arc::new(Semaphore::new(send_queue_bytes.min(Semaphore::MAX_PERMITS))) })
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr};

    use super::*;
    use crate::limits::DgramLimits;

    fn address(text: &str) -> SocketAddr {
        text.parse().unwrap()
    }

    /// A socket of the host's own, standing in for a peer.
    async fn peer() -> (UdpSocket, SocketAddr) {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let local = socket.local_addr().unwrap();
        (socket, local)
    }

    #[test]
    fn an_embedders_socket_hears_everyone() {
        let inbound = Inbound::new(&NetworkPolicy::Unrestricted, 8);
        assert!(inbound.peers.is_none());
        assert!(inbound.admits(address("203.0.113.9:4000")));
    }

    #[test]
    fn a_workloads_socket_hears_only_replies() {
        let inbound = Inbound::new(&NetworkPolicy::default(), 8);
        let (resolver, stranger) = (address("203.0.113.9:53"), address("198.51.100.7:53"));
        assert!(!inbound.admits(resolver), "nothing was sent yet");
        inbound.addressed(resolver);
        assert!(inbound.admits(resolver));
        assert!(!inbound.admits(stranger));
        // The same host on another port is another peer.
        assert!(!inbound.admits(address("203.0.113.9:5353")));
        // The handles the receiving task holds see what the socket addresses later.
        let held = inbound.clone();
        inbound.addressed(stranger);
        assert!(held.admits(stranger));
    }

    #[test]
    fn the_peers_remembered_are_bounded() {
        let max = 16;
        let mut peers = Peers::new(max);
        let nth = |n: usize| SocketAddr::new(IpAddr::V4(Ipv4Addr::from(0x0A00_0000 + n as u32)), 53);
        for n in 0..=max {
            peers.insert(nth(n));
            // Addressing a peer again does not use another place.
            peers.insert(nth(n));
        }
        assert_eq!((peers.known.len(), peers.order.len()), (max, max));
        assert!(!peers.known.contains(&nth(0)), "the oldest is forgotten");
        assert!(peers.known.contains(&nth(1)) && peers.known.contains(&nth(max)));
    }

    #[tokio::test]
    async fn datagrams_the_policy_does_not_admit_are_dropped_unseen() {
        let (receiving, local) = peer().await;
        let (known, known_at) = peer().await;
        let (stranger, _) = peer().await;
        // Confined to replies, as a workload's socket is, and it has addressed only `known`.
        let inbound = Inbound { policy: NetworkPolicy::Unrestricted, peers: Some(Arc::new(Mutex::new(Peers::new(8)))) };
        inbound.addressed(known_at);

        stranger.send_to(b"unsolicited", local).await.unwrap();
        known.send_to(b"reply", local).await.unwrap();
        let mut buffer = vec![0u8; MAX_DATAGRAM];
        match receive(&receiving, &inbound, &mut buffer).await {
            DgramEvent::Message { data, remote } => assert_eq!((data.as_slice(), remote), (&b"reply"[..], known_at)),
            _ => panic!("expected the reply"),
        }
    }

    #[tokio::test]
    async fn a_refused_send_is_reported_through_the_receive_path() {
        // Nothing listens where the connected socket sends, so the kernel hands the ICMP
        // refusal to the next receive.
        let (receiving, _) = peer().await;
        let (gone, gone_at) = peer().await;
        drop(gone);
        receiving.connect(gone_at).await.unwrap();
        receiving.send(b"anyone?").await.unwrap();
        let mut buffer = vec![0u8; MAX_DATAGRAM];
        let inbound = Inbound::new(&NetworkPolicy::Unrestricted, 8);
        let waiting = receive(&receiving, &inbound, &mut buffer);
        match tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap() {
            DgramEvent::Error(error) => assert_eq!(error.message, "recvmsg ECONNREFUSED"),
            _ => panic!("expected the refusal"),
        }
    }

    #[tokio::test]
    async fn the_send_queue_is_bounded_by_bytes() {
        let budget = DgramLimits::default().send_queue_bytes;
        let (queue, mut queued) = mpsc::unbounded_channel();
        let sends = SendQueue { queue, room: Arc::new(Semaphore::new(budget)) };
        let datagram = || vec![0u8; 60_000];

        let mut accepted = 0;
        let refusal = loop {
            match sends.push(datagram(), None, None) {
                Ok(()) => accepted += 1,
                Err(error) => break error,
            }
        };
        assert_eq!(refusal.raw_os_error(), Some(libc::ENOBUFS));
        assert_eq!(accepted, budget / (60_000 + SEND_OVERHEAD));
        // Empty datagrams are counted too, so they cannot queue without end.
        let small = budget % (60_000 + SEND_OVERHEAD) / SEND_OVERHEAD;
        for _ in 0..small {
            sends.push(Vec::new(), None, Some(7)).unwrap();
        }
        assert!(sends.push(Vec::new(), None, Some(7)).is_err());

        // A datagram's share comes back once it is dealt with.
        drop(queued.recv().await.unwrap());
        assert!(sends.push(datagram(), None, None).is_ok());
        assert!(sends.push(vec![0u8; budget], None, None).is_err());
    }
}
