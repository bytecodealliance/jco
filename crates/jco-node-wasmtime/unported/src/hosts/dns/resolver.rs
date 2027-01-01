//! The resolver behind the `resolve*` family: which servers to ask, and the asking.
//!
//! One question goes to each server in turn, over UDP with a TCP retry for a truncated answer,
//! for as many rounds as the resolver has tries. Each attempt uses a socket of its own, connected
//! to the server, and an identifier of its own: the kernel then picks a fresh source port and
//! discards datagrams from any other address, and what does arrive must still echo the
//! identifier and the question ([`Question::answered_by`]) before it is believed.

use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    time::Duration,
};

use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::{TcpSocket, UdpSocket},
};

use super::message::{Message, Question, UDP_PAYLOAD};
use crate::{
    bindings::jco::node::dns::{ResolverConfig, ResolverOptions},
    errno::NodeError,
    hosts::net::{NetworkPolicy, SocketAddrUse},
    limits::DnsLimits,
};

/// c-ares's defaults, which are Node's: two seconds an attempt, four rounds.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(2);
const DEFAULT_TRIES: u32 = 4;

/// Parse a server the way `Resolver.setServers` does: `ip`, `ip:port`, `[ipv6]` or `[ipv6]:port`.
pub(super) fn parse_server(value: &str) -> Option<SocketAddr> {
    if let Ok(ip) = value.parse::<IpAddr>() {
        return Some(SocketAddr::new(ip, 53));
    }
    if let Some(rest) = value.strip_prefix('[') {
        let (ip, rest) = rest.split_once(']')?;
        let ip: Ipv6Addr = ip.parse().ok()?;
        let port = match rest {
            "" => 53,
            rest => rest.strip_prefix(':')?.parse().ok()?,
        };
        return Some(SocketAddr::new(IpAddr::V6(ip), port));
    }
    let (ip, port) = value.rsplit_once(':')?;
    Some(SocketAddr::new(IpAddr::V4(ip.parse().ok()?), port.parse().ok()?))
}

/// A server as `getServers` prints it: the port only when it is not 53.
pub(super) fn format_server(server: SocketAddr) -> String {
    match (server.ip(), server.port()) {
        (ip, 53) => ip.to_string(),
        (IpAddr::V4(ip), port) => format!("{ip}:{port}"),
        (IpAddr::V6(ip), port) => format!("[{ip}]:{port}"),
    }
}

pub(super) fn invalid_ip(value: &str) -> NodeError {
    NodeError::coded("TypeError", "ERR_INVALID_IP_ADDRESS", format!("Invalid IP address: {value}"))
}

/// The servers `resolv.conf` names, at most `max` of them, or c-ares's fallback of the local
/// machine.
fn servers_in(conf: &str, max: usize) -> Vec<SocketAddr> {
    let servers: Vec<_> = conf
        .lines()
        .filter_map(|line| line.trim().strip_prefix("nameserver"))
        .filter_map(|rest| {
            // Drop an IPv6 zone, which c-ares keeps out of `getServers`.
            let ip = rest.trim().split('%').next()?;
            ip.parse::<IpAddr>().ok().map(|ip| SocketAddr::new(ip, 53))
        })
        .take(max)
        .collect();
    if servers.is_empty() { vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 53)] } else { servers }
}

/// The system's servers, at most `max` of them. Read off the async workers: the file may sit on
/// a slow mount.
pub(super) async fn system_servers(max: usize) -> Vec<SocketAddr> {
    servers_in(&tokio::fs::read_to_string("/etc/resolv.conf").await.unwrap_or_default(), max)
}

pub(super) struct Resolver {
    servers: Vec<SocketAddr>,
    timeout: Duration,
    tries: u32,
    /// The longest one query may take, all rounds together, whatever the guest's options say.
    deadline: Duration,
    /// The IPv4 and IPv6 addresses the guest asked queries to be sent from.
    local: Option<(String, String)>,
    policy: NetworkPolicy,
    /// Set when the guest chose the servers, which makes them destinations it must be allowed
    /// to reach; the system's resolver is asked on the guest's behalf, as `wasi:sockets` does.
    guest_servers: bool,
}

