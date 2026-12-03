//! Tests of the reader against bytes Node wrote: `v8.serialize(value).toString("hex")`.

use serde_json::{Value as Json, json};

use super::*;
use crate::hosts::v8::tests::{from_hex, on_small_stack};

fn reader(bytes: &str, defaults: bool) -> Reader {
    let mut reader = Reader::new(from_hex(bytes), defaults, &V8Limits::default());
    reader.read_header().unwrap();
    reader
}

fn read(bytes: &str) -> Result<Json, Failure> {
    let graph: Json = serde_json::from_str(&reader(bytes, true).read_value()?).unwrap();
    Ok(graph)
}

/// The root node of the value the bytes hold.
fn root(bytes: &str) -> Json {
    let graph = read(bytes).unwrap();
    graph["nodes"][graph["root"].as_u64().unwrap() as usize].clone()
}

fn fails_to_clone(bytes: &str) {
    assert_eq!(read(bytes), Err(Failure::Clone), "{bytes}");
}

#[test]
fn reads_back_references_and_views() {
    // [m, m, new Map([[m, m]]), new Set([m]), /a/gi, new Date(5)]
    let graph = read("ff0f41066f22017849027b015e013b5e015e013a02275e012c015222016103440000000000001440240006").unwrap();
    let nodes = graph["nodes"].as_array().unwrap();
    let root = &nodes[graph["root"].as_u64().unwrap() as usize];
    let entries = root["entries"].as_array().unwrap();
    let node = |entry: usize| &nodes[entries[entry][1].as_u64().unwrap() as usize];
    assert_eq!(entries[0][1], entries[1][1]);
    assert_eq!(node(2)["entries"], json!([[entries[0][1], entries[0][1]]]));
    assert_eq!(node(3)["entries"], json!([entries[0][1]]));
    assert_eq!(node(4)["flags"], "gi");
    assert_eq!(node(5)["value"], "5");

    // new Serializer(): [new Uint16Array(buffer, 2, 2), new DataView(buffer), buffer]
    let graph = read("ff0f41034208000000000000000056570204005e01563f0008005e01240003").unwrap();
    let nodes = graph["nodes"].as_array().unwrap();
    let buffer = nodes.iter().position(|node| node["type"] == "buffer").unwrap();
    let views: Vec<_> = nodes.iter().filter(|node| node["type"] == "view").collect();
    assert_eq!(views[0], &json!({ "type": "view", "name": "Uint16Array", "buffer": buffer, "offset": 2, "length": 4 }));
    assert_eq!(views[1], &json!({ "type": "view", "name": "DataView", "buffer": buffer, "offset": 0, "length": 8 }));
    assert_eq!(nodes[graph["root"].as_u64().unwrap() as usize]["entries"][2][1], buffer);
}

#[test]
fn reads_primitives_and_keys_as_v8_does() {
    assert_eq!(root("ff0f4901")["value"], "-1");
    assert_eq!(root("ff0f4e0000e0ffffffef41")["value"], "4294967295");
    assert_eq!(root("ff0f4e0000000000000080")["value"], "-0");
    assert_eq!(root("ff0f220361ff62")["value"], "aÿb");
    assert_eq!(root("ff0f63043dd89adc")["value"], "💚");
    assert_eq!(root("ff0f5a2100000000000000000100000000000000")["value"], "-18446744073709551616");
    assert_eq!(root("ff0f5a067b0000")["value"], "123");
    assert_eq!(root("ff0f5a110000000000000000")["value"], "0");
    // Padding before a tag, and a count V8 only verifies in debug builds.
    assert_eq!(root("ff0f0000490200")["value"], "1");
    assert_eq!(root("ff0f3f054902")["value"], "1");
    // Varints wider than 32 bits lose their high bits rather than failing.
    assert_eq!(root("ff0f55ffffffffff7f")["value"], "4294967295");
    assert_eq!(root("ff0f49ffffffffff7f")["value"], "-2147483648");
    assert_eq!(root("ff0f55ffffffffffffffffffffff7f")["value"], "4294967295");
    // Keys: 1.5, -1, NaN, 1e21, -0 and 1.5e-7 as doubles, then 4294967295 as a uint32.
    for (key, name) in [
        ("4e000000000000f83f", "1.5"),
        ("4901", "-1"),
        ("4e000000000000f87f", "NaN"),
        ("4e50efe2d6e41a4b44", "1e+21"),
        ("4e0000000000000080", "0"),
        ("4e76830df4f521843e", "1.5e-7"),
        ("55ffffffff0f", "4294967295"),
    ] {
        assert_eq!(root(&format!("ff0f6f{key}49027b01"))["entries"][0][0], name);
    }
}

