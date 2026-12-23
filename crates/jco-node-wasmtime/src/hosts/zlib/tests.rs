use super::{
    engine::{Engine, Slot},
    *,
};
use crate::{
    NodeCtx,
    limits::{Limits, ZlibLimits},
};

/// An engine held to the host's default limits.
fn open(algorithm: Algorithm, options: &Options) -> Result<Engine, Error> {
    super::open(algorithm, options, &ZlibLimits::default())
}

fn options() -> Options {
    Options {
        flush: None,
        finish_flush: None,
        chunk_size: None,
        window_bits: None,
        level: None,
        mem_level: None,
        strategy: None,
        max_output_length: None,
        pledged_src_size: None,
        reject_garbage_after_end: None,
        dictionary: None,
        params: None,
    }
}

fn params(params: &[(&str, f64)]) -> Options {
    Options { params: Some(params.iter().map(|(key, value)| ((*key).to_owned(), *value)).collect()), ..options() }
}

fn compress(algorithm: Algorithm, data: &[u8], options: &Options) -> Result<Vec<u8>, Error> {
    open(algorithm, options)?.finish(data).map(|output| output.data)
}

fn open_error(algorithm: Algorithm, options: &Options) -> Error {
    open(algorithm, options).err().expect("the options are refused")
}

/// Bytes no compressor can shrink.
fn noise(length: usize) -> Vec<u8> {
    let mut state = 0x2545_f491_4f6c_dd1d_u64;
    let next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state as u8
    };
    std::iter::repeat_with(next).take(length).collect()
}

const PAIRS: [(Algorithm, Algorithm); 7] = [
    (Algorithm::Gzip, Algorithm::Gunzip),
    (Algorithm::Deflate, Algorithm::Inflate),
    (Algorithm::Deflateraw, Algorithm::Inflateraw),
    (Algorithm::Gzip, Algorithm::Unzip),
    (Algorithm::Deflate, Algorithm::Unzip),
    (Algorithm::Brotlicompress, Algorithm::Brotlidecompress),
    (Algorithm::Zstdcompress, Algorithm::Zstddecompress),
];

#[test]
fn every_codec_round_trips() {
    let input = "component zlib 💚".repeat(20).into_bytes();
    for (encode, decode) in PAIRS {
        let packed = compress(encode, &input, &options()).unwrap();
        assert_eq!(compress(decode, &packed, &options()).unwrap(), input, "{encode:?} -> {decode:?}");
    }
}

// The expectations below are what Node 24 reports for the same calls.
#[test]
fn failures_read_like_node() {
    let corrupt = compress(Algorithm::Gunzip, b"invalid", &options()).unwrap_err();
    assert_eq!((corrupt.code.as_deref(), corrupt.message.as_str()), (Some("Z_DATA_ERROR"), "incorrect header check"));
    assert!(matches!(corrupt.errno, Some(Errno::Number(-3))));

    let packed = compress(Algorithm::Deflate, b"abc", &options()).unwrap();
    let truncated = compress(Algorithm::Inflate, &packed[..5], &options()).unwrap_err();
    assert_eq!(
        (truncated.code.as_deref(), truncated.message.as_str()),
        (Some("Z_BUF_ERROR"), "unexpected end of file")
    );

    let brotli = compress(Algorithm::Brotlidecompress, b"garbage", &options()).unwrap_err();
    assert_eq!(brotli.message, "Decompression failed");
    assert!(brotli.code.unwrap().starts_with("ERR__ERROR_FORMAT"));

    let zstd = compress(Algorithm::Zstddecompress, b"garbage", &options()).unwrap_err();
    assert_eq!(
        (zstd.code.as_deref(), zstd.message.as_str()),
        (Some("ZSTD_error_prefix_unknown"), "Unknown frame descriptor")
    );
    assert!(matches!(zstd.errno, Some(Errno::Number(10))));

    let limited = Options { max_output_length: Some(5.0), ..options() };
    let large = compress(Algorithm::Gzip, &[b'a'; 1000], &limited).unwrap_err();
    assert_eq!(large.message, "Cannot create a Buffer larger than 5 bytes");

    let window = Options { window_bits: Some(3.0), ..options() };
    assert_eq!(
        open_error(Algorithm::Deflate, &window).message,
        "The value of \"options.windowBits\" is out of range. It must be >= 8 and <= 15. Received 3"
    );
}