impl Resolver {
    /// A resolver for the guest's `config`, within the host's `limits` on what it may ask for.
    pub(super) async fn new(
        config: Option<ResolverConfig>,
        policy: &NetworkPolicy,
        limits: &DnsLimits,
    ) -> Result<Self, NodeError> {
        let mut resolver = Self {
            servers: Vec::new(),
            timeout: DEFAULT_TIMEOUT,
            tries: DEFAULT_TRIES,
            deadline: limits.query_deadline(),
            local: None,
            policy: policy.clone(),
            guest_servers: false,
        };
        let unset = ResolverOptions { timeout: None, tries: None, max_timeout: None };
        let (options, servers, local) = match config {
            Some(config) => (config.options, config.servers, config.local_address),
            None => (unset, None, None),
        };

        // The options: c-ares keeps its default for a timeout that is not positive (Node's own
        // "unset" is -1), and makes at least one try.
        if let Some(timeout) = options.timeout.filter(|timeout| *timeout > 0) {
            resolver.timeout = Duration::from_millis(timeout as u64);
        }
        if let Some(max) = options.max_timeout.filter(|max| *max > 0) {
            resolver.timeout = resolver.timeout.min(Duration::from_millis(u64::from(max)));
        }
        resolver.timeout = resolver.timeout.min(limits.max_timeout());
        if let Some(tries) = options.tries {
            resolver.tries = tries.clamp(1, limits.max_tries.max(1));
        }
        resolver.local = local;

        // The servers: the guest's, or else the system's, which only then need reading.
        match servers {
            Some(servers) if servers.len() > limits.max_servers => {
                return Err(NodeError::coded(
                    "RangeError",
                    "ERR_OUT_OF_RANGE",
                    format!(
                        "The value of \"servers\" is out of range. It must have at most {} entries. Received {} \
                         entries",
                        limits.max_servers,
                        servers.len()
                    ),
                ));
            }
            Some(servers) => {
                resolver.servers = servers
                    .iter()
                    .map(|server| parse_server(server).ok_or_else(|| invalid_ip(server)))
                    .collect::<Result<_, _>>()?;
                resolver.guest_servers = true;
            }
            None => resolver.servers = system_servers(limits.max_servers).await,
        }
        Ok(resolver)
    }

    /// The local address a query to `server` leaves from: the guest's choice for that family,
    /// if it made one and may bind it, on a port the kernel picks.
    fn local_for(&self, server: SocketAddr) -> io::Result<SocketAddr> {
        let unspecified = match server {
            SocketAddr::V4(_) => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            SocketAddr::V6(_) => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        };
        let chosen = self.local.as_ref().and_then(|(v4, v6)| if server.is_ipv4() { v4 } else { v6 }.parse().ok());
        match chosen {
            Some(ip) => self.policy.check(SocketAddr::new(ip, 0), SocketAddrUse::UdpBind),
            None => Ok(SocketAddr::new(unspecified, 0)),
        }
    }

    /// Ask the servers in turn until one answers; the answer's code decides the error.
    pub(super) async fn query(&self, question: &Question) -> Result<Message, &'static str> {
        tokio::time::timeout(self.deadline, self.rounds(question)).await.unwrap_or(Err("ETIMEOUT"))
    }

    async fn rounds(&self, question: &Question) -> Result<Message, &'static str> {
        let mut last = if self.servers.is_empty() { "ECONNREFUSED" } else { "ETIMEOUT" };
        for _ in 0..self.tries {
            for server in &self.servers {
                match self.ask(*server, question).await {
                    Ok(message) => match message.rcode {
                        // A server that fails or refuses gets no say over the others.
                        2 => last = "ESERVFAIL",
                        5 => last = "EREFUSED",
                        _ => return Ok(message),
                    },
                    Err(error) => {
                        last = match error.kind() {
                            io::ErrorKind::TimedOut => "ETIMEOUT",
                            io::ErrorKind::PermissionDenied => "EREFUSED",
                            io::ErrorKind::InvalidData => "EBADRESP",
                            _ => "ECONNREFUSED",
                        }
                    }
                }
            }
        }
        Err(last)
    }

    /// One attempt at one server.
    async fn ask(&self, server: SocketAddr, question: &Question) -> io::Result<Message> {
        // Where to: a server the guest named must be one it may send to.
        let (datagram_to, stream_to) = if self.guest_servers {
            (
                self.policy.check(server, SocketAddrUse::UdpOutgoingDatagram)?,
                self.policy.check(server, SocketAddrUse::TcpConnect),
            )
        } else {
            (server, Ok(server))
        };
        let local = self.local_for(datagram_to)?;
        let mut id = [0u8; 2];
        getrandom::fill(&mut id).map_err(io::Error::other)?;
        let id = u16::from_be_bytes(id);
        let packet = question.packet(id);

        // Over UDP first. Whatever arrives that is not the answer (a stray, a forgery that
        // guessed wrong) is passed over, and the wait for the real one goes on.
        let udp = async {
            let socket = self.policy.udp(|| {
                let socket = std::net::UdpSocket::bind(local)?;
                socket.set_nonblocking(true)?;
                UdpSocket::from_std(socket)
            })?;
            socket.connect(datagram_to).await?;
            socket.send(&packet).await?;
            let mut buffer = vec![0u8; usize::from(UDP_PAYLOAD)];
            loop {
                let read = socket.recv(&mut buffer).await?;
                if question.answered_by(id, &buffer[..read]) {
                    return Message::parse(&buffer[..read]);
                }
            }
        };
        let message = within(self.timeout, udp).await?;
        if !message.truncated {
            return Ok(message);
        }

        // A truncated answer is asked for again over TCP, where a message is at most 64 KiB.
        let tcp = async {
            let stream_to = stream_to?;
            let connect = async {
                let socket = if stream_to.is_ipv4() { TcpSocket::new_v4()? } else { TcpSocket::new_v6()? };
                socket.bind(local)?;
                socket.connect(stream_to).await
            };
            let mut stream = self.policy.tcp(connect).await?;
            let length = u16::try_from(packet.len()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
            let mut framed = length.to_be_bytes().to_vec();
            framed.extend_from_slice(&packet);
            stream.write_all(&framed).await?;
            let length = stream.read_u16().await?;
            let mut buffer = vec![0u8; usize::from(length)];
            stream.read_exact(&mut buffer).await?;
            if !question.answered_by(id, &buffer) {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "a DNS response to another question"));
            }
            Message::parse(&buffer)
        };
        within(self.timeout, tcp).await
    }
}

