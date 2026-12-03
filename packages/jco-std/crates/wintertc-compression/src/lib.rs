//! The `jco:wintertc/compression` component: streaming DEFLATE, ZLIB and GZIP compression and
//! decompression with `miniz_oxide`, for `CompressionStream` and `DecompressionStream`.
//!
//! `miniz_oxide` handles raw DEFLATE and the ZLIB wrapper; the GZIP header and trailer
//! (RFC 1952) are written and checked here.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, PoisonError};

use miniz_oxide::deflate::core::{CompressorOxide, create_comp_flags_from_zip_params};
use miniz_oxide::inflate::stream::{InflateState, inflate};
use miniz_oxide::{DataFormat, MZError, MZFlush, MZStatus};

wit_bindgen::generate!({
    path: "../../wit/wintertc-0.1.0",
    world: "wintertc-compression",
});

use exports::jco::wintertc::compression::{Guest, Outcome};

struct Component;

export!(Component);

/// A compression format of the Compression Streams standard.
#[derive(Clone, Copy, PartialEq)]
enum Format {
    /// ZLIB (RFC 1950), called `deflate`.
    Deflate,
    /// Raw DEFLATE (RFC 1951).
    DeflateRaw,
    /// GZIP (RFC 1952).
    Gzip,
}

impl Format {
    /// Parse a format name.
    fn from_name(name: &str) -> Option<Format> {
        match name {
            "deflate" => Some(Format::Deflate),
            "deflate-raw" => Some(Format::DeflateRaw),
            "gzip" => Some(Format::Gzip),
            _ => None,
        }
    }
}

/// Size of the scratch buffer each (de)compression step writes into.
const CHUNK: usize = 32 * 1024;

/// The zlib compression level browsers use by default.
const LEVEL: i32 = 6;

/// A GZIP header with no optional fields, no modification time and an unknown OS.
const GZIP_HEADER: [u8; 10] = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff];

// ---------------------------------------------------------------------------------------------
// CRC-32 (the GZIP checksum)
// ---------------------------------------------------------------------------------------------

/// The CRC-32 lookup table for the reflected polynomial 0xEDB88320, built at compile time.
const CRC_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut index = 0;
    while index < 256 {
        let mut crc = index as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 1 != 0 {
                0xEDB8_8320 ^ (crc >> 1)
            } else {
                crc >> 1
            };
            bit += 1;
        }
        table[index] = crc;
        index += 1;
    }
    table
};

/// A running CRC-32 and byte count, as the GZIP trailer records them.
#[derive(Default)]
struct Checksum {
    crc: u32,
    size: u32,
}

impl Checksum {
    /// Add `bytes` to the checksum.
    fn update(&mut self, bytes: &[u8]) {
        let mut crc = !self.crc;
        for &byte in bytes {
            crc = CRC_TABLE[((crc ^ u32::from(byte)) & 0xff) as usize] ^ (crc >> 8);
        }
        self.crc = !crc;
        self.size = self.size.wrapping_add(bytes.len() as u32);
    }

    /// The 8-byte GZIP trailer: CRC-32 then size modulo 2^32, both little-endian.
    fn trailer(&self) -> [u8; 8] {
        let mut trailer = [0u8; 8];
        trailer[..4].copy_from_slice(&self.crc.to_le_bytes());
        trailer[4..].copy_from_slice(&self.size.to_le_bytes());
        trailer
    }
}

// ---------------------------------------------------------------------------------------------
// Compression
// ---------------------------------------------------------------------------------------------

struct CompressState {
    deflater: Box<CompressorOxide>,
    /// `Some` for GZIP: the checksum of the uncompressed input so far.
    gzip: Option<Checksum>,
    /// Whether anything has been output yet (the GZIP header goes first).
    started: bool,
    finished: bool,
}

