//! What the host's operating system reports, read the way libuv reads it for Node.

use std::{collections::HashMap, net::IpAddr, os::unix::ffi::OsStringExt};

use nix::{
    errno::Errno,
    ifaddrs::getifaddrs,
    net::if_::InterfaceFlags,
    sys::utsname::UtsName,
    unistd::{SysconfVar, User, geteuid, sysconf},
};
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};

use crate::{
    bindings::jco::node::os::{CpuInfo, CpuTimes, LoadAverage, NetworkFamily, NetworkInterface},
    errno::UvError,
};

fn uv_error(errno: Errno) -> UvError {
    UvError::from_errno(errno as i32)
}

pub(super) fn uname() -> Result<UtsName, UvError> {
    nix::sys::utsname::uname().map_err(uv_error)
}

/// The password-database entry of the user the host runs as.
pub(super) struct Account {
    pub username: Vec<u8>,
    pub uid: u32,
    pub gid: u32,
    pub shell: Vec<u8>,
    pub homedir: Vec<u8>,
}

/// Look the host's user up. A user without an entry, as in some containers, is `ENOENT`.
pub(super) fn account() -> Result<Account, UvError> {
    let user = User::from_uid(geteuid()).map_err(uv_error)?.ok_or(UvError::ENOENT)?;
    Ok(Account {
        username: user.name.into_bytes(),
        uid: user.uid.as_raw(),
        gid: user.gid.as_raw(),
        shell: user.shell.into_os_string().into_vec(),
        homedir: user.dir.into_os_string().into_vec(),
    })
}

/// Total and available memory, in bytes. Node reports zero for what cannot be read.
pub(super) fn memory() -> (u64, u64) {
    let memory = MemoryRefreshKind::nothing().with_ram();
    System::new_with_specifics(RefreshKind::nothing().with_memory(memory))
        .map_or((0, 0), |system| (system.total_memory(), system.available_memory()))
}

/// Seconds since the host started.
pub(super) fn uptime() -> Result<f64, UvError> {
    System::uptime().map(|seconds| seconds as f64).map_err(|_| UvError::UNKNOWN)
}

/// The host's load. Node reports zeros where there is none to read.
pub(super) fn load_average() -> LoadAverage {
    let (one, five, fifteen) =
        System::load_average().map_or((0.0, 0.0, 0.0), |load| (load.one, load.five, load.fifteen));
    LoadAverage { one, five, fifteen }
}

const NO_TIMES: CpuTimes = CpuTimes { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };

/// The host's online CPUs, or none if they cannot be listed, as in Node. Their times come from
/// `/proc/stat` and read as zero where there is none.
pub(super) fn cpus() -> Vec<CpuInfo> {
    let cpu = CpuRefreshKind::nothing().with_frequency();
    let Ok(system) = System::new_with_specifics(RefreshKind::nothing().with_cpu(cpu)) else { return Vec::new() };
    let ticks = sysconf(SysconfVar::CLK_TCK).ok().flatten().and_then(|ticks| u64::try_from(ticks).ok());
    let ticks = ticks.filter(|ticks| *ticks > 0).unwrap_or(100);
    let times = std::fs::read_to_string("/proc/stat").map(|stat| cpu_times(&stat, ticks)).unwrap_or_default();
    let info = |cpu: &sysinfo::Cpu| CpuInfo {
        model: cpu.brand().to_owned(),
        speed: u32::try_from(cpu.frequency()).unwrap_or(u32::MAX),
        times: times.get(cpu.name()).copied().unwrap_or(NO_TIMES),
    };
    system.cpus().iter().map(info).collect()
}

/// The milliseconds each CPU in `/proc/stat` has spent, by its name there (`cpu0`). The kernel
/// counts in clock ticks, `ticks` to the second.
fn cpu_times(stat: &str, ticks: u64) -> HashMap<String, CpuTimes> {
    let per_cpu = |line: &str| {
        let mut fields = line.split_whitespace();
        let name = fields.next().filter(|name| name.len() > 3 && name.starts_with("cpu"))?;
        let mut milliseconds =
            || fields.next().and_then(|count| count.parse::<u64>().ok()).unwrap_or(0).saturating_mul(1000) / ticks;
        let (user, nice, sys, idle) = (milliseconds(), milliseconds(), milliseconds(), milliseconds());
        // Node reports no time waiting for I/O.
        let _iowait = milliseconds();
        Some((name.to_owned(), CpuTimes { user, nice, sys, idle, irq: milliseconds() }))
    };
    stat.lines().filter_map(per_cpu).collect()
}

