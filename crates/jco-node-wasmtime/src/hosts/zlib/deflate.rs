//! The zlib family (deflate, gzip, raw, and unzip's sniffing) over `zlib-rs`, a zlib written in
//! Rust, through its safe streaming API.

use zlib_rs::{
    Deflate, DeflateConfig, DeflateFlush, Inflate, InflateError, InflateFlush, ReturnCode, Status, Strategy,
    crc32::crc32 as zlib_crc32,
};

use super::{Error, FlushKinds, Options, Step, Stream, compression_error, initialization_failed, ranged};

/// Lets zlib buffer as it likes: the flush kind of a write, unless `options.flush` names another.
const Z_NO_FLUSH: i32 = 0;
/// Ends the stream: the flush kind of a finish, unless `options.finishFlush` names another.
/// Input that stops short of the stream's end is an error only under this kind.
const Z_FINISH: i32 = 4;
/// Ends the current deflate block without aligning to a byte: the largest flush kind Node accepts.
const Z_BLOCK: i32 = 5;

pub(super) const FLUSH: FlushKinds = FlushKinds { max: Z_BLOCK, write: Z_NO_FLUSH, finish: Z_FINISH };

/// The two bytes every gzip member starts with, which `unzip` tells gzip from zlib by.
const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Mode {
    Deflate,
    Inflate,
    Gzip,
    Gunzip,
    DeflateRaw,
    InflateRaw,
    Unzip,
}

/// The `zlib-rs` stream for the mode's direction.
enum Coder {
    Deflate(Deflate),
    Inflate(Inflate),
}

impl Coder {
    /// Make one call into zlib, adding what it consumed and produced to `step`.
    fn advance(&mut self, input: &[u8], output: &mut [u8], flush: i32, step: &mut Step) -> ReturnCode {
        let (input, output) = (&input[step.consumed..], &mut output[step.produced..]);
        let (before, code, after) = match self {
            Coder::Deflate(deflate) => {
                let before = (deflate.total_in(), deflate.total_out());
                let flush = DeflateFlush::try_from(flush).unwrap_or_default();
                let code = return_code(deflate.compress(input, output, flush));
                (before, code, (deflate.total_in(), deflate.total_out()))
            }
            Coder::Inflate(inflate) => {
                let before = (inflate.total_in(), inflate.total_out());
                // The kinds only deflate knows are no flush at all to inflate.
                let flush = InflateFlush::try_from(flush).unwrap_or_default();
                let code = return_code(inflate.decompress(input, output, flush));
                (before, code, (inflate.total_in(), inflate.total_out()))
            }
        };
        step.consumed += (after.0 - before.0) as usize;
        step.produced += (after.1 - before.1) as usize;
        code
    }

    /// zlib's own words for the last failure, if it had any.
    fn error_message(&self) -> Option<&'static str> {
        match self {
            Coder::Deflate(deflate) => deflate.error_message(),
            Coder::Inflate(inflate) => inflate.error_message(),
        }
    }
}

pub(super) struct ZlibCodec {
    mode: Mode,
    coder: Coder,
    /// As `Inflate::new` takes it, to make the decoder again on `reset`: its own reset forgets
    /// the window and the gzip header.
    window_bits: u8,
    dictionary: Vec<u8>,
    /// For `unzip`: how much of the gzip magic has been seen.
    gzip_id_bytes_read: u8,
}

/// The code zlib's C API answers with, which is what Node's errors carry.
fn return_code<E: Into<ReturnCode>>(result: Result<Status, E>) -> ReturnCode {
    match result {
        Ok(Status::Ok) => ReturnCode::Ok,
        Ok(Status::BufError) => ReturnCode::BufError,
        Ok(Status::StreamEnd) => ReturnCode::StreamEnd,
        Err(error) => error.into(),
    }
}