#[test]
fn dictionaries_follow_node() {
    let with = Options { dictionary: Some(b"abc".to_vec()), ..options() };
    let packed = compress(Algorithm::Deflate, b"abc", &with).unwrap();
    assert_eq!(compress(Algorithm::Inflate, &packed, &with).unwrap(), b"abc");
    assert_eq!(compress(Algorithm::Inflate, &packed, &options()).unwrap_err().message, "Missing dictionary");
    let wrong = Options { dictionary: Some(b"xyz".to_vec()), ..options() };
    assert_eq!(compress(Algorithm::Inflate, &packed, &wrong).unwrap_err().message, "Bad dictionary");

    let packed = compress(Algorithm::Zstdcompress, b"abcabcabc", &with).unwrap();
    assert_eq!(compress(Algorithm::Zstddecompress, &packed, &with).unwrap(), b"abcabcabc");
}

#[test]
fn gzip_members_and_trailing_bytes_follow_node() {
    let a = compress(Algorithm::Gzip, b"a", &options()).unwrap();
    let b = compress(Algorithm::Gzip, b"b", &options()).unwrap();
    assert_eq!(compress(Algorithm::Gunzip, &[a.clone(), b].concat(), &options()).unwrap(), b"ab");
    assert_eq!(compress(Algorithm::Gunzip, &[a.clone(), vec![0, 0x6a]].concat(), &options()).unwrap(), b"a");
    let junk = compress(Algorithm::Gunzip, &[a.clone(), b"ju".to_vec()].concat(), &options()).unwrap_err();
    assert_eq!(junk.code.as_deref(), Some("Z_DATA_ERROR"));
    let strict = Options { reject_garbage_after_end: Some(true), ..options() };
    let rejected = compress(Algorithm::Gunzip, &[a, vec![0]].concat(), &strict).unwrap_err();
    assert_eq!(rejected.code.as_deref(), Some("ERR_TRAILING_JUNK_AFTER_STREAM_END"));
}

#[test]
fn unzip_tells_the_formats_apart_a_byte_at_a_time() {
    let member = compress(Algorithm::Gzip, b"a", &options()).unwrap();
    let zlib = compress(Algorithm::Deflate, b"aa", &options()).unwrap();
    for packed in [[member.clone(), member].concat(), zlib] {
        let mut engine = open(Algorithm::Unzip, &options()).unwrap();
        let mut unpacked = Vec::new();
        for byte in &packed {
            unpacked.extend(engine.write(&[*byte]).unwrap().data);
        }
        unpacked.extend(engine.finish(&[]).unwrap().data);
        assert_eq!(unpacked, b"aa");
    }
}

#[test]
fn numbers_print_like_javascript() {
    assert_eq!(js_number(3.0), "3");
    assert_eq!(js_number(1.5), "1.5");
    assert_eq!(js_number(9_007_199_254_740_991.0), "9_007_199_254_740_991");
}