#[test]
fn reads_arrays_with_holes_and_properties() {
    let array = root("ff0f41032d49022d240003");
    assert_eq!((&array["length"], array["entries"].as_array().unwrap().len()), (&json!(3), 1));
    assert_eq!(array["entries"][0][0], "1");
    // [1] with a property "5", which V8 writes after the elements.
    assert_eq!(root("ff0f410149022201354906240101")["entries"][1][0], "5");
    let sparse = root("ff0f61034900490249044906400203");
    assert_eq!(sparse["entries"].as_array().unwrap().iter().map(|entry| &entry[0]).collect::<Vec<_>>(), ["0", "2"]);
}

#[test]
fn refuses_what_v8_refuses() {
    for bytes in [
        // Counts that disagree with what was read: object, dense, sparse, map, set.
        "ff0f6f22016149027b02",
        "ff0f41014902240002",
        "ff0f41014902240101",
        "ff0f610349004902400203",
        "ff0f610349004902400104",
        "ff0f3b490249023a03",
        "ff0f3b49023a01",
        "ff0f2749022c02",
        // A dense array longer than the data.
        "ff0f41ffffffff0f",
        // An odd number of bytes in a two-byte string.
        "ff0f6303e9003d",
        // RegExp flags: an unknown bit, the linear flag, both `u` and `v`.
        "ff0f522201618004",
        "ff0f5222016140",
        "ff0f522201619002",
        // Keys that are neither strings nor numbers.
        "ff0f6f5449027b01",
        "ff0f6f6f7b0049027b01",
        // A BigInt with a sign and no digits.
        "ff0f5a01",
        // A reference to an object that was never read, shared and transferred buffers.
        "ff0f5e05",
        "ff0f7500",
        "ff0f7400",
        // Truncated values.
        "ff0f",
        "ff0f6f",
        "ff0f4e0000",
        "ff0f2205",
    ] {
        fails_to_clone(bytes);
    }
    // A plain Deserializer has no way to read a host object.
    assert_eq!(reader("ff0f5c0a026162", false).read_value(), Err(Failure::Clone));
}

#[test]
fn checks_views_against_their_buffers() {
    // new Uint8Array(buffer) for a two-byte buffer, as a plain Serializer writes it.
    let view = root("ff0f420201025642000200");
    assert_eq!((&view["name"], &view["offset"], &view["length"]), (&json!("Uint8Array"), &json!(0), &json!(2)));
    for bytes in [
        // Past the end of the buffer; not on an element boundary; of an unknown kind.
        "ff0f420201025642010200",
        "ff0f4204010203045657010200",
        "ff0f420201025641000200",
        // Length-tracking, or backed by a resizable buffer, over a buffer that is neither.
        "ff0f420201025642000003",
        "ff0f420201025642000001",
        // A resizable buffer whose view does not say so; one larger than its maximum.
        "ff0f7e020801025642000200",
        "ff0f7e02010102",
    ] {
        fails_to_clone(bytes);
    }
}

#[test]
fn reads_resizable_buffers_as_buffers() {
    // new ArrayBuffer(2, { maxByteLength: 8 }) holding 1, 2.
    assert_eq!(root("ff0f7e02080102"), json!({ "type": "buffer", "bytes": [1, 2] }));
    // new Uint8Array(buffer) and new Uint8Array(buffer, 1): both track the buffer's length.
    let whole = root("ff0f7e020801025642000003");
    assert_eq!((&whole["offset"], &whole["length"]), (&json!(0), &json!(2)));
    let tracking = root("ff0f7e020801025642010003");
    assert_eq!((&tracking["offset"], &tracking["length"]), (&json!(1), &json!(1)));
}

#[test]
fn reads_host_objects_as_node_writes_them() {
    assert_eq!(root("ff0f5c0a026162"), json!({ "type": "node-buffer", "bytes": [97, 98] }));
    // new Float16Array([1.5]), then a Uint32Array given three bytes: no whole element.
    let graph = read("ff0f5c0d02003e").unwrap();
    assert_eq!(
        graph["nodes"][0],
        json!({ "type": "view", "name": "Float16Array", "buffer": 1, "offset": 0, "length": 2 })
    );
    assert_eq!(graph["nodes"][1], json!({ "type": "buffer", "bytes": [0, 62] }));
    assert_eq!(root("ff0f5c0603000000")["length"], 0);
    fails_to_clone("ff0f5c0e0100");
}

