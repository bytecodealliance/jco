//! What the plugin remembers for one component instance.
//!
//! `jco:node` is a stateful contract: a guest sets an environment variable and reads it back,
//! opens a file and reads from the descriptor, starts a server and is called when a request
//! arrives. None of that may leak between instances, and none of it may change the host process
//! (a guest's `process.chdir` or `process.env.X = ...` is its own business), so every instance
//! gets its own [`NodeInstance`] holding a virtual process and the tables behind its handles.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::File,
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Instant,
};

use tokio::sync::mpsc;

use crate::{
    callbacks::{JobSender, Queued},
    hosts::net::NetworkPolicy,
    limits::Limits,
    paths::{Access, Anchored, FsRoots, Links},
};

/// One interface of `jco:node@0.1.0`, as a thing a workload can be granted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Capability {
    ChildProcess,
    Cluster,
    Console,
    CryptoKdf,
    Dgram,
    Dns,
    Ffi,
    Fs,
    Http,
    Http2,
    Inspector,
    Os,
    Process,
    Sqlite,
    Timers,
    Tls,
    TraceEvents,
    Tty,
    V8,
    Wasi,
    WorkerThreads,
    Zlib,
}

impl Capability {
    pub const ALL: [Capability; 22] = [
        Capability::ChildProcess,
        Capability::Cluster,
        Capability::Console,
        Capability::CryptoKdf,
        Capability::Dgram,
        Capability::Dns,
        Capability::Ffi,
        Capability::Fs,
        Capability::Http,
        Capability::Http2,
        Capability::Inspector,
        Capability::Os,
        Capability::Process,
        Capability::Sqlite,
        Capability::Timers,
        Capability::Tls,
        Capability::TraceEvents,
        Capability::Tty,
        Capability::V8,
        Capability::Wasi,
        Capability::WorkerThreads,
        Capability::Zlib,
    ];

    /// The interface's name in WIT, e.g. `child-process`.
    pub fn interface(self) -> &'static str {
        match self {
            Capability::ChildProcess => "child-process",
            Capability::Cluster => "cluster",
            Capability::Console => "console",
            Capability::CryptoKdf => "crypto-kdf",
            Capability::Dgram => "dgram",
            Capability::Dns => "dns",
            Capability::Ffi => "ffi",
            Capability::Fs => "fs",
            Capability::Http => "http",
            Capability::Http2 => "http2",
            Capability::Inspector => "inspector",
            Capability::Os => "os",
            Capability::Process => "process",
            Capability::Sqlite => "sqlite",
            Capability::Timers => "timers",
            Capability::Tls => "tls",
            Capability::TraceEvents => "trace-events",
            Capability::Tty => "tty",
            Capability::V8 => "v8",
            Capability::Wasi => "wasi",
            Capability::WorkerThreads => "worker-threads",
            Capability::Zlib => "zlib",
        }
    }

    /// The `node:` module the interface backs, as Jco's refusal messages name it.
    pub fn module(self) -> &'static str {
        match self {
            Capability::ChildProcess => "node:child_process",
            Capability::Cluster => "node:cluster",
            Capability::Console => "node:console",
            Capability::CryptoKdf => "node:crypto",
            Capability::Dgram => "node:dgram",
            Capability::Dns => "node:dns",
            Capability::Ffi => "node:ffi",
            Capability::Fs => "node:fs",
            Capability::Http => "node:http",
            Capability::Http2 => "node:http2",
            Capability::Inspector => "node:inspector",
            Capability::Os => "node:os",
            Capability::Process => "node:process",
            Capability::Sqlite => "node:sqlite",
            Capability::Timers => "node:timers",
            Capability::Tls => "node:tls",
            Capability::TraceEvents => "node:trace_events",
            Capability::Tty => "node:tty",
            Capability::V8 => "node:v8",
            Capability::Wasi => "node:wasi",
            Capability::WorkerThreads => "node:worker_threads",
            Capability::Zlib => "node:zlib",
        }
    }

    /// The message Jco's default provider refuses the interface's calls with.
    pub fn denied_message(self) -> String {
        match self {
            // Five of Jco's default providers word their own refusal.
            Capability::CryptoKdf => "node:crypto host derivation is not supported in a WebAssembly component: map a \
                                      key derivation provider"
                .into(),
            Capability::Fs => "node:fs requires an explicitly configured filesystem host provider".into(),
            Capability::Sqlite => "node:sqlite requires an explicit jco:node/sqlite host provider.".into(),
            Capability::Http => "node:http requires an HTTP provider; select --with-nodejs-http-via or map \
                                 jco:node/http@0.1.0 to an application host"
                .into(),
            Capability::Http2 => {
                "node:http2 requires an HTTP/2 provider; map jco:node/http2@0.1.0 to an application host".into()
            }
            _ => format!("{} requires an application-provided host adapter", self.module()),
        }
    }

    /// The code Jco's guest shims raise when the interface has no provider:
    /// `ERR_JCO_<MODULE>_ADAPTER_REQUIRED`. Key derivation is the exception: Jco always maps it,
    /// to a provider that refuses every call as an unsupported API.
    pub fn denied_code(self) -> String {
        if self == Capability::CryptoKdf {
            return "ERR_JCO_UNSUPPORTED_NODE_API".into();
        }
        let module = self.module().trim_start_matches("node:").to_uppercase();
        format!("ERR_JCO_{module}_ADAPTER_REQUIRED")
    }

    pub fn from_interface(name: &str) -> Option<Capability> {
        Capability::ALL.into_iter().find(|capability| capability.interface() == name)
    }
}