// A chunk of 2^32 bytes used to reach zlib as a buffer of no bytes that was then read as full,
// without end; a larger one was allocated as asked.
#[test]
fn a_huge_chunk_size_is_not_allocated() {
    let input = noise(100_000);
    for chunk in [4_294_967_296.0, 4_294_967_296.0 + 64.0, 1e15] {
        let huge = Options { chunk_size: Some(chunk), ..options() };
        for (encode, decode) in PAIRS {
            let engine = open(encode, &huge).unwrap();
            assert_eq!(engine.chunk.len(), ZlibLimits::default().max_chunk);
            let packed = compress(encode, &input, &huge).unwrap();
            assert_eq!(compress(decode, &packed, &huge).unwrap(), input, "{encode:?} -> {decode:?}");
        }
    }

    let impossible = Options { chunk_size: Some(1e18), ..options() };
    let error = open_error(Algorithm::Gzip, &impossible);
    assert_eq!((error.name.as_str(), error.code.as_deref()), ("RangeError", Some("ERR_OUT_OF_RANGE")));
    assert!(
        error.message.starts_with("The value of \"size\" is out of range. It must be >= 0 && <= 9007199254740991.")
    );

    let small = Options { chunk_size: Some(63.0), ..options() };
    assert_eq!(
        open_error(Algorithm::Gzip, &small).message,
        "The value of \"options.chunkSize\" is out of range. It must be >= 64. Received 63"
    );
    let unset = Options { chunk_size: Some(f64::NAN), ..options() };
    assert_eq!(open(Algorithm::Gzip, &unset).unwrap().chunk.len(), 16_384);
}

/// An instance held to `limits`.
fn node(limits: ZlibLimits) -> NodeCtx {
    NodeCtx::default().with_limits(Limits { zlib: limits, ..Limits::default() })
}

/// An engine as `open` hands one to a stream class, on an instance held to `limits`.
fn stream(algorithm: Algorithm, options: &Options, limits: ZlibLimits) -> Engine {
    let engine = super::open(algorithm, options, &limits).unwrap();
    engine.streaming(claim(&node(limits)).unwrap())
}

#[test]
fn a_one_shot_call_is_held_to_the_guests_output_limit() {
    let input = vec![0u8; 1 << 20];
    let limited = Options { max_output_length: Some(1000.0), ..options() };
    for (encode, decode) in PAIRS {
        let packed = compress(encode, &input, &options()).unwrap();
        assert!(packed.len() < 2000, "{encode:?}");

        // Whatever the options say, the host's own limit is the most a call returns.
        assert_eq!(open(decode, &options()).unwrap().settings.max_output, ZlibLimits::default().max_output);

        let error = compress(decode, &packed, &limited).unwrap_err();
        assert_eq!((error.name.as_str(), error.code.as_deref()), ("RangeError", Some("ERR_BUFFER_TOO_LARGE")));
        assert_eq!(error.message, "Cannot create a Buffer larger than 1000 bytes");
    }
}

#[test]
fn a_stream_is_held_to_the_hosts_output_limit_only() {
    let input = vec![0u8; 1 << 20];
    let limited = Options { max_output_length: Some(1000.0), ..options() };
    for (encode, decode) in PAIRS {
        let packed = compress(encode, &input, &options()).unwrap();

        // Node's stream classes validate `maxOutputLength` and then never apply it.
        let mut engine = stream(decode, &limited, ZlibLimits::default());
        assert_eq!(engine.settings.max_output, ZlibLimits::default().max_output);
        let mut unpacked = engine.write(&packed).unwrap().data;
        unpacked.extend(engine.finish(&[]).unwrap().data);
        assert_eq!(unpacked.len(), input.len(), "{decode:?}");
        let unbounded = Options { max_output_length: Some(f64::INFINITY), ..options() };
        assert_eq!(open_error(decode, &unbounded).code.as_deref(), Some("ERR_OUT_OF_RANGE"));

        // The host's ceiling stands on every call (lowered here to something a test can reach).
        let mut engine = stream(decode, &limited, ZlibLimits { max_output: 4096, ..ZlibLimits::default() });
        let error = match engine.write(&packed) {
            Ok(output) if output.data.len() <= 4096 => engine.finish(&[]).unwrap_err(),
            Ok(output) => panic!("{decode:?} returned {} bytes", output.data.len()),
            Err(error) => error,
        };
        assert_eq!((error.name.as_str(), error.code.as_deref()), ("RangeError", Some("ERR_BUFFER_TOO_LARGE")));
    }
}

