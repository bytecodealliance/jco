//! The `jco:wintertc/encoding` component: decoders for every WHATWG encoding, using Firefox's
//! `encoding_rs`, for `TextDecoder` with encodings other than UTF-8.
//!
//! A decoder's state is kept here only between the chunks of a streaming decode, under a handle;
//! a one-shot decode allocates nothing that outlives the call.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, PoisonError};

use encoding_rs::{DecoderResult, Encoding, REPLACEMENT};

wit_bindgen::generate!({
    path: "../../packages/jco-std/wit/wintertc-0.1.0",
    world: "wintertc-encoding",
});

use exports::jco::wintertc::encoding::{Decoded, Guest};

#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
struct Component;

// The export names (`jco:wintertc/encoding@0.1.0#decode`) are not valid in native linkers' symbol
// lists, so host builds of the workspace compile and lint this crate without exporting them.
#[cfg(target_family = "wasm")]
export!(Component);

/// Resolve `label` to an encoding a `TextDecoder` may use: `None` for unknown labels and for the
/// `replacement` encoding.
fn lookup(label: &str) -> Option<&'static Encoding> {
    Encoding::for_label(label.as_bytes()).filter(|encoding| *encoding != REPLACEMENT)
}

/// A decoder in the middle of a stream.
struct Stream {
    decoder: encoding_rs::Decoder,
    fatal: bool,
}

/// Streams by handle, and the next handle to try.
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

/// A failed decode, which also ends the stream.
fn failure() -> Decoded {
    Decoded {
        ok: false,
        text: String::new(),
        handle: 0,
    }
}

/// Decode `input` with `stream`'s decoder. Returns `None` on malformed input when fatal.
fn decode_chunk(stream: &mut Stream, input: &[u8], last: bool) -> Option<String> {
    let decoder = &mut stream.decoder;
    if stream.fatal {
        // Size the output for the worst case, so one call decodes the whole chunk.
        let capacity = decoder.max_utf8_buffer_length_without_replacement(input.len())?;
        let mut output = String::with_capacity(capacity);
        let (result, _read) =
            decoder.decode_to_string_without_replacement(input, &mut output, last);
        match result {
            DecoderResult::InputEmpty => Some(output),
            DecoderResult::Malformed(_, _) | DecoderResult::OutputFull => None,
        }
    } else {
        let capacity = decoder.max_utf8_buffer_length(input.len())?;
        let mut output = String::with_capacity(capacity);
        let (_result, _read, _replaced) = decoder.decode_to_string(input, &mut output, last);
        Some(output)
    }
}

impl Guest for Component {
    fn lookup(label: String) -> String {
        lookup(&label)
            .map(|encoding| encoding.name().to_ascii_lowercase())
            .unwrap_or_default()
    }

    fn decode(
        encoding: String,
        fatal: bool,
        ignore_bom: bool,
        handle: u32,
        input: Vec<u8>,
        more: bool,
    ) -> Decoded {
        // Continue the stream behind `handle`, or start a new one.
        let mut stream = if handle == 0 {
            let Some(encoding) = lookup(&encoding) else {
                return failure();
            };
            let decoder = if ignore_bom {
                encoding.new_decoder_without_bom_handling()
            } else {
                encoding.new_decoder_with_bom_removal()
            };
            Stream { decoder, fatal }
        } else {
            match with_table(|table| table.streams.remove(&handle)) {
                Some(stream) => stream,
                None => return failure(),
            }
        };

        let Some(text) = decode_chunk(&mut stream, &input, !more) else {
            return failure();
        };
        let handle = if more {
            with_table(|table| table.insert(stream))
        } else {
            0
        };
        Decoded {
            ok: true,
            text,
            handle,
        }
    }

    fn free(handle: u32) {
        with_table(|table| table.streams.remove(&handle));
    }
}
