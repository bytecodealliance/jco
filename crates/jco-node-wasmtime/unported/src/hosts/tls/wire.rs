//! Jco's TLS wire graph (`tls/wire.ts`): JSON whose objects, arrays and byte strings are nodes
//! referenced by index, so values keep binary fields, error names and shared (even cyclic) parts.

use serde_json::json;

/// A value as the wire graph carries it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Value {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    Bytes(Vec<u8>),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
    /// An `Error` (named, for `TypeError` and the like) with its own properties.
    Error(String, Vec<(String, Value)>),
    /// The object this value is a property of: a self-signed certificate's `issuerCertificate`.
    /// Only encoded; decoding cuts cycles to `Null` instead.
    Parent,
}

/// An object from `(key, value)` pairs, leaving out the `Undefined` ones as Node's would lack them.
pub(crate) fn object<const N: usize>(entries: [(&str, Value); N]) -> Value {
    Value::Object(
        entries
            .into_iter()
            .filter(|(_, value)| *value != Value::Undefined)
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
}

/// An `Error` with `message`, `code` if there is one, and the `extra` properties.
pub(crate) fn error_with<const N: usize>(
    code: Option<&str>,
    message: impl Into<String>,
    extra: [(&str, Value); N],
) -> Value {
    let mut entries = vec![("message".to_owned(), Value::Text(message.into()))];
    if let Some(code) = code {
        entries.push(("code".to_owned(), Value::Text(code.to_owned())));
    }
    entries.extend(
        extra.into_iter().filter(|(_, value)| *value != Value::Undefined).map(|(key, value)| (key.to_owned(), value)),
    );
    Value::Error("Error".into(), entries)
}

impl From<bool> for Value {
    fn from(value: bool) -> Self {
        Value::Bool(value)
    }
}

impl From<&str> for Value {
    fn from(value: &str) -> Self {
        Value::Text(value.to_owned())
    }
}

impl From<String> for Value {
    fn from(value: String) -> Self {
        Value::Text(value)
    }
}

impl<T: Into<Value>> From<Option<T>> for Value {
    fn from(value: Option<T>) -> Self {
        value.map_or(Value::Undefined, Into::into)
    }
}

macro_rules! number {
    ($($kind:ty),*) => {$(
        impl From<$kind> for Value {
            fn from(value: $kind) -> Self {
                Value::Number(value as f64)
            }
        }
    )*};
}
number!(u16, u32, u64, usize, i32, f64);

impl Value {
    pub(crate) fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Object(entries) | Value::Error(_, entries) => {
                entries.iter().find(|(name, _)| name == key).map(|(_, value)| value)
            }
            _ => None,
        }
    }

    /// The `index`th element of an array (an operation's arguments).
    pub(crate) fn at(&self, index: usize) -> Option<&Value> {
        match self {
            Value::Array(items) => items.get(index),
            _ => None,
        }
    }

    pub(crate) fn text(&self) -> Option<&str> {
        match self {
            Value::Text(text) => Some(text),
            _ => None,
        }
    }

    pub(crate) fn number(&self) -> Option<f64> {
        match self {
            Value::Number(number) => Some(*number),
            _ => None,
        }
    }

    pub(crate) fn boolean(&self) -> Option<bool> {
        match self {
            Value::Bool(value) => Some(*value),
            _ => None,
        }
    }

    /// PEM or DER material, given as a string or bytes (or the first of an array of them).
    pub(crate) fn material(&self) -> Option<Vec<u8>> {
        match self {
            Value::Text(text) => Some(text.as_bytes().to_vec()),
            Value::Bytes(bytes) => Some(bytes.clone()),
            Value::Array(items) => items.first().and_then(Value::material),
            _ => None,
        }
    }

    pub(crate) fn materials(&self) -> Vec<Vec<u8>> {
        match self {
            Value::Array(items) => items.iter().filter_map(Value::material).collect(),
            other => other.material().into_iter().collect(),
        }
    }

    /// The graph text for this value.
    pub(crate) fn encode(&self) -> String {
        let mut nodes = Vec::new();
        let root = encode_value(self, &mut nodes, &mut Vec::new());
        json!({ "root": root, "nodes": nodes }).to_string()
    }
}