fn code_name(code: ReturnCode) -> &'static str {
    match code {
        ReturnCode::Ok => "Z_OK",
        ReturnCode::StreamEnd => "Z_STREAM_END",
        ReturnCode::NeedDict => "Z_NEED_DICT",
        ReturnCode::ErrNo => "Z_ERRNO",
        ReturnCode::StreamError => "Z_STREAM_ERROR",
        ReturnCode::DataError => "Z_DATA_ERROR",
        ReturnCode::MemError => "Z_MEM_ERROR",
        ReturnCode::BufError => "Z_BUF_ERROR",
        ReturnCode::VersionError => "Z_VERSION_ERROR",
    }
}

/// Continue the CRC-32 `value` over `data`.
pub(super) fn crc32(data: &[u8], value: u32) -> u32 {
    zlib_crc32(value, data)
}

fn inflate(mode: Mode, window_bits: u8) -> Inflate {
    Inflate::new(mode != Mode::InflateRaw, window_bits)
}

impl ZlibCodec {
    pub(super) fn open(mode: Mode, options: &Options) -> Result<Self, Error> {
        let inflating = matches!(mode, Mode::Inflate | Mode::Gunzip | Mode::Unzip);
        let mut window_bits = if inflating && matches!(options.window_bits, None | Some(0.0)) {
            0
        } else {
            let lower = 8.0 + if mode == Mode::Gzip { 1.0 } else { 0.0 };
            ranged(options.window_bits, "options.windowBits", lower, 15.0, 15.0)? as u8
        };
        let level = ranged(options.level, "options.level", -1.0, 9.0, -1.0)? as i32;
        let mem_level = ranged(options.mem_level, "options.memLevel", 1.0, 9.0, 8.0)? as i32;
        let strategy = ranged(options.strategy, "options.strategy", 0.0, 4.0, 0.0)? as i32;
        match mode {
            // zlib cannot write raw streams with a 256-byte window; Node quietly uses 512.
            Mode::DeflateRaw => window_bits = window_bits.max(9),
            // zlib reads the wrapper it is to handle from what is added to the window.
            Mode::Gzip | Mode::Gunzip => window_bits += 16,
            Mode::Unzip => window_bits += 32,
            _ => {}
        }
        let coder = match mode {
            Mode::Deflate | Mode::Gzip | Mode::DeflateRaw => {
                let signed = i32::from(window_bits);
                Coder::Deflate(Deflate::new_with_config(DeflateConfig {
                    level,
                    window_bits: if mode == Mode::DeflateRaw { -signed } else { signed },
                    mem_level,
                    strategy: Strategy::try_from(strategy).unwrap_or_default(),
                    ..DeflateConfig::default()
                }))
            }
            _ => Coder::Inflate(inflate(mode, window_bits)),
        };
        let dictionary = options.dictionary.clone().unwrap_or_default();
        let mut codec = ZlibCodec { mode, coder, window_bits, dictionary, gzip_id_bytes_read: 0 };
        codec.set_dictionary().map_err(|_| initialization_failed())?;
        Ok(codec)
    }

    /// Give a new stream its dictionary, in the modes that take one before any data.
    fn set_dictionary(&mut self) -> Result<(), Error> {
        if self.dictionary.is_empty() {
            return Ok(());
        }
        let code = match (self.mode, &mut self.coder) {
            (Mode::Deflate | Mode::DeflateRaw, Coder::Deflate(deflate)) => {
                deflate.set_dictionary(&self.dictionary).map_err(ReturnCode::from)
            }
            (Mode::InflateRaw, Coder::Inflate(inflate)) => {
                inflate.set_dictionary(&self.dictionary).map_err(ReturnCode::from)
            }
            _ => return Ok(()),
        };
        code.map(drop).map_err(|code| self.error_for(code, "Failed to set dictionary"))
    }

    /// Settle whether an `unzip` stream is gzip, which gets gunzip's member handling, or zlib.
    fn sniff_gzip(&mut self, input: &[u8]) {
        for &byte in input {
            if byte != GZIP_MAGIC[usize::from(self.gzip_id_bytes_read)] {
                self.mode = Mode::Inflate;
                return;
            }
            self.gzip_id_bytes_read += 1;
            if usize::from(self.gzip_id_bytes_read) == GZIP_MAGIC.len() {
                self.mode = Mode::Gunzip;
                return;
            }
        }
    }

