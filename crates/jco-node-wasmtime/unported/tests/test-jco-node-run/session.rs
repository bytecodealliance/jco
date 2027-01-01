//! One live instance of the component, on a one-component `wash-runtime` workload with the
//! plugin bound to it the way a wasmCloud host binds it, and the means to call it.

use std::{collections::HashMap, path::PathBuf, process::ExitCode, sync::Arc};

use anyhow::{Context as _, bail};
use jco_node_wasmtime::{
    Capability, JcoNode, Native, PLUGIN_ID,
    callbacks::{Job, Pump},
    hosts::{cluster::Cluster, net::NetworkPolicy},
    paths::FsRoots,
    wasi_tls::NodeTlsProvider,
};
use serde_json::Value;
use wash_runtime::{
    engine::{
        Engine,
        ctx::{SharedCtx, SharedTlsProvider},
    },
    host::{
        HostRef, allowed_hosts::AllowedHost, allowed_ip_name::AllowedIpName, allowed_loopback::AllowedLoopbackPort,
    },
    plugin::HostPlugin,
    sockets::policy::SocketPolicy,
    types::{Component, HostPathVolume, LocalResources, Volume, VolumeMount, VolumeType, Workload},
    wasmtime::{
        Store,
        component::{Func, Instance, Val},
    },
    wit::WitInterface,
};
use wasmtime_wasi::{I32Exit, WasiCtxBuilder};

use crate::{
    json::{from_json, to_json},
    options::Options,
};

/// The exit status of a run whose guest trapped (`EX_SOFTWARE`).
const TRAPPED: u8 = 70;

/// The process exit status for a guest's exit code: its low eight bits, as the operating system
/// keeps of whatever Node passes to `exit`, so `process.exit(-1)` is 255 and 256 is 0.
pub(crate) fn status(code: i32) -> ExitCode {
    ExitCode::from((code & 0xff) as u8)
}

/// How a call into the guest ended, other than by returning.
pub(crate) enum Stop {
    /// The guest exited, through `process.exit` or WASI.
    Exit(i32),
    /// The guest trapped; the instance cannot be entered again.
    Trap(anyhow::Error),
}

impl From<anyhow::Error> for Stop {
    fn from(error: anyhow::Error) -> Self {
        match error.downcast_ref::<I32Exit>() {
            Some(exit) => Stop::Exit(exit.0),
            None => Stop::Trap(error),
        }
    }
}

impl Stop {
    /// What this process exits with.
    pub(crate) fn status(&self) -> ExitCode {
        match self {
            Stop::Exit(code) => status(*code),
            Stop::Trap(_) => ExitCode::from(TRAPPED),
        }
    }

    /// The status, after saying on stderr why the guest trapped (an exit has nothing to add).
    pub(crate) fn report(&self) -> ExitCode {
        if let Stop::Trap(error) = self {
            eprintln!("{error:?}");
        }
        self.status()
    }
}

/// A live instance and the means to call it.
pub(crate) struct Session {
    store: Store<SharedCtx>,
    instance: Instance,
    /// `None` for a component that imports no `jco:node` interface: it has no callbacks.
    pump: Option<Pump>,
}

/// The `jco:node` interfaces as a workload lists them. A host links only the interfaces a
/// workload lists, so every interface is listed and the ones not granted are named in `deny`:
/// they link, and refuse every call.
fn interfaces(grants: &[Capability]) -> WitInterface {
    let listed = Capability::ALL.map(Capability::interface).join(",");
    let denied: Vec<&str> = Capability::ALL
        .into_iter()
        .filter(|capability| !grants.contains(capability))
        .map(Capability::interface)
        .collect();
    let mut interface = WitInterface::from(format!("jco:node/{listed},types@0.1.0").as_str());
    interface.config.insert(jco_node_wasmtime::plugin::DENY_KEY.to_owned(), denied.join(","));
    interface
}