/// Run one exchange with a server, failing it as timed out after `limit`.
async fn within<T>(limit: Duration, exchange: impl Future<Output = io::Result<T>>) -> io::Result<T> {
    tokio::time::timeout(limit, exchange).await.unwrap_or_else(|_| Err(io::ErrorKind::TimedOut.into()))
}

#[cfg(test)]
mod tests {
    use tokio::net::TcpListener;

    use super::{
        super::message::{A, tests::A_RECORD, tests::response},
        *,
    };

    fn resolver(server: SocketAddr, policy: NetworkPolicy, guest_servers: bool) -> Resolver {
        Resolver {
            servers: vec![server],
            timeout: Duration::from_secs(5),
            tries: 1,
            deadline: DnsLimits::default().query_deadline(),
            local: None,
            policy,
            guest_servers,
        }
    }

    fn config(timeout: Option<i32>, tries: Option<u32>, servers: Option<Vec<String>>) -> Option<ResolverConfig> {
        Some(ResolverConfig {
            options: ResolverOptions { timeout, tries, max_timeout: None },
            servers,
            local_address: None,
        })
    }

    #[test]
    fn servers_parse_and_print_like_node() {
        for (input, output) in [
            ("8.8.8.8", "8.8.8.8"),
            ("8.8.8.8:53", "8.8.8.8"),
            ("8.8.8.8:5353", "8.8.8.8:5353"),
            ("2001:4860:4860::8888", "2001:4860:4860::8888"),
            ("[2001:4860:4860::8888]:1053", "[2001:4860:4860::8888]:1053"),
        ] {
            assert_eq!(parse_server(input).map(format_server).as_deref(), Some(output), "{input}");
        }
        assert!(parse_server("not an address").is_none());
    }

    #[test]
    fn resolv_conf_names_the_system_servers() {
        let conf = "# comment\nsearch example.com\nnameserver 10.0.0.2\n nameserver fe80::1%eth0\nnameserver bogus\n";
        assert_eq!(servers_in(conf, 32), ["10.0.0.2:53".parse().unwrap(), "[fe80::1]:53".parse().unwrap()]);
        assert_eq!(servers_in(conf, 1), ["10.0.0.2:53".parse().unwrap()]);
        assert_eq!(servers_in("", 32), ["127.0.0.1:53".parse().unwrap()]);
    }

    #[tokio::test]
    async fn guest_options_are_bounded() {
        let policy = NetworkPolicy::Unrestricted;
        let limits = DnsLimits { max_timeout_ms: 5_000, max_tries: 8, max_servers: 2, ..DnsLimits::default() };
        let server = || Some(vec!["192.0.2.1".to_owned()]);

        // No timeout, Node's "unset" and zero all leave c-ares's default in place.
        for timeout in [None, Some(-1), Some(0)] {
            let resolver = Resolver::new(config(timeout, None, server()), &policy, &limits).await.unwrap();
            assert_eq!((resolver.timeout, resolver.tries), (DEFAULT_TIMEOUT, DEFAULT_TRIES));
        }
        let resolver = Resolver::new(config(Some(i32::MAX), Some(u32::MAX), server()), &policy, &limits).await.unwrap();
        assert_eq!((resolver.timeout, resolver.tries), (Duration::from_secs(5), 8));
        let resolver = Resolver::new(config(Some(250), Some(0), server()), &policy, &limits).await.unwrap();
        assert_eq!((resolver.timeout, resolver.tries), (Duration::from_millis(250), 1));

        let many = vec!["192.0.2.1".to_owned(); 3];
        let error = Resolver::new(config(None, None, Some(many)), &policy, &limits).await.err().unwrap();
        assert_eq!(error.code.as_deref(), Some("ERR_OUT_OF_RANGE"));
        let error = Resolver::new(config(None, None, Some(vec!["nope".into()])), &policy, &limits).await.err().unwrap();
        assert_eq!(error.code.as_deref(), Some("ERR_INVALID_IP_ADDRESS"));
    }

