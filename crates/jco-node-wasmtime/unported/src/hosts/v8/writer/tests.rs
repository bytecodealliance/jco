//! Tests of the writer against the bytes Node writes for the same values.

use serde_json::{Value as Json, json};

use super::*;
use crate::hosts::v8::tests::{hex, on_small_stack};

fn writer(defaults: bool) -> Writer {
    let mut writer = Writer::new(defaults, &V8Limits::default());
    writer.write_header().unwrap();
    writer
}

fn serialize(graph: Json) -> String {
    let mut writer = writer(true);
    writer.write_value(&graph.to_string()).unwrap();
    hex(&writer.buffer)
}

fn number(value: i32) -> Json {
    json!({ "type": "number", "value": value.to_string() })
}

// Expected bytes are what Node's `v8.serialize` produces for the same values.
#[test]
fn writes_what_node_writes() {
    assert_eq!(serialize(json!([{ "type": "node-buffer", "bytes": [97, 98] }])), "ff0f5c0a026162");
    assert_eq!(
        serialize(json!([
            { "type": "object", "entries": [["0", 1], ["a", 2], ["b", 3], ["c", 4]] },
            number(2),
            number(1),
            { "type": "number", "value": "-0" },
            { "type": "number", "value": "2147483648" },
        ])),
        "ff0f6f4900490422016149022201624e00000000000000802201634e000000000000e0417b04"
    );
    assert_eq!(
        serialize(json!([
            { "type": "array", "length": 3, "entries": [["0", 1], ["1", 2], ["2", 3]] },
            number(1),
            { "type": "value", "value": "é" },
            { "type": "value", "value": "💚" },
        ])),
        "ff0f410349022201e90063043dd89adc240003"
    );
    assert_eq!(serialize(json!([{ "type": "bigint", "value": "123" }])), "ff0f5a107b00000000000000");
    assert_eq!(
        serialize(json!([{ "type": "bigint", "value": "-18446744073709551616" }])),
        "ff0f5a2100000000000000000100000000000000"
    );
    assert_eq!(serialize(json!([{ "type": "bigint", "value": "0" }])), "ff0f5a00");
    assert_eq!(serialize(json!([{ "type": "regexp", "source": "a", "flags": "dgimsuy" }])), "ff0f52220161bf01");
    assert_eq!(serialize(json!([{ "type": "date", "value": "NaN" }])), "ff0f44000000000000f87f");
}

// { 2147483647: 1, 2147483648: 1, 4294967294: 1, 4294967295: 1, "01": 1, "-1": 1, "1.5": 1 }
#[test]
fn writes_only_array_indices_as_numeric_keys() {
    let keys = ["2147483647", "2147483648", "4294967294", "4294967295", "01", "-1", "1.5"];
    let entries: Vec<_> = keys.iter().map(|key| json!([key, 1])).collect();
    assert_eq!(
        serialize(json!([{ "type": "object", "entries": entries }, number(1)])),
        "ff0f6f49feffffff0f49024e000000000000e04149024e0000c0ffffffef414902220a34323934393637323935\
         490222023031490222022d3149022203312e3549027b07"
    );
}

#[test]
fn writes_arrays_densely_unless_they_have_holes() {
    let numbers = [number(1), number(2), number(3)];
    let array = |length: u64, entries: Json| {
        let mut nodes = vec![json!({ "type": "array", "length": length, "entries": entries })];
        nodes.extend(numbers.clone());
        serialize(Json::Array(nodes))
    };
    // [1, 2, 3] with a property x; [1, , 3]; an array of 2^32 - 1 holes with properties.
    assert_eq!(array(3, json!([["0", 1], ["1", 2], ["2", 3], ["x", 1]])), "ff0f41034902490449062201784902240103");
    assert_eq!(array(3, json!([["0", 1], ["2", 3]])), "ff0f61034900490249044906400203");
    assert_eq!(
        array(4294967295, json!([["4294967294", 1], ["x", 2], ["4294967295", 3]])),
        "ff0f61ffffffff0f4e0000c0ffffffef4149022201784904220a3432393439363732393549064003ffffffff0f"
    );
    // Keys out of JavaScript's order still make a valid, sparse, array.
    assert_eq!(array(2, json!([["1", 2], ["0", 1]])), "ff0f61024902490449004902400202");
}

