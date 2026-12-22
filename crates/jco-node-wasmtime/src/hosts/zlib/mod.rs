//! `jco:node/zlib`: Node's zlib, Brotli and Zstandard bindings, ported from `src/node_zlib.cc`
//! and the synchronous half of `lib/zlib.js` (v24).
//!
//! The guest validates option types; ranges, defaults, flush handling, multi-member gzip and
//! error shapes are Node's and live here, over a C-API zlib (`libz-rs-sys`), the `brotli` crate
//! and `libzstd`. Compressed bytes can differ from Node's, since the implementations differ;
//! what each decompressor accepts and how each failure reads do not.
//!
//! In Node an oversized request costs the caller's own process. Here it would cost the host, so
//! what one call may produce, what one stream may allocate and how many streams one instance
//! holds open are bounded whatever the options say, and the work itself runs off the async
//! workers.

// Copyright Joyent, Inc. and other Node contributors.
//
// Permission is hereby granted, free of charge, to any person obtaining a
// copy of this software and associated documentation files (the
// "Software"), to deal in the Software without restriction, including
// without limitation the rights to use, copy, modify, merge, publish,
// distribute, sublicense, and/or sell copies of the Software, and to permit
// persons to whom the Software is furnished to do so, subject to the
// following conditions:
//
// The above copyright notice and this permission notice shall be included
// in all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
// OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
// MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
// NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
// OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
// USE OR OTHER DEALINGS IN THE SOFTWARE.

mod brotli;
mod deflate;
mod zstd;

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use libz_rs_sys as z;
use wasmtime::component::Resource;

