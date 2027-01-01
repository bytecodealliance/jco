//! Tests of the writer and the reader together, and what the other test modules share.

use serde_json::{Value as Json, json};

use super::*;
use crate::limits::V8Limits;

pub(super) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(super) fn from_hex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
}

/// Runs a test on a thread with less stack than a host call is sure to have: wasmtime gives
/// a fiber 2 MiB, of which the guest's own frames take at most 512 KiB.
pub(super) fn on_small_stack(test: impl FnOnce() + Send + 'static) {
    let thread = std::thread::Builder::new().stack_size(1 << 20).spawn(test).unwrap();
    thread.join().unwrap();
}

/// What a writer makes of `graph`, read back as the root node of a reader's graph.
fn round_trip(graph: Json, defaults: bool) -> (Json, Json) {
    let mut writer = Writer::new(defaults, &V8Limits::default());
    writer.write_header().unwrap();
    writer.write_value(&graph.to_string()).unwrap();
    let mut reader = Reader::new(writer.release_buffer(), defaults, &V8Limits::default());
    reader.read_header().unwrap();
    let read: Json = serde_json::from_str(&reader.read_value().unwrap()).unwrap();
    let root = read["nodes"][read["root"].as_u64().unwrap() as usize].clone();
    (root, read)
}

#[test]
fn failures_are_reported_as_node_reports_them() {
    let reported = |failure: Failure| {
        let error = Error::from(failure);
        (error.name, error.message, error.code)
    };
    let plain = |name: &str, message: &str| (name.to_owned(), message.to_owned(), None);
    assert_eq!(reported(Failure::Clone), plain("Error", "Unable to deserialize cloned data."));
    assert_eq!(reported(Failure::Depth), plain("RangeError", "Maximum call stack size exceeded"));
    assert_eq!(reported(Failure::BigInt), plain("RangeError", "Maximum BigInt size exceeded"));
    assert_eq!(reported(Failure::HostObject(10)), plain("Error", "[object Uint8Array] could not be cloned."));
    assert_eq!(
        reported(Failure::TooLarge(V8Limits::default().max_serialized_len)),
        (
            "RangeError".to_owned(),
            "Cannot create a Buffer larger than 268435456 bytes".to_owned(),
            Some("ERR_BUFFER_TOO_LARGE".to_owned())
        )
    );
    for (failure, code) in [
        (Failure::Graph, "ERR_INVALID_ARG_VALUE"),
        (Failure::Memory, "ERR_MEMORY_ALLOCATION_FAILED"),
        (Failure::Unrepresentable, "ERR_JCO_UNSUPPORTED_NODE_API"),
    ] {
        assert_eq!(reported(failure).2.as_deref(), Some(code));
    }
}

#[test]
fn values_round_trip() {
    for node in [
        json!({ "type": "undefined" }),
        json!({ "type": "value", "value": null }),
        json!({ "type": "value", "value": false }),
        json!({ "type": "value", "value": "one byte: é" }),
        json!({ "type": "value", "value": "two bytes: 💚" }),
        json!({ "type": "number", "value": "-0" }),
        json!({ "type": "number", "value": "NaN" }),
        json!({ "type": "number", "value": "1.5e-7" }),
        json!({ "type": "number", "value": "-2147483648" }),
        json!({ "type": "bigint", "value": "-340282366920938463463374607431768211456" }),
        json!({ "type": "date", "value": "1700000000000" }),
        json!({ "type": "regexp", "source": "a+", "flags": "dgimsvy" }),
        json!({ "type": "buffer", "bytes": [0, 1, 255] }),
        json!({ "type": "node-buffer", "bytes": [104, 105] }),
        json!({ "type": "object", "entries": [] }),
        json!({ "type": "map", "entries": [] }),
        json!({ "type": "set", "entries": [] }),
        json!({ "type": "array", "length": 7, "entries": [] }),
    ] {
        assert_eq!(round_trip(json!([node]), true).0, node);
    }
}

