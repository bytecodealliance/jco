//! The sockets under `http`, `http2`, `tls`, `dgram` and `dns`, and the one policy they all pass.
//!
//! These interfaces open real host sockets (tokio, socket2), which the host's `wasi:sockets`
//! hooks never see. So that a `jco:node` grant is not a way around the network policy the host
//! applies to the same workload, every outbound connect, every bind or listen, every datagram
//! destination and every name lookup made here is put to [`NetworkPolicy::check`] or
//! [`NetworkPolicy::check_lookup`] first, and the policy is wash-runtime's own
//! [`SocketPolicy`] built from the workload's `allowedHosts`, `allowedIpNameLookups` and
//! host-loopback ports. A module that reaches the network any other way is a bug.
//!
//! Two differences from `wasi:sockets` follow from these being host sockets. A workload's
//! loopback is a virtual network inside the host process that only its WASI sockets are on, so
//! a connect to `127.0.0.1` here is refused (nothing of the workload's listens on the machine's
//! loopback) and a listener is never opened for a workload: a component "never listens", and a
//! service's loopback listener would land on the machine's loopback instead of the virtual one.
//! Serving inbound traffic from `node:http` therefore needs an embedder that opts out with
//! [`NetworkPolicy::Unrestricted`], as `jco-node-run` does.
//!
//! The policy also carries the workload's connection quota, which counts sockets: one place
//! for each socket made, held until it closes, as `wasi:sockets` holds one for each of its own
//! (the two draw on the same quota). So that no caller can make a socket and forget its place,
//! the sockets this module hands out are [`Held`]: the socket with its place inside. A quota
//! with no place left refuses the socket with `ENOBUFS`.

use std::{
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    ops::{Deref, DerefMut},
    os::fd::{AsFd, BorrowedFd},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::{Duration, Instant},
};

use socket2::{Domain, Protocol, SockRef, Socket, Type};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::{TcpListener, TcpStream, UdpSocket},
};
use wash_runtime::{
    host::{
        allowed_hosts::AllowedHost,
        allowed_ip_name::{AllowedIpName, check_allowed_lookup, lookup_denial},
        allowed_loopback::AllowedLoopbackPort,
        quota::ConnectionSlot,
    },
    sockets::{
        AddrDecision, Allowed, DenyReason, Plane,
        policy::{GuestKind, SocketPolicy},
        resolved_names::{ResolvedNames, normalize_name},
    },
};

pub use wash_runtime::sockets::SocketAddrUse;

use crate::errno::{self, NodeError};

/// The listen backlog Node asks for when the guest names none.
const DEFAULT_BACKLOG: u32 = 511;

/// The shortest and longest pause after `accept` fails for want of a resource.
const ACCEPT_BACKOFF: (Duration, Duration) = (Duration::from_millis(10), Duration::from_secs(1));

/// What an instance's `jco:node` sockets may reach.
#[derive(Clone)]
pub enum NetworkPolicy {
    /// Anything the host process can: for an embedder running its own code on its own machine.
    Unrestricted,
    /// What the host allows the workload's `wasi:sockets`.
    Workload(Arc<WorkloadPolicy>),
}

/// One instance's view of its workload's socket policy.
pub struct WorkloadPolicy {
    policy: Arc<SocketPolicy>,
    lookups: Arc<[AllowedIpName]>,
    /// What this instance's lookups returned: how a name in `allowedHosts` permits an address.
    names: ResolvedNames,
}

impl std::fmt::Debug for NetworkPolicy {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            NetworkPolicy::Unrestricted => "Unrestricted",
            NetworkPolicy::Workload(_) => "Workload",
        })
    }
}

impl Default for NetworkPolicy {
    /// A workload component that declared nothing: no egress, no lookups, no listeners.
    fn default() -> Self {
        Self::workload(&SocketPolicy::default(), "", [].into(), [].into(), [].into())
    }
}

/// A socket's place in its workload's connection quota, given back when dropped. `None` where
/// nothing is counted: an unrestricted instance, or a host that sets no quota.
type Slot = Option<ConnectionSlot>;

/// A socket together with its place in the workload's connection quota. The place is held for
/// as long as the socket is: there is no taking the socket out.
pub(crate) struct Held<S> {
    socket: S,
    _slot: Slot,
}

/// A TCP connection, made by [`connect`] or taken from an [`Acceptor`].
pub(crate) type Stream = Held<TcpStream>;

/// A UDP socket, made by [`NetworkPolicy::udp`].
pub(crate) type Udp = Held<UdpSocket>;