/// A call refused because its interface was not granted: the error Jco's own default provider
/// raises for that interface, in whichever shape the interface reports errors.
///
/// Interfaces with an `error` record convert it with `From` (see
/// [`node_error_from!`](crate::node_error_from)); the others use [`variant`](Self::variant) or
/// [`trap`](Self::trap).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Denied(pub Capability);

impl Denied {
    /// `ERR_JCO_<MODULE>_ADAPTER_REQUIRED` (`ERR_JCO_UNSUPPORTED_NODE_API` for `crypto-kdf`).
    pub fn code(self) -> String {
        self.0.denied_code()
    }

    pub fn message(self) -> String {
        self.0.denied_message()
    }

    /// The payload of the `denied` case, on interfaces whose error is a variant.
    pub fn variant(self) -> String {
        format!("map jco:node/{}@0.1.0 to a host adapter to grant it", self.0.interface())
    }

    /// For an interface whose functions return no `result`. Jco's JavaScript host throws a coded
    /// `Error` there; a WIT function with no error case has nothing to carry one in, so the call
    /// traps with the same code and message.
    pub fn trap(self) -> wash_runtime::wasmtime::Error {
        wash_runtime::wasmtime::Error::msg(format!(
            "{}: {} (grant jco:node/{} to the workload)",
            self.code(),
            self.message(),
            self.0.interface()
        ))
    }
}

impl From<Denied> for wash_runtime::wasmtime::Error {
    fn from(denied: Denied) -> Self {
        denied.trap()
    }
}

/// The interfaces one workload component may use. Everything else is linked but refuses, the way
/// Jco's default providers do, so a guest can catch the refusal instead of failing to start.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Grants(HashSet<Capability>);

impl Grants {
    pub fn none() -> Self {
        Self::default()
    }

    pub fn all() -> Self {
        Self(Capability::ALL.into_iter().collect())
    }

    pub fn grant(&mut self, capability: Capability) {
        self.0.insert(capability);
    }

    pub fn allows(&self, capability: Capability) -> bool {
        self.0.contains(&capability)
    }

    pub fn iter(&self) -> impl Iterator<Item = Capability> + '_ {
        let mut sorted: Vec<_> = self.0.iter().copied().collect();
        sorted.sort();
        sorted.into_iter()
    }
}

impl FromIterator<Capability> for Grants {
    fn from_iter<I: IntoIterator<Item = Capability>>(iter: I) -> Self {
        Self(iter.into_iter().collect())
    }
}

/// How the guest's `process` describes itself. Nothing here is read from the host: an embedder
/// that wants the guest to see its own directory or arguments puts them here.
#[derive(Debug, Clone)]
pub struct ProcessIdentity {
    /// `process.argv`; Node always has at least the executable and the script.
    pub argv: Vec<String>,
    /// `process.execPath`.
    pub exec_path: String,
    /// `process.execArgv`.
    pub exec_argv: Vec<String>,
    /// Where the guest starts; `process.chdir` moves it without moving the host.
    pub cwd: PathBuf,
    /// The Node release the guest is told it runs on, with the leading `v`.
    pub node_version: String,
    /// The guest's process is the host process as far as descriptors 0 to 2 go: `node:tty` sees
    /// the host's terminals there and a child spawned with `stdio: 'inherit'` is handed them.
    /// For an embedder that runs one guest as its own program (`jco-node-run`). Off, the host's
    /// standard streams stay private and the guest has only its WASI ones.
    pub host_stdio: bool,
}