    /// The identifier of the query a test server received.
    fn id_of(query: &[u8]) -> u16 {
        u16::from_be_bytes([query[0], query[1]])
    }

    #[tokio::test]
    async fn only_the_answer_to_the_question_asked_is_believed() {
        let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let address = server.local_addr().unwrap();
        let question = Question::new("example.com", A).unwrap();
        let other = Question::new("example.org", A).unwrap();
        let forged: &[u8] = &[0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 6, 6, 6, 6];

        let answering = tokio::spawn(async move {
            let mut buffer = [0u8; 512];
            let (read, from) = server.recv_from(&mut buffer).await.unwrap();
            let id = id_of(&buffer[..read]);
            let question = Question::new("example.com", A).unwrap();
            // Garbage, the wrong identifier, the right identifier on another question, and the
            // query itself reflected: all before the real answer.
            server.send_to(&[1, 2, 3], from).await.unwrap();
            server.send_to(&response(&question, id.wrapping_add(1), &[forged]), from).await.unwrap();
            server.send_to(&response(&other, id, &[forged]), from).await.unwrap();
            server.send_to(&buffer[..read], from).await.unwrap();
            server.send_to(&response(&question, id, &[A_RECORD]), from).await.unwrap();
        });

        let message = resolver(address, NetworkPolicy::Unrestricted, false).query(&question).await.unwrap();
        answering.await.unwrap();
        assert_eq!(message.answers.len(), 1);
        assert!(matches!(
            message.answers[0].data,
            super::super::message::Data::Address(ip) if ip.to_string() == "93.184.215.14"
        ));
    }

    #[tokio::test]
    async fn a_truncated_answer_is_fetched_over_tcp() {
        // One port for both transports, as a real server has.
        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = tcp.local_addr().unwrap();
        let udp = UdpSocket::bind(address).await.unwrap();
        let question = Question::new("example.com", A).unwrap();

        let answering = tokio::spawn(async move {
            let question = Question::new("example.com", A).unwrap();
            let mut buffer = [0u8; 512];
            let (read, from) = udp.recv_from(&mut buffer).await.unwrap();
            let mut truncated = response(&question, id_of(&buffer[..read]), &[]);
            truncated[2] |= 0x02;
            udp.send_to(&truncated, from).await.unwrap();

            let (mut stream, _) = tcp.accept().await.unwrap();
            let length = usize::from(stream.read_u16().await.unwrap());
            stream.read_exact(&mut buffer[..length]).await.unwrap();
            let answer = response(&question, id_of(&buffer[..length]), &[A_RECORD]);
            stream.write_all(&(answer.len() as u16).to_be_bytes()).await.unwrap();
            stream.write_all(&answer).await.unwrap();
        });

        let message = resolver(address, NetworkPolicy::Unrestricted, false).query(&question).await.unwrap();
        answering.await.unwrap();
        assert!(!message.truncated);
        assert_eq!(message.answers.len(), 1);
    }

    #[tokio::test]
    async fn a_guests_servers_and_local_address_are_put_to_the_policy() {
        let question = Question::new("example.com", A).unwrap();
        // A workload that declared nothing may not send to a server of its choosing.
        let refused = resolver("192.0.2.1:53".parse().unwrap(), NetworkPolicy::default(), true);
        assert_eq!(refused.query(&question).await.err(), Some("EREFUSED"));

        // Nor may it pick a real interface's address to send from.
        let mut bound = resolver("192.0.2.1:53".parse().unwrap(), NetworkPolicy::default(), false);
        bound.local = Some(("192.0.2.7".into(), "::".into()));
        assert_eq!(
            bound.local_for(bound.servers[0]).unwrap_err().raw_os_error(),
            Some(libc::EACCES),
            "a workload binds only the unspecified address"
        );
        bound.policy = NetworkPolicy::Unrestricted;
        assert_eq!(bound.local_for(bound.servers[0]).unwrap(), "192.0.2.7:0".parse().unwrap());
        bound.local = None;
        assert_eq!(bound.local_for("[2001:db8::1]:53".parse().unwrap()).unwrap(), "[::]:0".parse().unwrap());
    }
}
