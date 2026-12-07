//! The wasmCloud side: binding `jco:node` into a workload's linker.

use std::{
    collections::HashMap,
    os::fd::AsRawFd as _,
    sync::{Arc, Mutex, Weak},
};

use wash_runtime::{
    engine::{
        ctx::{SharedCtx, extract_active_ctx},
        workload::WorkloadItem,
    },
    plugin::{HostPlugin, WitInterfaces},
    sockets::policy::SocketPolicy,
    wasmtime::component::{HasData, Linker, ResourceTable, ResourceType},
    wit::{WitInterface, WitWorld},
};
use wasmtime_wasi::{FsPerms, filesystem::Descriptor};

use crate::{
    bindings::jco::node,
    hosts::{cluster::Cluster, net::NetworkPolicy},
    limits::Limits,
    paths::{self, FsRoots, Root},
    state::{Capability, Denied, Grants, InstanceTemplate, Native, NativeCode, NodeInstance, ProcessIdentity, lock},
};

/// The id the plugin registers under and is looked up by.
pub const PLUGIN_ID: &str = "jco-node";

/// The WIT package the plugin serves.
pub const PACKAGE_VERSION: &str = "0.1.0";

type Instances = Mutex<HashMap<Arc<str>, Arc<NodeInstance>>>;

/// The host side of `jco:node@0.1.0` as a native host plugin.
///
/// A workload names the interfaces it wants in its `host_interfaces`, for example
/// `jco:node/console,fs,process@0.1.0`, and those are what its components are granted. Every
/// other `jco:node` interface is still linked, so a component that imports one instantiates, but
/// each call refuses with the error Jco's own default provider raises.
///
/// A grant is never wider than what the host gives the same workload through WASI:
///
/// - paths (`fs`, `sqlite`, ...) reach only the workload's volume mounts, at their mount paths
///   ([`with_fs_roots`](Self::with_fs_roots) overrides);
/// - sockets (`http`, `http2`, `tls`, `dgram`, `dns`) obey the workload's `allowedHosts`,
///   `allowedIpNameLookups` and host-loopback ports, and never listen
///   ([`with_network`](Self::with_network) overrides).
///
/// # Callbacks need an embedder that delivers them
///
/// Timers, servers, sockets and TLS streams report to the guest by calling its `*-callbacks`
/// exports, which may only happen between the guest's own calls: something that owns the store
/// has to run a [`Pump`](crate::callbacks::Pump), whose documentation has the loop. A plugin
/// never owns a workload's store. wash-runtime does let a plugin start a guest call
/// (`ResolvedWorkload::dispatch_target`, resolved in `on_workload_resolved`), but not one
/// that can carry a callback: for a component the host picks the instance (a fresh one, or
/// one from a warm pool), and a callback must reach the instance that set the timer or
/// registered the listener; and a service, the one long-lived instance, cannot be dispatched
/// into when it is a p2 component ("a p2 service has no concurrent driver"), which is what
/// Jco emits. So **under a stock wasmCloud host those callbacks are queued and never
/// delivered**: `setTimeout` through `jco:node/timers` does not fire, a `node:tls` socket's
/// data events do not arrive. Interfaces that only answer calls (`fs`, `os`, `process`,
/// `zlib`, `sqlite`, ...) are unaffected. `jco-node-run` runs the pump itself.
#[derive(Default)]
pub struct JcoNode {
    identity: ProcessIdentity,
    /// How instances take part in `node:cluster`: primaries that cannot fork unless the embedder
    /// supplies a launcher. Each instance gets cluster state of its own.
    cluster: Arc<Cluster>,
    /// The directories every instance may reach, instead of its workload's mounts.
    fs_roots: Option<FsRoots>,
    /// The network policy of every instance, instead of its workload's.
    network: Option<NetworkPolicy>,
    /// The host-wide socket policy a workload's lists are applied under.
    socket_policy: SocketPolicy,
    /// Which programs and libraries the `child-process` and `ffi` grants reach.
    native: NativeCode,
    /// What every instance may make the host hold or do.
    limits: Arc<Limits>,
    /// What to build a component's instances from, by component context id.
    templates: Mutex<HashMap<String, Arc<InstanceTemplate>>>,
    /// Which components each workload bound, so unbinding can forget them.
    workloads: Mutex<HashMap<String, Vec<String>>>,
    /// Live instances by store context id. An entry lasts as long as its store: the store's
    /// resource table holds a guard that removes it.
    instances: Arc<Instances>,
}

