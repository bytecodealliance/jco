//! Brotli over the `brotli` crate, a port of libbrotli that keeps its streaming interface.

use brotli::{
    BrotliDecompressStream, BrotliResult, BrotliState,
    enc::{
        StandardAlloc,
        encode::{BrotliEncoderOperation, BrotliEncoderParameter, BrotliEncoderStateStruct},
    },
};

use super::{Error, FlushKinds, Step, Stream, compression_error, initialization_failed};

/// `BROTLI_OPERATION_PROCESS`, which lets the encoder buffer as it likes: the flush kind of a
/// write, unless `options.flush` names another.
const BROTLI_PROCESS: i32 = 0;
/// `BROTLI_OPERATION_FINISH`, which ends the stream: the flush kind of a finish, unless
/// `options.finishFlush` names another. A decoder left wanting input under it reports an error.
const BROTLI_FINISH: i32 = 2;
/// `BROTLI_OPERATION_EMIT_METADATA`, which writes the input as a metadata block: the largest
/// flush kind Node accepts.
const BROTLI_EMIT_METADATA: i32 = 3;

/// zlib's `Z_BUF_ERROR`, the errno Node also gives a Brotli stream that ends early.
const Z_BUF_ERROR: i64 = -5;

pub(super) const FLUSH: FlushKinds =
    FlushKinds { max: BROTLI_EMIT_METADATA, write: BROTLI_PROCESS, finish: BROTLI_FINISH };

/// The largest `BROTLI_PARAM_*` and `BROTLI_DECODER_PARAM_*` number Node accepts.
pub(super) const MAX_PARAM: f64 = 9.0;

/// `BROTLI_DEFAULT_WINDOW`, the encoder's window unless a parameter asks for another.
const DEFAULT_WINDOW_LOG: u32 = 22;
/// The first byte of a large-window stream, which has its window's logarithm in the low six bits
/// of the second.
const LARGE_WINDOW_MARKER: u8 = 0x11;

type Decoder = BrotliState<StandardAlloc, StandardAlloc, StandardAlloc>;

/// The `brotli` crate's stream for the codec's direction.
enum State {
    Encoder(Box<BrotliEncoderStateStruct<StandardAlloc>>),
    Decoder(Box<Decoder>),
}

pub(super) struct BrotliCodec {
    state: State,
    /// What the state was made with, to make it again on `reset`: libbrotli has no reset.
    params: Vec<(u32, u32)>,
    max_window_log: u32,
    /// What the decoder has read of the two bytes a large-window stream starts with.
    header: Vec<u8>,
}

fn encoder(params: &[(u32, u32)], max_window_log: u32) -> Option<State> {
    use BrotliEncoderParameter::*;

    let mut state = Box::new(BrotliEncoderStateStruct::new(StandardAlloc::default()));
    state.set_parameter(BROTLI_PARAM_LGWIN, DEFAULT_WINDOW_LOG.min(max_window_log));
    for &(key, value) in params {
        let accepted = match key {
            0 => state.set_parameter(BROTLI_PARAM_MODE, value),
            1 => state.set_parameter(BROTLI_PARAM_QUALITY, value),
            // The encoder quietly brings a window it cannot use into range, as libbrotli does;
            // the range here is also bounded by what the host will allocate for one stream.
            2 => state.set_parameter(BROTLI_PARAM_LGWIN, value.min(max_window_log)),
            3 => state.set_parameter(BROTLI_PARAM_LGBLOCK, value),
            4 => state.set_parameter(BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING, value),
            5 => state.set_parameter(BROTLI_PARAM_SIZE_HINT, value),
            6 => state.set_parameter(BROTLI_PARAM_LARGE_WINDOW, value),
            // NPOSTFIX and NDIRECT tune how distances are coded. The Rust encoder chooses them
            // itself, and libbrotli takes any value here, so they are accepted and unused.
            7 | 8 => true,
            // STREAM_OFFSET has no counterpart either, and only zero leaves the output alone.
            9 => value == 0,
            _ => false,
        };
        if !accepted {
            return None;
        }
    }
    Some(State::Encoder(state))
}

