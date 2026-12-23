//! `jco:node/zlib`: the interface of Node's zlib, Brotli and Zstandard bindings, behaving as
//! `src/node_zlib.cc` and the synchronous half of `lib/zlib.js` do (v24).
//!
//! The guest validates option types; ranges, defaults, flush handling, multi-member gzip and
//! error shapes are Node's and live here, over the `zlib-rs` and `brotli` crates and
//! `libzstd`. Compressed bytes can differ from Node's, since the implementations differ;
//! what each decompressor accepts and how each failure reads do not.
//!
//! In Node an oversized request costs the caller's own process. Here it would cost the host, so
//! what one call may produce, what one stream may allocate and how many streams one instance
//! holds open are bounded whatever the options say, and the work itself runs off the async
//! workers.

mod brotli;
mod deflate;
mod engine;
mod zstd;

use deflate::crc32;
pub(crate) use engine::OpenEngines;
pub use engine::ZlibEngine;
use engine::{claim, open};
use wasmtime::component::Resource;

use crate::{
    NodeCtxView,
    bindings::jco::node::zlib::{Algorithm, Errno, Error, Host, Options, Output},
    errno::NodeError,
    hosts::{number::to_js_string, require},
    state::Capability,
};

type ZlibResult<T> = wasmtime::Result<Result<T, Error>>;

/// `buffer.constants.MAX_LENGTH` on 64-bit Node 24.
const MAX_LENGTH: f64 = 9_007_199_254_740_991.0;
const DEFAULT_CHUNK: f64 = 16_384.0;
const MIN_CHUNK: f64 = 64.0;

/// Checksumming this much is quicker than handing the work to another thread.
const INLINE_CHECKSUM: usize = 64 << 10;

fn error(name: &str, code: &str, message: impl Into<String>) -> Error {
    NodeError::coded(name, code, message).into()
}

/// A failure of the compression library itself, which Node reports with its errno.
fn compression_error(message: impl Into<String>, code: impl Into<String>, errno: i64) -> Error {
    Error {
        name: "Error".into(),
        message: message.into(),
        code: Some(code.into()),
        errno: Some(Errno::Number(errno)),
        syscall: None,
    }
}

fn initialization_failed() -> Error {
    error("Error", "ERR_ZLIB_INITIALIZATION_FAILED", "Initialization failed")
}

fn closed() -> Error {
    error("Error", "ERR_ASSERTION", "zlib binding closed")
}

/// `String(number)` as JavaScript prints it, with Node's separators for large integers.
fn js_number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if value.fract() != 0.0 || value.abs() >= 1e21 {
        return to_js_string(value);
    }
    let digits = format!("{}", value.abs() as u128);
    let digits = if value.abs() > 4_294_967_296.0 {
        // `addNumericalSeparator` groups by threes from the right with underscores.
        let mut grouped = String::new();
        for (index, digit) in digits.chars().enumerate() {
            if index > 0 && (digits.len() - index) % 3 == 0 {
                grouped.push('_');
            }
            grouped.push(digit);
        }
        grouped
    } else {
        digits
    };
    if value < 0.0 { format!("-{digits}") } else { digits }
}

fn out_of_range(name: &str, range: &str, received: f64) -> Error {
    error(
        "RangeError",
        "ERR_OUT_OF_RANGE",
        format!("The value of \"{name}\" is out of range. It must be {range}. Received {}", js_number(received)),
    )
}

/// `checkRangesOrGetDefault` from `lib/zlib.js`.
fn ranged(value: Option<f64>, name: &str, lower: f64, upper: f64, default: f64) -> Result<f64, Error> {
    let Some(value) = value else { return Ok(default) };
    if value.is_nan() {
        return Ok(default);
    }
    if value.is_infinite() {
        return Err(out_of_range(name, "a finite number", value));
    }
    if value < lower || value > upper {
        let upper = js_number(upper);
        return Err(out_of_range(name, &format!(">= {} and <= {upper}", js_number(lower)), value));
    }
    Ok(value)
}

