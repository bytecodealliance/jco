//! The zlib family (deflate, gzip, raw, and unzip's sniffing) over `libz-rs-sys`'s C API, which
//! exposes what Node's binding needs and a safe wrapper does not: strategies, `deflateParams`,
//! every flush kind, window auto-detection, and the raw return codes and messages.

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

use std::{
    ffi::{CStr, c_int},
    mem::size_of,
};

use libz_rs_sys as z;

use super::{Error, FlushKinds, Options, Step, Stream, compression_error, initialization_failed, ranged};

const Z_NO_FLUSH: i32 = 0;
const Z_FINISH: i32 = 4;
const Z_BLOCK: i32 = 5;

pub(super) const FLUSH: FlushKinds = FlushKinds { max: Z_BLOCK, write: Z_NO_FLUSH, finish: Z_FINISH };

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

impl Mode {
    fn compresses(self) -> bool {
        matches!(self, Mode::Deflate | Mode::Gzip | Mode::DeflateRaw)
    }
}

pub(super) struct ZlibCodec {
    mode: Mode,
    /// zlib keeps a pointer back to its stream, so the stream never moves.
    stream: Box<z::z_stream>,
    dictionary: Vec<u8>,
    /// For `unzip`: how much of the gzip magic has been seen.
    gzip_id_bytes_read: u8,
    err: i32,
}

// SAFETY: the stream's pointers refer only to buffers the codec is handed for one call, and to
// zlib state that the codec owns and touches from one thread at a time.
unsafe impl Send for ZlibCodec {}

impl Drop for ZlibCodec {
    fn drop(&mut self) {
        // SAFETY: the stream is ended once, for the direction it was initialised for. A stream
        // whose initialisation failed has no state, which both functions report and leave alone.
        unsafe {
            if self.mode.compresses() {
                z::deflateEnd(&mut *self.stream);
            } else {
                z::inflateEnd(&mut *self.stream);
            }
        }
    }
}

fn zlib_code(err: i32) -> &'static str {
    match err {
        z::Z_OK => "Z_OK",
        z::Z_STREAM_END => "Z_STREAM_END",
        z::Z_NEED_DICT => "Z_NEED_DICT",
        z::Z_ERRNO => "Z_ERRNO",
        z::Z_STREAM_ERROR => "Z_STREAM_ERROR",
        z::Z_DATA_ERROR => "Z_DATA_ERROR",
        z::Z_MEM_ERROR => "Z_MEM_ERROR",
        z::Z_BUF_ERROR => "Z_BUF_ERROR",
        z::Z_VERSION_ERROR => "Z_VERSION_ERROR",
        _ => "Z_UNKNOWN_ERROR",
    }
}

/// A buffer's length as zlib counts it. A longer buffer is offered in part, and the caller sees
/// from what was consumed or produced that the rest is still to do.
fn length(buffer: &[u8]) -> u32 {
    u32::try_from(buffer.len()).unwrap_or(u32::MAX)
}

impl ZlibCodec {
    pub(super) fn open(mode: Mode, options: &Options) -> Result<Self, Error> {
        let inflating = matches!(mode, Mode::Inflate | Mode::Gunzip | Mode::Unzip);
        let mut window_bits = if inflating && matches!(options.window_bits, None | Some(0.0)) {
            0
        } else {
            let lower = 8.0 + if mode == Mode::Gzip { 1.0 } else { 0.0 };
            ranged(options.window_bits, "options.windowBits", lower, 15.0, 15.0)? as i32
        };
        let level = ranged(options.level, "options.level", -1.0, 9.0, -1.0)? as i32;
        let mem_level = ranged(options.mem_level, "options.memLevel", 1.0, 9.0, 8.0)? as i32;
        let strategy = ranged(options.strategy, "options.strategy", 0.0, 4.0, 0.0)? as i32;
        if mode == Mode::DeflateRaw && window_bits == 8 {
            // zlib cannot write raw streams with a 256-byte window; Node quietly uses 512.
            window_bits = 9;
        }
        match mode {
            Mode::Gzip | Mode::Gunzip => window_bits += 16,
            Mode::Unzip => window_bits += 32,
            Mode::DeflateRaw | Mode::InflateRaw => window_bits = -window_bits,
            _ => {}
        }
        let mut codec = ZlibCodec {
            mode,
            stream: Box::default(),
            dictionary: options.dictionary.clone().unwrap_or_default(),
            gzip_id_bytes_read: 0,
            err: z::Z_OK,
        };
        let version = z::zlibVersion();
        let size = size_of::<z::z_stream>() as c_int;
        // SAFETY: the stream is a zeroed, boxed `z_stream`, as the init functions expect.
        let status = unsafe {
            if mode.compresses() {
                z::deflateInit2_(
                    &mut *codec.stream,
                    level,
                    z::Z_DEFLATED,
                    window_bits,
                    mem_level,
                    strategy,
                    version,
                    size,
                )
            } else {
                z::inflateInit2_(&mut *codec.stream, window_bits, version, size)
            }
        };
        if status != z::Z_OK {
            return Err(initialization_failed());
        }
        codec.set_dictionary().map_err(|_| initialization_failed())?;
        Ok(codec)
    }

    fn set_dictionary(&mut self) -> Result<(), Error> {
        if self.dictionary.is_empty() {
            return Ok(());
        }
        let length = length(&self.dictionary);
        // SAFETY: the dictionary outlives the call, which copies it.
        self.err = unsafe {
            match self.mode {
                Mode::Deflate | Mode::DeflateRaw => {
                    z::deflateSetDictionary(&mut *self.stream, self.dictionary.as_ptr(), length)
                }
                Mode::InflateRaw => z::inflateSetDictionary(&mut *self.stream, self.dictionary.as_ptr(), length),
                _ => z::Z_OK,
            }
        };
        if self.err != z::Z_OK {
            return Err(self.error_for("Failed to set dictionary"));
        }
        Ok(())
    }