    fn error_for(&self, code: ReturnCode, message: &str) -> Error {
        compression_error(self.coder.error_message().unwrap_or(message), code_name(code), i64::from(code as i32))
    }
}

impl Stream for ZlibCodec {
    /// `ZlibContext::DoThreadPoolWork` followed by `GetErrorInfo`.
    fn step(&mut self, input: &[u8], output: &mut [u8], flush: i32) -> Result<Step, Error> {
        if self.mode == Mode::Unzip {
            self.sniff_gzip(input);
        }
        let mut step = Step { consumed: 0, produced: 0 };
        let mut code = self.coder.advance(input, output, flush, &mut step);
        if code == ReturnCode::NeedDict
            && !self.dictionary.is_empty()
            && let Coder::Inflate(inflate) = &mut self.coder
        {
            code = match inflate.set_dictionary(&self.dictionary) {
                Ok(_) => self.coder.advance(input, output, flush, &mut step),
                // A dictionary that does not match the stream is reported as needing one.
                Err(InflateError::DataError) => ReturnCode::NeedDict,
                Err(error) => error.into(),
            };
        }
        // Another gzip member may follow; a zero byte after a member ends the input.
        while self.mode == Mode::Gunzip
            && code == ReturnCode::StreamEnd
            && input.get(step.consumed).is_some_and(|&byte| byte != 0)
        {
            self.coder = Coder::Inflate(inflate(self.mode, self.window_bits));
            code = self.coder.advance(input, output, flush, &mut step);
        }
        match code {
            ReturnCode::Ok | ReturnCode::BufError if step.produced < output.len() && flush == Z_FINISH => {
                Err(self.error_for(code, "unexpected end of file"))
            }
            ReturnCode::Ok | ReturnCode::BufError | ReturnCode::StreamEnd => Ok(step),
            ReturnCode::NeedDict if self.dictionary.is_empty() => Err(self.error_for(code, "Missing dictionary")),
            ReturnCode::NeedDict => Err(self.error_for(code, "Bad dictionary")),
            _ => Err(self.error_for(code, "Zlib error")),
        }
    }

    fn reset(&mut self) -> Result<(), Error> {
        self.gzip_id_bytes_read = 0;
        match &mut self.coder {
            Coder::Deflate(deflate) => deflate.reset(),
            Coder::Inflate(decoder) => *decoder = inflate(self.mode, self.window_bits),
        }
        self.set_dictionary()
    }

    /// `ZlibContext::SetParams`, which only deflate and raw deflate streams act on.
    ///
    /// `zlib-rs` changes the level of an open stream but not its strategy, which it puts back to
    /// the default. A strategy only tunes how well the data compresses, so one zlib has is
    /// accepted and otherwise unused.
    fn params(&mut self, level: i32, strategy: i32, chunk: &mut [u8]) -> Result<Vec<u8>, Error> {
        let mut data = Vec::new();
        if !matches!(self.mode, Mode::Deflate | Mode::DeflateRaw) {
            return Ok(data);
        }
        if Strategy::try_from(strategy).is_err() {
            return Err(self.error_for(ReturnCode::StreamError, "Failed to set parameters"));
        }
        loop {
            let Coder::Deflate(deflate) = &mut self.coder else { return Ok(data) };
            match return_code(deflate.set_level(level)) {
                ReturnCode::Ok => return Ok(data),
                // Until the data taken so far is compressed, the new level is not in effect:
                // move some of it out and ask again.
                ReturnCode::BufError => {
                    let mut step = Step { consumed: 0, produced: 0 };
                    let code = self.coder.advance(&[], chunk, Z_BLOCK, &mut step);
                    if step.produced == 0 {
                        return Err(self.error_for(code, "Failed to set parameters"));
                    }
                    data.extend_from_slice(&chunk[..step.produced]);
                }
                code => return Err(self.error_for(code, "Failed to set parameters")),
            }
        }
    }
}
