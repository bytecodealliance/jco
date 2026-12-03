//! Integration with an embedder's Wasmtime store.

use std::sync::Arc;

use wasmtime::component::{Linker, Resource, ResourceTable};
use wasmtime_wasi::{
    WasiCtx, WasiCtxView, WasiView,
    p2::{DynInputStream, DynOutputStream, DynPollable, IoError},
    sockets::{WasiSockets, WasiSocketsCtxView},
};
use wasmtime_wasi_tls::{
    WasiTlsCtx, WasiTlsCtxView, WasiTlsView,
    p2::{HostClientConnection, HostClientHandshake, HostFutureClientStreams, bindings::types},
};

use crate::{
    Capability, InstanceTemplate, NodeView,
    plugin::{NodeData, link_jco_sockets_network, link_node_interfaces},
    state::NodeInstance,
};

/// Per-store state for `jco:node`, WASI Preview 2 and WASI TLS.
/// Larger stores can expose these same fields through a [`NodeView`].
pub struct NodeCtx {
    pub table: ResourceTable,
    pub wasi: WasiCtx,
    pub tls: WasiTlsCtx,
    pub node: Arc<NodeInstance>,
}

impl NodeCtx {
    /// Create fresh process state and a callback queue. Configure accessible directories in
    /// `template.fs_roots`; the default grants no filesystem access.
    pub fn new(template: &InstanceTemplate, wasi: WasiCtx, tls: WasiTlsCtx) -> Self {
        Self { table: ResourceTable::new(), wasi, tls, node: NodeInstance::new(template, Default::default()) }
    }

    /// Borrow the Node and WASI state for a host call.
    pub fn view(&mut self) -> NodeView<'_> {
        NodeView { table: &mut self.table, wasi: &mut self.wasi, tls: &mut self.tls, node: self.node.clone() }
    }
}

impl WasiView for NodeCtx {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView { ctx: &mut self.wasi, table: &mut self.table }
    }
}

impl WasiTlsView for NodeCtx {
    fn tls(&mut self) -> WasiTlsCtxView<'_> {
        WasiTlsCtxView { ctx: &mut self.tls, table: &mut self.table }
    }
}

/// Link the Node interfaces and Jco's WASI TLS and socket extensions. Register WASI Preview 2
/// on the same linker and use its resource table in the view. Each call checks the grants
/// of the instance in the calling store.
///
/// ```no_run
/// use jco_node_wasmtime::{Capability, InstanceTemplate, NodeCtx, add_to_linker};
/// use wasmtime::{Engine, Store, component::Linker};
/// use wasmtime_wasi::WasiCtx;
/// use wasmtime_wasi_tls::WasiTlsCtxBuilder;
///
/// # fn main() -> anyhow::Result<()> {
/// jco_node_wasmtime::init_crypto();
/// let engine = Engine::default();
/// let mut linker = Linker::new(&engine);
/// let mut config = InstanceTemplate::default();
/// config.grants.grant(Capability::Console);
/// wasmtime_wasi::p2::add_to_linker_async(&mut linker)?;
/// add_to_linker(&mut linker, NodeCtx::view)?;
/// let wasi = WasiCtx::builder().inherit_stdout().build();
/// let state = NodeCtx::new(&config, wasi, WasiTlsCtxBuilder::new().build());
/// let mut store = Store::new(&engine, state);
/// // Instantiate the component with linker.instantiate_async(&mut store, &component).
/// # Ok(())
/// # }
/// ```
pub fn add_to_linker<T: Send + 'static>(
    linker: &mut Linker<T>,
    view: fn(&mut T) -> NodeView<'_>,
) -> anyhow::Result<()> {
    link_node_interfaces(linker, view)?;
    let mut options = wasmtime_wasi_tls::p2::LinkOptions::default();
    options.tls(true);
    wasmtime_wasi_tls::p2::bindings::types::add_to_linker::<_, NodeData>(linker, &options, view)?;
    linker.instance("wasi:tls/types@0.2.0-draft")?.func_wrap("is-available", move |mut store, (): ()| {
        Ok((view(store.data_mut()).node.allows(Capability::Tls),))
    })?;
    link_jco_sockets_network::<_, WasiSockets>(linker, move |state| {
        let node = view(state);
        WasiSocketsCtxView { table: node.table, ctx: node.wasi.sockets() }
    })
}

// The standalone linker can serve stores with different grants. Dispatch WASI TLS through
// the calling store's grant, including calls made directly through the draft interface.

impl NodeView<'_> {
    fn granted_tls(&mut self) -> wasmtime::Result<WasiTlsCtxView<'_>> {
        self.node.require(Capability::Tls)?;
        Ok(WasiTlsCtxView { table: self.table, ctx: self.tls })
    }
}

impl types::Host for NodeView<'_> {}

impl types::HostClientHandshake for NodeView<'_> {
    fn new(
        &mut self,
        server_name: String,
        input: Resource<DynInputStream>,
        output: Resource<DynOutputStream>,
    ) -> wasmtime::Result<Resource<HostClientHandshake>> {
        self.granted_tls()?.new(server_name, input, output)
    }

    fn finish(&mut self, handle: Resource<HostClientHandshake>) -> wasmtime::Result<Resource<HostFutureClientStreams>> {
        self.granted_tls()?.finish(handle)
    }

    fn drop(&mut self, handle: Resource<HostClientHandshake>) -> wasmtime::Result<()> {
        types::HostClientHandshake::drop(&mut self.granted_tls()?, handle)
    }
}

impl types::HostFutureClientStreams for NodeView<'_> {
    fn subscribe(&mut self, handle: Resource<HostFutureClientStreams>) -> wasmtime::Result<Resource<DynPollable>> {
        self.granted_tls()?.subscribe(handle)
    }

    fn get(
        &mut self,
        handle: Resource<HostFutureClientStreams>,
    ) -> wasmtime::Result<
        Option<
            Result<
                Result<
                    (Resource<HostClientConnection>, Resource<DynInputStream>, Resource<DynOutputStream>),
                    Resource<IoError>,
                >,
                (),
            >,
        >,
    > {
        self.granted_tls()?.get(handle)
    }

    fn drop(&mut self, handle: Resource<HostFutureClientStreams>) -> wasmtime::Result<()> {
        types::HostFutureClientStreams::drop(&mut self.granted_tls()?, handle)
    }
}

impl types::HostClientConnection for NodeView<'_> {
    fn close_output(&mut self, handle: Resource<HostClientConnection>) -> wasmtime::Result<()> {
        self.granted_tls()?.close_output(handle)
    }

    fn drop(&mut self, handle: Resource<HostClientConnection>) -> wasmtime::Result<()> {
        types::HostClientConnection::drop(&mut self.granted_tls()?, handle)
    }
}
