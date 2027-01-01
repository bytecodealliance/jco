//! `jco:node/os`: what `node:os` reports about the machine the component runs on.
//!
//! With the grant, a guest reads the host's own answers: its name and kernel, its CPUs, memory
//! and load, its network addresses, and the account it runs as. Two answers follow the guest
//! instead. `tmpdir` and `homedir` read the guest's WASI environment, and a priority is a number
//! kept for the instance.
//!
//! Without the grant every function refuses except `get-static-properties`. Jco's default
//! provider serves those too: `node:os` cannot be imported without them, and they say nothing
//! about the machine.

mod constants;
mod machine;

use std::{collections::HashMap, ffi::OsStr};

use nix::sys::utsname::UtsName;
use wasmtime_wasi::p2::bindings::cli::environment;

use crate::{
    NodeCtxView,
    bindings::jco::node::os::{
        ByteOrder, CpuInfo, Errno, Error, ErrorInfo, Host, LoadAverage, NetworkInterface, StaticProperties,
        UserInfoRecord, UserInfoValue,
    },
    errno::UvError,
    hosts::require,
    state::Capability,
};

type OsResult<T> = wasmtime::Result<Result<T, Error>>;

/// Node's `SystemError` for a failed libuv call, which keeps the detail in `info`.
fn system_error(error: UvError, syscall: &str) -> Error {
    let UvError { code, description, errno } = error;
    Error {
        name: "SystemError".into(),
        message: format!("A system error occurred: {syscall} returned {code} ({description})"),
        code: Some("ERR_SYSTEM_ERROR".into()),
        errno: Some(Errno::Number(errno)),
        syscall: Some(syscall.into()),
        info: Some(ErrorInfo {
            errno: Some(Errno::Number(errno)),
            code: Some(code.into()),
            message: Some(description.into()),
            syscall: Some(syscall.into()),
        }),
    }
}

/// The lowest and highest priorities `os.constants.priority` names.
const PRIORITIES: (i32, i32) = (-20, 19);

/// Whether `pid` is the guest's own process, which 0 names for any caller. No other process is
/// the guest's to ask about or renice, so each reads as absent, and a priority is no way to learn
/// what runs on the host.
fn own_process(pid: i32) -> bool {
    pid == 0
}

/// One field of the host's `uname`.
fn uname(field: fn(&UtsName) -> &OsStr) -> Result<String, Error> {
    let name = machine::uname().map_err(|error| system_error(error, "uv_os_uname"))?;
    Ok(field(&name).to_string_lossy().into_owned())
}

/// `os.arch()` for the host's architecture.
fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        "powerpc64" => "ppc64",
        "loongarch64" => "loong64",
        other => other,
    }
}

/// `os.platform()` for the host's operating system.
fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "solaris" | "illumos" => "sunos",
        other => other,
    }
}

/// Ask the machine on a blocking thread: a user lookup can go to the network, and listing CPUs
/// or interfaces reads several files.
async fn blocking<T: Send + 'static>(ask: impl FnOnce() -> T + Send + 'static) -> wasmtime::Result<T> {
    Ok(tokio::task::spawn_blocking(ask).await?)
}

impl NodeCtxView<'_> {
    fn environment(&mut self) -> wasmtime::Result<HashMap<String, String>> {
        Ok(environment::Host::get_environment(&mut self.cli())?.into_iter().collect())
    }
}