#[test]
fn an_instance_holds_only_so_many_engines_open() {
    let three = || ZlibLimits { max_engines: 3, ..ZlibLimits::default() };
    let (one, other) = (node(three()), node(three()));
    let mut held: Vec<Slot> = (0..3).map(|_| claim(&one).unwrap()).collect();
    let refused = claim(&one).expect_err("the instance is at its limit");
    assert_eq!(refused.code.as_deref(), Some("ERR_ZLIB_INITIALIZATION_FAILED"));

    // Another instance has its own count, also when it is made from this one's state, and closing
    // an engine frees its place.
    let _other = claim(&other).unwrap();
    let _copy = claim(&one.clone()).unwrap();
    let engine = open(Algorithm::Gzip, &options()).unwrap().streaming(held.pop().unwrap());
    assert!(claim(&one).is_err());
    drop(engine);
    claim(&one).unwrap();
}

#[test]
fn an_engine_streams_and_counts_what_it_was_given() {
    for (encode, decode) in PAIRS {
        let mut engine = open(encode, &options()).unwrap();
        let mut packed = engine.write(b"first").unwrap().data;
        packed.extend(engine.flush(1.0).unwrap().data);
        packed.extend(engine.write(b"second").unwrap().data);
        let end = engine.finish(&[]).unwrap();
        assert_eq!(end.bytes_written, 11.0);
        packed.extend(end.data);
        assert_eq!(compress(decode, &packed, &options()).unwrap(), b"firstsecond", "{encode:?}");
    }
}

#[test]
fn reset_starts_every_family_over() {
    let quality = params(&[("1", 5.0)]);
    for (encode, decode, options) in [
        (Algorithm::Gzip, Algorithm::Gunzip, options()),
        (Algorithm::Brotlicompress, Algorithm::Brotlidecompress, quality),
        (Algorithm::Zstdcompress, Algorithm::Zstddecompress, options()),
    ] {
        let mut engine = open(encode, &options).unwrap();
        engine.write(b"abandoned").unwrap();
        engine.stream.reset().unwrap();
        let packed = engine.finish(b"kept").unwrap().data;

        let mut engine = open(decode, &self::options()).unwrap();
        engine.write(&packed[..packed.len() / 2]).unwrap();
        engine.stream.reset().unwrap();
        assert_eq!(engine.finish(&packed).unwrap().data, b"kept", "{encode:?}");
    }
}

#[test]
fn flush_kinds_outside_the_family_are_refused() {
    for (algorithm, max) in
        [(Algorithm::Deflate, 5.0), (Algorithm::Brotlicompress, 3.0), (Algorithm::Zstdcompress, 2.0)]
    {
        let mut engine = open(algorithm, &options()).unwrap();
        engine.flush(max).unwrap();
        for kind in [max + 1.0, -1.0, 0.5, f64::NAN] {
            let error = engine.flush(kind).unwrap_err();
            assert_eq!(error.code.as_deref(), Some("ERR_OUT_OF_RANGE"), "{algorithm:?} {kind}");
        }
    }
    assert_eq!(
        open(Algorithm::Zstdcompress, &options()).unwrap().flush(3.0).unwrap_err().message,
        "The value of \"kind\" is out of range. It must be >= 0 and <= 2. Received 3"
    );
}

