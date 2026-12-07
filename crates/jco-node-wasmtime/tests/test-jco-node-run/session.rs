//! Run one component instance in a wasmCloud workload.

use std::{collections::HashMap, process::ExitCode, sync::Arc};

use anyhow::{Context as _, bail};
use jco_node_wasmtime::{
    Capability, JcoNode, PLUGIN_ID,
    plugin::{DENY_KEY, PACKAGE_VERSION},
};
use serde_json::Value;
use wash_runtime::{
    engine::{Engine, ctx::SharedCtx},
    host::HostRef,
    plugin::HostPlugin,
    types::{Component, LocalResources, Workload},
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

/// The process exit status for a guest's exit code: the low eight bits kept by the operating system.
pub(crate) fn status(code: i32) -> ExitCode {
    ExitCode::from((code & 0xff) as u8)
}

/// How a call into the guest ended, other than by returning.
pub(crate) enum Stop {
    /// The guest exited, through WASI.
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
    let mut interface = WitInterface::from(format!("jco:node/{listed},types@{PACKAGE_VERSION}").as_str());
    interface.config.insert(DENY_KEY.to_owned(), denied.join(","));
    interface
}

/// Build the workload containing the component and its configured grants.
fn workload(options: &Options, bytes: Vec<u8>) -> Workload {
    Workload {
        name: "test-jco-node-run".into(),
        namespace: "default".into(),
        annotations: HashMap::new(),
        owner: None,
        service: None,
        volumes: Vec::new(),
        host_interfaces: vec![interfaces(&options.grants)],
        components: vec![Component {
            name: "component".into(),
            bytes: bytes.into(),
            local_resources: LocalResources { environment: options.environment.clone(), ..Default::default() },
            ..Default::default()
        }],
    }
}

impl Session {
    pub(crate) async fn start(options: &Options) -> anyhow::Result<Self> {
        let path = &options.component;
        let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
        let engine = Engine::builder().with_pooling_allocator(false).build()?;
        let plugin: Arc<dyn HostPlugin> = Arc::new(JcoNode::new().with_limits(options.limits.clone()));
        let plugins = HashMap::from([(PLUGIN_ID, plugin)]);
        let resolved = engine
            .initialize_workload("test-jco-node-run", workload(options, bytes))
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

        // Replace only the WASI CLI context so the workload keeps its other WASI settings.
        let environment: Vec<_> =
            options.environment.iter().map(|(key, value)| (key.as_str(), value.as_str())).collect();
        let mut cli = WasiCtxBuilder::new();
        cli.envs(&environment).inherit_stdio();
        *store.data_mut().active_ctx.ctx.cli() = std::mem::take(cli.build().cli());

        let instance = pre.instantiate_async(&mut store).await?;
        Ok(Self { store, instance })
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

    /// Call an export and convert its result back to JSON.
    pub(crate) async fn call(&mut self, name: &str, args: &[Value]) -> Result<Value, Stop> {
        let (func, params, result_count) = self.prepare(name, args).map_err(Stop::Trap)?;
        let mut results = vec![Val::Bool(false); result_count];
        func.call_async(&mut self.store, &params, &mut results).await.map_err(anyhow::Error::from)?;
        match results.first() {
            Some(value) => to_json(value).map_err(Stop::Trap),
            None => Ok(Value::Null),
        }
    }
}
