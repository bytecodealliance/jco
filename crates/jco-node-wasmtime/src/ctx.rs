//! Integration with an embedder's Wasmtime store.

use wasmtime::component::{HasData, Linker, ResourceTable};
use wasmtime_wasi::WasiCtx;

use crate::{
    Grants, KdfPool, Limits,
    bindings::jco::{node, wintertc},
    hosts::zlib::OpenEngines,
};

/// Per-store state for `jco:node` and `jco:wintertc/crypto`.
///
/// The default grants nothing: every interface links, and refuses its calls.
#[derive(Debug, Clone, Default)]
pub struct NodeCtx {
    pub grants: Grants,
    pub limits: Limits,
    pub kdf_pool: KdfPool,
    pub(crate) zlib_engines: OpenEngines,
    /// How many `jco:wintertc/crypto` keys the guest holds.
    pub(crate) web_crypto_keys: usize,
}

impl NodeCtx {
    /// Create the state for a store whose guest may use the interfaces in `grants`.
    pub fn new(grants: Grants) -> Self {
        Self { grants, ..Self::default() }
    }

    /// Override the limits applied to the guest's calls.
    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self
    }

    /// Run the guest's key derivations in `pool` instead of the one the process shares.
    pub fn with_kdf_pool(mut self, pool: KdfPool) -> Self {
        self.kdf_pool = pool;
        self
    }
}

/// Provides access to the [`NodeCtx`] inside the `T` of an embedder's `Store<T>`.
///
/// ```
/// use jco_node_wasmtime::{NodeCtx, NodeCtxView, NodeView};
/// use wasmtime::component::ResourceTable;
/// use wasmtime_wasi::{WasiCtx, WasiCtxView, WasiView};
///
/// struct State {
///     table: ResourceTable,
///     wasi: WasiCtx,
///     node: NodeCtx,
/// }
///
/// impl WasiView for State {
///     fn ctx(&mut self) -> WasiCtxView<'_> {
///         WasiCtxView { ctx: &mut self.wasi, table: &mut self.table }
///     }
/// }
///
/// impl NodeView for State {
///     fn node(&mut self) -> NodeCtxView<'_> {
///         NodeCtxView { ctx: &mut self.node, wasi: &mut self.wasi, table: &mut self.table }
///     }
/// }
/// ```
pub trait NodeView: Send {
    /// Borrow the state the interfaces' calls run against.
    fn node(&mut self) -> NodeCtxView<'_>;
}

/// The state returned from [`NodeView::node`].
pub struct NodeCtxView<'a> {
    pub ctx: &'a mut NodeCtx,
    /// The guest's WASI state, whose standard streams and environment `console` uses.
    pub wasi: &'a mut WasiCtx,
    /// The table holding the guest's WASI resources.
    pub table: &'a mut ResourceTable,
}

/// Marker selecting [`NodeCtxView`] as the data host functions receive.
struct Node;

impl HasData for Node {
    type Data<'a> = NodeCtxView<'a>;
}

/// Add the supported `jco:node` interfaces, and `jco:wintertc/crypto`, to an embedder's linker.
///
/// The functions are async, so instantiate and call components with Wasmtime's async methods.
/// Other imports, WASI included, are the embedder's to link.
/// Each call checks the grants of the calling store.
pub fn add_to_linker<T: NodeView + 'static>(linker: &mut Linker<T>) -> wasmtime::Result<()> {
    node::console::add_to_linker::<_, Node>(linker, T::node)?;
    node::crypto_kdf::add_to_linker::<_, Node>(linker, T::node)?;
    node::zlib::add_to_linker::<_, Node>(linker, T::node)?;
    wintertc::crypto::add_to_linker::<_, Node>(linker, T::node)?;
    Ok(())
}
