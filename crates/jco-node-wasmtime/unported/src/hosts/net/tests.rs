//! Tests of the network policy and the helpers every socket goes through.

use wash_runtime::{
    host::quota::{GuestConnectionQuota, QuotaLimits, QuotaRegistry},
    sockets::internal_names::HOST_SENTINEL,
};

use super::*;

fn policy(hosts: &[&str], lookups: &[&str]) -> NetworkPolicy {
    NetworkPolicy::workload(
        &SocketPolicy::default(),
        "test",
        hosts.iter().map(|host| host.parse::<AllowedHost>().unwrap()).collect(),
        lookups.iter().map(|name| name.parse::<AllowedIpName>().unwrap()).collect(),
        [].into(),
    )
}

fn errno_of<T>(result: io::Result<T>) -> Option<i32> {
    result.err().and_then(|error| error.raw_os_error())
}

fn address(text: &str) -> SocketAddr {
    text.parse().unwrap()
}

#[test]
fn unrestricted_allows_everything_as_written() {
    let policy = NetworkPolicy::Unrestricted;
    let loopback = address("127.0.0.1:8080");
    assert_eq!(policy.check(loopback, SocketAddrUse::TcpListen).unwrap(), loopback);
    assert_eq!(policy.check(loopback, SocketAddrUse::TcpConnect).unwrap(), loopback);
    assert!(policy.check_lookup("example.com").is_ok());
}

#[test]
fn a_workload_that_declared_nothing_reaches_nothing() {
    let policy = NetworkPolicy::default();
    assert_eq!(errno_of(policy.check(address("93.184.216.34:443"), SocketAddrUse::TcpConnect)), Some(libc::EACCES));
    assert_eq!(
        errno_of(policy.check(address("93.184.216.34:53"), SocketAddrUse::UdpOutgoingDatagram)),
        Some(libc::EACCES)
    );
    assert_eq!(errno_of(policy.check_lookup("example.com")), Some(libc::EACCES));
}

#[test]
fn a_workload_never_listens() {
    let policy = policy(&["*"], &["*"]);
    for bind in ["0.0.0.0:8080", "[::]:0", "127.0.0.1:8080", "10.0.0.5:80"] {
        assert_eq!(errno_of(policy.check(address(bind), SocketAddrUse::TcpListen)), Some(libc::EACCES), "{bind}");
    }
    // A named UDP port on every interface is a listener too.
    assert_eq!(errno_of(policy.check(address("0.0.0.0:5353"), SocketAddrUse::UdpBind)), Some(libc::EACCES));
    // An ephemeral UDP endpoint is only the first step of sending.
    assert!(policy.check(address("0.0.0.0:0"), SocketAddrUse::UdpBind).is_ok());
}

#[test]
fn allowed_hosts_gate_connects_by_address() {
    let policy = policy(&["93.184.216.34:443"], &[]);
    let allowed = address("93.184.216.34:443");
    assert_eq!(policy.check(allowed, SocketAddrUse::TcpConnect).unwrap(), allowed);
    assert_eq!(errno_of(policy.check(address("93.184.216.34:80"), SocketAddrUse::TcpConnect)), Some(libc::EACCES));
    assert_eq!(errno_of(policy.check(address("1.1.1.1:443"), SocketAddrUse::TcpConnect)), Some(libc::EACCES));
}

#[test]
fn the_machines_loopback_and_metadata_service_stay_out_of_reach() {
    let policy = policy(&["*"], &["*"]);
    // The workload's loopback is virtual: nothing a host socket could reach listens there.
    assert_eq!(errno_of(policy.check(address("127.0.0.1:6379"), SocketAddrUse::TcpConnect)), Some(libc::ECONNREFUSED));
    assert_eq!(errno_of(policy.check(address("[::1]:6379"), SocketAddrUse::TcpConnect)), Some(libc::ECONNREFUSED));
    // `*` does not open the link-local metadata endpoint.
    assert_eq!(errno_of(policy.check(address("169.254.169.254:80"), SocketAddrUse::TcpConnect)), Some(libc::EACCES));
}