/// A family's flush kinds: they count up from zero to `max`, and a stream writes with one and
/// ends with another unless the options say otherwise.
#[derive(Clone, Copy)]
struct FlushKinds {
    max: i32,
    write: i32,
    finish: i32,
}

/// How far one call into a stream got.
struct Step {
    consumed: usize,
    produced: usize,
}

/// One native compression or decompression stream, whatever library is behind it.
trait Stream: Send {
    /// Take what fits of `input` and fill what there is to fill of `output`.
    fn step(&mut self, input: &[u8], output: &mut [u8], flush: i32) -> Result<Step, Error>;

    /// Start over with the parameters and dictionary the stream was opened with.
    fn reset(&mut self) -> Result<(), Error>;

    /// Change the level and strategy mid-stream, returning what that flushes out, a `chunk` at
    /// a time.
    fn params(&mut self, _level: i32, _strategy: i32, _chunk: &mut [u8]) -> Result<Vec<u8>, Error> {
        Err(error("TypeError", "ERR_INVALID_ARG_TYPE", "params is only supported by zlib streams"))
    }
}

/// `+key`, as `lib/zlib.js` reads the name of a parameter.
fn key_number(key: &str) -> Option<f64> {
    let text = key.trim();
    if text.is_empty() {
        return Some(0.0);
    }
    // Rust also reads the spellings of infinity and NaN, which are no JavaScript numbers.
    if text.bytes().any(|byte| byte.is_ascii_alphabetic() && !byte.eq_ignore_ascii_case(&b'e')) {
        return None;
    }
    text.parse().ok()
}

/// Numeric parameter keys, rejected the way `lib/zlib.js` rejects them: it looks each up in an
/// array of `max + 1` unset slots, which only a whole number in range, seen once, finds unset.
fn parameters(options: &Options, max: f64, code: &str, family: &str) -> Result<Vec<(u32, u32)>, Error> {
    let mut seen: Vec<(u32, u32)> = Vec::new();
    for (key, value) in options.params.iter().flatten() {
        let number = key_number(key).filter(|number| number.fract() == 0.0 && (0.0..=max).contains(number));
        match number.map(|number| number as u32) {
            // The native side stores each value in a `uint32_t`.
            Some(number) if seen.iter().all(|(seen, _)| *seen != number) => seen.push((number, *value as i64 as u32)),
            _ => return Err(error("RangeError", code, format!("{key} is not a valid {family} parameter"))),
        }
    }
    Ok(seen)
}

impl Host for NodeCtxView<'_> {
    async fn compress(&mut self, algorithm: Algorithm, data: Vec<u8>, options: Options) -> ZlibResult<Output> {
        require!(self, Capability::Zlib);
        // Compression is CPU-bound, so it runs off the async workers.
        let limits = self.ctx.limits.zlib.clone();
        Ok(tokio::task::spawn_blocking(move || open(algorithm, &options, &limits)?.finish(&data)).await?)
    }

    async fn crc32(&mut self, data: Vec<u8>, value: u32) -> ZlibResult<u32> {
        require!(self, Capability::Zlib);
        if data.len() <= INLINE_CHECKSUM {
            return Ok(Ok(crc32(&data, value)));
        }
        Ok(Ok(tokio::task::spawn_blocking(move || crc32(&data, value)).await?))
    }

    async fn open(&mut self, algorithm: Algorithm, options: Options) -> ZlibResult<Resource<ZlibEngine>> {
        require!(self, Capability::Zlib);
        let limits = &self.ctx.limits.zlib;
        let engine = claim(self.ctx).and_then(|slot| Ok(open(algorithm, &options, limits)?.streaming(slot)));
        match engine {
            Ok(engine) => Ok(Ok(self.table.push(ZlibEngine(Some(engine)))?)),
            Err(error) => Ok(Err(error)),
        }
    }
}

#[cfg(test)]
mod tests;