impl CompressState {
    /// Run the deflater over `input`, collecting all output it produces with `flush`.
    fn deflate(&mut self, mut input: &[u8], flush: MZFlush) -> Vec<u8> {
        let mut output = Vec::new();
        if !self.started {
            self.started = true;
            if self.gzip.is_some() {
                output.extend_from_slice(&GZIP_HEADER);
            }
        }
        if let Some(checksum) = self.gzip.as_mut() {
            checksum.update(input);
        }

        let mut buffer = vec![0u8; CHUNK];
        loop {
            let result = miniz_oxide::deflate::stream::deflate(
                &mut self.deflater,
                input,
                &mut buffer,
                flush,
            );
            output.extend_from_slice(&buffer[..result.bytes_written]);
            input = &input[result.bytes_consumed..];
            let progressed = result.bytes_written > 0 || result.bytes_consumed > 0;
            match result.status {
                Ok(MZStatus::StreamEnd) => break,
                Ok(_) if progressed => {}
                // No progress: everything is consumed and buffered internally until more input or
                // `finish` arrives.
                _ => break,
            }
        }
        output
    }
}

impl CompressState {
    /// Start compressing into `format`.
    fn new(format: Format) -> Self {
        let window_bits = match format {
            Format::Deflate => DataFormat::Zlib.to_window_bits(),
            Format::DeflateRaw | Format::Gzip => DataFormat::Raw.to_window_bits(),
        };
        let flags = create_comp_flags_from_zip_params(LEVEL, window_bits, 0);
        CompressState {
            deflater: Box::new(CompressorOxide::new(flags)),
            gzip: (format == Format::Gzip).then(Checksum::default),
            started: false,
            finished: false,
        }
    }

    /// Compress a chunk.
    fn push(&mut self, input: &[u8]) -> Vec<u8> {
        if self.finished || input.is_empty() {
            return Vec::new();
        }
        self.deflate(input, MZFlush::None)
    }

    /// End the stream, returning the rest of the output (including the GZIP trailer).
    fn finish(&mut self) -> Vec<u8> {
        if self.finished {
            return Vec::new();
        }
        self.finished = true;
        let mut output = self.deflate(&[], MZFlush::Finish);
        if let Some(checksum) = self.gzip.as_ref() {
            output.extend_from_slice(&checksum.trailer());
        }
        output
    }
}

// ---------------------------------------------------------------------------------------------
// Decompression
// ---------------------------------------------------------------------------------------------

/// Where a GZIP decompressor is in the member.
enum GzipStage {
    /// Collecting the header, which has variable length.
    Header(Vec<u8>),
    /// Inflating the body.
    Body,
    /// Collecting the 8-byte trailer.
    Trailer(Vec<u8>),
    /// The member is complete.
    Done,
}

struct DecompressState {
    inflater: Box<InflateState>,
    /// `Some` for GZIP: the stage and the checksum of the output so far.
    gzip: Option<(GzipStage, Checksum)>,
    /// Whether the DEFLATE stream has ended.
    ended: bool,
    /// Set once an error has been reported; the stream is unusable after that.
    failed: bool,
}

/// Why decompression failed.
const CORRUPT: &str = "the compressed data is corrupt";
const TRAILING: &str = "there is data after the end of the compressed stream";
const TRUNCATED: &str = "the compressed data ended unexpectedly";

/// Parse a GZIP header at the start of `bytes`.
///
/// Returns the header's length once it is complete, `Ok(None)` if more bytes are needed.
fn parse_gzip_header(bytes: &[u8]) -> Result<Option<usize>, &'static str> {
    const FHCRC: u8 = 1 << 1;
    const FEXTRA: u8 = 1 << 2;
    const FNAME: u8 = 1 << 3;
    const FCOMMENT: u8 = 1 << 4;
    const RESERVED: u8 = 0b1110_0000;

    // Check the fixed part as far as it has arrived, so garbage fails early.
    for (index, expected) in [0x1f, 0x8b, 8].into_iter().enumerate() {
        match bytes.get(index) {
            Some(&byte) if byte != expected => return Err(CORRUPT),
            None => return Ok(None),
            _ => {}
        }
    }
    let Some(&flags) = bytes.get(3) else {
        return Ok(None);
    };
    if flags & RESERVED != 0 {
        return Err(CORRUPT);
    }
    let mut length = 10;
    if bytes.len() < length {
        return Ok(None);
    }

    if flags & FEXTRA != 0 {
        let Some(extra) = bytes.get(length..length + 2) else {
            return Ok(None);
        };
        length += 2 + usize::from(u16::from_le_bytes([extra[0], extra[1]]));
        if bytes.len() < length {
            return Ok(None);
        }
    }
    for flag in [FNAME, FCOMMENT] {
        if flags & flag != 0 {
            match bytes[length..].iter().position(|&byte| byte == 0) {
                Some(end) => length += end + 1,
                None => return Ok(None),
            }
        }
    }
    if flags & FHCRC != 0 {
        let Some(stored) = bytes.get(length..length + 2) else {
            return Ok(None);
        };
        let mut checksum = Checksum::default();
        checksum.update(&bytes[..length]);
        if u16::from_le_bytes([stored[0], stored[1]]) != (checksum.crc & 0xffff) as u16 {
            return Err(CORRUPT);
        }
        length += 2;
    }
    Ok(Some(length))
}