impl Host for NodeCtxView<'_> {
    async fn get_static_properties(&mut self) -> OsResult<StaticProperties> {
        Ok(Ok(StaticProperties { eol: "\n".into(), dev_null: "/dev/null".into(), constants: constants::constants() }))
    }

    async fn arch(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        Ok(Ok(arch().into()))
    }

    async fn available_parallelism(&mut self) -> OsResult<u32> {
        require!(self, Capability::Os);
        let parallelism = std::thread::available_parallelism().map_or(1, |count| count.get());
        Ok(Ok(u32::try_from(parallelism).unwrap_or(u32::MAX)))
    }

    async fn cpus(&mut self) -> OsResult<Vec<CpuInfo>> {
        require!(self, Capability::Os);
        Ok(Ok(blocking(machine::cpus).await?))
    }

    async fn endianness(&mut self) -> OsResult<ByteOrder> {
        require!(self, Capability::Os);
        Ok(Ok(if cfg!(target_endian = "big") { ByteOrder::Be } else { ByteOrder::Le }))
    }

    async fn freemem(&mut self) -> OsResult<u64> {
        require!(self, Capability::Os);
        Ok(Ok(machine::memory().1))
    }

    /// The instance's own number: the host's threads serve every guest, so their real priority
    /// is neither this guest's to read nor, in `set_priority`, to change.
    async fn get_priority(&mut self, pid: i32) -> OsResult<i32> {
        require!(self, Capability::Os);
        if !own_process(pid) {
            return Ok(Err(system_error(UvError::ESRCH, "uv_os_getpriority")));
        }
        Ok(Ok(self.ctx.priority))
    }

    async fn homedir(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        if let Some(home) = self.environment()?.remove("HOME") {
            return Ok(Ok(home));
        }
        let account = blocking(machine::account).await?;
        Ok(account
            .map(|account| String::from_utf8_lossy(&account.homedir).into_owned())
            .map_err(|error| system_error(error, "uv_os_homedir")))
    }

    async fn hostname(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        Ok(uname(UtsName::nodename))
    }

    async fn loadavg(&mut self) -> OsResult<LoadAverage> {
        require!(self, Capability::Os);
        Ok(Ok(machine::load_average()))
    }

    async fn machine(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        Ok(uname(UtsName::machine))
    }

    async fn network_interfaces(&mut self) -> OsResult<Vec<NetworkInterface>> {
        require!(self, Capability::Os);
        let interfaces = blocking(machine::network_interfaces).await?;
        Ok(interfaces.map_err(|error| system_error(error, "uv_interface_addresses")))
    }

    async fn platform(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        Ok(Ok(platform().into()))
    }

    async fn release(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        Ok(uname(UtsName::release))
    }

    /// Bookkeeping only. Renicing for real would slow a host thread every guest shares, and for
    /// good: an unprivileged host cannot raise a priority back.
    async fn set_priority(&mut self, pid: i32, priority: i32) -> OsResult<()> {
        require!(self, Capability::Os);
        if !own_process(pid) {
            return Ok(Err(system_error(UvError::ESRCH, "uv_os_setpriority")));
        }
        self.ctx.priority = priority.clamp(PRIORITIES.0, PRIORITIES.1);
        Ok(Ok(()))
    }

    async fn tmpdir(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        let mut environment = self.environment()?;
        let mut path = ["TMPDIR", "TMP", "TEMP"]
            .iter()
            .find_map(|name| environment.remove(*name).filter(|value| !value.is_empty()))
            .unwrap_or_else(|| "/tmp".into());
        if path.len() > 1 && path.ends_with('/') {
            path.pop();
        }
        Ok(Ok(path))
    }

    async fn totalmem(&mut self) -> OsResult<u64> {
        require!(self, Capability::Os);
        Ok(Ok(machine::memory().0))
    }

    async fn type_(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        Ok(uname(UtsName::sysname))
    }

    async fn uptime(&mut self) -> OsResult<f64> {
        require!(self, Capability::Os);
        Ok(machine::uptime().map_err(|error| system_error(error, "uv_uptime")))
    }

    async fn user_info(&mut self, encoding: Option<String>) -> OsResult<UserInfoRecord> {
        require!(self, Capability::Os);
        let account = match blocking(machine::account).await? {
            Ok(account) => account,
            Err(error) => return Ok(Err(system_error(error, "uv_os_get_passwd"))),
        };
        // Node decodes as UTF-8 for any encoding but `buffer`.
        let buffer = encoding.as_deref() == Some("buffer");
        let value = |bytes: Vec<u8>| {
            if buffer {
                UserInfoValue::Bytes(bytes)
            } else {
                UserInfoValue::Text(String::from_utf8_lossy(&bytes).into_owned())
            }
        };
        Ok(Ok(UserInfoRecord {
            username: value(account.username),
            uid: i64::from(account.uid),
            gid: i64::from(account.gid),
            shell: Some(value(account.shell)),
            homedir: value(account.homedir),
        }))
    }

    async fn version(&mut self) -> OsResult<String> {
        require!(self, Capability::Os);
        Ok(uname(UtsName::version))
    }
}

#[cfg(test)]
mod tests {
    use wasmtime::component::ResourceTable;
    use wasmtime_wasi::WasiCtx;

    use super::*;
    use crate::NodeCtx;

    /// A guest's state, with the `os` grant or without.
    struct Guest {
        ctx: NodeCtx,
        wasi: WasiCtx,
        table: ResourceTable,
    }

    impl Guest {
        fn new(granted: bool, environment: &[(&str, &str)]) -> Self {
            let grants = granted.then_some(Capability::Os).into_iter().collect();
            let wasi = WasiCtx::builder().envs(environment).build();
            Self { ctx: NodeCtx::new(grants), wasi, table: ResourceTable::new() }
        }