impl<S> Held<S> {
    /// A socket no quota counts: one a test made for itself.
    #[cfg(test)]
    pub(crate) fn uncounted(socket: S) -> Self {
        Self { socket, _slot: None }
    }
}

impl<S> Deref for Held<S> {
    type Target = S;

    fn deref(&self) -> &S {
        &self.socket
    }
}

impl<S> DerefMut for Held<S> {
    fn deref_mut(&mut self) -> &mut S {
        &mut self.socket
    }
}

impl<S: AsFd> AsFd for Held<S> {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.socket.as_fd()
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Held<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_read(context, buffer)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Held<S> {
    fn poll_write(mut self: Pin<&mut Self>, context: &mut Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.socket).poll_write(context, data)
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_shutdown(context)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        slices: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.socket).poll_write_vectored(context, slices)
    }

    fn is_write_vectored(&self) -> bool {
        self.socket.is_write_vectored()
    }
}

fn refused(reason: DenyReason) -> io::Error {
    let errno = match reason {
        // Exhaustion is not a permission problem; say so, as the host's own sockets do
        // (`out-of-memory`, which is `wasi:sockets` for POSIX's ENOMEM and ENOBUFS).
        DenyReason::NoCapacity => libc::ENOBUFS,
        _ => libc::EACCES,
    };
    io::Error::from_raw_os_error(errno)
}

impl NetworkPolicy {
    /// The policy of one workload component: the host-wide `base` (range filtering, loopback
    /// switch, enforcement mode) with the workload's own lists.
    pub fn workload(
        base: &SocketPolicy,
        guest_id: &str,
        allowed_hosts: Arc<[AllowedHost]>,
        allowed_ip_name_lookups: Arc<[AllowedIpName]>,
        host_loopback_ports: Arc<[AllowedLoopbackPort]>,
    ) -> Self {
        // Always a component, whatever the item is: see the module docs on listening.
        let policy = base.for_guest(GuestKind::Component, guest_id, allowed_hosts, host_loopback_ports);
        Self::Workload(Arc::new(WorkloadPolicy {
            names: ResolvedNames::new(policy.resolved_names),
            policy: Arc::new(policy),
            lookups: allowed_ip_name_lookups,
        }))
    }

    /// The same policy with a lookup history of its own, for a new instance.
    pub fn for_instance(&self) -> Self {
        match self {
            NetworkPolicy::Unrestricted => NetworkPolicy::Unrestricted,
            NetworkPolicy::Workload(shared) => NetworkPolicy::Workload(Arc::new(WorkloadPolicy {
                policy: shared.policy.clone(),
                lookups: shared.lookups.clone(),
                names: ResolvedNames::new(shared.policy.resolved_names),
            })),
        }
    }

    /// Whether the instance may use `address` this way, and the address to really use (the
    /// host-loopback name `host.wasmcloud.internal` stands for the machine's own loopback).
    ///
    /// Refusals are `EACCES`, except a connect into the workload's virtual loopback, which is
    /// `ECONNREFUSED`: nothing a `jco:node` socket can reach listens there.
    ///
    /// This asks about an address only. Making a socket is a question of its own, with a place
    /// in the quota for an answer: [`connect`], [`bind_tcp`], [`NetworkPolicy::tcp`] and
    /// [`NetworkPolicy::udp`] ask it.
    pub fn check(&self, address: SocketAddr, usage: SocketAddrUse) -> io::Result<SocketAddr> {
        let Some(allowed) = self.decide(address, usage)? else { return Ok(address) };
        if allowed.plane == Plane::Host {
            return Ok(allowed.addr);
        }
        let outbound =
            matches!(usage, SocketAddrUse::TcpConnect | SocketAddrUse::UdpConnect | SocketAddrUse::UdpOutgoingDatagram);
        Err(io::Error::from_raw_os_error(if outbound { libc::ECONNREFUSED } else { libc::EACCES }))
    }

    /// What the workload's policy says to `usage` of `address`; `None` when nothing is asked
    /// because the instance is unrestricted.
    fn decide(&self, address: SocketAddr, usage: SocketAddrUse) -> io::Result<Option<Allowed>> {
        let NetworkPolicy::Workload(workload) = self else { return Ok(None) };
        match workload.policy.decide_for_store(usage, address, &workload.names) {
            AddrDecision::Deny(reason) => {
                tracing::debug!(%address, ?usage, reason = reason.as_str(), "jco:node socket refused by policy");
                Err(refused(reason))
            }
            AddrDecision::Allow(allowed) => Ok(Some(allowed)),
        }
    }

