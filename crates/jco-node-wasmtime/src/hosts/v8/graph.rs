//! Jco's structured-value graphs (`internal/structured-value/types.ts`): the JSON the guest and
//! the host exchange values as.
//!
//! A graph is `{ root, nodes }`, or a bare node array whose root is its first node. Nodes refer
//! to each other by index, and a session's graphs each repeat every node the earlier ones
//! defined, so only the tail of a graph is new to its receiver.

use std::fmt;

use serde::{
    Deserialize, Deserializer, Serialize, Serializer,
    de::{DeserializeSeed, Error as _, IgnoredAny, MapAccess, SeqAccess, Visitor},
};

use super::{Failure, number::to_js_string};

/// One node of a graph, serialized as Jco's `EncodedValue`.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Node {
    Undefined,
    #[serde(rename = "value")]
    Null {
        value: (),
    },
    #[serde(rename = "value")]
    Bool {
        value: bool,
    },
    #[serde(rename = "value")]
    Str {
        value: String,
    },
    Number {
        #[serde(serialize_with = "number_text")]
        value: f64,
    },
    BigInt {
        value: String,
    },
    Date {
        #[serde(serialize_with = "number_text")]
        value: f64,
    },
    Array {
        length: u32,
        entries: Vec<(String, usize)>,
    },
    Object {
        entries: Vec<(String, usize)>,
    },
    Map {
        entries: Vec<(usize, usize)>,
    },
    Set {
        entries: Vec<usize>,
    },
    /// An `ArrayBuffer`.
    Buffer {
        bytes: Vec<u8>,
        /// Whether views of it must say they are backed by a resizable buffer. The graph has no
        /// resizable buffers, so one that is read stays a reader's own knowledge.
        #[serde(skip)]
        resizable: bool,
    },
    /// Node's `Buffer`, with the bytes it shows.
    #[allow(clippy::enum_variant_names)]
    #[serde(rename = "node-buffer")]
    NodeBuffer {
        bytes: Vec<u8>,
    },
    RegExp {
        source: String,
        flags: String,
    },
    /// A typed array or `DataView` over the `Buffer` node at `buffer`; offset and length in bytes.
    View {
        name: String,
        buffer: usize,
        offset: usize,
        length: usize,
    },
}

impl Node {
    /// What a node counts for against the nodes a session may hold: itself and every entry it
    /// holds.
    fn weight(&self) -> usize {
        1 + match self {
            Node::Array { entries, .. } | Node::Object { entries } => entries.len(),
            Node::Map { entries } => entries.len(),
            Node::Set { entries } => entries.len(),
            _ => 0,
        }
    }
}

fn weight(nodes: &[Node]) -> usize {
    nodes.iter().map(Node::weight).sum()
}

/// A graph number: `String(value)`, but for `-0`, which the guest encoder spells out.
fn number_text<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    if *value == 0.0 && value.is_sign_negative() {
        return serializer.serialize_str("-0");
    }
    serializer.serialize_str(&to_js_string(*value))
}

fn parse_number(text: &str) -> f64 {
    match text {
        "Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        text => text.parse().unwrap_or(f64::NAN),
    }
}

/// The union of every node kind's fields. Reading into it needs no buffering of a node whose
/// `type` is not its first key, and a `bytes` array costs a byte per element.
#[derive(Default)]
struct Fields {
    /// The node's `type`.
    kind: String,
    value: Option<Scalar>,
    length: Option<usize>,
    entries: Option<Vec<Entry>>,
    bytes: Option<Vec<u8>>,
    source: Option<String>,
    flags: Option<String>,
    name: Option<String>,
    buffer: Option<usize>,
    offset: Option<usize>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Scalar {
    Bool(bool),
    Text(String),
}

/// An entry of an object or array, of a map, or of a set.
#[derive(Deserialize)]
#[serde(untagged)]
enum Entry {
    Property(String, usize),
    Pair(usize, usize),
    Member(usize),
}

/// Reads a node's entries no further than one node may weigh, which is the nodes a session may
/// hold; the rest are skipped.
struct BoundedEntries(usize);

impl<'de> DeserializeSeed<'de> for BoundedEntries {
    type Value = Option<Vec<Entry>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for BoundedEntries {
    type Value = Option<Vec<Entry>>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("an array of entries")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut entries = Vec::new();
        while entries.len() < self.0 {
            match seq.next_element()? {
                Some(entry) => entries.push(entry),
                None => return Ok(Some(entries)),
            }
        }
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Some(entries))
    }
}