        fn os(&mut self) -> NodeCtxView<'_> {
            NodeCtxView { ctx: &mut self.ctx, wasi: &mut self.wasi, table: &mut self.table }
        }
    }

    #[tokio::test]
    async fn without_the_grant_only_the_constants_are_served() {
        let mut guest = Guest::new(false, &[]);
        let properties = guest.os().get_static_properties().await.unwrap().unwrap();
        assert_eq!((properties.eol.as_str(), properties.dev_null.as_str()), ("\n", "/dev/null"));
        let value = |table: &[crate::bindings::jco::node::os::ConstantEntry], name: &str| {
            table.iter().find(|entry| entry.name == name).map(|entry| entry.value)
        };
        assert_eq!(value(&properties.constants.errno, "EINVAL"), Some(22));
        assert_eq!(value(&properties.constants.signals, "SIGTERM"), Some(15));
        assert_eq!(value(&properties.constants.priority, "PRIORITY_HIGHEST"), Some(-20));
        assert_eq!(value(&properties.constants.dlopen, "RTLD_GLOBAL"), Some(256));

        let refused = [
            guest.os().hostname().await.unwrap().unwrap_err(),
            guest.os().tmpdir().await.unwrap().unwrap_err(),
            guest.os().user_info(None).await.unwrap().unwrap_err(),
            guest.os().set_priority(0, 5).await.unwrap().unwrap_err(),
        ];
        for error in refused {
            assert_eq!(error.code.as_deref(), Some("ERR_JCO_OS_ADAPTER_REQUIRED"));
            assert_eq!(error.message, "node:os requires an application-provided host adapter");
        }
    }

    #[tokio::test]
    async fn a_priority_is_the_instances_own() {
        let mut guest = Guest::new(true, &[]);
        assert_eq!(guest.os().get_priority(0).await.unwrap().unwrap(), 0);
        guest.os().set_priority(0, 10).await.unwrap().unwrap();
        assert_eq!(guest.os().get_priority(0).await.unwrap().unwrap(), 10);
        guest.os().set_priority(0, 400).await.unwrap().unwrap();
        assert_eq!(guest.os().get_priority(0).await.unwrap().unwrap(), 19);
        assert_eq!(Guest::new(true, &[]).os().get_priority(0).await.unwrap().unwrap(), 0);

        // Another process, existing or not, is not there: the host's own is one of them.
        let host = i32::try_from(std::process::id()).unwrap();
        for pid in [1, -1, host, i32::MAX] {
            let error = guest.os().get_priority(pid).await.unwrap().unwrap_err();
            assert_eq!((error.name.as_str(), error.code.as_deref()), ("SystemError", Some("ERR_SYSTEM_ERROR")));
            assert_eq!(error.message, "A system error occurred: uv_os_getpriority returned ESRCH (no such process)");
            let info = error.info.unwrap();
            assert_eq!((info.code.as_deref(), info.syscall.as_deref()), (Some("ESRCH"), Some("uv_os_getpriority")));
            assert!(matches!(info.errno, Some(Errno::Number(-3))));
            assert!(guest.os().set_priority(pid, 5).await.unwrap().is_err());
        }
    }

    #[tokio::test]
    async fn directories_follow_the_guests_environment() {
        let mut guest = Guest::new(true, &[("HOME", "/guest"), ("TMPDIR", ""), ("TMP", "/scratch/")]);
        assert_eq!(guest.os().homedir().await.unwrap().unwrap(), "/guest");
        assert_eq!(guest.os().tmpdir().await.unwrap().unwrap(), "/scratch");
        assert_eq!(Guest::new(true, &[("TMPDIR", "/")]).os().tmpdir().await.unwrap().unwrap(), "/");
        assert_eq!(Guest::new(true, &[]).os().tmpdir().await.unwrap().unwrap(), "/tmp");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_host_describes_itself() {
        let mut guest = Guest::new(true, &[]);
        assert!(!guest.os().hostname().await.unwrap().unwrap().is_empty());
        assert!(guest.os().uptime().await.unwrap().unwrap() > 0.0);
        let cpus = guest.os().cpus().await.unwrap().unwrap();
        assert!(!cpus.is_empty());
        if let Ok(user) = guest.os().user_info(Some("buffer".into())).await.unwrap() {
            assert!(matches!(user.username, UserInfoValue::Bytes(name) if !name.is_empty()));
        }
    }
}