    /// A place in the quota for a socket about to be made (`TcpCreate`, `UdpCreate`) or just
    /// accepted from `peer` (`TcpAccept`): the three uses the policy counts.
    fn slot(&self, usage: SocketAddrUse, peer: Option<SocketAddr>) -> io::Result<Slot> {
        // The policy asks for an address with every question; making a socket has none yet.
        let address = peer.unwrap_or(SocketAddr::new(Ipv4Addr::UNSPECIFIED.into(), 0));
        Ok(self.decide(address, usage)?.and_then(|allowed| allowed.permit))
    }

    /// A TCP connection `open` makes by means of its own (a local address to leave from, say),
    /// to an address it has put to [`check`](Self::check). [`connect`] is the usual way.
    pub(crate) async fn tcp(&self, open: impl Future<Output = io::Result<TcpStream>>) -> io::Result<Stream> {
        let slot = self.slot(SocketAddrUse::TcpCreate, None)?;
        Ok(Held { socket: open.await?, _slot: slot })
    }

    /// A UDP socket `open` makes, bound where [`check`](Self::check) allowed.
    pub(crate) fn udp(&self, open: impl FnOnce() -> io::Result<UdpSocket>) -> io::Result<Udp> {
        let slot = self.slot(SocketAddrUse::UdpCreate, None)?;
        Ok(Held { socket: open()?, _slot: slot })
    }

    /// Whether the instance may ask a resolver about `host`. A literal address is not a lookup.
    pub fn check_lookup(&self, host: &str) -> io::Result<()> {
        let NetworkPolicy::Workload(workload) = self else { return Ok(()) };
        if host.parse::<IpAddr>().is_ok() {
            return Ok(());
        }
        let Ok(host) = url::Host::parse(host.trim_end_matches('.')) else {
            return Err(io::Error::from_raw_os_error(libc::EACCES));
        };
        if !matches!(host, url::Host::Domain(_))
            || check_allowed_lookup(&workload.lookups, &workload.policy.allowed_hosts, &host)
        {
            return Ok(());
        }
        tracing::debug!("{}", lookup_denial(&workload.policy.allowed_hosts, &host));
        Err(io::Error::from_raw_os_error(libc::EACCES))
    }

    /// Remember that a lookup of `host` returned `addresses`, so that an `allowedHosts` entry
    /// naming `host` permits connecting to them.
    pub fn record_lookup(&self, host: &str, addresses: impl IntoIterator<Item = IpAddr>) {
        let NetworkPolicy::Workload(workload) = self else { return };
        if let Some(name) = url::Host::parse(host.trim_end_matches('.')).ok().and_then(|host| normalize_name(&host)) {
            workload.names.record(&name, addresses, Instant::now());
        }
    }
}

/// `IPv4` or `IPv6`, as Node names an address family.
pub(crate) fn family(address: SocketAddr) -> &'static str {
    if address.is_ipv4() { "IPv4" } else { "IPv6" }
}

/// A failure on a socket call, worded as Node words it: `connect ECONNREFUSED 1.2.3.4:5`.
pub(crate) fn socket_error(error: &io::Error, syscall: &str, address: Option<SocketAddr>) -> NodeError {
    if error.raw_os_error().is_some() {
        return NodeError::socket(errno::from_io(error), syscall, address);
    }
    if error.kind() == io::ErrorKind::TimedOut {
        return NodeError {
            syscall: Some(syscall.into()),
            ..NodeError::coded("Error", "ETIMEDOUT", error.to_string())
        };
    }
    // A protocol failure rather than an OS one: Node's parser and socket hang-ups.
    let code = match error.kind() {
        io::ErrorKind::ConnectionReset | io::ErrorKind::UnexpectedEof => "ECONNRESET",
        _ => "HPE_INVALID_CONSTANT",
    };
    NodeError::coded("Error", code, error.to_string())
}

/// `getaddrinfo` failing for `host` with `code`, as Node reports it.
fn lookup_error(host: &str, code: &str, errno: i64) -> NodeError {
    NodeError {
        errno: Some(errno),
        syscall: Some("getaddrinfo".into()),
        hostname: Some(host.into()),
        ..NodeError::coded("Error", code, format!("getaddrinfo {code} {host}"))
    }
}

/// The failure of a lookup the policy does not let `host` be the subject of.
pub(crate) fn lookup_refused(host: &str) -> NodeError {
    lookup_error(host, "EACCES", -i64::from(libc::EACCES))
}

