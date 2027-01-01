//! `jco:node@0.1.0`, the contract behind Jco's Node.js builtin support, for Wasmtime embeddings,
//! and `jco:wintertc/crypto@0.1.0`, the Web Crypto that jco-std's WinterTC APIs leave to the host.
//!
//! Like `wasmtime-wasi`, this is a library for an existing embedding, not a runtime of its own:
//! keep a [`NodeCtx`] in the store, implement [`NodeView`], and call [`add_to_linker`].

// The interfaces' error types are the records WIT generates (a Node error's name, message, code,
// errno, syscall, ...), returned to the guest as they are; boxing them would only add a
// conversion at every host function.
#![allow(clippy::result_large_err)]

mod ctx;
pub mod errno;
pub mod hosts;
pub mod limits;
pub mod state;

pub use ctx::{NodeCtx, NodeCtxView, NodeView, add_to_linker};
pub use hosts::crypto_kdf::KdfPool;
pub use limits::Limits;
pub use state::{Capability, Grants};

pub mod bindings {
    wasmtime::component::bindgen!({
        path: "wit",
        world: "imports",
        imports: { default: async | trappable },
        with: {
            "jco:node/zlib.engine": crate::hosts::zlib::ZlibEngine,
            "jco:wintertc/crypto.key": crate::hosts::web_crypto::Key,
        },
    });
}