impl JcoNode {
    pub fn new() -> Self {
        Self::default()
    }

    /// Describe the process guests see: `argv`, `execPath`, starting directory, Node version.
    pub fn with_identity(mut self, identity: ProcessIdentity) -> Self {
        self.identity = identity;
        self
    }

    /// Take part in a `node:cluster`: as a primary that forks workers through a launcher
    /// ([`Cluster::primary`]), or as a worker ([`Cluster::from_environment_with`]).
    pub fn with_cluster(mut self, cluster: Arc<Cluster>) -> Self {
        self.cluster = cluster;
        self
    }

    /// Let every instance reach `roots` through its path-taking interfaces, instead of the
    /// directories the host mounted for its workload. [`FsRoots::Unconfined`] is the whole host
    /// filesystem with the host's privileges: for an embedder running its own code only.
    pub fn with_fs_roots(mut self, roots: FsRoots) -> Self {
        self.fs_roots = Some(roots);
        self
    }

    /// Put every instance's sockets under `policy` instead of its workload's own
    /// `allowedHosts`. [`NetworkPolicy::Unrestricted`] also lets guests listen on the machine's
    /// ports: for an embedder running its own code only.
    pub fn with_network(mut self, policy: NetworkPolicy) -> Self {
        self.network = Some(policy);
        self
    }

    /// The host-wide socket policy (address ranges, host-loopback switch, enforcement mode) that
    /// workloads' lists are applied under. Pass the one the engine was built with; the default is
    /// wash-runtime's own default.
    pub fn with_socket_policy(mut self, policy: SocketPolicy) -> Self {
        self.socket_policy = policy;
        self
    }

    /// Turn `child-process` on, for these programs only (absolute host paths): a guest names
    /// one by its path or by its file name, and no `PATH` is searched. Without this or
    /// [`with_any_executable`](Self::with_any_executable) the interface is refused to every
    /// workload, whatever its `host_interfaces` say. Listing a shell or an interpreter is
    /// listing everything it can run.
    pub fn with_allowed_executables(mut self, programs: impl IntoIterator<Item = std::path::PathBuf>) -> Self {
        self.native.executables = Native::Listed(programs.into_iter().collect());
        self
    }

    /// Turn `child-process` on for any program the host's user may run, found through the
    /// guest's own `PATH`. **This grants the host** to every workload granted the interface:
    /// for an embedder running only its own code.
    pub fn with_any_executable(mut self) -> Self {
        self.native.executables = Native::Any;
        self
    }

    /// Turn `ffi` (and SQLite's `loadExtension`) on, for these libraries only (absolute host
    /// paths), by path or by file name, and not the host process's own image. Without this or
    /// [`with_any_library`](Self::with_any_library) the interface is refused to every workload.
    /// What a loaded library does is never confined: list only code you would run in the host
    /// yourself.
    pub fn with_allowed_libraries(mut self, libraries: impl IntoIterator<Item = std::path::PathBuf>) -> Self {
        self.native.libraries = Native::Listed(libraries.into_iter().collect());
        self
    }

    /// Turn `ffi` on for any library: one inside the mounts by path, one on the loader's search
    /// path by bare name, and the host process's own image. **This grants the host** to every
    /// workload granted the interface: for an embedder running only its own code.
    pub fn with_any_library(mut self) -> Self {
        self.native.libraries = Native::Any;
        self
    }