/// The addresses of the interfaces that are up, in the system's order. libuv leaves out the
/// rest, and so does Node.
pub(super) fn network_interfaces() -> Result<Vec<NetworkInterface>, UvError> {
    let entries: Vec<_> = getifaddrs().map_err(uv_error)?.collect();
    // An interface's hardware address is an entry of its own.
    let mac = |name: &str| {
        let link = |entry: &nix::ifaddrs::InterfaceAddress| entry.address.as_ref()?.as_link_addr()?.addr();
        entries.iter().filter(|entry| entry.interface_name == name).find_map(link).unwrap_or_default()
    };
    let running = InterfaceFlags::IFF_UP | InterfaceFlags::IFF_RUNNING;
    let address = |entry: &nix::ifaddrs::InterfaceAddress| {
        let (address, netmask) = (entry.address.as_ref()?, entry.netmask.as_ref());
        let (address, netmask, scopeid) = if let Some(v4) = address.as_sockaddr_in() {
            let netmask = netmask.and_then(|mask| mask.as_sockaddr_in()).map(|mask| mask.ip());
            (IpAddr::V4(v4.ip()), IpAddr::V4(netmask.unwrap_or(0.into())), None)
        } else {
            let v6 = address.as_sockaddr_in6()?;
            let netmask = netmask.and_then(|mask| mask.as_sockaddr_in6()).map(|mask| mask.ip());
            (IpAddr::V6(v6.ip()), IpAddr::V6(netmask.unwrap_or(0.into())), Some(v6.scope_id()))
        };
        Some(NetworkInterface {
            name: entry.interface_name.clone(),
            address: address.to_string(),
            netmask: netmask.to_string(),
            family: if address.is_ipv4() { NetworkFamily::Ipv4 } else { NetworkFamily::Ipv6 },
            mac: mac(&entry.interface_name).map(|byte| format!("{byte:02x}")).join(":"),
            internal: entry.flags.contains(InterfaceFlags::IFF_LOOPBACK),
            scopeid,
            cidr: prefix_length(netmask).map(|length| format!("{address}/{length}")),
        })
    };
    Ok(entries.iter().filter(|entry| entry.flags.contains(running)).filter_map(address).collect())
}

/// How many leading bits `netmask` sets. None if it sets others too: Node gives such an address
/// no CIDR.
fn prefix_length(netmask: IpAddr) -> Option<u32> {
    let (leading, all) = match netmask {
        IpAddr::V4(netmask) => (netmask.to_bits().leading_ones(), netmask.to_bits().count_ones()),
        IpAddr::V6(netmask) => (netmask.to_bits().leading_ones(), netmask.to_bits().count_ones()),
    };
    (leading == all).then_some(leading)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_times_are_milliseconds_without_the_total_or_io_wait() {
        let stat = "cpu  10 20 30 40 50 60 70\ncpu0 100 200 300 400 500 600 700\ncpu11 1 2 3 4\nintr 9 9 9 9 9 9\n";
        let times = cpu_times(stat, 100);
        assert_eq!(times.len(), 2);
        let first = times["cpu0"];
        assert_eq!((first.user, first.nice, first.sys, first.idle, first.irq), (1000, 2000, 3000, 4000, 6000));
        assert_eq!((times["cpu11"].idle, times["cpu11"].irq), (40, 0));
    }

    #[test]
    fn a_cidr_needs_a_contiguous_netmask() {
        let length = |netmask: &str| prefix_length(netmask.parse().unwrap());
        assert_eq!(length("255.255.255.0"), Some(24));
        assert_eq!(length("0.0.0.0"), Some(0));
        assert_eq!(length("255.0.255.0"), None);
        assert_eq!(length("ffff:ffff:ffff:ffff::"), Some(64));
    }

    #[test]
    fn the_machine_answers() {
        let (total, available) = memory();
        assert!(total >= available && available > 0, "{total} {available}");
        assert!(!uname().unwrap().sysname().is_empty());
        assert!(cpus().iter().all(|cpu| cpu.times.idle > 0 || !std::path::Path::new("/proc/stat").exists()));
        for interface in network_interfaces().unwrap() {
            assert_eq!(interface.mac.len(), 17, "{interface:?}");
            assert!(interface.cidr.as_deref().is_none_or(|cidr| cidr.starts_with(&interface.address)));
        }
        // A build user may have no passwd entry in a container; then the lookup fails cleanly.
        match account() {
            Ok(account) => assert!(!account.username.is_empty()),
            Err(error) => assert_eq!(error, UvError::ENOENT),
        }
    }
}
