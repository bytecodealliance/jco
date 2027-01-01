//! Host implementations of the interfaces.

mod color;
pub mod console;
pub mod crypto_kdf;
mod number;
pub mod web_crypto;
pub mod zlib;

/// Refuse a host function's call unless `capability` was granted, with the error Jco's default
/// provider raises for that interface. For functions returning `wasmtime::Result<Result<_, E>>`
/// where `E: From<Denied>`.
macro_rules! require {
    ($view:expr, $capability:expr) => {
        if let Err(denied) = $view.ctx.grants.require($capability) {
            return Ok(Err(denied.into()));
        }
    };
}

pub(crate) use require;