    /// Bound what instances make the host hold or do by `limits` instead of the defaults:
    /// buffer sizes, queue lengths, counts and timeouts, per interface. See [`Limits`].
    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = Arc::new(limits);
        self
    }

    /// The state of the instance running in the store context `id`, if it has made a call yet.
    pub fn instance(&self, id: &str) -> Option<Arc<NodeInstance>> {
        lock(&self.instances).get(id).cloned()
    }

    /// The state of the instance running in `shared`'s store, created on first use.
    pub fn attach(&self, shared: &mut SharedCtx) -> Arc<NodeInstance> {
        let id = shared.active_ctx.id.clone();
        if let Some(instance) = lock(&self.instances).get(&id) {
            return instance.clone();
        }
        let template = lock(&self.templates).get(&*shared.active_ctx.component_id).cloned().unwrap_or_default();
        let mounts = if template.fs_roots.is_some() { FsRoots::default() } else { mounts(shared) };
        let instance = NodeInstance::new(&template, mounts);
        lock(&self.instances).insert(id.clone(), instance.clone());
        // The table is dropped with the store, which is the only signal a plugin gets that an
        // instance is gone. A failed push only means the entry outlives the store.
        let _ = shared.table.push(InstanceGuard { id, instances: Arc::downgrade(&self.instances) });
        instance
    }
}

/// The directories the host gave the calling component: its WASI preopens, which is where
/// wash-runtime puts a workload's volume mounts. The same set, so `jco:node/fs` shows a workload
/// nothing its `wasi:filesystem` would not.
fn mounts(shared: &mut SharedCtx) -> FsRoots {
    use wasmtime_wasi::p2::bindings::filesystem::preopens::Host as _;

    let mut roots = Vec::new();
    for (descriptor, guest) in extract_active_ctx(shared).get_directories().unwrap_or_default() {
        if let Ok(Descriptor::Dir(dir)) = shared.table.get(&descriptor) {
            let read_only = dir.perms == FsPerms::ReadOnly;
            let root = paths::of_descriptor(dir.dir.as_raw_fd()).and_then(|host| Root::new(&guest, host, read_only));
            match root {
                Ok(root) => roots.push(root),
                Err(error) => tracing::warn!(mount = %guest, %error, "jco:node cannot name a mounted directory"),
            }
        }
        // The descriptors were made only to be read here.
        let _ = shared.table.delete(descriptor);
    }
    FsRoots::Confined(roots)
}

/// Removes an instance's state when its store's resource table is dropped.
struct InstanceGuard {
    id: Arc<str>,
    instances: Weak<Instances>,
}

impl Drop for InstanceGuard {
    fn drop(&mut self) {
        if let Some(instances) = self.instances.upgrade() {
            lock(&instances).remove(&self.id);
        }
    }
}

/// What a `jco:node` host function runs against: the store's resource table and the calling
/// instance's own state.
pub struct NodeView<'a> {
    pub table: &'a mut ResourceTable,
    pub node: Arc<NodeInstance>,
    /// WASI state of the calling component, for the interfaces that share its streams.
    pub wasi: &'a mut wasmtime_wasi::WasiCtx,
    /// TLS configuration sharing this resource table.
    pub tls: &'a mut wasmtime_wasi_tls::WasiTlsCtx,
}

/// Marker selecting [`NodeView`] as the data host functions receive.
pub struct NodeData;

impl HasData for NodeData {
    type Data<'a> = NodeView<'a>;
}

fn view(shared: &mut SharedCtx) -> NodeView<'_> {
    let plugin = shared.active_ctx.get_plugin::<JcoNode>(PLUGIN_ID);
    let node = plugin.attach(shared);
    NodeView { table: &mut shared.table, node, wasi: &mut shared.active_ctx.ctx, tls: &mut shared.active_ctx.tls }
}

/// Add every `jco:node` interface to `linker`, for a component holding `grants`.
///
/// The interfaces check their grant on every call. `wasi:tls`, which `jco:node/tls` hands its
/// connections out as, has no such check of its own, so which implementation is linked depends
/// on the `tls` grant.
pub fn add_to_linker(linker: &mut Linker<SharedCtx>, grants: &Grants) -> anyhow::Result<()> {
    link_node_interfaces(linker, view)?;
    link_wasi_tls(linker, grants.allows(Capability::Tls))?;
    link_jco_sockets_network::<_, wash_runtime::sockets::WasiSockets>(
        linker,
        wash_runtime::engine::ctx::extract_sockets,
    )
}