impl DecompressState {
    /// Inflate `input`, appending output to `output`, until the input is used up or the DEFLATE
    /// stream ends. Returns the input left over after the end of the stream.
    fn inflate<'a>(
        &mut self,
        mut input: &'a [u8],
        output: &mut Vec<u8>,
    ) -> Result<&'a [u8], &'static str> {
        let mut buffer = vec![0u8; CHUNK];
        while !self.ended {
            let result = inflate(&mut self.inflater, input, &mut buffer, MZFlush::None);
            let written = &buffer[..result.bytes_written];
            if let Some((_, checksum)) = self.gzip.as_mut() {
                checksum.update(written);
            }
            output.extend_from_slice(written);
            input = &input[result.bytes_consumed..];
            let progressed = result.bytes_written > 0 || result.bytes_consumed > 0;
            match result.status {
                Ok(MZStatus::StreamEnd) => self.ended = true,
                Ok(_) if progressed => {}
                // No progress: waiting for more input.
                Ok(_) | Err(MZError::Buf) => break,
                Err(_) => return Err(CORRUPT),
            }
        }
        Ok(input)
    }

    /// Decompress `input`, appending the output to `output`.
    fn push(&mut self, input: &[u8], output: &mut Vec<u8>) -> Result<(), &'static str> {
        if self.gzip.is_none() {
            let rest = self.inflate(input, output)?;
            return if rest.is_empty() {
                Ok(())
            } else {
                Err(TRAILING)
            };
        }

        // GZIP: walk the input through header, body and trailer.
        let mut input = input;
        let mut pending: Vec<u8>;
        loop {
            let Some((stage, checksum)) = self.gzip.as_mut() else {
                unreachable!()
            };
            match stage {
                GzipStage::Header(header) => {
                    header.extend_from_slice(input);
                    match parse_gzip_header(header)? {
                        None => return Ok(()),
                        Some(length) => {
                            pending = header.split_off(length);
                            input = &pending;
                            *stage = GzipStage::Body;
                        }
                    }
                }
                GzipStage::Body => {
                    let rest = self.inflate(input, output)?;
                    if !self.ended {
                        return Ok(());
                    }
                    pending = rest.to_vec();
                    input = &pending;
                    if let Some((stage, _)) = self.gzip.as_mut() {
                        *stage = GzipStage::Trailer(Vec::with_capacity(8));
                    }
                }
                GzipStage::Trailer(trailer) => {
                    let take = input.len().min(8 - trailer.len());
                    trailer.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if trailer.len() < 8 {
                        return Ok(());
                    }
                    if trailer[..] != checksum.trailer() {
                        return Err(CORRUPT);
                    }
                    *stage = GzipStage::Done;
                }
                GzipStage::Done => {
                    return if input.is_empty() {
                        Ok(())
                    } else {
                        Err(TRAILING)
                    };
                }
            }
        }
    }

    /// Check that the stream is complete.
    fn finish(&mut self) -> Result<(), &'static str> {
        let complete = match &self.gzip {
            Some((stage, _)) => matches!(stage, GzipStage::Done),
            None => self.ended,
        };
        if complete { Ok(()) } else { Err(TRUNCATED) }
    }
}