fn decoder(params: &[(u32, u32)]) -> Option<State> {
    let mut state =
        Box::new(Decoder::new_strict(StandardAlloc::default(), StandardAlloc::default(), StandardAlloc::default()));
    for &(key, value) in params {
        match key {
            // DISABLE_RING_BUFFER_REALLOCATION only changes how memory grows.
            0 => {}
            1 => state.large_window = value != 0,
            _ => return None,
        }
    }
    Some(State::Decoder(state))
}

impl BrotliCodec {
    /// An encoder or decoder with `params`, its window at most the host's `max_window_log`.
    pub(super) fn open(encode: bool, params: Vec<(u32, u32)>, max_window_log: u32) -> Result<Self, Error> {
        let state = if encode { encoder(&params, max_window_log) } else { decoder(&params) };
        let state = state.ok_or_else(initialization_failed)?;
        Ok(BrotliCodec { state, params, max_window_log, header: Vec::new() })
    }
}

/// Refuse a large-window stream whose window is past `max_window_log`, before the decoder makes
/// room for it. Other streams have windows of at most 2^24 bytes.
fn check_window(header: &mut Vec<u8>, input: &[u8], max_window_log: u32) -> Result<(), Error> {
    if header.len() == 2 {
        return Ok(());
    }
    header.extend(input.iter().take(2 - header.len()));
    match header[..] {
        [LARGE_WINDOW_MARKER, second] if u32::from(second & 0x3f) > max_window_log => {
            // What libbrotli answers a window past its own limit with.
            Err(decoder_error("BROTLI_DECODER_ERROR_FORMAT_WINDOW_BITS", -13))
        }
        _ => Ok(()),
    }
}

/// Node's error for the libbrotli error called `name`: it prefixes `BrotliDecoderErrorString`,
/// which drops the `BROTLI_DECODER` part.
fn decoder_error(name: &str, errno: i64) -> Error {
    let name = name.strip_prefix("BROTLI_DECODER").unwrap_or(name);
    compression_error("Decompression failed", format!("ERR_{name}"), errno)
}

impl Stream for BrotliCodec {
    fn step(&mut self, input: &[u8], output: &mut [u8], flush: i32) -> Result<Step, Error> {
        let mut available_in = input.len();
        let mut input_offset = 0;
        let mut available_out = output.len();
        let mut output_offset = 0;
        match &mut self.state {
            State::Encoder(state) => {
                let operation = match flush {
                    0 => BrotliEncoderOperation::BROTLI_OPERATION_PROCESS,
                    1 => BrotliEncoderOperation::BROTLI_OPERATION_FLUSH,
                    2 => BrotliEncoderOperation::BROTLI_OPERATION_FINISH,
                    _ => BrotliEncoderOperation::BROTLI_OPERATION_EMIT_METADATA,
                };
                let mut total = None;
                let ok = state.compress_stream(
                    operation,
                    &mut available_in,
                    input,
                    &mut input_offset,
                    &mut available_out,
                    output,
                    &mut output_offset,
                    &mut total,
                    &mut |_, _, _, _| (),
                );
                if !ok {
                    return Err(compression_error("Compression failed", "ERR_BROTLI_COMPRESSION_FAILED", -1));
                }
            }
            State::Decoder(state) => {
                if state.large_window {
                    check_window(&mut self.header, input, self.max_window_log)?;
                }
                let mut total = 0;
                let result = BrotliDecompressStream(
                    &mut available_in,
                    &mut input_offset,
                    input,
                    &mut available_out,
                    &mut output_offset,
                    output,
                    &mut total,
                    state,
                );
                match result {
                    BrotliResult::ResultFailure => {
                        let code = state.error_code;
                        return Err(decoder_error(&format!("{code:?}"), code as i64));
                    }
                    BrotliResult::NeedsMoreInput if flush == BROTLI_FINISH => {
                        return Err(compression_error("unexpected end of file", "Z_BUF_ERROR", Z_BUF_ERROR));
                    }
                    _ => {}
                }
            }
        }
        Ok(Step { consumed: input_offset, produced: output_offset })
    }

    fn reset(&mut self) -> Result<(), Error> {
        let encode = matches!(self.state, State::Encoder(_));
        *self = Self::open(encode, std::mem::take(&mut self.params), self.max_window_log)?;
        Ok(())
    }
}