/// `host:port` with Node's defaults, accepting a bracketed IPv6 literal.
pub(crate) fn split_authority(authority: &str, default_port: u16) -> (String, u16) {
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, rest) = rest.split_once(']').unwrap_or((rest, ""));
        let port = rest.strip_prefix(':').and_then(|port| port.parse().ok()).unwrap_or(default_port);
        return (host.to_owned(), port);
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') => (host.to_owned(), port.parse().unwrap_or(default_port)),
        _ => (authority.to_owned(), default_port),
    }
}

/// The addresses `host` names, through the system resolver, if the policy lets it be asked.
pub(crate) async fn resolve(policy: &NetworkPolicy, host: &str, port: u16) -> Result<Vec<SocketAddr>, NodeError> {
    if let Ok(literal) = host.parse::<IpAddr>() {
        return Ok(vec![SocketAddr::new(literal, port)]);
    }
    if policy.check_lookup(host).is_err() {
        return Err(lookup_refused(host));
    }
    let found = tokio::net::lookup_host((host, port)).await.map(|found| found.collect::<Vec<_>>());
    match found {
        Ok(found) if !found.is_empty() => {
            policy.record_lookup(host, found.iter().map(SocketAddr::ip));
            Ok(found)
        }
        _ => Err(lookup_error(host, "ENOTFOUND", -3008)),
    }
}

/// Run `work`, failing it as a timed-out `syscall` after `limit` milliseconds.
pub(crate) async fn with_timeout<T>(
    limit: Option<u32>,
    syscall: &str,
    work: impl Future<Output = io::Result<T>>,
) -> io::Result<T> {
    let Some(limit) = limit else { return work.await };
    tokio::time::timeout(Duration::from_millis(u64::from(limit)), work)
        .await
        .unwrap_or_else(|_| Err(io::Error::new(io::ErrorKind::TimedOut, format!("HTTP {syscall} timed out"))))
}

/// Connect to the first address that is permitted and accepts, as Node's `autoSelectFamily`
/// does, giving each attempt `timeout` milliseconds. The connection counts against the quota
/// from before the first attempt until it is dropped, as a `wasi:sockets` socket counts from
/// its creation.
pub(crate) async fn connect(
    policy: &NetworkPolicy,
    addresses: &[SocketAddr],
    timeout: Option<u32>,
) -> Result<Stream, NodeError> {
    let slot = policy
        .slot(SocketAddrUse::TcpCreate, None)
        .map_err(|refusal| socket_error(&refusal, "connect", addresses.first().copied()))?;
    let mut last = None;
    for address in addresses {
        let attempt = async { TcpStream::connect(policy.check(*address, SocketAddrUse::TcpConnect)?).await };
        match with_timeout(timeout, "connect", attempt).await {
            Ok(socket) => return Ok(Held { socket, _slot: slot }),
            Err(error) => last = Some(socket_error(&error, "connect", Some(*address))),
        }
    }
    Err(last.unwrap_or_else(|| NodeError::coded("Error", "ENOTFOUND", "no address to connect to")))
}

/// What `server.listen()` can say about the socket beyond its address.
///
/// `exclusive` is not here because it is always so: in Node it keeps a cluster worker's
/// listener from being the handle the primary shares among its workers, and this host's cluster
/// workers are processes that share no handles, each with listeners of its own. Workers that
/// mean to serve one port ask for `reusePort`.
#[derive(Default)]
pub(crate) struct Listen {
    /// `backlog`: how many connections the kernel holds for `accept`; Node's 511 when `None`.
    pub backlog: Option<u32>,
    /// `ipv6Only`: an IPv6 listener that does not also take IPv4.
    pub ipv6_only: bool,
    /// `reusePort`: `SO_REUSEPORT`, so that several sockets (of this process or of others the
    /// same user runs) may listen on the port and the kernel spreads connections among them.
    pub reuse_port: bool,
}

/// A listening socket on `address`, set up as libuv sets one up.
fn listen(address: SocketAddr, options: &Listen) -> io::Result<TcpListener> {
    let socket = Socket::new(Domain::for_address(address), Type::STREAM, Some(Protocol::TCP))?;
    socket.set_reuse_address(true)?;
    if options.reuse_port {
        socket.set_reuse_port(true)?;
    }
    if address.is_ipv6() && options.ipv6_only {
        socket.set_only_v6(true)?;
    }
    socket.set_nonblocking(true)?;
    socket.bind(&address.into())?;
    // The kernel holds the number to its own maximum.
    socket.listen(options.backlog.unwrap_or(DEFAULT_BACKLOG).min(i32::MAX as u32) as i32)?;
    TcpListener::from_std(socket.into())
}