impl DecompressState {
    /// Start decompressing `format`.
    fn new(format: Format) -> Self {
        let data_format = match format {
            Format::Deflate => DataFormat::Zlib,
            Format::DeflateRaw | Format::Gzip => DataFormat::Raw,
        };
        DecompressState {
            inflater: InflateState::new_boxed(data_format),
            gzip: (format == Format::Gzip)
                .then(|| (GzipStage::Header(Vec::new()), Checksum::default())),
            ended: false,
            failed: false,
        }
    }

    /// Run `step` unless the stream has already failed, remembering a failure.
    ///
    /// Output decoded before data found after the end of the stream is still returned with the
    /// failure, since the standard enqueues it before erroring; other failures return no output.
    fn guarded(
        &mut self,
        step: impl FnOnce(&mut DecompressState, &mut Vec<u8>) -> Result<(), &'static str>,
    ) -> Outcome {
        if self.failed {
            return failure("the decompressor has already failed");
        }
        let mut bytes = Vec::new();
        match step(self, &mut bytes) {
            Ok(()) => Outcome {
                ok: true,
                bytes,
                error: String::new(),
            },
            Err(message) => {
                self.failed = true;
                if message != TRAILING {
                    bytes.clear();
                }
                Outcome {
                    ok: false,
                    bytes,
                    error: message.to_owned(),
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Handles
// ---------------------------------------------------------------------------------------------

/// A live stream.
enum Stream {
    Compress(CompressState),
    Decompress(DecompressState),
}

/// The live streams by handle, and the next handle to try.
#[derive(Default)]
struct Table {
    streams: HashMap<u32, Stream>,
    next: u32,
}

impl Table {
    /// Store `stream` under a fresh, nonzero handle.
    fn insert(&mut self, stream: Stream) -> u32 {
        loop {
            self.next = self.next.wrapping_add(1);
            if self.next != 0 && !self.streams.contains_key(&self.next) {
                self.streams.insert(self.next, stream);
                return self.next;
            }
        }
    }
}

/// The instance's state. Not `thread_local!`: on wasm32-wasip3 thread-local storage belongs to the
/// current task, so it would be lost between export calls.
static TABLE: LazyLock<Mutex<Table>> = LazyLock::new(Mutex::default);

/// Run `f` on the instance's state.
fn with_table<Output>(action: impl FnOnce(&mut Table) -> Output) -> Output {
    action(&mut TABLE.lock().unwrap_or_else(PoisonError::into_inner))
}

/// A failed outcome.
fn failure(message: &str) -> Outcome {
    Outcome {
        ok: false,
        bytes: Vec::new(),
        error: message.to_owned(),
    }
}

/// Run `step` on the stream behind `handle`.
fn with_stream(handle: u32, step: impl FnOnce(&mut Stream) -> Outcome) -> Outcome {
    with_table(|table| match table.streams.get_mut(&handle) {
        Some(stream) => step(stream),
        None => failure("unknown compression handle"),
    })
}

impl Guest for Component {
    fn compressor_create(format: String) -> u32 {
        match Format::from_name(&format) {
            Some(format) => {
                with_table(|table| table.insert(Stream::Compress(CompressState::new(format))))
            }
            None => 0,
        }
    }

    fn decompressor_create(format: String) -> u32 {
        match Format::from_name(&format) {
            Some(format) => {
                with_table(|table| table.insert(Stream::Decompress(DecompressState::new(format))))
            }
            None => 0,
        }
    }

    fn push(handle: u32, input: Vec<u8>) -> Outcome {
        with_stream(handle, |stream| match stream {
            Stream::Compress(state) => Outcome {
                ok: true,
                bytes: state.push(&input),
                error: String::new(),
            },
            Stream::Decompress(state) => state.guarded(|state, output| state.push(&input, output)),
        })
    }

    fn finish(handle: u32) -> Outcome {
        with_stream(handle, |stream| match stream {
            Stream::Compress(state) => Outcome {
                ok: true,
                bytes: state.finish(),
                error: String::new(),
            },
            Stream::Decompress(state) => state.guarded(|state, _output| state.finish()),
        })
    }

    fn free(handle: u32) {
        with_table(|table| table.streams.remove(&handle));
    }
}
