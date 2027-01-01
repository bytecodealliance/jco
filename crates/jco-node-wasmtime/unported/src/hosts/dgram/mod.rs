//! `jco:node/dgram`: UDP sockets.
//!
//! Each socket reports what happens to it (datagrams, errors, finished sends and lookups) to the
//! guest listener it was created with, through the instance's job queue, the way Jco's Node
//! provider emits them through `dgram-callbacks`. Calls that Node makes synchronously
//! (`bindSync`, `connectSync`, the option setters) complete before they return.
//!
//! A bound socket has two tasks. One receives: it passes on the datagrams the network policy
//! admits ([`Inbound`]) and waits while the guest is behind, so a flood backs up into the
//! kernel's buffer and is dropped there. The other sends: `send` only queues a datagram, within
//! a byte budget, and the task hands the queue to the kernel in order and reports each result.

mod errors;
mod traffic;

use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
};

use socket2::{Domain, Protocol, SockAddr, SockRef, Socket as RawSocket, Type};
use tokio::{net::UdpSocket, task::JoinHandle};
use wash_runtime::wasmtime::{self, component::Resource};

use self::{
    errors::{already_connected, buffer_size_error, errno_error, not_connected, not_running, send_error, socket_error},
    traffic::{Inbound, SendQueue},
};
use crate::{
    bindings::jco::node::dgram::{
        AddressInfo, Error, Host, HostSocket, MembershipAction, Options, SocketOption, SocketQuery, SocketType,
    },
    callbacks::{DgramEvent, Job, JobSender},
    errno::NodeError,
    hosts::{
        net::{self, NetworkPolicy, SocketAddrUse},
        require,
    },
    limits::DgramLimits,
    plugin::NodeView,
    state::Capability,
};

type DgramResult<T> = wasmtime::Result<Result<T, Error>>;

pub(crate) fn address_info(address: SocketAddr) -> AddressInfo {
    AddressInfo { address: address.ip().to_string(), family: net::family(address).into(), port: address.port() }
}

/// The interface an IPv6 scope names, by index or by name: `::%2`, `::%eth0`.
fn scope_index(interface: &str) -> Option<u32> {
    let (_, scope) = interface.split_once('%')?;
    scope.parse().ok().or_else(|| {
        let name = std::ffi::CString::new(scope).ok()?;
        // SAFETY: a valid C string.
        let index = unsafe { libc::if_nametoindex(name.as_ptr()) };
        (index != 0).then_some(index)
    })
}

/// What a socket has once it is bound.
struct Bound {
    socket: Arc<net::Udp>,
    receiver: JoinHandle<()>,
    sends: SendQueue,
}

pub struct DgramSocket {
    kind: SocketType,
    options: Options,
    listener: u32,
    jobs: JobSender,
    /// What the socket may bind and where it may send.
    policy: NetworkPolicy,
    /// What it may receive, which depends on where it has sent.
    inbound: Inbound,
    /// How many bytes of datagrams it may have queued to send.
    send_queue_bytes: usize,
    /// Created at bind; until then the socket only exists on the guest's side.
    bound: Option<Bound>,
    remote: Option<SocketAddr>,
    closed: bool,
}

impl DgramSocket {
    fn new(options: Options, listener: u32, jobs: JobSender, policy: NetworkPolicy, limits: &DgramLimits) -> Self {
        Self {
            kind: options.type_,
            options,
            listener,
            jobs,
            inbound: Inbound::new(&policy, limits.max_peers),
            send_queue_bytes: limits.send_queue_bytes,
            policy,
            bound: None,
            remote: None,
            closed: false,
        }
    }

    fn unspecified(&self) -> IpAddr {
        match self.kind {
            SocketType::Udp4 => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            SocketType::Udp6 => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        }
    }

