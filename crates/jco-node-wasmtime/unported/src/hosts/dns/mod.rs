//! `jco:node/dns`: name resolution.
//!
//! `lookup` and `lookup-service` go through the system resolver (`getaddrinfo`, `getnameinfo`,
//! in [`system`]), as Node's do. The `resolve*` family queries DNS servers directly, as Node
//! does through c-ares: the servers in `/etc/resolv.conf` unless a resolver names its own, over
//! UDP with a TCP retry for truncated answers ([`resolver`], speaking [`message`]). Errors carry
//! Node's shapes: `getaddrinfo ENOTFOUND host` with a numeric errno for the system resolver,
//! `queryA ENODATA host` without one for c-ares.
//!
//! Every name asked about, forwards or in reverse, is put to the network policy first, and so
//! are the servers and the local address a guest's own resolver names.

mod message;
mod resolver;
mod system;

use std::net::{IpAddr, SocketAddr};

use wash_runtime::wasmtime;

use self::{
    message::{A, AAAA, ANY, CAA, CNAME, Data, MX, NAPTR, NS, PTR, Question, Record, SOA, SRV, TLSA, TXT},
    resolver::Resolver,
};
use crate::{
    bindings::jco::node::dns::{
        AddressWithTtl, AnyRecord, CaaRecord, Errno, Error, Family, Host, LookupAddress, LookupOptions,
        LookupServiceResult, MxRecord, NaptrRecord, ResolverConfig, ResultOrder, SoaRecord, SrvRecord, TlsaRecord,
    },
    errno::NodeError,
    hosts::{
        net::{self, NetworkPolicy},
        require,
    },
    limits::DnsLimits,
    plugin::NodeView,
    state::Capability,
};

type DnsResult<T> = wasmtime::Result<Result<T, Error>>;

crate::node_error_from!(Error { errno: Errno, syscall, hostname });

/// A c-ares failure: `queryA ENODATA example.com`.
fn ares(code: &str, syscall: &str, hostname: &str) -> NodeError {
    NodeError {
        syscall: Some(syscall.into()),
        hostname: Some(hostname.into()),
        ..NodeError::coded("Error", code, format!("{syscall} {code} {hostname}"))
    }
}

fn syscall_for(kind: u16) -> &'static str {
    match kind {
        A => "queryA",
        AAAA => "queryAaaa",
        ANY => "queryAny",
        CAA => "queryCaa",
        CNAME => "queryCname",
        MX => "queryMx",
        NAPTR => "queryNaptr",
        NS => "queryNs",
        PTR => "queryPtr",
        SOA => "querySoa",
        SRV => "querySrv",
        TLSA => "queryTlsa",
        TXT => "queryTxt",
        _ => "query",
    }
}

/// Query `name` for `kind` and keep the answers of that kind, as c-ares's parsers do.
async fn resolve(
    policy: &NetworkPolicy,
    limits: &DnsLimits,
    config: Option<ResolverConfig>,
    name: &str,
    kind: u16,
    syscall: &str,
) -> Result<Vec<Record>, NodeError> {
    let resolver = Resolver::new(config, policy, limits).await?;
    let question = Question::new(name, kind).map_err(|_| ares("EBADNAME", syscall, name))?;
    // A name the workload may not look up is refused as a resolver refuses it.
    policy.check_lookup(name).map_err(|_| ares("EREFUSED", syscall, name))?;
    let message = resolver.query(&question).await.map_err(|code| ares(code, syscall, name))?;
    match message.rcode {
        0 => {}
        3 => return Err(ares("ENOTFOUND", syscall, name)),
        1 => return Err(ares("EFORMERR", syscall, name)),
        4 => return Err(ares("ENOTIMP", syscall, name)),
        _ => return Err(ares("EBADRESP", syscall, name)),
    }
    let records: Vec<_> = message.answers.into_iter().filter(|record| kind == ANY || record.kind == kind).collect();
    if records.is_empty() {
        return Err(ares("ENODATA", syscall, name));
    }
    // The addresses a name resolved to are what an allowed host name lets the workload reach.
    policy.record_lookup(
        name,
        records.iter().filter_map(|record| if let Data::Address(ip) = record.data { Some(ip) } else { None }),
    );
    Ok(records)
}

/// The name a PTR query asks about for `ip`.
fn reverse_name(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, d] = ip.octets();
            format!("{d}.{c}.{b}.{a}.in-addr.arpa")
        }
        IpAddr::V6(ip) => {
            let mut name = String::new();
            for byte in ip.octets().iter().rev() {
                name.push_str(&format!("{:x}.{:x}.", byte & 0xF, byte >> 4));
            }
            name.push_str("ip6.arpa");
            name
        }
    }
}