impl Fields {
    fn text(&mut self) -> Option<String> {
        match self.value.take()? {
            Scalar::Text(text) => Some(text),
            Scalar::Bool(_) => None,
        }
    }

    fn properties(&mut self) -> Option<Vec<(String, usize)>> {
        let entries = self.entries.take()?.into_iter();
        entries.map(|entry| if let Entry::Property(key, value) = entry { Some((key, value)) } else { None }).collect()
    }

    fn node(mut self) -> Option<Node> {
        Some(match self.kind.as_str() {
            "undefined" => Node::Undefined,
            "value" => match self.value {
                None => Node::Null { value: () },
                Some(Scalar::Bool(value)) => Node::Bool { value },
                Some(Scalar::Text(value)) => Node::Str { value },
            },
            "number" => Node::Number { value: parse_number(&self.text()?) },
            "bigint" => Node::BigInt { value: self.text()? },
            "date" => Node::Date { value: parse_number(&self.text()?) },
            "array" => Node::Array { length: u32::try_from(self.length?).ok()?, entries: self.properties()? },
            "object" => Node::Object { entries: self.properties()? },
            "map" => {
                let entries = self.entries?.into_iter();
                let pair = |entry| if let Entry::Pair(key, value) = entry { Some((key, value)) } else { None };
                Node::Map { entries: entries.map(pair).collect::<Option<_>>()? }
            }
            "set" => {
                let entries = self.entries?.into_iter();
                let member = |entry| if let Entry::Member(value) = entry { Some(value) } else { None };
                Node::Set { entries: entries.map(member).collect::<Option<_>>()? }
            }
            "buffer" => Node::Buffer { bytes: self.bytes?, resizable: false },
            "node-buffer" => Node::NodeBuffer { bytes: self.bytes? },
            "regexp" => Node::RegExp { source: self.source?, flags: self.flags? },
            "view" => Node::View { name: self.name?, buffer: self.buffer?, offset: self.offset?, length: self.length? },
            _ => return None,
        })
    }
}

/// Reads one node of a session that may hold `max_nodes`. Written by hand, where the fields
/// could derive it, to hand that bound to the node's entries.
#[derive(Clone, Copy)]
struct NodeSeed {
    max_nodes: usize,
}

impl<'de> DeserializeSeed<'de> for NodeSeed {
    type Value = Node;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Node, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for NodeSeed {
    type Value = Node;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a node")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut node: A) -> Result<Node, A::Error> {
        let mut fields = Fields::default();
        // As a derived reader would have it: a field met twice is refused, a key that is no
        // field is skipped, and a node says its `type`.
        let mut seen: Vec<String> = Vec::new();
        while let Some(key) = node.next_key::<String>()? {
            if seen.contains(&key) {
                return Err(A::Error::custom(format_args!("duplicate field `{key}`")));
            }
            match key.as_str() {
                "type" => fields.kind = node.next_value()?,
                "value" => fields.value = node.next_value()?,
                "length" => fields.length = node.next_value()?,
                "entries" => fields.entries = node.next_value_seed(BoundedEntries(self.max_nodes))?,
                "bytes" => fields.bytes = node.next_value()?,
                "source" => fields.source = node.next_value()?,
                "flags" => fields.flags = node.next_value()?,
                "name" => fields.name = node.next_value()?,
                "buffer" => fields.buffer = node.next_value()?,
                "offset" => fields.offset = node.next_value()?,
                _ => {
                    node.next_value::<IgnoredAny>()?;
                    continue;
                }
            }
            seen.push(key);
        }
        if !seen.iter().any(|key| key == "type") {
            return Err(A::Error::missing_field("type"));
        }
        fields.node().ok_or_else(|| A::Error::custom("malformed node"))
    }
}