    fn parse(&self, address: &str) -> Option<IpAddr> {
        let ip = address.parse::<IpAddr>().ok()?;
        match (self.kind, ip) {
            (SocketType::Udp4, IpAddr::V4(_)) | (SocketType::Udp6, IpAddr::V6(_)) => Some(ip),
            // A udp6 socket reaches IPv4 peers through mapped addresses.
            (SocketType::Udp6, IpAddr::V4(v4)) => Some(IpAddr::V6(v4.to_ipv6_mapped())),
            _ => None,
        }
    }

    /// Open the OS socket on `ip` and `port`, if the policy lets the socket bind there and the
    /// workload's quota has a place for it, which the socket then holds until it closes.
    fn open(&self, ip: IpAddr, port: u16) -> io::Result<net::Udp> {
        self.policy.check(SocketAddr::new(ip, port), SocketAddrUse::UdpBind)?;
        self.policy.udp(|| {
            let domain = if ip.is_ipv4() { Domain::IPV4 } else { Domain::IPV6 };
            let socket = RawSocket::new(domain, Type::DGRAM, Some(Protocol::UDP))?;
            if self.options.reuse_addr {
                socket.set_reuse_address(true)?;
            }
            if self.options.reuse_port {
                socket.set_reuse_port(true)?;
            }
            if ip.is_ipv6() {
                socket.set_only_v6(self.options.ipv6_only)?;
            }
            socket.set_nonblocking(true)?;
            socket.bind(&SockAddr::from(SocketAddr::new(ip, port)))?;
            UdpSocket::from_std(socket.into())
        })
    }

    fn bind(&mut self, address: &str, port: u16) -> Result<AddressInfo, Error> {
        if self.closed {
            return Err(not_running());
        }
        if self.bound.is_some() {
            return Err(NodeError::coded("Error", "ERR_SOCKET_ALREADY_BOUND", "Socket is already bound").into());
        }
        let ip = if address.is_empty() { Some(self.unspecified()) } else { self.parse(address) };
        let Some(ip) = ip else {
            return Err(errno_error(libc::EINVAL, "bind", Some((address, port))));
        };
        let socket =
            self.open(ip, port).map_err(|error| socket_error(&error, "bind", Some((&ip.to_string(), port))))?;
        let local = socket.local_addr().map_err(|error| socket_error(&error, "bind", None))?;

        let socket = Arc::new(socket);
        let (receiver, sends) =
            traffic::start(&socket, &self.inbound, &self.jobs, self.listener, self.send_queue_bytes);
        self.bound = Some(Bound { socket, receiver, sends });
        Ok(address_info(local))
    }

    /// The bound socket, binding it first if need be.
    fn bound(&mut self) -> Result<&Bound, Error> {
        if self.closed {
            return Err(not_running());
        }
        if self.bound.is_none() {
            // Node binds an unbound socket to the wildcard address on first use.
            let unspecified = self.unspecified().to_string();
            self.bind(&unspecified, 0)?;
        }
        Ok(self.bound.as_ref().expect("bound above"))
    }

    /// The OS socket, for its options; `EBADF` from `syscall` when there is none yet, as libuv
    /// reports an option set on a socket with no descriptor.
    fn raw(&self, syscall: &str) -> Result<SockRef<'_>, Error> {
        match &self.bound {
            Some(bound) => Ok(SockRef::from(&**bound.socket)),
            None => Err(errno_error(libc::EBADF, syscall, None)),
        }
    }

    fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        match self.bound.take() {
            // Dropping the queue ends the sending task once it has sent what is queued, and
            // it retires the listener then: after every finished send has reached the guest.
            Some(bound) => bound.receiver.abort(),
            None => {
                let _ = self.jobs.send(Job::DgramRetire { listener: self.listener });
            }
        }
    }
}

impl Drop for DgramSocket {
    fn drop(&mut self) {
        self.close();
    }
}

impl Host for NodeView<'_> {
    async fn create_socket(&mut self, options: Options, listener: u32) -> DgramResult<Resource<DgramSocket>> {
        require!(self, Capability::Dgram);
        let (jobs, policy) = (self.node.jobs.clone(), self.node.network.clone());
        let socket = DgramSocket::new(options, listener, jobs, policy, &self.node.limits.dgram);
        Ok(Ok(self.table.push(socket)?))
    }
}