#[test]
fn a_large_dense_array_is_written_in_linear_time() {
    let length = 200_000;
    let entries: Vec<_> = (0..length).map(|index| json!([index.to_string(), 1])).collect();
    let mut writer = writer(true);
    writer
        .write_value(&json!([{ "type": "array", "length": length, "entries": entries }, number(0)]).to_string())
        .unwrap();
    assert_eq!(writer.buffer.len(), 2 + 4 + 2 * length + 5);
    assert_eq!(writer.buffer[2], tag::BEGIN_DENSE_ARRAY);
}

// new Serializer() writing [new Uint16Array(buffer, 2, 2), new DataView(buffer), buffer] for
// an 8-byte buffer: the buffer once, then references to it.
#[test]
fn writes_native_views_after_their_buffer() {
    let graph = json!([
        { "type": "array", "length": 3, "entries": [["0", 1], ["1", 3], ["2", 2]] },
        { "type": "view", "name": "Uint16Array", "buffer": 2, "offset": 2, "length": 4 },
        { "type": "buffer", "bytes": [0, 0, 0, 0, 0, 0, 0, 0] },
        { "type": "view", "name": "DataView", "buffer": 2, "offset": 0, "length": 8 },
    ]);
    let mut writer = writer(false);
    writer.write_value(&graph.to_string()).unwrap();
    assert_eq!(hex(&writer.buffer), "ff0f41034208000000000000000056570204005e01563f0008005e01240003");

    // DefaultSerializer copies each view's bytes instead: v8.serialize(new Float16Array([1.5])).
    let graph = json!([
        { "type": "view", "name": "Float16Array", "buffer": 1, "offset": 0, "length": 2 },
        { "type": "buffer", "bytes": [0, 62] },
    ]);
    assert_eq!(serialize(graph), "ff0f5c0d02003e");
}

#[test]
fn a_plain_serializer_refuses_host_objects() {
    for (node, kind) in [
        (json!({ "type": "node-buffer", "bytes": [1] }), 10),
        (json!({ "type": "view", "name": "Float64Array", "buffer": 1, "offset": 0, "length": 0 }), 8),
    ] {
        let mut writer = writer(false);
        writer.set_treat_views_as_host_objects(true);
        let graph = json!([node, { "type": "buffer", "bytes": [] }]).to_string();
        assert_eq!(writer.write_value(&graph), Err(Failure::HostObject(kind)));
        assert_eq!(hex(&writer.buffer), "ff0f");
    }
}

#[test]
fn refuses_views_that_do_not_fit_a_buffer() {
    let view = |buffer: u64, offset: u64, length: u64| json!({ "type": "view", "name": "Uint8Array", "buffer": buffer, "offset": offset, "length": length });
    let buffer = json!({ "type": "buffer", "bytes": [1, 2] });
    for nodes in [
        // A view of itself, which used to recurse without end.
        json!([view(0, 0, 0)]),
        json!([view(1, 0, 0), view(0, 0, 0)]),
        json!([view(1, 0, 0), { "type": "node-buffer", "bytes": [] }]),
        json!([view(5, 0, 0), buffer]),
        json!([view(1, 1, 2), buffer]),
        json!([view(1, 3, 0), buffer]),
        json!([view(1, u64::MAX, 2), buffer]),
        json!([{ "type": "view", "name": "Float128Array", "buffer": 1, "offset": 0, "length": 1 }, buffer]),
    ] {
        for defaults in [false, true] {
            let mut writer = writer(defaults);
            assert_eq!(writer.write_value(&nodes.to_string()), Err(Failure::Graph), "{nodes}");
        }
    }
}

