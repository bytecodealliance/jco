//! Integration with an embedder's Wasmtime store.

use std::sync::Arc;

use wasmtime::component::{Linker, ResourceTable};
use wasmtime_wasi::{WasiCtx, WasiCtxView, WasiView};
use wasmtime_wasi_tls::{WasiTlsCtx, WasiTlsCtxView, WasiTlsView};

use crate::{InstanceTemplate, NodeView, plugin::link_node_interfaces, state::NodeInstance};

/// Per-store state for `jco:node`, WASI Preview 2 and WASI TLS.
/// Larger stores can expose these same fields through a [`NodeView`].
pub struct NodeCtx {
    pub table: ResourceTable,
    pub wasi: WasiCtx,
    pub tls: WasiTlsCtx,
    pub node: Arc<NodeInstance>,
}

impl NodeCtx {
    /// Create fresh Node state for a store.
    pub fn new(template: &InstanceTemplate, wasi: WasiCtx, tls: WasiTlsCtx) -> Self {
        Self { table: ResourceTable::new(), wasi, tls, node: NodeInstance::new(template) }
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

/// Link the Node interfaces into an embedder's store.
///
/// Register WASI Preview 2 on the same linker and use its resource table in the view.
/// Each call checks the grants of the instance in the calling store.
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
    link_node_interfaces(linker, view)
}