impl Default for ProcessIdentity {
    fn default() -> Self {
        Self {
            argv: vec!["node".into()],
            exec_path: "/usr/local/bin/node".into(),
            exec_argv: Vec::new(),
            cwd: PathBuf::from("/"),
            node_version: crate::NODE_VERSION.into(),
            host_stdio: false,
        }
    }
}

/// Which native code of one kind (programs, or libraries) an instance may run. This is the
/// host operator's to say and never the workload's: nothing a workload lists or configures
/// changes it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Native {
    /// None. The interface is refused as if the workload had not been granted it.
    #[default]
    Disabled,
    /// Only these, as absolute host paths. An empty list is nothing, with the interface on.
    Listed(Vec<PathBuf>),
    /// Whatever the host's user may run or load: this is granting the host.
    Any,
}

impl Native {
    pub fn enabled(&self) -> bool {
        *self != Native::Disabled
    }
}

/// The native code the `child-process` and `ffi` grants reach. Neither grant can be sandboxed:
/// a program or library the guest runs does whatever the host's user may. So both are off
/// unless the embedder turns them on, and what it can then decide is which programs and
/// libraries, by naming them here.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativeCode {
    /// The programs `child-process` starts. [`Native::Any`] is any program the host's user may
    /// run, found through the guest's `PATH`.
    pub executables: Native,
    /// The libraries `ffi` (and a SQLite extension) loads. [`Native::Any`] is any library
    /// inside the roots, anywhere on the loader's search path by bare name, and the host
    /// process's own image.
    pub libraries: Native,
}

impl NativeCode {
    /// Everything, as an embedder running only its own code may choose.
    pub const ANY: Self = Self { executables: Native::Any, libraries: Native::Any };

    /// Whether the embedder turned on the native code `capability` is made of. Only
    /// `child-process` and `ffi` are; every other interface is the workload's to be granted.
    pub fn enables(&self, capability: Capability) -> bool {
        match capability {
            Capability::ChildProcess => self.executables.enabled(),
            Capability::Ffi => self.libraries.enabled(),
            _ => true,
        }
    }

    /// The entry of the allowlist `allowed` that `name` names: the one with that file name for a
    /// bare name (no search path is consulted), else the one at that path, taken against
    /// `directory` and compared as spelled, without following links. A link's target is thus
    /// allowed only when listed itself, and a multi-call binary only under the names listed.
    pub fn allowed<'a>(allowed: &'a [PathBuf], name: &Path, directory: &Path) -> Option<&'a Path> {
        let bare = name.components().count() == 1 && name.file_name().is_some();
        let wanted = crate::paths::normalize(&directory.join(name));
        allowed
            .iter()
            .find(|entry| if bare { entry.file_name() == name.file_name() } else { **entry == wanted })
            .map(PathBuf::as_path)
    }
}

/// What an instance is created from: fixed when its component is bound to the plugin.
#[derive(Debug, Clone, Default)]
pub struct InstanceTemplate {
    pub grants: Grants,
    pub identity: ProcessIdentity,
    /// The workload's environment; the guest's `process.env` starts as a copy.
    pub environment: BTreeMap<String, String>,
    /// How instances take part in `node:cluster`; each gets its own state from it.
    pub cluster: Arc<crate::hosts::cluster::Cluster>,
    /// What path-taking interfaces may reach. `None` confines an instance to the directories its
    /// store was given (the workload's volume mounts).
    pub fs_roots: Option<FsRoots>,
    /// What the instance's sockets may reach; each instance gets its own lookup history.
    pub network: NetworkPolicy,
    /// Which programs and libraries the `child-process` and `ffi` grants reach.
    pub native: NativeCode,
    /// What an instance may make the host hold or do.
    pub limits: Arc<Limits>,
}

/// An open file behind a guest-visible descriptor.
#[derive(Debug)]
pub struct OpenFile {
    pub file: File,
    /// Opened with `O_APPEND`, where positioned writes still append.
    pub append: bool,
}