impl HostSocket for NodeView<'_> {
    async fn bind(&mut self, self_: Resource<DgramSocket>, address: String, port: u16) -> DgramResult<AddressInfo> {
        Ok(self.table.get_mut(&self_)?.bind(&address, port))
    }

    async fn connect(&mut self, self_: Resource<DgramSocket>, address: String, port: u16) -> DgramResult<()> {
        let socket = self.table.get_mut(&self_)?;
        if socket.remote.is_some() {
            return Ok(Err(already_connected()));
        }
        let Some(ip) = socket.parse(&address) else {
            return Ok(Err(errno_error(libc::EINVAL, "connect", Some((&address, port)))));
        };
        if let Err(error) = socket.bound() {
            return Ok(Err(error));
        }
        let remote = SocketAddr::new(ip, port);
        let connected = socket.policy.check(remote, SocketAddrUse::UdpConnect).and_then(|peer| {
            socket
                .raw("connect")
                .map_err(|_| io::Error::from_raw_os_error(libc::EBADF))?
                .connect(&SockAddr::from(peer))?;
            Ok(peer)
        });
        match connected {
            Ok(peer) => socket.inbound.addressed(peer),
            Err(error) => return Ok(Err(socket_error(&error, "connect", Some((&address, port))))),
        }
        socket.remote = Some(remote);
        Ok(Ok(()))
    }

    async fn disconnect(&mut self, self_: Resource<DgramSocket>) -> DgramResult<()> {
        let socket = self.table.get_mut(&self_)?;
        if socket.remote.is_none() {
            return Ok(Err(not_connected()));
        }
        let raw = match socket.raw("disconnect") {
            Ok(raw) => raw,
            Err(error) => return Ok(Err(error)),
        };
        // Connecting to AF_UNSPEC dissolves the association.
        // SAFETY: plain data, valid when zeroed.
        let mut unspec: libc::sockaddr = unsafe { std::mem::zeroed() };
        unspec.sa_family = libc::AF_UNSPEC as libc::sa_family_t;
        // SAFETY: `raw` borrows the socket, so the descriptor is open, and `unspec` is an
        // address of the length given.
        let status = unsafe {
            libc::connect(
                std::os::fd::AsRawFd::as_raw_fd(&*raw),
                &unspec,
                size_of::<libc::sockaddr>() as libc::socklen_t,
            )
        };
        if status != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::EAFNOSUPPORT) {
                return Ok(Err(socket_error(&error, "disconnect", None)));
            }
        }
        socket.remote = None;
        Ok(Ok(()))
    }

    async fn resolve(&mut self, self_: Resource<DgramSocket>, address: String, id: u32) -> wasmtime::Result<()> {
        let socket = self.table.get(&self_)?;
        let ipv6 = matches!(socket.kind, SocketType::Udp6);
        let jobs = socket.jobs.clone();
        let policy = socket.policy.clone();
        let listener = socket.listener;
        tokio::spawn(async move {
            let found = net::resolve(&policy, &address, 0).await.and_then(|found| {
                // A name with no address of the socket's family is not found, as far as it goes.
                found.iter().map(SocketAddr::ip).find(|ip| ip.is_ipv6() == ipv6).ok_or_else(|| NodeError {
                    errno: Some(-3008),
                    syscall: Some("getaddrinfo".into()),
                    ..NodeError::coded("Error", "ENOTFOUND", format!("getaddrinfo ENOTFOUND {address}"))
                })
            });
            let result = found.map(|ip| ip.to_string()).map_err(Error::from);
            let _ = jobs.deliver(Job::Dgram { listener, event: DgramEvent::Resolved { id, result } }).await;
        });
        Ok(())
    }

    async fn send(
        &mut self,
        self_: Resource<DgramSocket>,
        data: Vec<u8>,
        port: Option<u16>,
        address: Option<String>,
        callback: Option<u32>,
    ) -> DgramResult<()> {
        let socket = self.table.get_mut(&self_)?;
        let target = match port {
            Some(port) => {
                if socket.remote.is_some() {
                    return Ok(Err(already_connected()));
                }
                let address = address.unwrap_or_else(|| match socket.kind {
                    SocketType::Udp4 => "127.0.0.1".into(),
                    SocketType::Udp6 => "::1".into(),
                });
                let Some(ip) = socket.parse(&address) else {
                    return Ok(Err(errno_error(libc::EINVAL, "send", Some((&address, port)))));
                };
                // The destination decides, datagram by datagram, as for `wasi:sockets`.
                match socket.policy.check(SocketAddr::new(ip, port), SocketAddrUse::UdpOutgoingDatagram) {
                    Ok(target) => Some(target),
                    Err(error) => return Ok(Err(socket_error(&error, "send", Some((&address, port))))),
                }
            }
            None if socket.remote.is_none() => return Ok(Err(not_connected())),
            None => None,
        };
        let queued = match socket.bound() {
            Ok(bound) => bound.sends.push(data, target, callback),
            Err(error) => return Ok(Err(error)),
        };
        if let Err(error) = queued {
            return Ok(Err(send_error(&error, target)));
        }
        if let Some(target) = target {
            socket.inbound.addressed(target);
        }
        Ok(Ok(()))
    }

    async fn address(&mut self, self_: Resource<DgramSocket>, remote: bool) -> DgramResult<AddressInfo> {
        let socket = self.table.get(&self_)?;
        if remote {
            return Ok(socket.remote.map(address_info).ok_or_else(not_connected));
        }
        Ok(match &socket.bound {
            Some(bound) => {
                bound.socket.local_addr().map(address_info).map_err(|error| socket_error(&error, "getsockname", None))
            }
            None => Err(errno_error(libc::EBADF, "getsockname", None)),
        })
    }

    async fn set_option(&mut self, self_: Resource<DgramSocket>, option: SocketOption) -> DgramResult<()> {
        let socket = self.table.get(&self_)?;
        let ipv6 = matches!(socket.kind, SocketType::Udp6);
        let einval = || io::Error::from_raw_os_error(libc::EINVAL);
        // A whole number of hops, of at least `least`: libuv takes 1-255 for unicast and 0-255
        // for multicast, where 0 keeps datagrams on the host.
        let hops = |value: f64, least: f64| -> io::Result<u32> {
            if value.fract() != 0.0 || !(least..=255.0).contains(&value) {
                return Err(einval());
            }
            Ok(value as u32)
        };

        // The buffer sizes fail in a shape of their own.
        let syscall = match &option {
            SocketOption::RecvBuffer(size) | SocketOption::SendBuffer(size) => {
                let receive = matches!(option, SocketOption::RecvBuffer(_));
                let set = socket.raw("").map_err(|_| io::Error::from_raw_os_error(libc::EBADF)).and_then(|raw| {
                    if receive {
                        raw.set_recv_buffer_size(*size as usize)
                    } else {
                        raw.set_send_buffer_size(*size as usize)
                    }
                });
                return Ok(set.map_err(|error| buffer_size_error(&error, receive)));
            }
            SocketOption::Broadcast(_) => "setBroadcast",
            SocketOption::MulticastLoopback(_) => "setMulticastLoopback",
            SocketOption::Ttl(_) => "setTTL",
            SocketOption::MulticastTtl(_) => "setMulticastTTL",
            SocketOption::MulticastInterface(_) => "setMulticastInterface",
        };
        let raw = match socket.raw(syscall) {
            Ok(raw) => raw,
            Err(error) => return Ok(Err(error)),
        };
        let result = match option {
            SocketOption::Broadcast(on) => raw.set_broadcast(on),
            SocketOption::MulticastLoopback(on) if ipv6 => raw.set_multicast_loop_v6(on),
            SocketOption::MulticastLoopback(on) => raw.set_multicast_loop_v4(on),
            SocketOption::Ttl(value) if ipv6 => hops(value, 1.0).and_then(|hops| raw.set_unicast_hops_v6(hops)),
            SocketOption::Ttl(value) => hops(value, 1.0).and_then(|hops| raw.set_ttl_v4(hops)),
            SocketOption::MulticastTtl(value) if ipv6 => {
                hops(value, 0.0).and_then(|hops| raw.set_multicast_hops_v6(hops))
            }
            SocketOption::MulticastTtl(value) => hops(value, 0.0).and_then(|hops| raw.set_multicast_ttl_v4(hops)),
            SocketOption::MulticastInterface(interface) if ipv6 => match scope_index(&interface) {
                Some(index) => raw.set_multicast_if_v6(index),
                None => Err(einval()),
            },
            SocketOption::MulticastInterface(interface) => match interface.parse::<Ipv4Addr>() {
                Ok(ip) => raw.set_multicast_if_v4(&ip),
                Err(_) => Err(einval()),
            },
            SocketOption::RecvBuffer(_) | SocketOption::SendBuffer(_) => unreachable!("returned above"),
        };
        Ok(result.map_err(|error| socket_error(&error, syscall, None)))
    }

    async fn query(&mut self, self_: Resource<DgramSocket>, query: SocketQuery) -> DgramResult<f64> {
        let socket = self.table.get(&self_)?;
        let receive = matches!(query, SocketQuery::RecvBuffer);
        Ok(match query {
            // Not tracked: a datagram waits in the host's queue only until the kernel takes it.
            SocketQuery::SendQueueSize | SocketQuery::SendQueueCount => Ok(0.0),
            SocketQuery::RecvBuffer | SocketQuery::SendBuffer => socket
                .raw("")
                .map_err(|_| io::Error::from_raw_os_error(libc::EBADF))
                .and_then(|raw| if receive { raw.recv_buffer_size() } else { raw.send_buffer_size() })
                .map(|size| size as f64)
                .map_err(|error| buffer_size_error(&error, receive)),
        })
    }

    async fn membership(
        &mut self,
        self_: Resource<DgramSocket>,
        action: MembershipAction,
        group: String,
        source: Option<String>,
        iface: Option<String>,
    ) -> DgramResult<()> {
        let socket = self.table.get_mut(&self_)?;
        let syscall = match action {
            MembershipAction::Add => "addMembership",
            MembershipAction::Drop => "dropMembership",
            MembershipAction::AddSource => "addSourceSpecificMembership",
            MembershipAction::DropSource => "dropSourceSpecificMembership",
        };
        // Joining a group is asking to be sent other hosts' traffic: a bind in all but name.
        let joins = matches!(action, MembershipAction::Add | MembershipAction::AddSource);
        if let (true, Ok(group)) = (joins, group.parse::<IpAddr>())
            && let Err(error) = socket.policy.check(SocketAddr::new(group, 0), SocketAddrUse::UdpBind)
        {
            return Ok(Err(socket_error(&error, syscall, None)));
        }
        // Node binds an unbound socket before joining a group.
        if let Err(error) = socket.bound() {
            return Ok(Err(error));
        }
        let raw = match socket.raw(syscall) {
            Ok(raw) => raw,
            Err(error) => return Ok(Err(error)),
        };
        let einval = || io::Error::from_raw_os_error(libc::EINVAL);
        let interface_v4 =
            || iface.as_deref().map_or(Ok(Ipv4Addr::UNSPECIFIED), |iface| iface.parse().map_err(|_| einval()));
        let result = match group.parse::<IpAddr>() {
            Ok(IpAddr::V4(group)) => match action {
                MembershipAction::Add => interface_v4().and_then(|iface| raw.join_multicast_v4(&group, &iface)),
                MembershipAction::Drop => interface_v4().and_then(|iface| raw.leave_multicast_v4(&group, &iface)),
                MembershipAction::AddSource | MembershipAction::DropSource => {
                    match source.as_deref().map(str::parse::<Ipv4Addr>) {
                        Some(Ok(source)) => interface_v4().and_then(|iface| {
                            if matches!(action, MembershipAction::AddSource) {
                                raw.join_ssm_v4(&source, &group, &iface)
                            } else {
                                raw.leave_ssm_v4(&source, &group, &iface)
                            }
                        }),
                        _ => Err(einval()),
                    }
                }
            },
            Ok(IpAddr::V6(group)) => {
                // An interface without a scope, or none at all, leaves the choice to the kernel.
                let index = iface.as_deref().and_then(scope_index).unwrap_or(0);
                match action {
                    MembershipAction::Add => raw.join_multicast_v6(&group, index),
                    MembershipAction::Drop => raw.leave_multicast_v6(&group, index),
                    _ => Err(io::Error::from_raw_os_error(libc::ENOSYS)),
                }
            }
            Err(_) => Err(einval()),
        };
        Ok(result.map_err(|error| socket_error(&error, syscall, None)))
    }

    async fn close(&mut self, self_: Resource<DgramSocket>) -> wasmtime::Result<()> {
        self.table.get_mut(&self_)?.close();
        Ok(())
    }

    // A host has no event loop for a socket to keep alive.
    async fn set_ref(&mut self, _self_: Resource<DgramSocket>, _ref_: bool) -> wasmtime::Result<()> {
        Ok(())
    }

    async fn drop(&mut self, rep: Resource<DgramSocket>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    async fn peer() -> (UdpSocket, SocketAddr) {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let local = socket.local_addr().unwrap();
        (socket, local)
    }

    fn socket(jobs: JobSender) -> DgramSocket {
        let options = Options { type_: SocketType::Udp4, reuse_addr: false, reuse_port: false, ipv6_only: false };
        DgramSocket::new(options, 1, jobs, NetworkPolicy::Unrestricted, &DgramLimits::default())
    }

    #[tokio::test]
    async fn queued_sends_finish_before_a_closed_socket_retires() {
        let (jobs, mut queue) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
        let (receiving, to) = peer().await;
        let mut socket = socket(jobs);
        socket.bind("127.0.0.1", 0).unwrap();

        // Two sends with callbacks, one without, then close at once, as `send(); close()` does.
        let sends = &socket.bound.as_ref().unwrap().sends;
        sends.push(b"one".to_vec(), Some(to), Some(1)).unwrap();
        sends.push(b"two".to_vec(), Some(to), None).unwrap();
        sends.push(b"three".to_vec(), Some(to), Some(2)).unwrap();
        socket.close();
        assert!(matches!(socket.bound(), Err(error) if error.code.as_deref() == Some("ERR_SOCKET_DGRAM_NOT_RUNNING")));

        let mut buffer = [0u8; 16];
        for expected in [&b"one"[..], b"two", b"three"] {
            let (read, _) = receiving.recv_from(&mut buffer).await.unwrap();
            assert_eq!(&buffer[..read], expected);
        }
        // Two `sent` reports and then the retirement, and nothing after it.
        for _ in 0..3 {
            assert!(tokio::time::timeout(Duration::from_secs(5), queue.recv()).await.unwrap().is_some());
        }
        assert!(tokio::time::timeout(Duration::from_millis(50), queue.recv()).await.is_err());
    }

    #[tokio::test]
    async fn a_socket_never_bound_retires_when_it_closes() {
        let (jobs, mut queue) = JobSender::channel(crate::limits::CallbackLimits::default().backlog);
        let mut socket = socket(jobs);
        socket.close();
        assert!(queue.try_recv().is_ok());
        drop(socket);
        assert!(queue.try_recv().is_err(), "retired once");
    }

    #[test]
    fn scopes_name_an_interface_by_index_or_name() {
        assert_eq!(scope_index("::%7"), Some(7));
        assert_eq!(scope_index("ff02::1"), None);
        assert_eq!(scope_index("::%no-such-interface"), None);
        // Every Linux host has a loopback interface, whatever its index.
        assert!(scope_index("::%lo").is_some_and(|index| index > 0));
    }
}
