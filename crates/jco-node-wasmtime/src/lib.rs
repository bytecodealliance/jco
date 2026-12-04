//! The host side of `jco:node@0.1.0`, the contract behind Jco's Node.js builtin support, on Wasmtime.
//! See [`add_to_linker`] for standalone stores or [`JcoNode`] for wasmCloud.

// The interfaces' error types are the records WIT generates (a Node error's name, message, code,
// errno, syscall, ...), returned to the guest as they are; boxing them would only add a
// conversion at every host function.
#![allow(clippy::result_large_err)]

mod embed;
pub mod errno;
pub mod hosts;
pub mod limits;
pub mod plugin;
pub mod state;

pub use embed::{NodeCtx, add_to_linker};
pub use limits::Limits;
pub use plugin::NodeView;
pub use plugin::{JcoNode, PLUGIN_ID};
pub use state::InstanceTemplate;
pub use state::{Capability, Grants};
/// Select the host's rustls provider before constructing WASI TLS contexts.
/// Embedders that already installed their own provider can skip this call.
pub use wash_runtime::init_crypto;

pub mod bindings {
    wash_runtime::wasmtime::component::bindgen!({
        path: "wit",
        world: "imports",
        wasmtime_crate: wash_runtime::wasmtime,
        imports: { default: async | trappable },
    });
}