/// Whether the policy lets the name of `ip` be asked for. Naming an address is a lookup like
/// any other, of the address's reverse name: without the check, `lookup-service` would map out
/// a network the workload may not otherwise ask about.
fn check_reverse_lookup(policy: &NetworkPolicy, ip: IpAddr) -> Result<(), NodeError> {
    policy.check_lookup(&reverse_name(ip)).map_err(|_| NodeError {
        errno: Some(-i64::from(libc::EACCES)),
        syscall: Some("getnameinfo".into()),
        ..NodeError::coded("Error", "EACCES", format!("getnameinfo EACCES {ip}"))
    })
}

fn family_of(ip: IpAddr) -> Family {
    if ip.is_ipv4() { Family::Ipv4 } else { Family::Ipv6 }
}

// ---- Decoders: what each `resolve*` keeps of a record -------------------------------------------

/// A decoder keeping the records whose data is the named [`Data`] case.
macro_rules! only {
    ($case:ident) => {
        |record: Record| match record.data {
            Data::$case(value) => Some(value),
            _ => None,
        }
    };
}

fn address(record: Record) -> Option<AddressWithTtl> {
    match record.data {
        Data::Address(ip) => Some(AddressWithTtl { address: ip.to_string(), ttl: record.ttl }),
        _ => None,
    }
}

fn any(record: Record) -> Option<AnyRecord> {
    let kind = record.kind;
    Some(match record.data {
        Data::Address(_) if kind == A => AnyRecord::A(address(record)?),
        Data::Address(_) => AnyRecord::Aaaa(address(record)?),
        Data::Name(name) if kind == CNAME => AnyRecord::Cname(name),
        Data::Name(name) if kind == NS => AnyRecord::Ns(name),
        Data::Name(name) => AnyRecord::Ptr(name),
        Data::Mx(mx) => AnyRecord::Mx(mx),
        Data::Txt(entries) => AnyRecord::Txt(entries),
        Data::Soa(soa) => AnyRecord::Soa(soa),
        Data::Srv(srv) => AnyRecord::Srv(srv),
        Data::Naptr(naptr) => AnyRecord::Naptr(naptr),
        Data::Caa(caa) => AnyRecord::Caa(caa),
        Data::Tlsa(tlsa) => AnyRecord::Tlsa(tlsa),
        Data::Other => return None,
    })
}

// ---- Host -------------------------------------------------------------------------------------

impl NodeView<'_> {
    /// The one path every `resolve*` takes: the grant, the query for `kind`, and `decode` over
    /// the answers.
    async fn resolve_records<T>(
        &mut self,
        hostname: &str,
        config: Option<ResolverConfig>,
        kind: u16,
        decode: impl Fn(Record) -> Option<T>,
    ) -> DnsResult<Vec<T>> {
        require!(self, Capability::Dns);
        Ok(resolve(&self.node.network, &self.node.limits.dns, config, hostname, kind, syscall_for(kind))
            .await
            .map(|records| records.into_iter().filter_map(decode).collect())
            .map_err(Error::from))
    }
}