#[test]
fn keeps_identity_across_values_and_forgets_a_failed_one() {
    let mut writer = writer(true);
    let object = json!({ "type": "object", "entries": [] });
    writer.write_value(&json!({ "root": 0, "nodes": [object] }).to_string()).unwrap();
    // The second value holds the first object and a reference to a node that does not exist.
    let broken = json!({ "type": "array", "length": 2, "entries": [["0", 2], ["1", 0], ["2", 9]] });
    let nodes = json!([object, broken, object]);
    assert!(writer.write_value(&json!({ "root": 1, "nodes": nodes }).to_string()).is_err());
    assert_eq!(hex(&writer.buffer), "ff0f6f7b00");
    // Node 2 lost the id the failed write gave it, so it is written in full, as object 1.
    writer.write_value(&json!({ "root": 2, "nodes": nodes }).to_string()).unwrap();
    writer.write_value(&json!({ "root": 0, "nodes": nodes }).to_string()).unwrap();
    writer.write_value(&json!({ "root": 2, "nodes": nodes }).to_string()).unwrap();
    assert_eq!(hex(&writer.buffer), "ff0f6f7b006f7b005e005e01");
}

fn nested(depth: usize) -> String {
    // Node n is an object holding node n + 1; the last holds nothing.
    let mut nodes: Vec<_> = (1..depth).map(|next| json!({ "type": "object", "entries": [["a", next]] })).collect();
    nodes.push(json!({ "type": "object", "entries": [] }));
    Json::Array(nodes).to_string()
}

#[test]
fn nesting_is_limited_and_fits_a_small_stack() {
    on_small_stack(|| {
        // The default depth is what has to fit.
        let max_depth = V8Limits::default().max_depth;
        let mut writer = writer(true);
        writer.write_value(&nested(max_depth)).unwrap();
        assert_eq!(writer.buffer.len(), 2 + 6 * (max_depth - 1) + 3);

        let mut deeper = Writer::new(true, &V8Limits::default());
        assert_eq!(deeper.write_value(&nested(max_depth + 1)), Err(Failure::Depth));

        // Every kind of container counts, however the levels alternate.
        let mut nodes = Vec::new();
        for level in 0..200_000 {
            nodes.push(match level % 3 {
                0 => json!({ "type": "array", "length": 1, "entries": [["0", level + 1]] }),
                1 => json!({ "type": "map", "entries": [[level + 1, level + 1]] }),
                _ => json!({ "type": "set", "entries": [level + 1] }),
            });
        }
        nodes.push(json!({ "type": "undefined" }));
        assert_eq!(
            Writer::new(false, &V8Limits::default()).write_value(&Json::Array(nodes).to_string()),
            Err(Failure::Depth)
        );
    });
}

#[test]
fn a_cycle_is_a_reference_not_a_recursion() {
    let graph = json!([
        { "type": "object", "entries": [["self", 0], ["map", 1]] },
        { "type": "map", "entries": [[1, 0]] },
    ]);
    assert_eq!(serialize(graph), "ff0f6f220473656c665e0022036d61703b5e015e003a027b02");
}

#[test]
fn output_is_capped() {
    let max = 4 << 20;
    let mut writer = Writer::new(true, &V8Limits { max_serialized_len: max, ..V8Limits::default() });
    writer.write_header().unwrap();
    let chunk = vec![0u8; 1 << 20];
    let mut written = 2;
    while written + chunk.len() <= max {
        writer.write_raw_bytes(&chunk).unwrap();
        written += chunk.len();
    }
    assert_eq!(writer.write_raw_bytes(&chunk), Err(Failure::TooLarge(max)));
    // A value is refused too once the buffer is over its limit, and leaves it as it was.
    writer.write_raw_bytes(&vec![0u8; max - written]).unwrap();
    let text = json!([{ "type": "set", "entries": [1, 1] }, { "type": "value", "value": "text" }]).to_string();
    assert_eq!(writer.write_value(&text), Err(Failure::TooLarge(max)));
    assert_eq!(writer.buffer.len(), max);
}