/// The one-component workload the options describe.
fn workload(options: &Options, bytes: Vec<u8>) -> Workload {
    // Each `--dir` is a host path volume mounted in the component.
    let mut volumes = Vec::new();
    let mut volume_mounts = Vec::new();
    for (index, (host, guest)) in options.dirs.iter().enumerate() {
        let name = format!("dir-{index}");
        let volume_type = VolumeType::HostPath(HostPathVolume { local_path: host.clone() });
        volumes.push(Volume { name: name.clone(), volume_type });
        volume_mounts.push(VolumeMount { name, mount_path: guest.clone(), read_only: false });
    }

    // What the component may reach, in the workload's own terms.
    let mut local_resources =
        LocalResources { environment: options.environment.clone(), volume_mounts, ..Default::default() };
    if options.allow_net {
        local_resources.allowed_hosts = Arc::from([AllowedHost::Any]);
        local_resources.allowed_ip_name_lookups = Arc::from([AllowedIpName::Any]);
    }
    local_resources.allowed_host_loopback_ports =
        options.host_loopback.iter().copied().map(AllowedLoopbackPort::tcp).collect();

    Workload {
        name: "jco-node-run".into(),
        namespace: "default".into(),
        annotations: HashMap::new(),
        owner: None,
        service: None,
        volumes,
        host_interfaces: vec![interfaces(&options.grants)],
        components: vec![Component {
            name: "component".into(),
            bytes: bytes.into(),
            local_resources,
            ..Default::default()
        }],
    }
}

/// The host-wide socket policy: reaching this machine's loopback takes both halves, the host
/// opening the door (here) and the workload naming the ports (in [`workload`]).
fn socket_policy(options: &Options) -> SocketPolicy {
    SocketPolicy { host_loopback_enabled: !options.host_loopback.is_empty(), ..SocketPolicy::default() }
}

/// The plugin, as open as this command has always been unless told to confine the guest: the
/// component is the caller's own, run with the caller's own reach.
fn plugin(options: &Options, cluster: Arc<Cluster>) -> JcoNode {
    let mut plugin = JcoNode::new()
        .with_identity(options.identity.clone())
        .with_cluster(cluster)
        .with_socket_policy(socket_policy(options));
    if !options.confine_fs {
        plugin = plugin.with_fs_roots(FsRoots::Unconfined);
    }
    if !options.confine_net {
        plugin = plugin.with_network(NetworkPolicy::Unrestricted);
    }
    plugin = plugin.with_limits(options.limits.clone());
    // Native code is the one reach this command does not hand over unasked.
    plugin = match &options.allow_exec {
        Native::Disabled => plugin,
        Native::Listed(programs) => plugin.with_allowed_executables(programs.clone()),
        Native::Any => plugin.with_any_executable(),
    };
    match &options.allow_library {
        Native::Disabled => plugin,
        Native::Listed(libraries) => plugin.with_allowed_libraries(libraries.clone()),
        Native::Any => plugin.with_any_library(),
    }
}

impl Session {
    pub(crate) async fn start(options: &Options, cluster: Arc<Cluster>) -> anyhow::Result<Self> {
        let path = &options.component;
        let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;

        // The engine: wasi:tls (and jco:node/tls's start-tls) as Jco's Node provider behaves.
        wash_runtime::init_crypto();
        let ca = options.tls_ca.iter().map(std::fs::read).collect::<Result<Vec<_>, _>>()?;
        let tls = SharedTlsProvider::new(NodeTlsProvider::new(&ca, options.tls_handshake_timeout)?);
        let engine = Engine::builder()
            .with_tls_provider(tls)
            .with_pooling_allocator(false)
            .with_allowed_host_paths(options.dirs.iter().map(|(host, _)| PathBuf::from(host)))
            .with_socket_policy(Arc::new(socket_policy(options)))
            .build()?;

        // The workload, resolved against the plugin.
        let plugin: Arc<dyn HostPlugin> = Arc::new(plugin(options, cluster));
        let plugins = HashMap::from([(PLUGIN_ID, plugin)]);
        let resolved = engine
            .initialize_workload("jco-node-run", workload(options, bytes))
            .await?
            .resolve(Some(&plugins), &Default::default(), &HostRef::detached(), &Default::default())
            .await?;
        let id = resolved
            .components()
            .read_owned()
            .await
            .keys()
            .next()
            .cloned()
            .context("the workload resolved without its component")?;
        let pre = resolved.instantiate_pre(&id).await?;
        let mut store = resolved.new_store(&id).await?;

        // Give the guest this process's standard streams, keeping the filesystem and network
        // state the workload resolved with. As Jco's WASI shim does, the guest starts where its
        // process.cwd() says it is.
        let mut cli = WasiCtxBuilder::new();
        let environment: Vec<(&str, &str)> =
            options.environment.iter().map(|(key, value)| (key.as_str(), value.as_str())).collect();
        cli.envs(&environment).args(&options.identity.argv).inherit_stdio();
        if let Some(cwd) = options.identity.cwd.to_str() {
            cli.initial_cwd(cwd);
        }
        *store.data_mut().active_ctx.ctx.cli() = std::mem::take(cli.build().cli());

        let instance = pre.instantiate_async(&mut store).await?;
        let pump = Pump::attach_if_bound(&mut store, &instance)?;
        Ok(Self { store, instance, pump })
    }