use crate::{
    NodeCtx, NodeCtxView,
    bindings::jco::node::zlib::{Algorithm, Errno, Error, Host, HostEngine, Options, Output},
    errno::NodeError,
    hosts::{number::to_js_string, require},
    limits::ZlibLimits,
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

#[derive(Clone, Copy)]
enum Family {
    Zlib(deflate::Mode),
    Brotli { encode: bool },
    Zstd { compress: bool },
}

fn family(algorithm: Algorithm) -> Family {
    use deflate::Mode;

    match algorithm {
        Algorithm::Deflate => Family::Zlib(Mode::Deflate),
        Algorithm::Inflate => Family::Zlib(Mode::Inflate),
        Algorithm::Gzip => Family::Zlib(Mode::Gzip),
        Algorithm::Gunzip => Family::Zlib(Mode::Gunzip),
        Algorithm::Deflateraw => Family::Zlib(Mode::DeflateRaw),
        Algorithm::Inflateraw => Family::Zlib(Mode::InflateRaw),
        Algorithm::Unzip => Family::Zlib(Mode::Unzip),
        Algorithm::Brotlicompress => Family::Brotli { encode: true },
        Algorithm::Brotlidecompress => Family::Brotli { encode: false },
        Algorithm::Zstdcompress => Family::Zstd { compress: true },
        Algorithm::Zstddecompress => Family::Zstd { compress: false },
    }
}

/// A family's flush kinds: they count up from zero to `max`, and a stream writes with one and
/// ends with another unless the options say otherwise.
#[derive(Clone, Copy)]
struct FlushKinds {
    max: i32,
    write: i32,
    finish: i32,
}

/// What `ZlibBase` keeps from the options, the same for every family.
#[derive(Clone, Copy)]
struct Settings {
    chunk: usize,
    flush: i32,
    finish: i32,
    max_flush: i32,
    max_output: usize,
    /// The most the host lets one call hand back, whatever the options say.
    ceiling: usize,
    reject_garbage: bool,
}

fn settings(options: &Options, kinds: FlushKinds, limits: &ZlibLimits) -> Result<Settings, Error> {
    let chunk = match options.chunk_size {
        Some(chunk) if chunk.is_infinite() => return Err(out_of_range("options.chunkSize", "a finite number", chunk)),
        Some(chunk) if chunk < MIN_CHUNK => return Err(out_of_range("options.chunkSize", ">= 64", chunk)),
        // Node allocates the chunk next, and this is how a `Buffer` that cannot exist fails.
        Some(chunk) if chunk > MAX_LENGTH => {
            return Err(out_of_range("size", &format!(">= 0 && <= {MAX_LENGTH}"), chunk));
        }
        Some(chunk) if !chunk.is_nan() => chunk,
        _ => DEFAULT_CHUNK,
    };
    let max = f64::from(kinds.max);
    let max_output = ranged(options.max_output_length, "options.maxOutputLength", 1.0, MAX_LENGTH, MAX_LENGTH)?;
    Ok(Settings {
        chunk: (chunk as usize).min(limits.max_chunk),
        flush: ranged(options.flush, "options.flush", 0.0, max, f64::from(kinds.write))? as i32,
        finish: ranged(options.finish_flush, "options.finishFlush", 0.0, max, f64::from(kinds.finish))? as i32,
        max_flush: kinds.max,
        max_output: (max_output as usize).min(limits.max_output),
        ceiling: limits.max_output,
        reject_garbage: options.reject_garbage_after_end == Some(true),
    })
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

/// One native stream, Node's settings for it, and what the guest has written.
struct Engine {
    stream: Box<dyn Stream>,
    settings: Settings,
    /// `_outBuffer`: where the stream writes, one chunk at a time.
    chunk: Vec<u8>,
    bytes_written: f64,
    /// Held by an engine the guest keeps open; a one-shot call's engine has none.
    slot: Option<Slot>,
}

/// One instance's claim on one of the engines it may hold open, given back when dropped.
#[derive(Debug)]
struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// How many engines one instance holds open: a count each engine's [`Slot`] shares.
#[derive(Debug, Default)]
pub(crate) struct OpenEngines(Arc<AtomicUsize>);

impl Clone for OpenEngines {
    /// A cloned [`NodeCtx`] is for another store, which has opened nothing yet.
    fn clone(&self) -> Self {
        Self::default()
    }
}

/// Claim one of the engines `ctx` may hold open, failing the way Node's bindings fail to
/// initialize when memory runs out.
fn claim(ctx: &NodeCtx) -> Result<Slot, Error> {
    // Counted before it is checked, so two calls cannot share the last place; a refused claim
    // gives its count back as the slot drops.
    let slot = Slot(Arc::clone(&ctx.zlib_engines.0));
    if slot.0.fetch_add(1, Ordering::Relaxed) >= ctx.limits.zlib.max_engines {
        return Err(initialization_failed());
    }
    Ok(slot)
}

/// The guest's handle on an engine: empty once closed, and while a call is working on it.
pub struct ZlibEngine(Option<Engine>);

fn open(algorithm: Algorithm, options: &Options, limits: &ZlibLimits) -> Result<Engine, Error> {
    let family = family(algorithm);
    let kinds = match family {
        Family::Zlib(_) => deflate::FLUSH,
        Family::Brotli { .. } => brotli::FLUSH,
        Family::Zstd { .. } => zstd::FLUSH,
    };
    let settings = settings(options, kinds, limits)?;
    let max_window_log = limits.max_window_log;
    let stream: Box<dyn Stream> = match family {
        Family::Zlib(mode) => Box::new(deflate::ZlibCodec::open(mode, options)?),
        Family::Brotli { encode } => {
            let params = parameters(options, brotli::MAX_PARAM, "ERR_BROTLI_INVALID_PARAM", "Brotli")?;
            Box::new(brotli::BrotliCodec::open(encode, params, max_window_log)?)
        }
        Family::Zstd { compress } => {
            let max = if compress { zstd::MAX_C_PARAM } else { zstd::MAX_D_PARAM };
            let params = parameters(options, max, "ERR_ZSTD_INVALID_PARAM", "zstd")?;
            let dictionary = options.dictionary.as_deref().unwrap_or_default();
            let pledged = options.pledged_src_size;
            Box::new(zstd::ZstdCodec::open(compress, &params, pledged, dictionary, max_window_log)?)
        }
    };
    Ok(Engine { stream, settings, chunk: vec![0; settings.chunk], bytes_written: 0.0, slot: None })
}

impl Engine {
    /// An engine for one of Node's stream classes, which the guest feeds a call at a time.
    ///
    /// Node checks `maxOutputLength` only where it gathers a whole result (the sync and buffer
    /// APIs, which are `compress` here); a stream hands on each chunk and never counts them. The
    /// option is still validated on opening, as Node's constructor validates it, and each call
    /// stays under the host's own ceiling.
    fn streaming(mut self, slot: Slot) -> Self {
        self.settings.max_output = self.settings.ceiling;
        self.slot = Some(slot);
        self
    }

    /// `processChunkSync`: call the stream until it leaves output space unused.
    fn run(&mut self, input: &[u8], flush: i32) -> Result<Output, Error> {
        let Settings { max_output, reject_garbage, .. } = self.settings;
        let mut offset = 0;
        let mut data = Vec::new();
        loop {
            let step = self.stream.step(&input[offset..], &mut self.chunk, flush)?;
            offset += step.consumed;
            data.extend_from_slice(&self.chunk[..step.produced]);
            if data.len() > max_output {
                return Err(error(
                    "RangeError",
                    "ERR_BUFFER_TOO_LARGE",
                    format!("Cannot create a Buffer larger than {} bytes", js_number(max_output as f64)),
                ));
            }
            if step.produced < self.chunk.len() {
                break;
            }
        }
        if reject_garbage && offset < input.len() {
            return Err(error(
                "Error",
                "ERR_TRAILING_JUNK_AFTER_STREAM_END",
                "Trailing junk found after the end of the compressed stream",
            ));
        }
        self.bytes_written += offset as f64;
        Ok(Output { data, bytes_written: self.bytes_written })
    }

    fn write(&mut self, data: &[u8]) -> Result<Output, Error> {
        self.run(data, self.settings.flush)
    }

    fn finish(&mut self, data: &[u8]) -> Result<Output, Error> {
        self.run(data, self.settings.finish)
    }

    fn flush(&mut self, kind: f64) -> Result<Output, Error> {
        // The guest checks this too, in these words; a kind outside the family's is not the
        // library's to interpret.
        let max = self.settings.max_flush;
        if kind.fract() != 0.0 || !(0.0..=f64::from(max)).contains(&kind) {
            return Err(out_of_range("kind", &format!(">= 0 and <= {max}"), kind));
        }
        self.run(&[], kind as i32)
    }

    fn params(&mut self, level: f64, strategy: f64) -> Result<Output, Error> {
        let data = self.stream.params(level as i32, strategy as i32, &mut self.chunk)?;
        Ok(Output { data, bytes_written: self.bytes_written })
    }
}

fn crc32(data: &[u8], value: u32) -> u32 {
    let mut crc = std::ffi::c_ulong::from(value);
    for chunk in data.chunks(u32::MAX as usize) {
        // SAFETY: the pointer and length describe `chunk`.
        crc = unsafe { z::crc32(crc, chunk.as_ptr(), chunk.len() as u32) };
    }
    crc as u32
}

impl NodeCtxView<'_> {
    /// Run `work` on an engine, off the async workers: compression is CPU-bound, and how long
    /// one call takes is the guest's choice. The engine goes with the work and comes back after
    /// it, so a call that is abandoned midway leaves the handle closed.
    async fn zlib_work(
        &mut self,
        handle: &Resource<ZlibEngine>,
        work: impl FnOnce(&mut Engine) -> Result<Output, Error> + Send + 'static,
    ) -> ZlibResult<Output> {
        let Some(mut engine) = self.table.get_mut(handle).ok().and_then(|engine| engine.0.take()) else {
            return Ok(Err(closed()));
        };
        let (engine, result) = tokio::task::spawn_blocking(move || {
            let result = work(&mut engine);
            (engine, result)
        })
        .await?;
        self.table.get_mut(handle)?.0 = Some(engine);
        Ok(result)
    }
}

impl HostEngine for NodeCtxView<'_> {
    async fn write(&mut self, self_: Resource<ZlibEngine>, data: Vec<u8>) -> ZlibResult<Output> {
        require!(self, Capability::Zlib);
        self.zlib_work(&self_, move |engine| engine.write(&data)).await
    }

    async fn finish(&mut self, self_: Resource<ZlibEngine>) -> ZlibResult<Output> {
        require!(self, Capability::Zlib);
        self.zlib_work(&self_, |engine| engine.finish(&[])).await
    }

    async fn flush(&mut self, self_: Resource<ZlibEngine>, kind: f64) -> ZlibResult<Output> {
        require!(self, Capability::Zlib);
        self.zlib_work(&self_, move |engine| engine.flush(kind)).await
    }

    async fn params(&mut self, self_: Resource<ZlibEngine>, level: f64, strategy: f64) -> ZlibResult<Output> {
        require!(self, Capability::Zlib);
        self.zlib_work(&self_, move |engine| engine.params(level, strategy)).await
    }

    async fn reset(&mut self, self_: Resource<ZlibEngine>) -> ZlibResult<()> {
        require!(self, Capability::Zlib);
        let Some(engine) = self.table.get_mut(&self_).ok().and_then(|engine| engine.0.as_mut()) else {
            return Ok(Err(closed()));
        };
        Ok(engine.stream.reset())
    }

    async fn close(&mut self, self_: Resource<ZlibEngine>) -> ZlibResult<()> {
        require!(self, Capability::Zlib);
        let Ok(engine) = self.table.get_mut(&self_) else {
            return Ok(Err(closed()));
        };
        engine.0 = None;
        Ok(Ok(()))
    }

    async fn drop(&mut self, rep: Resource<ZlibEngine>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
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
