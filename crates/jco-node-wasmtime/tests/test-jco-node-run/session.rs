//! Run one component instance in a plain Wasmtime store.

use std::process::ExitCode;

use anyhow::{Context as _, bail};
use jco_node_wasmtime::{NodeCtx, NodeCtxView, NodeView, add_to_linker};
use serde_json::Value;
use wasmtime::{
    Engine, Store,
    component::{Component, Func, Instance, Linker, ResourceTable, Val},
};
use wasmtime_wasi::{I32Exit, WasiCtx, WasiCtxBuilder, WasiCtxView, WasiView};
use wasmtime_wasi_http::{
    WasiHttpCtx, WasiHttpCtxView, WasiHttpView, default_hooks, p2::add_only_http_to_linker_async,
};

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

/// The store's state, as an embedder would write it.
struct State {
    table: ResourceTable,
    wasi: WasiCtx,
    http: WasiHttpCtx,
    node: NodeCtx,
}

impl WasiView for State {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView { ctx: &mut self.wasi, table: &mut self.table }
    }
}

impl WasiHttpView for State {
    fn http(&mut self) -> WasiHttpCtxView<'_> {
        WasiHttpCtxView { hooks: default_hooks(), table: &mut self.table, ctx: &mut self.http }
    }
}

impl NodeView for State {
    fn node(&mut self) -> NodeCtxView<'_> {
        NodeCtxView { ctx: &mut self.node, wasi: &mut self.wasi, table: &mut self.table }
    }
}

/// A live instance and the means to call it.
pub(crate) struct Session {
    store: Store<State>,
    instance: Instance,
}

impl Session {
    pub(crate) async fn start(options: &Options) -> anyhow::Result<Self> {
        let path = &options.component;
        let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
        let engine = Engine::default();
        let component = Component::new(&engine, bytes)?;

        let mut linker = Linker::new(&engine);
        wasmtime_wasi::p2::add_to_linker_async(&mut linker)?;
        // The JavaScript engine imports WASI HTTP whether or not a fixture uses it.
        add_only_http_to_linker_async(&mut linker)?;
        add_to_linker(&mut linker)?;

        let environment: Vec<_> = options.environment.iter().collect();
        let state = State {
            table: ResourceTable::new(),
            wasi: WasiCtxBuilder::new().envs(&environment).inherit_stdio().build(),
            http: WasiHttpCtx::new(),
            node: NodeCtx::new(options.grants.iter().copied().collect()).with_limits(options.limits.clone()),
        };
        let mut store = Store::new(&engine, state);
        let instance = linker.instantiate_async(&mut store, &component).await?;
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