// `deflateParams` answers Z_BUF_ERROR when the output it is given cannot take what the stream
// still holds, and has then changed nothing. That used to pass for success.
#[test]
fn params_take_effect_when_the_pending_output_outgrows_a_chunk() {
    let (first, second) = (noise(60_000), vec![b'a'; 60_000]);
    let mut stream = deflate::ZlibCodec::open(deflate::Mode::Deflate, &options()).unwrap();
    let mut chunk = [0u8; 64];
    let mut packed = Vec::new();

    // Feed the stream without draining it, as an engine never does, so output is left inside.
    let mut offset = 0;
    while offset < first.len() {
        let step = stream.step(&first[offset..], &mut chunk, deflate::FLUSH.write).unwrap();
        offset += step.consumed;
        packed.extend_from_slice(&chunk[..step.produced]);
    }
    let flushed = stream.params(0, 0, &mut chunk).unwrap();
    assert!(flushed.len() > chunk.len(), "the change flushed only {} bytes", flushed.len());
    packed.extend(flushed);

    // Level 0 stores what follows, which shows in the size of the output.
    let mut engine = open(Algorithm::Deflate, &options()).unwrap();
    engine.stream = Box::new(stream);
    let stored = engine.finish(&second).unwrap().data;
    assert!(stored.len() >= second.len(), "the second half was compressed to {} bytes", stored.len());
    packed.extend(stored);
    assert_eq!(compress(Algorithm::Inflate, &packed, &options()).unwrap(), [first, second].concat());

    // Any strategy zlib has is taken, though it is not applied; others are refused.
    let mut engine = open(Algorithm::Deflate, &options()).unwrap();
    engine.params(1.0, 2.0).unwrap();
    assert_eq!(engine.params(1.0, 5.0).unwrap_err().code.as_deref(), Some("Z_STREAM_ERROR"));

    // Node leaves `params` on the other zlib streams alone, and has none for the other families.
    assert!(open(Algorithm::Inflate, &options()).unwrap().params(1.0, 0.0).unwrap().data.is_empty());
    let unsupported = open(Algorithm::Zstdcompress, &options()).unwrap().params(1.0, 0.0).unwrap_err();
    assert_eq!(unsupported.code.as_deref(), Some("ERR_INVALID_ARG_TYPE"));
}

#[test]
fn parameter_keys_are_read_as_javascript_reads_them() {
    let keys = |keys: &[&str]| {
        let options = params(&keys.iter().map(|key| (*key, 1.0)).collect::<Vec<_>>());
        parameters(&options, 9.0, "ERR_BROTLI_INVALID_PARAM", "Brotli")
            .map(|seen| seen.into_iter().map(|(key, _)| key).collect::<Vec<_>>())
    };
    assert_eq!(keys(&["1", " 2 ", "", "3e0", "4.0"]).unwrap(), [1, 2, 0, 3, 4]);
    for refused in ["1.5", "10", "-1", "x", "nan", "inf", "Infinity"] {
        let error = keys(&[refused]).unwrap_err();
        assert_eq!(error.code.as_deref(), Some("ERR_BROTLI_INVALID_PARAM"), "{refused:?}");
        assert_eq!(error.message, format!("{refused} is not a valid Brotli parameter"));
    }
    // A key that names a slot already taken is refused, however it is spelled.
    assert!(keys(&["1", "1.0"]).is_err());
    assert!(keys(&["", "0"]).is_err());
}

#[test]
fn brotli_parameters_follow_libbrotli() {
    let input = noise(10_000);
    // NPOSTFIX and NDIRECT are accepted as libbrotli accepts them, and a window past the
    // host's limit is brought into range the way one past the format's is.
    let tuned = params(&[("1", 4.0), ("2", 30.0), ("6", 1.0), ("7", 1.0), ("8", 4.0), ("9", 0.0)]);
    let large = params(&[("1", 1.0)]);
    let packed = compress(Algorithm::Brotlicompress, &input, &tuned).unwrap();
    assert_eq!(compress(Algorithm::Brotlidecompress, &packed, &large).unwrap(), input);

    for refused in [params(&[("9", 1.0)]), params(&[("4", 2.0)])] {
        let error = open_error(Algorithm::Brotlicompress, &refused);
        assert_eq!(error.code.as_deref(), Some("ERR_ZLIB_INITIALIZATION_FAILED"));
    }
    let error = open_error(Algorithm::Brotlidecompress, &params(&[("2", 1.0)]));
    assert_eq!(error.code.as_deref(), Some("ERR_ZLIB_INITIALIZATION_FAILED"));
}