/// Appends to the nodes a session knows the ones a graph adds, without parsing the rest again,
/// up to the first that takes the session past the `max_nodes` it may hold.
struct NewNodes<'a> {
    nodes: &'a mut Vec<Node>,
    max_nodes: usize,
}

impl<'de> DeserializeSeed<'de> for NewNodes<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for NewNodes<'_> {
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("an array of nodes")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut nodes: A) -> Result<(), A::Error> {
        for _ in 0..self.nodes.len() {
            if nodes.next_element::<IgnoredAny>()?.is_none() {
                return Ok(());
            }
        }
        // The node that passes the limit is kept, for `extend` to see it passed.
        let mut weight = weight(self.nodes);
        while weight <= self.max_nodes {
            match nodes.next_element_seed(NodeSeed { max_nodes: self.max_nodes })? {
                Some(node) => {
                    weight += node.weight();
                    self.nodes.push(node);
                }
                None => return Ok(()),
            }
        }
        while nodes.next_element::<IgnoredAny>()?.is_some() {}
        Ok(())
    }
}

/// Reads either form of a graph for its root, appending its new nodes.
struct GraphSeed<'a>(NewNodes<'a>);

impl<'de> Visitor<'de> for GraphSeed<'_> {
    type Value = usize;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a structured value graph")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, nodes: A) -> Result<usize, A::Error> {
        self.0.visit_seq(nodes)?;
        Ok(0)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut graph: A) -> Result<usize, A::Error> {
        let NewNodes { nodes, max_nodes } = self.0;
        let mut root = None;
        while let Some(key) = graph.next_key::<String>()? {
            match key.as_str() {
                "root" => root = Some(graph.next_value()?),
                "nodes" => graph.next_value_seed(NewNodes { nodes: &mut *nodes, max_nodes })?,
                _ => drop(graph.next_value::<IgnoredAny>()?),
            }
        }
        root.ok_or_else(|| A::Error::missing_field("root"))
    }
}

/// Add the nodes `graph` defines beyond those in `nodes`, and return its root. A graph that
/// cannot be read, or that takes the session past the `max_nodes` it may hold, adds nothing.
pub fn extend(nodes: &mut Vec<Node>, graph: &str, max_nodes: usize) -> Result<usize, Failure> {
    let known = nodes.len();
    let mut deserializer = serde_json::Deserializer::from_str(graph);
    let seed = GraphSeed(NewNodes { nodes: &mut *nodes, max_nodes });
    let root = deserializer.deserialize_any(seed).and_then(|root| deserializer.end().map(|()| root));
    let failure = match root {
        Ok(root) if weight(nodes) <= max_nodes => return Ok(root),
        Ok(_) => Failure::Memory,
        Err(_) => Failure::Graph,
    };
    nodes.truncate(known);
    Err(failure)
}