    /// Find an export by name: `run` for a function of the world, `ns:pkg/iface@1.0.0#fn` for a
    /// function of an exported interface.
    fn export(&mut self, name: &str) -> anyhow::Result<Func> {
        let index = match name.split_once('#') {
            Some((interface, function)) => {
                let parent = self
                    .instance
                    .get_export_index(&mut self.store, None, interface)
                    .with_context(|| format!("the component does not export {interface}"))?;
                self.instance.get_export_index(&mut self.store, Some(&parent), function)
            }
            None => self.instance.get_export_index(&mut self.store, None, name),
        }
        .with_context(|| format!("the component does not export {name}"))?;
        self.instance.get_func(&mut self.store, index).with_context(|| format!("{name} is not a function"))
    }

    /// The export `name` with `args` lowered to its parameter types, and how many results it has.
    fn prepare(&mut self, name: &str, args: &[Value]) -> anyhow::Result<(Func, Vec<Val>, usize)> {
        let func = self.export(name)?;
        let ty = func.ty(&self.store);
        let types: Vec<_> = ty.params().collect();
        if types.len() != args.len() {
            bail!("{name} takes {} arguments, {} given", types.len(), args.len());
        }
        let params = args
            .iter()
            .zip(&types)
            .map(|(value, (param, ty))| from_json(value, ty).with_context(|| format!("argument {param}")))
            .collect::<anyhow::Result<_>>()?;
        Ok((func, params, ty.results().len()))
    }

    /// Call an export, after delivering the callbacks that are already due so that it sees
    /// their effects.
    pub(crate) async fn call(&mut self, name: &str, args: &[Value]) -> Result<Value, Stop> {
        while let Some(job) = self.pump.as_mut().and_then(Pump::try_next) {
            self.deliver(job).await?;
        }
        let (func, params, result_count) = self.prepare(name, args).map_err(Stop::Trap)?;
        let mut results = vec![Val::Bool(false); result_count];
        func.call_async(&mut self.store, &params, &mut results).await.map_err(anyhow::Error::from)?;
        match results.first() {
            Some(value) => to_json(value).map_err(Stop::Trap),
            None => Ok(Value::Null),
        }
    }

    /// The next callback to deliver; pending forever for a component without any.
    pub(crate) async fn next_job(&mut self) -> Option<Job> {
        match self.pump.as_mut() {
            Some(pump) => pump.next().await,
            None => std::future::pending().await,
        }
    }

    pub(crate) async fn deliver(&mut self, job: Job) -> Result<(), Stop> {
        // Jobs come only from the pump, so there is one whenever this is reached.
        let Some(pump) = self.pump.as_mut() else { return Ok(()) };
        Ok(pump.deliver(&mut self.store, job).await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes_wrap_as_node_exits() {
        let same = |code: i32, expected: u8| format!("{:?}", status(code)) == format!("{:?}", ExitCode::from(expected));
        assert!(same(0, 0));
        assert!(same(3, 3));
        assert!(same(255, 255));
        assert!(same(256, 0));
        assert!(same(257, 1));
        assert!(same(-1, 255));
        assert!(same(-2, 254));
    }

    #[test]
    fn an_exit_is_told_from_a_trap() {
        let exit = Stop::from(anyhow::Error::from(I32Exit(-1)));
        assert!(matches!(exit, Stop::Exit(-1)));
        assert_eq!(format!("{:?}", exit.status()), format!("{:?}", ExitCode::from(255)));

        // Wrapped in context, as a call through the pump hands it back.
        let wrapped = Stop::from(anyhow::Error::from(I32Exit(4)).context("delivering a timer"));
        assert!(matches!(wrapped, Stop::Exit(4)));

        let trap = Stop::from(anyhow::anyhow!("unreachable"));
        assert_eq!(format!("{:?}", trap.status()), format!("{:?}", ExitCode::from(TRAPPED)));
    }
}
