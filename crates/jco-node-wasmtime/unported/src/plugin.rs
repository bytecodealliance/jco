//! What host functions run against, and the link for Jco's `wasi:sockets/network@0.2.10`.

use std::sync::Arc;

use wash_runtime::wasmtime::component::{HasData, Linker, ResourceTable, ResourceType};

use crate::state::NodeInstance;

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