#[test]
fn reads_errors_and_wrapper_objects_through_and_reports_them_unsupported() {
    for bytes in [
        // new Error("x") without a stack; a RangeError with one; a TypeError with a cause;
        // a message in two-byte characters; an error that is its own cause.
        "ff0f726d2201782e",
        "ff0f72526d2204626f6f6d73220353544b2e",
        "ff0f72546d22017473220153636f22016149027b012e",
        "ff0f726d6306e9003dd89adc732201732e",
        "ff0f72635e002e",
        "ff0f722e",
        // new Boolean(true), new Boolean(false), new Number(1.5), Object(123n), Object(-5n),
        // new String("ab"), new String("💚").
        "ff0f79",
        "ff0f78",
        "ff0f6e000000000000f83f",
        "ff0f7a107b00000000000000",
        "ff0f7a110500000000000000",
        "ff0f7322026162",
        "ff0f730063043dd89adc",
        // An object holding one of them.
        "ff0f6f220161797b01",
    ] {
        assert_eq!(read(bytes), Err(Failure::Unrepresentable), "{bytes}");
    }
    for bytes in [
        // An error's parts out of V8's order, an unknown part, a stack that is no string, a
        // missing end; wrapper objects without their value.
        "ff0f72732201536d220174542e",
        "ff0f726d220174542e",
        "ff0f72512e",
        "ff0f727349022e",
        "ff0f726d220178",
        "ff0f734902",
        "ff0f6e0000",
        "ff0f7a01",
    ] {
        fails_to_clone(bytes);
    }
}