impl Host for NodeView<'_> {
    async fn get_servers(&mut self) -> DnsResult<Vec<String>> {
        require!(self, Capability::Dns);
        let servers = resolver::system_servers(self.node.limits.dns.max_servers).await;
        Ok(Ok(servers.into_iter().map(resolver::format_server).collect()))
    }

    async fn validate_servers(&mut self, servers: Vec<String>) -> DnsResult<Vec<String>> {
        require!(self, Capability::Dns);
        let valid = |server: &String| {
            resolver::parse_server(server).map(resolver::format_server).ok_or_else(|| resolver::invalid_ip(server))
        };
        Ok(servers.iter().map(valid).collect::<Result<_, _>>().map_err(Error::from))
    }

    async fn lookup(&mut self, hostname: String, options: LookupOptions) -> DnsResult<Vec<LookupAddress>> {
        require!(self, Capability::Dns);
        // Node answers an address literal without asking the resolver.
        if let Ok(ip) = hostname.parse::<IpAddr>() {
            return Ok(Ok(vec![LookupAddress { address: ip.to_string(), family: family_of(ip) }]));
        }
        if self.node.network.check_lookup(&hostname).is_err() {
            return Ok(Err(net::lookup_refused(&hostname).into()));
        }
        let name = hostname.clone();
        let found =
            tokio::task::spawn_blocking(move || system::getaddrinfo(&name, options.family, options.hints)).await?;
        let mut addresses = match found {
            Ok(addresses) if !addresses.is_empty() => addresses,
            Ok(_) => return Ok(Err(system::failure(libc::EAI_NONAME, "getaddrinfo", &hostname).into())),
            Err(status) => return Ok(Err(system::failure(status, "getaddrinfo", &hostname).into())),
        };
        self.node.network.record_lookup(&hostname, addresses.iter().copied());
        match options.order {
            ResultOrder::Ipv4First => addresses.sort_by_key(|ip| ip.is_ipv6()),
            ResultOrder::Ipv6First => addresses.sort_by_key(|ip| ip.is_ipv4()),
            ResultOrder::Verbatim => {}
        }
        if !options.all {
            addresses.truncate(1);
        }
        Ok(Ok(addresses
            .into_iter()
            .map(|ip| LookupAddress { address: ip.to_string(), family: family_of(ip) })
            .collect()))
    }

    async fn lookup_service(&mut self, address: String, port: u16) -> DnsResult<LookupServiceResult> {
        require!(self, Capability::Dns);
        let Ok(ip) = address.parse::<IpAddr>() else {
            let message = format!("The argument 'address' is invalid. Received '{address}'");
            return Ok(Err(NodeError::coded("TypeError", "ERR_INVALID_ARG_VALUE", message).into()));
        };
        if let Err(refused) = check_reverse_lookup(&self.node.network, ip) {
            return Ok(Err(refused.into()));
        }
        let found = tokio::task::spawn_blocking(move || system::getnameinfo(SocketAddr::new(ip, port))).await?;
        Ok(match found {
            Ok((hostname, service)) => Ok(LookupServiceResult { hostname, service }),
            Err(status) => Err(system::failure(status, "getnameinfo", &address).into()),
        })
    }

    async fn resolve4(
        &mut self,
        hostname: String,
        _ttl: bool,
        resolver: Option<ResolverConfig>,
    ) -> DnsResult<Vec<AddressWithTtl>> {
        self.resolve_records(&hostname, resolver, A, address).await
    }

    async fn resolve6(
        &mut self,
        hostname: String,
        _ttl: bool,
        resolver: Option<ResolverConfig>,
    ) -> DnsResult<Vec<AddressWithTtl>> {
        self.resolve_records(&hostname, resolver, AAAA, address).await
    }

    async fn resolve_any(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<AnyRecord>> {
        self.resolve_records(&hostname, resolver, ANY, any).await
    }

    async fn resolve_caa(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<CaaRecord>> {
        self.resolve_records(&hostname, resolver, CAA, only!(Caa)).await
    }

    async fn resolve_cname(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<String>> {
        self.resolve_records(&hostname, resolver, CNAME, only!(Name)).await
    }

    async fn resolve_mx(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<MxRecord>> {
        self.resolve_records(&hostname, resolver, MX, only!(Mx)).await
    }

    async fn resolve_naptr(
        &mut self,
        hostname: String,
        resolver: Option<ResolverConfig>,
    ) -> DnsResult<Vec<NaptrRecord>> {
        self.resolve_records(&hostname, resolver, NAPTR, only!(Naptr)).await
    }

    async fn resolve_ns(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<String>> {
        self.resolve_records(&hostname, resolver, NS, only!(Name)).await
    }

    async fn resolve_ptr(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<String>> {
        self.resolve_records(&hostname, resolver, PTR, only!(Name)).await
    }

    async fn resolve_soa(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<SoaRecord> {
        let found = self.resolve_records(&hostname, resolver, SOA, only!(Soa)).await?;
        Ok(found.and_then(|records| {
            records.into_iter().next().ok_or_else(|| ares("ENODATA", "querySoa", &hostname).into())
        }))
    }

    async fn resolve_srv(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<SrvRecord>> {
        self.resolve_records(&hostname, resolver, SRV, only!(Srv)).await
    }

    async fn resolve_tlsa(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<TlsaRecord>> {
        self.resolve_records(&hostname, resolver, TLSA, only!(Tlsa)).await
    }

    async fn resolve_txt(&mut self, hostname: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<Vec<String>>> {
        self.resolve_records(&hostname, resolver, TXT, only!(Txt)).await
    }

    async fn reverse(&mut self, ip: String, resolver: Option<ResolverConfig>) -> DnsResult<Vec<String>> {
        require!(self, Capability::Dns);
        let Ok(address) = ip.parse::<IpAddr>() else {
            return Ok(Err(ares("EINVAL", "getHostByAddr", &ip).into()));
        };
        // The failure is about the address asked for, not the reverse name queried on its behalf.
        let limits = &self.node.limits.dns;
        Ok(resolve(&self.node.network, limits, resolver, &reverse_name(address), PTR, "getHostByAddr")
            .await
            .map(|records| records.into_iter().filter_map(only!(Name)).collect())
            .map_err(|error| ares(error.code.as_deref().unwrap_or("ENOTFOUND"), "getHostByAddr", &ip).into()))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use wash_runtime::{host::allowed_ip_name::AllowedIpName, sockets::policy::SocketPolicy};

    use super::*;

    /// A workload's policy that lets `lookups` be asked about and nothing be reached.
    fn workload(lookups: &[&str]) -> NetworkPolicy {
        let lookups: Arc<[AllowedIpName]> = lookups.iter().map(|name| name.parse().unwrap()).collect();
        NetworkPolicy::workload(&SocketPolicy::default(), "test", [].into(), lookups, [].into())
    }

    #[test]
    fn reverse_names() {
        assert_eq!(reverse_name("1.2.3.4".parse().unwrap()), "4.3.2.1.in-addr.arpa");
        assert!(reverse_name("::1".parse().unwrap()).starts_with("1.0.0.0."));
    }

    #[test]
    fn naming_an_address_is_a_lookup_the_policy_decides() {
        let ip: IpAddr = "10.1.2.3".parse().unwrap();
        assert!(check_reverse_lookup(&NetworkPolicy::Unrestricted, ip).is_ok());
        assert!(check_reverse_lookup(&workload(&["*"]), ip).is_ok());
        assert!(check_reverse_lookup(&workload(&["3.2.1.10.in-addr.arpa"]), ip).is_ok());

        // A workload that declared no lookups, or only others, learns no names.
        for policy in [NetworkPolicy::default(), workload(&["example.com"])] {
            let refused = check_reverse_lookup(&policy, ip).unwrap_err();
            assert_eq!(refused.message, "getnameinfo EACCES 10.1.2.3");
            assert_eq!((refused.code.as_deref(), refused.errno), (Some("EACCES"), Some(-13)));
            assert_eq!(refused.syscall.as_deref(), Some("getnameinfo"));
        }
    }

    #[tokio::test]
    async fn a_name_that_cannot_be_asked_is_ebadname_not_a_different_question() {
        let policy = NetworkPolicy::Unrestricted;
        for name in [format!("{}.example.com", "a".repeat(64)), "a..b".to_owned(), "a.".repeat(128)] {
            let error = resolve(&policy, &DnsLimits::default(), None, &name, A, "queryA").await.err().unwrap();
            assert_eq!(error.code.as_deref(), Some("EBADNAME"), "{name}");
            assert_eq!(error.message, format!("queryA EBADNAME {name}"));
        }
    }

    #[tokio::test]
    async fn a_refused_lookup_never_reaches_a_server() {
        let (policy, limits) = (NetworkPolicy::default(), DnsLimits::default());
        let error = resolve(&policy, &limits, None, "example.com", A, "queryA").await.err().unwrap();
        assert_eq!(error.code.as_deref(), Some("EREFUSED"));
        assert_eq!((error.syscall.as_deref(), error.hostname.as_deref()), (Some("queryA"), Some("example.com")));
        assert_eq!(error.errno, None);
    }

    #[test]
    fn any_keeps_each_record_under_its_own_type() {
        let record = |kind, data| Record { kind, ttl: 60, data };
        let ip: IpAddr = "192.0.2.1".parse().unwrap();
        assert!(matches!(any(record(A, Data::Address(ip))), Some(AnyRecord::A(a)) if a.ttl == 60));
        assert!(matches!(any(record(AAAA, Data::Address(ip))), Some(AnyRecord::Aaaa(_))));
        assert!(matches!(any(record(NS, Data::Name("ns".into()))), Some(AnyRecord::Ns(_))));
        assert!(matches!(any(record(CNAME, Data::Name("c".into()))), Some(AnyRecord::Cname(_))));
        assert!(matches!(any(record(PTR, Data::Name("p".into()))), Some(AnyRecord::Ptr(_))));
        assert!(any(record(99, Data::Other)).is_none());
    }
}