/// Listen on `host` (or, as Node does without one, the unspecified IPv6 address, which also takes
/// IPv4, falling back to IPv4 alone) and `port`, failing as Node's `listen` does. The listener is
/// a socket like any other to the quota, and holds its place until the [`Acceptor`] is dropped.
pub(crate) async fn bind_tcp(
    policy: &NetworkPolicy,
    host: Option<&str>,
    port: u16,
    options: &Listen,
) -> Result<Acceptor, NodeError> {
    let hosts = match host {
        Some(host) => vec![host],
        None => vec!["::", "0.0.0.0"],
    };
    let mut failure = None;
    for host in hosts {
        let addresses = match resolve(policy, host, port).await {
            Ok(addresses) => addresses,
            Err(error) => {
                failure = Some(error);
                continue;
            }
        };
        for address in addresses {
            // The address first: a listener that is refused anyway takes no place.
            let bound = policy.check(address, SocketAddrUse::TcpListen).and_then(|address| {
                let slot = policy.slot(SocketAddrUse::TcpCreate, None)?;
                Ok(Held { socket: listen(address, options)?, _slot: slot })
            });
            match bound {
                Ok(listener) => return Ok(Acceptor::new(listener, policy.clone())),
                Err(error) => {
                    // Node words a listen failure `listen EADDRINUSE: address already in use ::1:80`.
                    let uv = errno::from_io(&error);
                    failure = Some(NodeError {
                        message: format!("listen {}: {} {}:{}", uv.code, uv.description, address.ip(), address.port()),
                        ..socket_error(&error, "listen", Some(address))
                    });
                }
            }
        }
    }
    Err(failure.unwrap_or_else(|| NodeError::coded("Error", "EADDRNOTAVAIL", "listen EADDRNOTAVAIL")))
}

/// A listening socket whose accept loop cannot spin.
///
/// `accept` fails in two ways. A failure of the connection being accepted (the peer reset it
/// before it was taken) concerns nobody and the next call succeeds. A failure of the process
/// (`EMFILE`, `ENFILE`, `ENOBUFS`, `ENOMEM`) is returned again immediately, forever, until
/// something is freed, so retrying at once burns a core; after one of those the loop waits,
/// doubling the pause up to a second.
///
/// Each connection it hands out has been put to the policy as an accepted one and holds the
/// place the policy gave it. One the policy refuses, for its peer or for want of a place, is
/// reset and passed over, as `wasi:sockets` refuses it.
pub(crate) struct Acceptor {
    listener: Held<TcpListener>,
    policy: NetworkPolicy,
    pause: Duration,
}

impl Acceptor {
    fn new(listener: Held<TcpListener>, policy: NetworkPolicy) -> Self {
        Self { listener, policy, pause: ACCEPT_BACKOFF.0 }
    }

    /// An acceptor on a listener a test bound for itself, counted by nothing.
    #[cfg(test)]
    pub(crate) fn uncounted(listener: TcpListener) -> Self {
        Self::new(Held::uncounted(listener), NetworkPolicy::Unrestricted)
    }

    pub(crate) fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    /// The next connection. `failed` hears about each failure the loop had to pause for.
    pub(crate) async fn accept(&mut self, mut failed: impl FnMut(&io::Error)) -> (Stream, SocketAddr) {
        loop {
            match self.listener.accept().await {
                Ok((socket, remote)) => {
                    self.pause = ACCEPT_BACKOFF.0;
                    match self.policy.slot(SocketAddrUse::TcpAccept, Some(remote)) {
                        Ok(slot) => return (Held { socket, _slot: slot }, remote),
                        // Reset rather than closed, so the peer is not left to time out.
                        Err(_) => drop(SockRef::from(&socket).set_linger(Some(Duration::ZERO))),
                    }
                }
                Err(error) if is_connection_error(&error) => {}
                Err(error) => {
                    failed(&error);
                    tokio::time::sleep(self.pause).await;
                    self.pause = (self.pause * 2).min(ACCEPT_BACKOFF.1);
                }
            }
        }
    }
}

/// Whether an `accept` failure belongs to the one connection rather than to the process.
fn is_connection_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::ConnectionAborted
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionRefused
            | io::ErrorKind::Interrupted
    )
}

#[cfg(test)]
mod tests;