#[test]
fn a_stream_cannot_declare_a_window_past_the_hosts_limit() {
    let decode = |algorithm, options: &Options, max_window_log, pieces: &[&[u8]]| {
        let limits = ZlibLimits { max_window_log, ..ZlibLimits::default() };
        let mut engine = super::open(algorithm, options, &limits).unwrap();
        pieces.iter().try_for_each(|piece| engine.write(piece).map(drop)).err().and_then(|error| error.code)
    };

    let input = noise(100_000);
    let window = params(&[("2", 24.0), ("6", 1.0)]);
    let packed = compress(Algorithm::Brotlicompress, &input, &window).unwrap();
    let large = params(&[("1", 1.0)]);
    let refused = Some("ERR__ERROR_FORMAT_WINDOW_BITS".to_owned());
    assert_eq!(decode(Algorithm::Brotlidecompress, &large, 24, &[&packed]), None);
    assert_eq!(decode(Algorithm::Brotlidecompress, &large, 23, &[&packed]), refused);
    assert_eq!(decode(Algorithm::Brotlidecompress, &large, 23, &[&packed[..1], &packed[1..]]), refused);

    // Unpledged, so the frame declares its window rather than its size.
    let mut engine = open(Algorithm::Zstdcompress, &params(&[("101", 24.0)])).unwrap();
    let mut packed = engine.write(&input).unwrap().data;
    packed.extend(engine.finish(&[]).unwrap().data);
    let refused = Some("ZSTD_error_frameParameter_windowTooLarge".to_owned());
    for options in [options(), params(&[("100", 0.0)])] {
        assert_eq!(decode(Algorithm::Zstddecompress, &options, 24, &[&packed]), None);
        assert_eq!(decode(Algorithm::Zstddecompress, &options, 23, &[&packed]), refused);
    }
}

#[test]
fn zstd_parameters_are_checked_and_bounded() {
    let input = noise(10_000);
    let tuned = params(&[("100", 3.0), ("101", 20.0), ("107", 0.0), ("160", 1.0), ("201", 1.0), ("400", 0.0)]);
    let packed = compress(Algorithm::Zstdcompress, &input, &tuned).unwrap();
    let bounded = params(&[("100", 27.0)]);
    assert_eq!(compress(Algorithm::Zstddecompress, &packed, &bounded).unwrap(), input);

    let negative = compress(Algorithm::Zstdcompress, &input, &params(&[("100", -5.0)])).unwrap();
    assert_eq!(compress(Algorithm::Zstddecompress, &negative, &options()).unwrap(), input);

    // Tables past the host's window limit, values libzstd refuses, and numbers it has no
    // parameter for all fail the way a refused parameter does in Node.
    for refused in
        [("101", 28.0), ("102", 30.0), ("103", 30.0), ("161", 30.0), ("107", 10.0), ("201", 2.0), ("150", 1.0)]
    {
        let error = open_error(Algorithm::Zstdcompress, &params(&[refused]));
        assert_eq!(error.code.as_deref(), Some("ERR_ZLIB_INITIALIZATION_FAILED"), "{refused:?}");
        assert_eq!(error.message, "Setting parameter failed");
    }
    let error = open_error(Algorithm::Zstddecompress, &params(&[("100", 31.0)]));
    assert_eq!(error.message, "Setting parameter failed");
    let error = open_error(Algorithm::Zstdcompress, &params(&[("403", 1.0)]));
    assert_eq!(error.code.as_deref(), Some("ERR_ZSTD_INVALID_PARAM"));

    let pledged = Options { pledged_src_size: Some(3.0), ..options() };
    assert!(compress(Algorithm::Zstdcompress, b"abc", &pledged).is_ok());
    // A stream is held to its pledge; a single call that ends the frame pledges for itself.
    let mut engine = open(Algorithm::Zstdcompress, &pledged).unwrap();
    assert_eq!(engine.write(b"abcd").unwrap_err().code.as_deref(), Some("ZSTD_error_srcSize_wrong"));
}

#[test]
fn checksums_continue_from_a_previous_one() {
    assert_eq!(crc32(b"123456789", 0), 0xcbf4_3926);
    assert_eq!(crc32(b"6789", crc32(b"12345", 0)), 0xcbf4_3926);
}