/// The guest's process, as far as it can tell.
#[derive(Debug)]
pub struct VirtualProcess {
    pub environment: BTreeMap<String, String>,
    pub cwd: PathBuf,
    pub title: String,
    pub debug_port: f64,
    pub exit_code: Option<ExitCode>,
    pub flags: HashMap<&'static str, bool>,
    pub source_maps_enabled: bool,
    pub umask: u32,
    /// `os.getPriority()`: a number the guest sets and reads back, never the host's scheduling.
    pub priority: i32,
    pub report: ReportOptions,
}

/// `process.exitCode`, which Node lets be a number or a numeric string.
#[derive(Debug, Clone, PartialEq)]
pub enum ExitCode {
    Number(f64),
    Text(String),
}

#[derive(Debug, Clone)]
pub struct ReportOptions {
    pub compact: bool,
    pub directory: String,
    pub filename: String,
    pub signal: String,
    pub report_on_fatal_error: bool,
    pub report_on_signal: bool,
    pub report_on_uncaught_exception: bool,
    pub exclude_env: bool,
    pub exclude_network: bool,
}

impl Default for ReportOptions {
    fn default() -> Self {
        Self {
            compact: false,
            directory: String::new(),
            filename: String::new(),
            signal: "SIGUSR2".into(),
            report_on_fatal_error: false,
            report_on_signal: false,
            report_on_uncaught_exception: false,
            exclude_env: false,
            exclude_network: false,
        }
    }
}

/// Descriptors below this are the standard streams, which the guest reaches through WASI.
const FIRST_DESCRIPTOR: u32 = 3;

#[derive(Debug, Default)]
pub struct Descriptors {
    open: HashMap<u32, OpenFile>,
}

impl Descriptors {
    /// Hand out the lowest free descriptor, as POSIX does.
    pub fn insert(&mut self, file: OpenFile) -> u32 {
        let mut descriptor = FIRST_DESCRIPTOR;
        while self.open.contains_key(&descriptor) {
            descriptor += 1;
        }
        self.open.insert(descriptor, file);
        descriptor
    }

    pub fn get(&self, descriptor: u32) -> Option<&OpenFile> {
        self.open.get(&descriptor)
    }

    pub fn get_mut(&mut self, descriptor: u32) -> Option<&mut OpenFile> {
        self.open.get_mut(&descriptor)
    }

    /// How many descriptors are open.
    pub fn count(&self) -> usize {
        self.open.len()
    }

    pub fn remove(&mut self, descriptor: u32) -> Option<OpenFile> {
        self.open.remove(&descriptor)
    }
}

/// Everything behind one component instance's `jco:node` imports.
pub struct NodeInstance {
    pub grants: Grants,
    pub identity: ProcessIdentity,
    pub started: Instant,
    pub process: Mutex<VirtualProcess>,
    pub descriptors: Mutex<Descriptors>,
    /// The directories path-taking interfaces may reach; see [`host_path`](Self::host_path).
    pub fs_roots: FsRoots,
    /// What the instance's sockets may reach: checked before every connect, bind and lookup.
    pub network: NetworkPolicy,
    /// Which programs and libraries the `child-process` and `ffi` grants reach.
    pub native: NativeCode,
    /// What the instance may make the host hold or do: every interface reads its bounds here.
    pub limits: Arc<Limits>,
    /// Work for the guest's callback exports, delivered by [`crate::callbacks::Pump`].
    pub jobs: JobSender,
    pub(crate) job_queue: Mutex<Option<mpsc::UnboundedReceiver<Queued>>>,
    /// Per-interface state that only its own module understands.
    pub(crate) timers: Mutex<crate::hosts::timers::Timers>,
    pub(crate) terminals: Mutex<crate::hosts::tty::Terminals>,
    pub(crate) tracing: Mutex<crate::hosts::trace_events::Tracing>,
    pub(crate) libraries: Mutex<crate::hosts::ffi::Libraries>,
    pub(crate) tls_contexts: Mutex<crate::hosts::tls::Contexts>,
    pub(crate) zlib_engines: crate::hosts::zlib::OpenEngines,
    pub(crate) cluster: Arc<crate::hosts::cluster::Cluster>,
}

