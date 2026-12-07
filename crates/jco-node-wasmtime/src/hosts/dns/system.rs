//! The system resolver under `lookup` and `lookup-service`: `getaddrinfo` and `getnameinfo`.
//!
//! Both block for as long as the C library's resolver takes, so callers run them with
//! `spawn_blocking`.

use std::{
    ffi::{CStr, CString},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
};

use crate::{bindings::jco::node::dns::Family, errno::NodeError};

/// The `getaddrinfo` flags a guest may pass: `AI_V4MAPPED`, `AI_ALL` and `AI_ADDRCONFIG`.
const HINTS: u32 = 0x38;

/// A `getaddrinfo`/`getnameinfo` failure, with the libuv errno Node reports for it.
pub(super) fn failure(eai: i32, syscall: &str, subject: &str) -> NodeError {
    let (code, errno) = match eai {
        libc::EAI_NONAME | libc::EAI_NODATA => ("ENOTFOUND", -3008),
        libc::EAI_AGAIN => ("EAI_AGAIN", -3001),
        libc::EAI_FAIL => ("EAI_FAIL", -3007),
        libc::EAI_FAMILY => ("EAI_FAMILY", -3006),
        libc::EAI_MEMORY => ("EAI_MEMORY", -3005),
        libc::EAI_SERVICE => ("EAI_SERVICE", -3010),
        libc::EAI_SOCKTYPE => ("EAI_SOCKTYPE", -3011),
        libc::EAI_BADFLAGS => ("EAI_BADFLAGS", -3002),
        _ => ("EAI_FAIL", -3007),
    };
    NodeError {
        errno: Some(errno),
        syscall: Some(syscall.into()),
        hostname: (syscall == "getaddrinfo").then(|| subject.into()),
        ..NodeError::coded("Error", code, format!("{syscall} {code} {subject}"))
    }
}

fn sockaddr_ip(address: *const libc::sockaddr) -> Option<IpAddr> {
    // SAFETY: getaddrinfo hands back addresses of the family it names.
    unsafe {
        match i32::from((*address).sa_family) {
            libc::AF_INET => {
                let address = &*address.cast::<libc::sockaddr_in>();
                Some(IpAddr::V4(Ipv4Addr::from(u32::from_be(address.sin_addr.s_addr))))
            }
            libc::AF_INET6 => {
                let address = &*address.cast::<libc::sockaddr_in6>();
                Some(IpAddr::V6(Ipv6Addr::from(address.sin6_addr.s6_addr)))
            }
            _ => None,
        }
    }
}

/// The distinct addresses of `hostname`, in the resolver's order; the `EAI_*` status otherwise.
pub(super) fn getaddrinfo(hostname: &str, family: Family, hints: u32) -> Result<Vec<IpAddr>, i32> {
    let host = CString::new(hostname).map_err(|_| libc::EAI_NONAME)?;
    // SAFETY: `addrinfo` is plain data, valid when zeroed.
    let mut request: libc::addrinfo = unsafe { std::mem::zeroed() };
    request.ai_family = match family {
        Family::Unspecified => libc::AF_UNSPEC,
        Family::Ipv4 => libc::AF_INET,
        Family::Ipv6 => libc::AF_INET6,
    };
    request.ai_socktype = libc::SOCK_STREAM;
    request.ai_flags = (hints & HINTS) as i32;
    let mut found = std::ptr::null_mut();
    // SAFETY: valid C string and hints; `found` is freed below.
    let status = unsafe { libc::getaddrinfo(host.as_ptr(), std::ptr::null(), &request, &mut found) };
    if status != 0 {
        return Err(status);
    }
    let mut addresses = Vec::new();
    let mut at = found;
    while !at.is_null() {
        // SAFETY: `at` walks the list getaddrinfo returned.
        let entry = unsafe { &*at };
        if let Some(ip) = sockaddr_ip(entry.ai_addr)
            && !addresses.contains(&ip)
        {
            addresses.push(ip);
        }
        at = entry.ai_next;
    }
    // SAFETY: `found` came from getaddrinfo and is freed once.
    unsafe { libc::freeaddrinfo(found) };
    Ok(addresses)
}

/// The host and service names of `address`; the `EAI_*` status when it has no name.
pub(super) fn getnameinfo(address: SocketAddr) -> Result<(String, String), i32> {
    let raw = socket2::SockAddr::from(address);
    let mut host = [0 as libc::c_char; libc::NI_MAXHOST as usize];
    let mut service = [0 as libc::c_char; 32];
    // SAFETY: `raw` is a socket address of the length it reports, and both buffers are
    // writable for the lengths given.
    let status = unsafe {
        libc::getnameinfo(
            raw.as_ptr().cast(),
            raw.len(),
            host.as_mut_ptr(),
            host.len() as libc::socklen_t,
            service.as_mut_ptr(),
            service.len() as libc::socklen_t,
            libc::NI_NAMEREQD,
        )
    };
    if status != 0 {
        return Err(status);
    }
    // SAFETY: getnameinfo NUL-terminates both buffers on success.
    let text = |buffer: &[libc::c_char]| unsafe { CStr::from_ptr(buffer.as_ptr()) }.to_string_lossy().into_owned();
    Ok((text(&host), text(&service)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_carry_nodes_codes() {
        let error = failure(libc::EAI_NONAME, "getaddrinfo", "nowhere.invalid");
        assert_eq!(error.message, "getaddrinfo ENOTFOUND nowhere.invalid");
        assert_eq!((error.code.as_deref(), error.errno), (Some("ENOTFOUND"), Some(-3008)));
        assert_eq!(error.hostname.as_deref(), Some("nowhere.invalid"));
        // `getnameinfo` is about an address, which is not a host name.
        assert_eq!(failure(libc::EAI_AGAIN, "getnameinfo", "192.0.2.1").hostname, None);
    }

    #[test]
    fn address_literals_resolve_without_a_network() {
        assert_eq!(getaddrinfo("127.0.0.1", Family::Unspecified, 0), Ok(vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]));
        assert_eq!(getaddrinfo("::1", Family::Ipv6, 0), Ok(vec![IpAddr::V6(Ipv6Addr::LOCALHOST)]));
        assert_eq!(getaddrinfo("bad\0name", Family::Unspecified, 0), Err(libc::EAI_NONAME));
    }
}