fn encode_value(value: &Value, nodes: &mut Vec<serde_json::Value>, parents: &mut Vec<usize>) -> serde_json::Value {
    let node = |kind: &str,
                nodes: &mut Vec<serde_json::Value>,
                parents: &mut Vec<usize>,
                build: &dyn Fn(&mut Vec<serde_json::Value>, &mut Vec<usize>) -> serde_json::Value| {
        let index = nodes.len();
        nodes.push(serde_json::Value::Null);
        parents.push(index);
        let data = build(nodes, parents);
        parents.pop();
        nodes[index] = json!({ "kind": kind, "data": data });
        index
    };
    let reference = match value {
        Value::Undefined => return json!({ "undefined": true }),
        Value::Null => return serde_json::Value::Null,
        Value::Bool(value) => return json!(value),
        Value::Number(number) if number.is_nan() => return json!({ "number": "NaN" }),
        Value::Number(number) if number.is_infinite() => {
            return json!({ "number": if *number > 0.0 { "Infinity" } else { "-Infinity" } });
        }
        Value::Number(number) if *number == 0.0 && number.is_sign_negative() => return json!({ "number": "-0" }),
        // Whole numbers as integers, as JavaScript writes them.
        Value::Number(number) if number.fract() == 0.0 && number.abs() < 9.0e15 => return json!(*number as i64),
        Value::Number(number) => return json!(number),
        Value::Text(text) => return json!(text),
        Value::Parent => return parents.last().map_or(serde_json::Value::Null, |index| json!({ "ref": index })),
        Value::Bytes(bytes) => {
            nodes.push(json!({ "kind": "bytes", "data": bytes }));
            nodes.len() - 1
        }
        Value::Array(items) => node("array", nodes, parents, &|nodes, parents| {
            items.iter().map(|item| encode_value(item, nodes, parents)).collect()
        }),
        Value::Object(entries) | Value::Error(_, entries) => {
            let index = node("object", nodes, parents, &|nodes, parents| {
                entries.iter().map(|(key, value)| json!([key, encode_value(value, nodes, parents)])).collect()
            });
            if let Value::Error(name, _) = value {
                nodes[index]["error"] = json!(name);
            }
            index
        }
    };
    json!({ "ref": reference })
}

/// How deeply a decoded value may nest: far beyond any options object or certificate chain.
const MAX_DEPTH: usize = 64;

/// How much larger than its text a decoded value may be. A graph can name one node from many
/// places, and `Value` is a tree, so every reference is a copy: forty two-element arrays, each
/// naming the next twice, are two kilobytes of text and 2^40 values. Jco's own encoder only
/// shares what the guest's value shared, which options and certificates barely do.
const MAX_EXPANSION: usize = 16;

/// Decoding a graph: the nodes, those being decoded (a reference back into one is a cycle), and
/// what the value may still cost.
struct Decoder<'a> {
    nodes: &'a [serde_json::Value],
    open: Vec<usize>,
    budget: usize,
}

impl Decoder<'_> {
    /// Charge for a value of `size` bytes; `None` once the budget is spent.
    fn spend(&mut self, size: usize) -> Option<()> {
        self.budget = self.budget.checked_sub(size.saturating_add(1))?;
        Some(())
    }

    fn value(&mut self, value: &serde_json::Value) -> Option<Value> {
        self.spend(0)?;
        Some(match value {
            serde_json::Value::Null | serde_json::Value::Array(_) => Value::Null,
            serde_json::Value::Bool(value) => Value::Bool(*value),
            serde_json::Value::Number(value) => Value::Number(value.as_f64().unwrap_or(0.0)),
            serde_json::Value::String(value) => {
                self.spend(value.len())?;
                Value::Text(value.clone())
            }
            serde_json::Value::Object(object) => {
                if let Some(index) = object.get("ref").and_then(serde_json::Value::as_u64) {
                    return self.node(usize::try_from(index).ok()?);
                }
                match object.get("number").and_then(serde_json::Value::as_str) {
                    Some(number) => Value::Number(number.parse().unwrap_or(f64::NAN)),
                    None => Value::Undefined,
                }
            }
        })
    }

    fn node(&mut self, index: usize) -> Option<Value> {
        let Some(node) = self.nodes.get(index) else { return Some(Value::Null) };
        if self.open.contains(&index) {
            return Some(Value::Null);
        }
        if self.open.len() >= MAX_DEPTH {
            return None;
        }
        self.open.push(index);
        let data = node.get("data").and_then(serde_json::Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let decoded = match node.get("kind").and_then(serde_json::Value::as_str) {
            Some("bytes") => {
                self.spend(data.len())?;
                Value::Bytes(data.iter().map(|byte| byte.as_u64().unwrap_or(0) as u8).collect())
            }
            Some("array") => Value::Array(data.iter().map(|item| self.value(item)).collect::<Option<_>>()?),
            _ => {
                let mut entries = Vec::new();
                for entry in data {
                    let Some([key, value]) = entry.as_array().and_then(|entry| entry.first_chunk()) else { continue };
                    let Some(key) = key.as_str() else { continue };
                    self.spend(key.len())?;
                    entries.push((key.to_owned(), self.value(value)?));
                }
                match node.get("error").and_then(serde_json::Value::as_str) {
                    Some(name) => Value::Error(name.to_owned(), entries),
                    None => Value::Object(entries),
                }
            }
        };
        self.open.pop();
        Some(decoded)
    }
}

