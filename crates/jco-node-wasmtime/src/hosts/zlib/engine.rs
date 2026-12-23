//! The guest's compression engines: one codec stream each, held open across calls, with Node's
//! settings for it and the host's limits on it.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use wasmtime::component::Resource;

use super::{
    DEFAULT_CHUNK, FlushKinds, MAX_LENGTH, MIN_CHUNK, Stream, ZlibResult, brotli, closed, deflate, error,
    initialization_failed, js_number, out_of_range, parameters, ranged, zstd,
};
use crate::{
    NodeCtx, NodeCtxView,
    bindings::jco::node::zlib::{Algorithm, Error, HostEngine, Options, Output},
    hosts::require,
    limits::ZlibLimits,
    state::Capability,
};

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

/// What `ZlibBase` keeps from the options, the same for every family.
#[derive(Clone, Copy)]
pub(super) struct Settings {
    chunk: usize,
    flush: i32,
    finish: i32,
    max_flush: i32,
    pub(super) max_output: usize,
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

/// One native stream, Node's settings for it, and what the guest has written.
pub(super) struct Engine {
    pub(super) stream: Box<dyn Stream>,
    pub(super) settings: Settings,
    /// `_outBuffer`: where the stream writes, one chunk at a time.
    pub(super) chunk: Vec<u8>,
    bytes_written: f64,
    /// Held by an engine the guest keeps open; a one-shot call's engine has none.
    slot: Option<Slot>,
}

/// One instance's claim on one of the engines it may hold open, given back when dropped.
#[derive(Debug)]
pub(super) struct Slot(Arc<AtomicUsize>);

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
pub(super) fn claim(ctx: &NodeCtx) -> Result<Slot, Error> {
    // Counted before it is checked, so two calls cannot share the last place; a refused claim
    // gives its count back as the slot drops.
    let slot = Slot(Arc::clone(&ctx.zlib_engines.0));
    if slot.0.fetch_add(1, Ordering::Relaxed) >= ctx.limits.zlib.max_engines {
        return Err(initialization_failed());
    }
    Ok(slot)
}

/// The guest's handle on an engine: empty once closed, and while a call is working on it.
pub struct ZlibEngine(pub(super) Option<Engine>);

pub(super) fn open(algorithm: Algorithm, options: &Options, limits: &ZlibLimits) -> Result<Engine, Error> {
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
    pub(super) fn streaming(mut self, slot: Slot) -> Self {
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

    pub(super) fn write(&mut self, data: &[u8]) -> Result<Output, Error> {
        self.run(data, self.settings.flush)
    }

    pub(super) fn finish(&mut self, data: &[u8]) -> Result<Output, Error> {
        self.run(data, self.settings.finish)
    }

    pub(super) fn flush(&mut self, kind: f64) -> Result<Output, Error> {
        // The guest checks this too, in these words; a kind outside the family's is not the
        // library's to interpret.
        let max = self.settings.max_flush;
        if kind.fract() != 0.0 || !(0.0..=f64::from(max)).contains(&kind) {
            return Err(out_of_range("kind", &format!(">= 0 and <= {max}"), kind));
        }
        self.run(&[], kind as i32)
    }

    pub(super) fn params(&mut self, level: f64, strategy: f64) -> Result<Output, Error> {
        let data = self.stream.params(level as i32, strategy as i32, &mut self.chunk)?;
        Ok(Output { data, bytes_written: self.bytes_written })
    }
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
