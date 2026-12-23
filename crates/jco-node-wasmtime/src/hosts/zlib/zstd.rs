//! Zstandard over `zstd-safe`'s contexts, which own, check and free what libzstd hands out.

use zstd_safe::{CCtx, CParameter, DCtx, DParameter, InBuffer, OutBuffer, ResetDirective, Strategy, zstd_sys};

use super::{Error, FlushKinds, Step, Stream, compression_error, error, initialization_failed};

/// `ZSTD_e_continue`, which lets the encoder buffer as it likes: the flush kind of a write,
/// unless `options.flush` names another.
const ZSTD_CONTINUE: i32 = 0;
/// `ZSTD_e_end`, which ends the frame: the flush kind of a finish, unless `options.finishFlush`
/// names another, and the largest Node accepts.
const ZSTD_END: i32 = 2;

pub(super) const FLUSH: FlushKinds = FlushKinds { max: ZSTD_END, write: ZSTD_CONTINUE, finish: ZSTD_END };

/// The largest `ZSTD_c_*` and `ZSTD_d_*` parameter numbers Node accepts.
pub(super) const MAX_C_PARAM: f64 = 402.0;
pub(super) const MAX_D_PARAM: f64 = 100.0;

/// `ZSTD_WINDOWLOG_LIMIT_DEFAULT`, the largest window a decoder takes unless told otherwise.
const DEFAULT_WINDOW_LOG_MAX: u32 = 27;

pub(super) enum ZstdCodec {
    Compress(CCtx<'static>),
    Decompress(DCtx<'static>),
}

fn zstd_error(code: usize) -> Error {
    // SAFETY: the call only classifies a result code.
    let kind = unsafe { zstd_sys::ZSTD_getErrorCode(code) };
    compression_error(zstd_safe::get_error_name(code), format!("{kind:?}"), kind as i64)
}

fn strategy(value: u32) -> Option<Strategy> {
    Some(match value {
        1 => Strategy::ZSTD_fast,
        2 => Strategy::ZSTD_dfast,
        3 => Strategy::ZSTD_greedy,
        4 => Strategy::ZSTD_lazy,
        5 => Strategy::ZSTD_lazy2,
        6 => Strategy::ZSTD_btlazy2,
        7 => Strategy::ZSTD_btopt,
        8 => Strategy::ZSTD_btultra,
        9 => Strategy::ZSTD_btultra2,
        _ => return None,
    })
}

/// Set the `ZSTD_c_*` parameter Node numbers `key`; false when libzstd, or the host (whose
/// largest window is `max_window_log`), refuses it.
fn set_compression_parameter(context: &mut CCtx<'_>, key: u32, value: u32, max_window_log: u32) -> bool {
    use CParameter::*;

    // The table sizes are what a stream costs in memory, so they stop where the window does.
    let log = (value <= max_window_log).then_some(value);
    let flag = match value {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    };
    let parameter = match key {
        100 => Some(CompressionLevel(value as i32)),
        101 => log.map(WindowLog),
        102 => log.map(HashLog),
        103 => log.map(ChainLog),
        104 => Some(SearchLog(value)),
        105 => Some(MinMatch(value)),
        106 => Some(TargetLength(value)),
        // Zero asks for the level's own strategy, which is what leaving it unset does.
        107 if value == 0 => return true,
        107 => strategy(value).map(Strategy),
        130 => Some(TargetCBlockSize(value)),
        160 => flag.map(EnableLongDistanceMatching),
        161 => log.map(LdmHashLog),
        162 => Some(LdmMinMatch(value)),
        163 => Some(LdmBucketSizeLog(value)),
        164 => Some(LdmHashRateLog(value)),
        200 => flag.map(ContentSizeFlag),
        201 => flag.map(ChecksumFlag),
        202 => flag.map(DictIdFlag),
        400 => Some(NbWorkers(value)),
        401 => Some(JobSize(value)),
        402 => Some(OverlapSizeLog(value)),
        _ => None,
    };
    parameter.is_some_and(|parameter| context.set_parameter(parameter).is_ok())
}

/// The same for `ZSTD_d_*`, of which there is one: the largest window a frame may ask for.
fn set_decompression_parameter(context: &mut DCtx<'_>, key: u32, value: u32, max_window_log: u32) -> bool {
    // Zero asks for the default.
    let value = if value == 0 { DEFAULT_WINDOW_LOG_MAX.min(max_window_log) } else { value };
    key == 100 && value <= max_window_log && context.set_parameter(DParameter::WindowLogMax(value)).is_ok()
}

impl ZstdCodec {
    pub(super) fn open(
        compress: bool,
        params: &[(u32, u32)],
        pledged: Option<f64>,
        dictionary: &[u8],
        max_window_log: u32,
    ) -> Result<Self, Error> {
        let failed = |message: &str| error("Error", "ERR_ZLIB_INITIALIZATION_FAILED", message);
        if compress {
            let mut context = CCtx::try_create().ok_or_else(initialization_failed)?;
            if !params.iter().all(|&(key, value)| set_compression_parameter(&mut context, key, value, max_window_log)) {
                return Err(failed("Setting parameter failed"));
            }
            if let Some(pledged) = pledged {
                let pledged = context.set_pledged_src_size(Some(pledged as u64));
                pledged.map_err(|_| failed("Setting pledged size failed"))?;
            }
            if !dictionary.is_empty() {
                context.load_dictionary(dictionary).map_err(|_| failed("Failed to load dictionary"))?;
            }
            Ok(ZstdCodec::Compress(context))
        } else {
            let mut context = DCtx::try_create().ok_or_else(initialization_failed)?;
            // Without a parameter, a frame may still ask for no more than the host allows.
            if !set_decompression_parameter(&mut context, 100, 0, max_window_log) {
                return Err(failed("Setting parameter failed"));
            }
            if !params.iter().all(|&(key, value)| set_decompression_parameter(&mut context, key, value, max_window_log))
            {
                return Err(failed("Setting parameter failed"));
            }
            if !dictionary.is_empty() {
                context.load_dictionary(dictionary).map_err(|_| failed("Failed to load dictionary"))?;
            }
            Ok(ZstdCodec::Decompress(context))
        }
    }
}

impl Stream for ZstdCodec {
    fn step(&mut self, input: &[u8], output: &mut [u8], flush: i32) -> Result<Step, Error> {
        let mut source = InBuffer::around(input);
        let mut destination = OutBuffer::around(output);
        let result = match self {
            ZstdCodec::Compress(context) => {
                let directive = match flush {
                    0 => zstd_sys::ZSTD_EndDirective::ZSTD_e_continue,
                    1 => zstd_sys::ZSTD_EndDirective::ZSTD_e_flush,
                    _ => zstd_sys::ZSTD_EndDirective::ZSTD_e_end,
                };
                context.compress_stream2(&mut destination, &mut source, directive)
            }
            ZstdCodec::Decompress(context) => context.decompress_stream(&mut destination, &mut source),
        };
        result.map_err(zstd_error)?;
        Ok(Step { consumed: source.pos(), produced: destination.pos() })
    }

    /// Resetting the session keeps parameters and dictionary, as Node's reset does.
    fn reset(&mut self) -> Result<(), Error> {
        let result = match self {
            ZstdCodec::Compress(context) => context.reset(ResetDirective::SessionOnly),
            ZstdCodec::Decompress(context) => context.reset(ResetDirective::SessionOnly),
        };
        result.map(drop).map_err(zstd_error)
    }
}