#[test]
fn a_failed_read_leaves_the_reader_where_it_was() {
    // 1, new Boolean(true) inside an array, a bad reference, then 2.
    let mut reader = reader("ff0f49024101792400015e074904", true);
    assert!(reader.read_value().unwrap().contains(r#""root":0"#));
    let at = reader.at;
    assert_eq!(reader.read_value(), Err(Failure::Unrepresentable));
    assert_eq!((reader.at, reader.nodes.len(), reader.ids.len()), (at, 1, 0));
    // Callers step over what they cannot read with the raw accessors.
    reader.bytes(6).unwrap();
    assert_eq!(reader.read_value(), Err(Failure::Clone));
    reader.bytes(2).unwrap();
    let graph: Json = serde_json::from_str(&reader.read_value().unwrap()).unwrap();
    assert_eq!(
        graph,
        json!({ "root": 1, "nodes": [{ "type": "number", "value": "1" }, { "type": "number", "value": "2" }] })
    );
}

#[test]
fn versions_are_checked_as_v8_checks_them() {
    for (bytes, version) in [("ff0d4902", 13), ("ff0e4902", 14), ("ff0f4902", 15), ("4902", 0)] {
        let mut reader = Reader::new(from_hex(bytes), true, &V8Limits::default());
        reader.read_header().unwrap();
        assert_eq!(reader.version(), version);
        assert!(reader.read_value().is_ok());
    }
    for bytes in ["ff004902", "ff0c4902", "ff104902", "ff"] {
        assert_eq!(
            Reader::new(from_hex(bytes), true, &V8Limits::default()).read_header(),
            Err(Failure::Version),
            "{bytes}"
        );
    }
    // Version 13 has no view flags.
    assert_eq!(root("ff0d4202010256420002")["length"], 2);
    // Headerless data is one value to the end of the buffer, with bare UTF-8 strings where
    // newer versions write tagged ones.
    let headerless = |bytes: &str| Reader::new(from_hex(bytes), true, &V8Limits::default()).read_value();
    assert!(headerless("6f22016149027b01").is_ok());
    assert!(headerless("6f22016149027b0100").is_ok());
    assert_eq!(headerless("49024904"), Err(Failure::Clone));
    assert_eq!(headerless("5222016103"), Err(Failure::Clone));
    assert!(headerless("52016103").is_ok());
}

#[test]
fn nesting_is_limited_and_fits_a_small_stack() {
    on_small_stack(|| {
        // Sets within sets, the innermost empty: 27 ... 2c 00 2c 01 ...
        let nested = |depth: usize| {
            let mut data = vec![0xFF, 0x0F];
            data.extend(std::iter::repeat_n(tag::BEGIN_SET, depth));
            data.extend_from_slice(&[tag::END_SET, 0]);
            data.extend(std::iter::repeat_n([tag::END_SET, 1], depth - 1).flatten());
            let mut reader = Reader::new(data, true, &V8Limits::default());
            reader.read_header().unwrap();
            reader
        };
        // The default depth is what has to fit.
        let max_depth = V8Limits::default().max_depth;
        let mut deepest = nested(max_depth);
        deepest.read_value().unwrap();
        assert_eq!(deepest.nodes.len(), max_depth);

        let mut deeper = nested(max_depth + 1);
        assert_eq!(deeper.read_value(), Err(Failure::Depth));
        assert!(deeper.nodes.is_empty());

        // A megabyte of whatever opens a level or defers to another value: sets, maps, counts to
        // verify, dense arrays (A 01), error causes (r c), then sparse arrays and objects whose
        // one property holds the next (a 01 I 00, o " 01 a).
        let levels: [&[u8]; 7] = [
            &[tag::BEGIN_SET],
            &[tag::BEGIN_MAP],
            &[tag::VERIFY_OBJECT_COUNT],
            &[tag::BEGIN_DENSE_ARRAY, 1],
            &[tag::ERROR, error_tag::CAUSE],
            &[tag::BEGIN_SPARSE_ARRAY, 1, tag::INT32, 0],
            &[tag::BEGIN_OBJECT, tag::ONE_BYTE_STRING, 1, b'a'],
        ];
        for level in levels {
            let data = [&[0xFF, 0x0F], level.repeat((1 << 20) / level.len()).as_slice()].concat();
            let mut reader = Reader::new(data, true, &V8Limits::default());
            reader.read_header().unwrap();
            assert_eq!(reader.read_value(), Err(Failure::Depth), "{level:?}");
        }
        // A key is not a place to nest.
        assert_eq!(read("ff0f6f6f6f6f"), Err(Failure::Clone));
    });
}

#[test]
fn bigints_are_capped() {
    // Z with a length of as many digits as a BigInt may have and one byte more.
    let limits = V8Limits { max_bigint_words: 4, ..V8Limits::default() };
    let mut data = vec![0xFF, 0x0F, tag::BIGINT];
    wire::write_varint(&mut data, ((limits.max_bigint_words as u64 * 8) + 1) << 1);
    data.resize(data.len() + limits.max_bigint_words * 8 + 1, 1);
    let mut reader = Reader::new(data, true, &limits);
    reader.read_header().unwrap();
    assert_eq!(reader.read_value(), Err(Failure::BigInt));
}

#[test]
fn each_read_returns_every_node_so_far() {
    // Two values in one stream: an object, then an array holding it again.
    let mut reader = reader("ff0f6f7b0041015e00240001", true);
    let first: Json = serde_json::from_str(&reader.read_value().unwrap()).unwrap();
    assert_eq!(first, json!({ "root": 0, "nodes": [{ "type": "object", "entries": [] }] }));
    let second: Json = serde_json::from_str(&reader.read_value().unwrap()).unwrap();
    assert_eq!(second["root"], 1);
    assert_eq!(second["nodes"][0], first["nodes"][0]);
    assert_eq!(second["nodes"][1], json!({ "type": "array", "length": 1, "entries": [["0", 0]] }));
    assert_eq!(reader.remaining(), 0);
}

#[test]
fn a_session_holds_a_limited_number_of_nodes_and_references() {
    // A set of `count` items: undefineds, which are nodes, or references to the set itself.
    const MAX: usize = 1000;
    let limits = V8Limits { max_nodes: MAX, ..V8Limits::default() };
    let set_of = |item: &[u8], count: usize| {
        let mut data = vec![0xFF, 0x0F, tag::BEGIN_SET];
        data.extend(item.repeat(count));
        data.push(tag::END_SET);
        wire::write_varint(&mut data, count as u64);
        let mut reader = Reader::new(data, true, &limits);
        reader.read_header().unwrap();
        reader
    };
    let itself = [tag::OBJECT_REFERENCE, 0];
    assert!(set_of(&itself, MAX - 1).read_value().is_ok());
    for item in [&[tag::UNDEFINED][..], &itself] {
        let mut reader = set_of(item, MAX);
        assert_eq!(reader.read_value(), Err(Failure::Memory));
        assert_eq!((reader.nodes.len(), reader.references), (0, 0));
    }
}