    fn error_for(&self, message: &str) -> Error {
        let message = if self.stream.msg.is_null() {
            message.to_owned()
        } else {
            // SAFETY: zlib's messages are static NUL-terminated strings.
            unsafe { CStr::from_ptr(self.stream.msg) }.to_string_lossy().into_owned()
        };
        compression_error(message, zlib_code(self.err), i64::from(self.err))
    }
}

impl Stream for ZlibCodec {
    /// `ZlibContext::DoThreadPoolWork` followed by `GetErrorInfo`.
    fn step(&mut self, input: &[u8], output: &mut [u8], flush: i32) -> Result<Step, Error> {
        let (offered, room) = (length(input), length(output));
        let stream = &mut *self.stream;
        stream.next_in = input.as_ptr();
        stream.avail_in = offered;
        stream.next_out = output.as_mut_ptr();
        stream.avail_out = room;
        // SAFETY: the stream's buffers are `input` and `output`, both live for this call.
        unsafe {
            if self.mode.compresses() {
                self.err = z::deflate(stream, flush);
            } else {
                if self.mode == Mode::Unzip && stream.avail_in > 0 {
                    // Sniff the gzip magic so a gzip stream gets gunzip's member handling.
                    let mut next = stream.next_in;
                    let mut available = stream.avail_in;
                    if self.gzip_id_bytes_read == 0 {
                        if *next == 0x1f {
                            self.gzip_id_bytes_read = 1;
                            next = next.add(1);
                            available -= 1;
                        } else {
                            self.mode = Mode::Inflate;
                        }
                    }
                    if self.mode == Mode::Unzip && self.gzip_id_bytes_read == 1 && available > 0 {
                        if *next == 0x8b {
                            self.gzip_id_bytes_read = 2;
                            self.mode = Mode::Gunzip;
                        } else {
                            self.mode = Mode::Inflate;
                        }
                    }
                }
                self.err = z::inflate(stream, flush);
                if self.mode != Mode::InflateRaw && self.err == z::Z_NEED_DICT && !self.dictionary.is_empty() {
                    self.err = z::inflateSetDictionary(stream, self.dictionary.as_ptr(), length(&self.dictionary));
                    if self.err == z::Z_OK {
                        self.err = z::inflate(stream, flush);
                    } else if self.err == z::Z_DATA_ERROR {
                        // A dictionary that does not match the stream is reported as needing one.
                        self.err = z::Z_NEED_DICT;
                    }
                }
                // Another gzip member may follow; a zero byte after a member ends the input.
                while stream.avail_in > 0
                    && self.mode == Mode::Gunzip
                    && self.err == z::Z_STREAM_END
                    && *stream.next_in != 0
                {
                    self.err = z::inflateReset(stream);
                    if self.err == z::Z_OK {
                        self.err = z::inflate(stream, flush);
                    }
                }
            }
        }
        let step =
            Step { consumed: (offered - stream.avail_in) as usize, produced: (room - stream.avail_out) as usize };
        let avail_out = stream.avail_out;
        match self.err {
            z::Z_OK | z::Z_BUF_ERROR if avail_out != 0 && flush == Z_FINISH => {
                Err(self.error_for("unexpected end of file"))
            }
            z::Z_OK | z::Z_BUF_ERROR | z::Z_STREAM_END => Ok(step),
            z::Z_NEED_DICT if self.dictionary.is_empty() => Err(self.error_for("Missing dictionary")),
            z::Z_NEED_DICT => Err(self.error_for("Bad dictionary")),
            _ => Err(self.error_for("Zlib error")),
        }
    }

    fn reset(&mut self) -> Result<(), Error> {
        self.gzip_id_bytes_read = 0;
        // SAFETY: the stream is initialised for this direction.
        self.err = unsafe {
            if self.mode.compresses() { z::deflateReset(&mut *self.stream) } else { z::inflateReset(&mut *self.stream) }
        };
        if self.err != z::Z_OK {
            return Err(self.error_for("Failed to reset stream"));
        }
        self.set_dictionary()
    }

    /// `ZlibContext::SetParams`, which only deflate and raw deflate streams act on.
    fn params(&mut self, level: i32, strategy: i32, chunk: &mut [u8]) -> Result<Vec<u8>, Error> {
        let mut data = Vec::new();
        if !matches!(self.mode, Mode::Deflate | Mode::DeflateRaw) {
            return Ok(data);
        }
        loop {
            let room = length(chunk);
            let stream = &mut *self.stream;
            stream.next_in = std::ptr::null();
            stream.avail_in = 0;
            stream.next_out = chunk.as_mut_ptr();
            stream.avail_out = room;
            // SAFETY: the output buffer is live for this call; there is no input.
            self.err = unsafe { z::deflateParams(stream, level, strategy) };
            let produced = (room - stream.avail_out) as usize;
            data.extend_from_slice(&chunk[..produced]);
            match self.err {
                z::Z_OK => return Ok(data),
                // The data compressed so far did not fit in the chunk, and until it is all out
                // the new parameters are not in effect: make room and ask again.
                z::Z_BUF_ERROR if produced > 0 => {}
                _ => return Err(self.error_for("Failed to set parameters")),
            }
        }
    }
}