pub(crate) fn link_node_interfaces<T: Send + 'static>(
    linker: &mut Linker<T>,
    view: fn(&mut T) -> NodeView<'_>,
) -> anyhow::Result<()> {
    node::child_process::add_to_linker::<_, NodeData>(linker, view)?;
    node::cluster::add_to_linker::<_, NodeData>(linker, view)?;
    node::console::add_to_linker::<_, NodeData>(linker, view)?;
    node::crypto_kdf::add_to_linker::<_, NodeData>(linker, view)?;
    node::dgram::add_to_linker::<_, NodeData>(linker, view)?;
    node::dns::add_to_linker::<_, NodeData>(linker, view)?;
    node::ffi::add_to_linker::<_, NodeData>(linker, view)?;
    node::fs::add_to_linker::<_, NodeData>(linker, view)?;
    node::http::add_to_linker::<_, NodeData>(linker, view)?;
    node::http2::add_to_linker::<_, NodeData>(linker, view)?;
    node::inspector::add_to_linker::<_, NodeData>(linker, view)?;
    node::os::add_to_linker::<_, NodeData>(linker, view)?;
    node::process::add_to_linker::<_, NodeData>(linker, view)?;
    node::sqlite::add_to_linker::<_, NodeData>(linker, view)?;
    node::timers::add_to_linker::<_, NodeData>(linker, view)?;
    node::tls::add_to_linker::<_, NodeData>(linker, view)?;
    node::trace_events::add_to_linker::<_, NodeData>(linker, view)?;
    node::tty::add_to_linker::<_, NodeData>(linker, view)?;
    node::v8::add_to_linker::<_, NodeData>(linker, view)?;
    node::wasi::add_to_linker::<_, NodeData>(linker, view)?;
    node::worker_threads::add_to_linker::<_, NodeData>(linker, view)?;
    node::zlib::add_to_linker::<_, NodeData>(linker, view)?;
    Ok(())
}

/// Link `wasi:tls@0.2.0-draft`, the interface `jco:node/tls.start-tls` hands connections out
/// as. With the `tls` grant it is the host's implementation. Without, the same names and
/// resource types are linked, so a component importing them still instantiates, but
/// `is-available` (Jco's addition to the draft) answers no and every other call traps with the
/// `tls` refusal: the interface is as much TLS as the gated one.
fn link_wasi_tls(linker: &mut Linker<SharedCtx>, granted: bool) -> anyhow::Result<()> {
    use wasmtime_wasi_tls::p2::{HostClientConnection, HostClientHandshake, HostFutureClientStreams};

    if granted {
        let mut options = wasmtime_wasi_tls::p2::LinkOptions::default();
        options.tls(true);
        wasmtime_wasi_tls::p2::add_to_linker(linker, &options)?;
    }
    let mut types = linker.instance("wasi:tls/types@0.2.0-draft")?;
    types.func_wrap("is-available", move |_, (): ()| Ok((granted,)))?;
    if granted {
        return Ok(());
    }

    // No handle of these types can exist, so there is nothing for a destructor to release.
    types.resource("client-handshake", ResourceType::host::<HostClientHandshake>(), |_, _| Ok(()))?;
    types.resource("client-connection", ResourceType::host::<HostClientConnection>(), |_, _| Ok(()))?;
    types.resource("future-client-streams", ResourceType::host::<HostFutureClientStreams>(), |_, _| Ok(()))?;
    for function in [
        "[constructor]client-handshake",
        "[static]client-handshake.finish",
        "[method]client-connection.close-output",
        "[method]future-client-streams.subscribe",
        "[method]future-client-streams.get",
    ] {
        types.func_new(function, |_, _, _, _| Err(Denied(Capability::Tls).trap()))?;
    }
    Ok(())
}

/// The config key naming interfaces to link without granting: a comma-separated list of
/// interface names, or `*`.
pub const DENY_KEY: &str = "deny";