impl NodeInstance {
    /// An instance of `template`'s component whose store was given the directories `mounts`.
    pub fn new(template: &InstanceTemplate, mounts: FsRoots) -> Arc<Self> {
        let (jobs, queue) = JobSender::channel(template.limits.callbacks.backlog);
        Arc::new(Self {
            grants: template.grants.clone(),
            identity: template.identity.clone(),
            started: Instant::now(),
            process: Mutex::new(VirtualProcess {
                environment: template.environment.clone(),
                cwd: template.identity.cwd.clone(),
                title: "node".into(),
                debug_port: 9229.0,
                exit_code: None,
                flags: HashMap::new(),
                source_maps_enabled: false,
                umask: 0o022,
                priority: 0,
                report: ReportOptions::default(),
            }),
            descriptors: Mutex::default(),
            fs_roots: template.fs_roots.clone().unwrap_or(mounts),
            network: template.network.for_instance(),
            native: template.native.clone(),
            limits: template.limits.clone(),
            jobs,
            job_queue: Mutex::new(Some(queue)),
            timers: Mutex::default(),
            terminals: Mutex::default(),
            tracing: Mutex::default(),
            libraries: Mutex::default(),
            tls_contexts: Mutex::default(),
            zlib_engines: Default::default(),
            cluster: template.cluster.for_instance(&template.limits.cluster),
        })
    }

    /// Whether the instance may use the interface: its workload was granted it and, for the
    /// two interfaces that are native code, the embedder turned that on. Every refusal goes
    /// through here ([`require`](Self::require)), so a guest cannot tell the two apart.
    pub fn allows(&self, capability: Capability) -> bool {
        self.grants.allows(capability) && self.native.enables(capability)
    }

    pub fn process(&self) -> MutexGuard<'_, VirtualProcess> {
        lock(&self.process)
    }

    pub fn descriptors(&self) -> MutexGuard<'_, Descriptors> {
        lock(&self.descriptors)
    }

    /// Refuse a call on an interface that was not granted:
    /// `self.node.require(Capability::Fs)?`, or the `hosts::require!` macro where
    /// the refusal is the inner `Err` of a host function's result.
    pub fn require(&self, capability: Capability) -> Result<(), Denied> {
        if self.allows(capability) { Ok(()) } else { Err(Denied(capability)) }
    }

    /// The mode a file or directory the guest creates gets: what it asked for, less its own
    /// `process.umask()`. The host's umask applies on top, so a guest can tighten the host's but
    /// not loosen it.
    pub fn creation_mode(&self, mode: u32) -> u32 {
        mode & !self.process().umask
    }

    /// The guest's `path` as it reads it: absolute, against its working directory. For messages
    /// and for what is handed back to the guest; never for touching the host.
    pub fn guest_path(&self, path: impl AsRef<Path>) -> PathBuf {
        self.process().cwd.join(path)
    }

    /// The host path behind the guest's `path`: taken relative to the guest's working directory
    /// and confined to the instance's roots, with symbolic links resolved. The one way any
    /// interface turns a guest path into a host one; see [`FsRoots::resolve`] for the failures
    /// (`EACCES` outside the roots, `EROFS`, `ELOOP`). The result is a name, good for comparing
    /// and reporting: before the host acts on it, it is anchored.
    pub fn host_path(&self, path: impl AsRef<Path>, access: Access, links: Links) -> io::Result<PathBuf> {
        let cwd = self.process().cwd.clone();
        self.fs_roots.resolve(&cwd, path.as_ref(), access, links)
    }

    /// [`host_path`](Self::host_path), anchored: the path a call then acts on, for as long as it
    /// is held. Whatever turns a guest path into something the host is asked to open, enter or
    /// load goes through here (or anchors the host path itself); see [`FsRoots::anchor`] for
    /// what `links` pins.
    pub fn anchored_path(&self, path: impl AsRef<Path>, access: Access, links: Links) -> io::Result<Anchored> {
        self.fs_roots.anchor(&self.host_path(path, access, links)?, links)
    }
}