/// The graph of every node a reader has produced, rooted at `root`.
pub fn render(root: usize, nodes: &[Node]) -> Result<String, Failure> {
    #[derive(Serialize)]
    struct Graph<'a> {
        root: usize,
        nodes: &'a [Node],
    }
    serde_json::to_string(&Graph { root, nodes }).map_err(|_| Failure::Memory)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// [`extend`](super::extend), for a session that may hold a thousand nodes.
    fn extend(nodes: &mut Vec<Node>, graph: &str) -> Result<usize, Failure> {
        super::extend(nodes, graph, MAX)
    }

    const MAX: usize = 1000;

    fn every_kind() -> serde_json::Value {
        json!([
            { "type": "undefined" },
            { "type": "value", "value": null },
            { "type": "value", "value": true },
            { "type": "value", "value": "text" },
            { "type": "number", "value": "-0" },
            { "type": "number", "value": "1e+21" },
            { "type": "number", "value": "NaN" },
            { "type": "number", "value": "-Infinity" },
            { "type": "bigint", "value": "-12" },
            { "type": "date", "value": "5" },
            { "type": "array", "length": 3, "entries": [["0", 1], ["x", 2]] },
            { "type": "object", "entries": [["a", 0]] },
            { "type": "map", "entries": [[1, 2]] },
            { "type": "set", "entries": [3] },
            { "type": "buffer", "bytes": [0, 255] },
            { "type": "node-buffer", "bytes": [1] },
            { "type": "regexp", "source": "a", "flags": "g" },
            { "type": "view", "name": "Uint8Array", "buffer": 14, "offset": 1, "length": 1 },
        ])
    }

    #[test]
    fn nodes_keep_the_guest_schema_both_ways() {
        let graph = json!({ "root": 4, "nodes": every_kind() });
        let mut nodes = Vec::new();
        assert_eq!(extend(&mut nodes, &graph.to_string()).unwrap(), 4);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&render(4, &nodes).unwrap()).unwrap(), graph);
    }

    #[test]
    fn a_graph_adds_only_the_nodes_after_those_known() {
        let mut nodes = Vec::new();
        assert_eq!(extend(&mut nodes, r#"[{"type":"value","value":"first"}]"#).unwrap(), 0);
        // The repeated prefix is skipped, not compared: the session contract makes it the same.
        let second = r#"{"nodes":[{"type":"anything"},{"type":"undefined"}],"root":1}"#;
        assert_eq!(extend(&mut nodes, second).unwrap(), 1);
        assert_eq!(nodes, [Node::Str { value: "first".into() }, Node::Undefined]);
        assert_eq!(extend(&mut nodes, r#"{"root":0,"nodes":[]}"#).unwrap(), 0);
        assert_eq!(nodes.len(), 2);
    }

    #[test]
    fn a_session_holds_a_limited_number_of_nodes_and_entries() {
        let mut nodes = vec![Node::Undefined];
        // One set with as many entries as a session may weigh, then as many nodes.
        let set = format!(r#"[{{}},{{"type":"set","entries":[0{}]}}]"#, ",0".repeat(MAX - 1));
        let undefined = format!("[{{}}{}]", r#",{"type":"undefined"}"#.repeat(MAX));
        for graph in [set, undefined] {
            assert_eq!(extend(&mut nodes, &graph), Err(Failure::Memory));
            assert_eq!(nodes, [Node::Undefined]);
        }
        // One entry fewer fits: the node known, the set, and its entries.
        let set = format!(r#"[{{}},{{"type":"set","entries":[0{}]}}]"#, ",0".repeat(MAX - 3));
        assert_eq!(extend(&mut nodes, &set), Ok(0));
    }

    #[test]
    fn a_node_is_read_as_its_fields_were_derived() {
        let mut nodes = Vec::new();
        // Keys in any order, with ones that are no field among them, twice even.
        let loose = r#"[{"x":1,"entries":[0],"x":2,"type":"set","value":null}]"#;
        assert_eq!(extend(&mut nodes, loose), Ok(0));
        assert_eq!(nodes, [Node::Set { entries: vec![0] }]);

        for graph in [
            r#"[{},{"value":"no type"}]"#,
            r#"[{},{"type":"undefined","type":"undefined"}]"#,
            r#"[{},{"type":"value","value":null,"value":"twice"}]"#,
            r#"[{},{"type":"set","entries":null}]"#,
            r#"[{},{"type":7}]"#,
        ] {
            assert_eq!(extend(&mut nodes, graph), Err(Failure::Graph), "{graph}");
        }
    }

    #[test]
    fn a_malformed_graph_adds_nothing() {
        let mut nodes = vec![Node::Undefined];
        for graph in [
            "",
            "7",
            r#"{"nodes":[]}"#,
            r#"[{"type":"undefined"},{"type":"undefined"},{"type":"error"}]"#,
            r#"[{},{"type":"buffer","bytes":[256]}]"#,
            r#"[{},{"type":"array","length":4294967296,"entries":[]}]"#,
            r#"[{},{"type":"set","entries":[[1,2]]}]"#,
            r#"[{},{"type":"number","value":true}]"#,
            r#"[{},{"type":"undefined"}] trailing"#,
        ] {
            assert_eq!(extend(&mut nodes, graph), Err(Failure::Graph), "{graph}");
            assert_eq!(nodes, [Node::Undefined]);
        }
    }
}