// Each fixture is what Node wrote for the value above it; reading it and writing the graph
// read must give the same bytes back.
#[test]
fn rewrites_what_node_wrote_byte_for_byte() {
    let rewritten = |bytes: &str, defaults: bool| {
        let mut reader = Reader::new(from_hex(bytes), defaults, &V8Limits::default());
        reader.read_header().unwrap();
        let mut writer = Writer::new(defaults, &V8Limits::default());
        writer.write_header().unwrap();
        writer.write_value(&reader.read_value().unwrap()).unwrap();
        hex(&writer.release_buffer())
    };

    // The conformance fixture's value: { shared, alias: shared, bigint: 123n,
    // bytes: Buffer.from("hello 💚"), numbers: new Uint32Array([0xffffffff, 42]),
    // map: new Map([[shared, shared]]), set: new Set([shared]),
    // special: [-0, Infinity, NaN, undefined], self }, with shared = { value: 42 }.
    let fixture = "ff0f6f22067368617265646f220576616c756549547b012205616c6961735e012206626967696e745a107b00\
        000000000000220562797465735c0a0a68656c6c6f20f09f929a22076e756d626572735c0608ffffffff2a00000022036d\
        61703b5e015e013a022203736574275e012c0122077370656369616c41044e00000000000000804e000000000000f07f4e\
        000000000000f87f5f240004220473656c665e007b09";
    assert_eq!(rewritten(fixture, true), fixture);

    // [[], {}, [1, , 3], "é", "💚x", /a+/gv, new Date(1700000000000), -(2n ** 70n),
    // new Float64Array([1.5]), new DataView(new ArrayBuffer(2)), new ArrayBuffer(3), null, true,
    // false, 1.5, -7, 2 ** 31, { 7: "seven", x: [undefined] }]
    let fixture = "ff0f411241002400006f7b00610349004902490449064002032201e963063dd89adc7800522202612b810244\
        00008056febc78425a21000000000000000040000000000000005c0808000000000000f83f5c09020000420300000030\
        54464e000000000000f83f490d4e000000000000e0416f490e2205736576656e22017841015f2400017b02240012";
    assert_eq!(rewritten(fixture, true), fixture);

    // new Serializer(), for a buffer of the bytes 1 to 8: { a: new Uint8Array(buffer, 1, 2),
    // b: new Float32Array(buffer, 4, 1), c: buffer, d: new BigInt64Array(buffer) }
    let fixture = "ff0f6f2201614208010203040506070856420102002201625e0156660404002201635e012201645e01567100\
        08007b04";
    assert_eq!(rewritten(fixture, false), fixture);
}

#[test]
fn graphs_round_trip_with_their_identities() {
    // An object that holds itself, a map and a set of itself, and two views of one buffer.
    let graph = json!([
        { "type": "object", "entries": [["self", 0], ["map", 1], ["set", 2], ["views", 3], ["7", 0]] },
        { "type": "map", "entries": [[0, 0]] },
        { "type": "set", "entries": [0] },
        { "type": "array", "length": 2, "entries": [["0", 4], ["1", 6], ["tail", 5]] },
        { "type": "view", "name": "Uint16Array", "buffer": 5, "offset": 2, "length": 2 },
        { "type": "buffer", "bytes": [1, 2, 3, 4] },
        { "type": "view", "name": "DataView", "buffer": 5, "offset": 1, "length": 3 },
    ]);
    // A plain serializer keeps the views on their one buffer.
    let (root, read) = round_trip(graph.clone(), false);
    let entry = |node: &Json, key: &str| {
        let entries = node["entries"].as_array().unwrap();
        entries.iter().find(|entry| entry[0] == key).unwrap()[1].as_u64().unwrap() as usize
    };
    let this = read["root"].as_u64().unwrap() as usize;
    assert_eq!((entry(&root, "self"), entry(&root, "7")), (this, this));
    assert_eq!(read["nodes"][entry(&root, "map")]["entries"], json!([[this, this]]));
    assert_eq!(read["nodes"][entry(&root, "set")]["entries"], json!([this]));
    let views = &read["nodes"][entry(&root, "views")];
    let (first, second) = (&read["nodes"][entry(views, "0")], &read["nodes"][entry(views, "1")]);
    assert_eq!((&first["name"], &first["offset"], &first["length"]), (&json!("Uint16Array"), &json!(2), &json!(2)));
    assert_eq!((&second["name"], &second["offset"], &second["length"]), (&json!("DataView"), &json!(1), &json!(3)));
    assert_eq!(first["buffer"], second["buffer"]);
    assert_eq!(first["buffer"], entry(views, "tail"));
    assert_eq!(read["nodes"][entry(views, "tail")]["bytes"], json!([1, 2, 3, 4]));

    // The default serializer copies what each view shows.
    let (root, read) = round_trip(graph, true);
    let views = &read["nodes"][entry(&root, "views")];
    let first = &read["nodes"][entry(views, "0")];
    assert_eq!((&first["offset"], &first["length"]), (&json!(0), &json!(2)));
    assert_eq!(read["nodes"][first["buffer"].as_u64().unwrap() as usize]["bytes"], json!([3, 4]));
}

#[test]
fn statistics_tell_nothing_of_the_host() {
    let heap = statistics(StatisticsKind::Heap);
    assert_eq!(heap, statistics(StatisticsKind::Heap));
    assert_eq!(heap["heap_size_limit"], 4_294_967_296u64);
    assert!(heap["used_heap_size"].as_u64().unwrap() > 0);
    assert!(statistics(StatisticsKind::Spaces)[0]["space_size"].as_u64().unwrap() > 0);
    assert!(statistics(StatisticsKind::Code)["code_and_metadata_size"].as_u64().unwrap() > 0);
    assert_eq!(statistics(StatisticsKind::CppBrief)["detail_level"], "brief");
}

#[tokio::test]
async fn long_work_runs_on_the_blocking_pool_and_returns_its_state() {
    let worker = std::thread::current().id();
    let mut state = vec![1u8];
    let work = |state: &mut Vec<u8>| {
        state.push(2);
        std::thread::current().id()
    };
    assert_eq!(offload(&mut state, OFFLOAD_THRESHOLD - 1, work).await.unwrap(), worker);
    assert_ne!(offload(&mut state, OFFLOAD_THRESHOLD, work).await.unwrap(), worker);
    assert_eq!(state, [1, 2, 2]);
}