/// Decode graph text. A reference back into a node being decoded (a cycle) decodes as `Null`.
/// `None` for text that is not a graph, nests deeper than [`MAX_DEPTH`], or names its nodes so
/// often that the value would be more than [`MAX_EXPANSION`] times the size of the text.
pub(crate) fn decode(text: &str) -> Option<Value> {
    let graph: serde_json::Value = serde_json::from_str(text).ok()?;
    let nodes = graph.get("nodes")?.as_array()?;
    let budget = text.len().saturating_mul(MAX_EXPANSION);
    Decoder { nodes, open: Vec::new(), budget }.value(graph.get("root")?)
}

/// An array of strings.
pub(crate) fn strings(items: impl IntoIterator<Item = String>) -> Value {
    Value::Array(items.into_iter().map(Value::Text).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contexts_decode_from_the_wire_graph() {
        // encode({ key: Uint8Array.of(1, 2), cert: "PEM", ca: ["A", Uint8Array.of(3)], rejectUnauthorized: false })
        let text = r#"{"root":{"ref":0},"nodes":[{"kind":"object","data":[["key",{"ref":1}],["cert","PEM"],["ca",{"ref":2}],["rejectUnauthorized",false]]},{"kind":"bytes","data":[1,2]},{"kind":"array","data":["A",{"ref":3}]},{"kind":"bytes","data":[3]}]}"#;
        let value = decode(text).unwrap();
        assert_eq!(value.get("key").and_then(Value::material), Some(vec![1, 2]));
        assert_eq!(value.get("cert").and_then(Value::material), Some(b"PEM".to_vec()));
        assert_eq!(value.get("ca").map(Value::materials), Some(vec![b"A".to_vec(), vec![3]]));
        assert!(matches!(value.get("rejectUnauthorized"), Some(Value::Bool(false))));
    }

    #[test]
    fn a_self_signed_certificate_encodes_as_a_cycle() {
        let certificate = object([("raw", Value::Bytes(vec![1])), ("issuerCertificate", Value::Parent)]);
        let text = certificate.encode();
        assert_eq!(
            text,
            r#"{"nodes":[{"data":[["raw",{"ref":1}],["issuerCertificate",{"ref":0}]],"kind":"object"},{"data":[1],"kind":"bytes"}],"root":{"ref":0}}"#
        );
        // Decoding cuts the cycle.
        let decoded = decode(&text).unwrap();
        assert_eq!(decoded.get("issuerCertificate"), Some(&Value::Null));
        assert_eq!(decoded.get("raw"), Some(&Value::Bytes(vec![1])));
    }

    /// A graph of `depth` arrays, each holding `fan` references to the next.
    fn tower(depth: usize, fan: usize) -> String {
        let reference = |index: usize| format!(r#"{{"ref":{index}}}"#);
        let level = |index: usize| {
            let items = vec![reference(index + 1); fan].join(",");
            format!(r#"{{"kind":"array","data":[{items}]}}"#)
        };
        let nodes: Vec<String> = (0..depth).map(level).collect();
        format!(r#"{{"root":{{"ref":0}},"nodes":[{},{{"kind":"bytes","data":[1]}}]}}"#, nodes.join(","))
    }

    #[test]
    fn a_graph_naming_its_nodes_over_and_over_is_refused() {
        // Two kilobytes that would decode to 2^40 values.
        let bomb = tower(40, 2);
        assert!(bomb.len() < 4096);
        assert_eq!(decode(&bomb), None);

        // Sharing on the scale of real values is fine: each array here holds the next twice.
        let Some(Value::Array(shared)) = decode(&tower(3, 2)) else { panic!("a small graph decodes") };
        assert_eq!(shared[0], shared[1]);
    }

    #[test]
    fn a_graph_nested_too_deeply_is_refused() {
        assert!(decode(&tower(MAX_DEPTH - 1, 1)).is_some());
        assert_eq!(decode(&tower(MAX_DEPTH + 1, 1)), None);
    }

    #[test]
    fn errors_and_special_values_round_trip() {
        let value = Value::Array(vec![
            error_with(Some("ECONNRESET"), "reset", []),
            Value::Undefined,
            Value::Number(f64::INFINITY),
            Value::Number(3.0),
            Value::Number(0.5),
        ]);
        let decoded = decode(&value.encode()).unwrap();
        assert_eq!(decoded, value);
        assert!(value.encode().contains(r#""error":"Error""#));
    }
}