#[test]
fn a_named_host_permits_only_what_it_resolved_to() {
    let shared = policy(&["api.example.com:443"], &[]);
    let policy = shared.for_instance();
    let resolved = address("93.184.216.34:443");
    assert!(policy.check_lookup("api.example.com").is_ok());
    assert_eq!(errno_of(policy.check_lookup("other.example.com")), Some(libc::EACCES));
    // Before the lookup the address means nothing; after it, the name grants it.
    assert_eq!(errno_of(policy.check(resolved, SocketAddrUse::TcpConnect)), Some(libc::EACCES));
    policy.record_lookup("api.example.com", [resolved.ip()]);
    assert_eq!(policy.check(resolved, SocketAddrUse::TcpConnect).unwrap(), resolved);
    // Another instance of the same workload has its own history.
    assert_eq!(errno_of(shared.for_instance().check(resolved, SocketAddrUse::TcpConnect)), Some(libc::EACCES));
}

#[test]
fn literal_addresses_are_not_lookups() {
    let policy = NetworkPolicy::default();
    assert!(policy.check_lookup("10.1.2.3").is_ok());
    assert!(policy.check_lookup("::1").is_ok());
}

#[test]
fn socket_errors_read_as_node_words_them() {
    let refused = io::Error::from_raw_os_error(libc::ECONNREFUSED);
    let error = socket_error(&refused, "connect", Some(address("127.0.0.1:1")));
    assert_eq!(error.message, "connect ECONNREFUSED 127.0.0.1:1");
    assert_eq!(error.code.as_deref(), Some("ECONNREFUSED"));
    assert_eq!(error.address.as_deref(), Some("127.0.0.1"));

    let timeout = io::Error::new(io::ErrorKind::TimedOut, "HTTP connect timed out");
    assert_eq!(socket_error(&timeout, "connect", None).code.as_deref(), Some("ETIMEDOUT"));
}

#[test]
fn splits_authorities() {
    assert_eq!(split_authority("example.com", 80), ("example.com".into(), 80));
    assert_eq!(split_authority("127.0.0.1:8080", 80), ("127.0.0.1".into(), 8080));
    assert_eq!(split_authority("[::1]:3000", 80), ("::1".into(), 3000));
    assert_eq!(split_authority("[::1]", 443), ("::1".into(), 443));
}

#[tokio::test]
async fn a_listener_takes_the_guests_backlog_and_ipv6_only() {
    let only = Listen { backlog: Some(1), ipv6_only: true, ..Listen::default() };
    let Ok(listener) = bind_tcp(&NetworkPolicy::Unrestricted, Some("::"), 0, &only).await else {
        return; // A machine without IPv6 has nothing to tell apart.
    };
    let port = listener.local_addr().unwrap().port();
    assert!(SockRef::from(&listener.listener).only_v6().unwrap());
    assert!(TcpStream::connect(("::1", port)).await.is_ok());
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());

    // A second listener on the port fails as Node words it.
    let taken = bind_tcp(&NetworkPolicy::Unrestricted, Some("::1"), port, &Listen::default()).await.err().unwrap();
    assert_eq!(taken.code.as_deref(), Some("EADDRINUSE"));
    assert_eq!(taken.message, format!("listen EADDRINUSE: address already in use ::1:{port}"));
}

#[tokio::test]
async fn only_process_wide_accept_failures_pause_the_loop() {
    assert!(is_connection_error(&io::Error::from_raw_os_error(libc::ECONNABORTED)));
    assert!(!is_connection_error(&io::Error::from_raw_os_error(libc::EMFILE)));
    assert!(!is_connection_error(&io::Error::from_raw_os_error(libc::ENFILE)));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut acceptor = Acceptor::uncounted(listener);
    let local = acceptor.local_addr().unwrap();
    let client = tokio::spawn(TcpStream::connect(local));
    let (_stream, remote) = acceptor.accept(|_| panic!("no failure expected")).await;
    assert_eq!(remote.ip(), local.ip());
    client.await.unwrap().unwrap();
}

#[tokio::test]
async fn listeners_share_a_port_only_when_both_ask_to() {
    let unrestricted = NetworkPolicy::Unrestricted;
    let shared = Listen { reuse_port: true, ..Listen::default() };
    let first = bind_tcp(&unrestricted, Some("127.0.0.1"), 0, &shared).await.unwrap();
    let port = first.local_addr().unwrap().port();
    assert!(SockRef::from(&first.listener).reuse_port().unwrap());

    let second = bind_tcp(&unrestricted, Some("127.0.0.1"), port, &shared).await;
    assert!(second.is_ok(), "two `reusePort` listeners share the port");
    let alone = bind_tcp(&unrestricted, Some("127.0.0.1"), port, &Listen::default()).await.err().unwrap();
    assert_eq!(alone.code.as_deref(), Some("EADDRINUSE"));
}