/// Lock a mutex whose holder cannot leave it inconsistent: every critical section here is a
/// plain field update, so a poisoned lock still guards valid data.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn denied_codes_match_jco() {
        assert_eq!(Capability::Os.denied_code(), "ERR_JCO_OS_ADAPTER_REQUIRED");
        assert_eq!(Capability::ChildProcess.denied_code(), "ERR_JCO_CHILD_PROCESS_ADAPTER_REQUIRED");
        assert_eq!(Capability::from_interface("trace-events"), Some(Capability::TraceEvents));
    }

    #[test]
    fn an_ungranted_interface_refuses_as_jco_does() {
        let mut template = InstanceTemplate::default();
        template.grants.grant(Capability::Os);
        let node = NodeInstance::new(&template, FsRoots::default());
        assert_eq!(node.require(Capability::Os), Ok(()));

        let denied = node.require(Capability::Dns).unwrap_err();
        assert_eq!(denied.code(), "ERR_JCO_DNS_ADAPTER_REQUIRED");
        assert_eq!(denied.message(), "node:dns requires an application-provided host adapter");
        assert_eq!(denied.variant(), "map jco:node/dns@0.1.0 to a host adapter to grant it");
        assert!(denied.trap().to_string().starts_with("ERR_JCO_DNS_ADAPTER_REQUIRED: node:dns requires"));
    }

    #[test]
    fn an_instance_reaches_no_path_until_it_is_given_a_root() {
        let node = NodeInstance::new(&InstanceTemplate::default(), FsRoots::default());
        let refused = node.host_path("/proc/self/environ", Access::Read, Links::Follow).unwrap_err();
        assert_eq!(refused.raw_os_error(), Some(libc::EACCES));

        let open = InstanceTemplate { fs_roots: Some(FsRoots::Unconfined), ..Default::default() };
        let node = NodeInstance::new(&open, FsRoots::default());
        assert_eq!(node.host_path("x", Access::Write, Links::Follow).unwrap(), Path::new("/x"));
    }

    #[test]
    fn native_code_is_off_until_the_embedder_turns_it_on() {
        let instance = |native: NativeCode| {
            let template = InstanceTemplate { grants: Grants::all(), native, ..Default::default() };
            NodeInstance::new(&template, FsRoots::default())
        };
        let native = [Capability::ChildProcess, Capability::Ffi];

        // Granted everything, a workload still has neither: refused as an ungranted interface is.
        let node = instance(NativeCode::default());
        for capability in Capability::ALL {
            assert_eq!(node.allows(capability), !native.contains(&capability), "{capability:?}");
        }
        let refused = node.require(Capability::ChildProcess).unwrap_err();
        assert_eq!(refused.code(), "ERR_JCO_CHILD_PROCESS_ADAPTER_REQUIRED");
        assert_eq!(node.require(Capability::Ffi).unwrap_err().code(), "ERR_JCO_FFI_ADAPTER_REQUIRED");

        // Each kind is turned on by itself, by a list (an empty one too) or for anything.
        let listed = NativeCode { executables: Native::Listed(Vec::new()), ..NativeCode::default() };
        let node = instance(listed);
        assert!(node.allows(Capability::ChildProcess) && !node.allows(Capability::Ffi));
        let any = NativeCode { libraries: Native::Any, ..NativeCode::default() };
        let node = instance(any);
        assert!(node.allows(Capability::Ffi) && !node.allows(Capability::ChildProcess));
        assert!(native.iter().all(|capability| instance(NativeCode::ANY).allows(*capability)));

        // Turning it on grants nothing: that is still the workload's `host_interfaces`.
        let ungranted = InstanceTemplate { native: NativeCode::ANY, ..Default::default() };
        let node = NodeInstance::new(&ungranted, FsRoots::default());
        assert!(!node.allows(Capability::Ffi) && !node.allows(Capability::ChildProcess));
    }

    #[test]
    fn an_allowlist_names_files_not_search_paths() {
        let allowed = [PathBuf::from("/usr/bin/git"), PathBuf::from("/opt/tools/convert")];
        let find = |name: &str, directory: &str| NativeCode::allowed(&allowed, Path::new(name), Path::new(directory));
        // A bare name is the listed file of that name, wherever `PATH` would have led.
        assert_eq!(find("git", "/tmp"), Some(Path::new("/usr/bin/git")));
        assert_eq!(find("sh", "/tmp"), None);
        // A path is that file and no other, however it is spelled.
        assert_eq!(find("/usr/bin/git", "/tmp"), Some(Path::new("/usr/bin/git")));
        assert_eq!(find("../bin/./git", "/usr/lib"), Some(Path::new("/usr/bin/git")));
        assert_eq!(find("./git", "/tmp"), None);
        assert_eq!(find("/usr/bin/git/../sh", "/"), None);
    }

    #[test]
    fn instances_do_not_share_a_process() {
        let template = InstanceTemplate::default();
        let first = NodeInstance::new(&template, FsRoots::default());
        let second = NodeInstance::new(&template, FsRoots::default());
        first.process().environment.insert("ONLY_FIRST".into(), "1".into());
        assert!(!second.process().environment.contains_key("ONLY_FIRST"));
    }
}