/// Jco's `wasi:sockets/network@0.2.10` adds `network.noop`, a method ComponentizeJS needs
/// declared and never calls (Jco's lib/wit/builtin/0.2.10); components that bundle node:net
/// import it. An instance under that exact name takes precedence over WASI's semver-matched one,
/// so it is the whole interface, on the host's own resource type and sockets implementation.
pub(crate) fn link_jco_sockets_network<T: Send + 'static, Sockets: HasData>(
    linker: &mut Linker<T>,
    sockets: impl Fn(&mut T) -> Sockets::Data<'_> + Send + Sync + Copy + 'static,
) -> anyhow::Result<()>
where
    for<'a> Sockets::Data<'a>: wasmtime_wasi::p2::bindings::sockets::network::Host,
{
    use wash_runtime::wasmtime::component::Resource;
    use wasmtime_wasi::p2::{
        Network,
        bindings::sockets::network::{Error as IoError, ErrorCode, Host as _, HostNetwork as _},
    };

    let mut network = linker.instance("wasi:sockets/network@0.2.10")?;
    // The host's `instance-network` keeps its own network type under WASI's resource type, so
    // only its sockets implementation can drop one.
    network.resource("network", ResourceType::host::<Network>(), move |mut store, rep| {
        sockets(store.data_mut()).drop(Resource::<Network>::new_own(rep))
    })?;
    network.func_wrap("[method]network.noop", |_, (_network,): (Resource<Network>,)| Ok(()))?;
    network.func_wrap("network-error-code", move |mut store, (error,): (Resource<IoError>,)| {
        let code: Option<ErrorCode> = sockets(store.data_mut()).network_error_code(error)?;
        Ok((code,))
    })?;
    Ok(())
}

/// The grants a workload's `host_interfaces` entries for `jco:node` add up to.
///
/// Listing an interface grants it; an entry naming no interface covers the whole package. The
/// host only links what a workload lists, so a component importing an unlisted interface does
/// not start. To start it anyway with that interface refusing every call, as Jco's default
/// providers do, list the interface and name it in the entry's `deny` config; `deny` wins over
/// any entry that lists the interface, and `*` denies them all.
pub fn grants_from(interfaces: &WitInterfaces<'_>) -> Grants {
    let mut grants = Grants::none();
    let mut denied = Vec::new();
    for interface in interfaces.matching("jco", "node", &[]) {
        if interface.interfaces.is_empty() {
            grants = Grants::all();
        }
        for name in &interface.interfaces {
            if let Some(capability) = Capability::from_interface(name) {
                grants.grant(capability);
            }
        }
        if let Some(list) = interface.config.get(DENY_KEY) {
            denied.extend(list.split(',').map(|name| name.trim().to_owned()));
        }
    }
    if denied.iter().any(|name| name == "*") {
        return Grants::none();
    }
    grants.iter().filter(|capability| !denied.iter().any(|name| name == capability.interface())).collect()
}

#[async_trait::async_trait]
impl HostPlugin for JcoNode {
    fn id(&self) -> &'static str {
        PLUGIN_ID
    }

    fn world(&self) -> WitWorld {
        let interfaces = Capability::ALL.map(Capability::interface).join(",");
        WitWorld {
            imports: [WitInterface::from(format!("jco:node/{interfaces},types@{PACKAGE_VERSION}").as_str())].into(),
            ..Default::default()
        }
    }

    async fn on_workload_item_bind<'a>(
        &self,
        item: &mut WorkloadItem<'a>,
        interfaces: WitInterfaces<'_>,
    ) -> anyhow::Result<()> {
        let grants = grants_from(&interfaces);
        let resources = item.local_resources();
        let network = self.network.clone().unwrap_or_else(|| {
            NetworkPolicy::workload(
                &self.socket_policy,
                item.workload_id(),
                resources.allowed_hosts.clone(),
                resources.allowed_ip_name_lookups.clone(),
                resources.allowed_host_loopback_ports.clone(),
            )
        });
        let template = InstanceTemplate {
            grants: grants.clone(),
            identity: self.identity.clone(),
            environment: resources.environment.clone().into_iter().collect(),
            cluster: self.cluster.clone(),
            fs_roots: self.fs_roots.clone(),
            network,
            native: self.native.clone(),
            limits: self.limits.clone(),
        };
        lock(&self.templates).insert(item.id().to_owned(), Arc::new(template));
        lock(&self.workloads).entry(item.workload_id().to_owned()).or_default().push(item.id().to_owned());
        add_to_linker(item.linker()?, &grants)
    }

    async fn on_workload_unbind(&self, workload_id: &str, _interfaces: WitInterfaces<'_>) -> anyhow::Result<()> {
        // Also reached after a bind that failed part way, so nothing here may assume it finished.
        let components = lock(&self.workloads).remove(workload_id).unwrap_or_default();
        let mut templates = lock(&self.templates);
        for component in components {
            templates.remove(&component);
        }
        Ok(())
    }
}