/// A workload allowed `sockets` sockets at a time, which may reach the machine's loopback
/// on `port` (through the host-loopback name's address), and its quota.
fn limited(sockets: usize, port: u16) -> (NetworkPolicy, GuestConnectionQuota) {
    let limits = QuotaLimits { outbound_sockets: sockets, ..QuotaLimits::default() };
    let base = SocketPolicy {
        quotas: Some(QuotaRegistry::new(limits, None)),
        host_loopback_enabled: true,
        ..SocketPolicy::default()
    };
    let policy =
        NetworkPolicy::workload(&base, "limited", [].into(), [].into(), [AllowedLoopbackPort::tcp(port)].into());
    let NetworkPolicy::Workload(workload) = &policy else { unreachable!() };
    let quota = workload.policy.quota.clone().expect("the registry gives every guest a quota");
    (policy, quota)
}

#[tokio::test]
async fn a_connection_holds_its_place_in_the_quota_until_it_closes() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = server.local_addr().unwrap().port();
    let (policy, quota) = limited(2, port);
    let target = [SocketAddr::new(HOST_SENTINEL.into(), port)];

    // Two connections are all the workload may hold.
    let first = connect(&policy, &target, None).await.unwrap();
    let second = connect(&policy, &target, None).await.unwrap();
    assert_eq!(first.peer_addr().unwrap(), server.local_addr().unwrap());
    assert_eq!(quota.outbound_sockets_available(), 0);

    // A third is refused for want of room, not of permission, before anything is dialed.
    let Err(refused) = connect(&policy, &target, None).await else { panic!("a third connection was let through") };
    assert_eq!(refused.code.as_deref(), Some("ENOBUFS"));
    assert_eq!(refused.syscall.as_deref(), Some("connect"));

    // Closing one makes room for another.
    drop(first);
    assert_eq!(quota.outbound_sockets_available(), 1);
    let third = connect(&policy, &target, None).await.unwrap();
    drop((second, third));
    assert_eq!(quota.outbound_sockets_available(), 2);
}

#[tokio::test]
async fn a_failed_or_refused_connect_gives_its_place_back() {
    let (policy, quota) = limited(1, 9);
    // Refused by the policy: not a port the workload may reach.
    let denied = [SocketAddr::new(HOST_SENTINEL.into(), 10)];
    assert_eq!(connect(&policy, &denied, None).await.err().unwrap().code.as_deref(), Some("EACCES"));
    assert_eq!(quota.outbound_sockets_available(), 1);
}

#[tokio::test]
async fn udp_sockets_and_handmade_connections_count_too() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (policy, quota) = limited(2, 0);
    let bind = || {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0")?;
        socket.set_nonblocking(true)?;
        UdpSocket::from_std(socket)
    };

    let datagrams = policy.udp(bind).unwrap();
    let stream = policy.tcp(TcpStream::connect(server.local_addr().unwrap())).await.unwrap();
    assert_eq!(quota.outbound_sockets_available(), 0);

    // With no place left the socket is never made.
    let refused = policy.udp(|| panic!("opened a socket the quota has no place for")).err().unwrap();
    assert_eq!(refused.raw_os_error(), Some(libc::ENOBUFS));
    assert_eq!(errno_of(policy.tcp(async { panic!("dialed") }).await), Some(libc::ENOBUFS));

    // A socket that fails to open holds nothing.
    drop(datagrams);
    assert!(policy.udp(|| Err(io::Error::from_raw_os_error(libc::EADDRINUSE))).is_err());
    assert_eq!(quota.outbound_sockets_available(), 1);
    drop(stream);
    assert_eq!(quota.outbound_sockets_available(), 2);
}

#[tokio::test]
async fn an_unrestricted_instance_counts_nothing() {
    let listener = bind_tcp(&NetworkPolicy::Unrestricted, Some("127.0.0.1"), 0, &Listen::default()).await.unwrap();
    assert!(listener.listener._slot.is_none());
    let stream = connect(&NetworkPolicy::Unrestricted, &[listener.local_addr().unwrap()], None).await.unwrap();
    assert!(stream._slot.is_none());
}
