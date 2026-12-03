//! The serializer: graphs in, V8 wire bytes out.

use std::collections::HashMap;

use super::{
    Failure, bigint,
    graph::{self, Node},
    wire::{self, HOST_BUFFER_TYPE, HOST_VIEW_TYPES, REGEXP_FLAGS, VIEW_KINDS, tag, varint_length, write_varint},
};
use crate::limits::V8Limits;

#[cfg(test)]
mod tests;

type Written = Result<(), Failure>;

/// The entries of an object or array node: keys and the nodes they hold.
type Properties = [(String, usize)];

/// An array index key as V8 keeps it: a number rather than a string.
fn index_key(key: &str) -> Option<u32> {
    let canonical = key.bytes().all(|digit| digit.is_ascii_digit()) && (key == "0" || !key.starts_with('0'));
    let index: u32 = key.parse().ok()?;
    (canonical && index != u32::MAX).then_some(index)
}

#[derive(Default)]
pub struct Writer {
    defaults: bool,
    views_as_host_objects: bool,
    buffer: Vec<u8>,
    /// The values every `writeValue` graph so far has defined, as Jco's decode session keeps them.
    nodes: Vec<Node>,
    /// The id V8 would have given each object written, by node.
    ids: HashMap<usize, u32>,
    next_id: u32,
    /// What the host lets a session hold and a value be.
    limits: V8Limits,
}

impl Writer {
    pub(super) fn new(defaults: bool, limits: &V8Limits) -> Self {
        Self { defaults, views_as_host_objects: defaults, limits: limits.clone(), ..Self::default() }
    }

    pub(super) fn set_treat_views_as_host_objects(&mut self, flag: bool) {
        self.views_as_host_objects = flag;
    }

    pub(super) fn release_buffer(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.buffer)
    }

    /// The bytes a caller writes around values. What a guest can make the host hold is capped.
    pub(super) fn write_raw_bytes(&mut self, data: &[u8]) -> Written {
        let limit = self.limits.max_serialized_len;
        if data.len() > limit.saturating_sub(self.buffer.len()) {
            return Err(Failure::TooLarge(limit));
        }
        self.buffer.extend_from_slice(data);
        Ok(())
    }

    pub(super) fn write_varint(&mut self, value: u64) -> Written {
        let mut bytes = Vec::with_capacity(10);
        write_varint(&mut bytes, value);
        self.write_raw_bytes(&bytes)
    }

    pub(super) fn write_header(&mut self) -> Written {
        self.write_raw_bytes(&[tag::VERSION, wire::VERSION as u8])
    }

    /// Serialize the root of `graph`. A value that cannot be written leaves the buffer and the
    /// object ids as they were; the nodes stay, as the guest's encoder keeps them too.
    pub(super) fn write_value(&mut self, graph: &str) -> Written {
        let root = graph::extend(&mut self.nodes, graph, self.limits.max_nodes)?;
        let start = self.buffer.len();
        let mut encoder = Encoder {
            nodes: &self.nodes,
            out: &mut self.buffer,
            ids: &mut self.ids,
            next_id: self.next_id,
            assigned: Vec::new(),
            depth: 0,
            defaults: self.defaults,
            views_as_host_objects: self.views_as_host_objects,
            limits: &self.limits,
        };
        let written = encoder.write(root);
        match written {
            Ok(()) => self.next_id = encoder.next_id,
            Err(_) => {
                for index in encoder.assigned {
                    self.ids.remove(&index);
                }
                self.buffer.truncate(start);
            }
        }
        written
    }
}

/// One `writeValue`: the walk over a writer's nodes.
///
/// `write` and `write_object` call each other once per level of nesting, so they keep little on
/// the stack: what a node needs written happens in the helpers they call.
struct Encoder<'a> {
    nodes: &'a [Node],
    out: &'a mut Vec<u8>,
    ids: &'a mut HashMap<usize, u32>,
    next_id: u32,
    /// The nodes this walk gave ids to, to take back if it fails.
    assigned: Vec<usize>,
    depth: usize,
    defaults: bool,
    views_as_host_objects: bool,
    limits: &'a V8Limits,
}

impl<'a> Encoder<'a> {
    fn tag(&mut self, tag: u8) {
        self.out.push(tag);
    }

    fn varint(&mut self, value: u64) {
        write_varint(self.out, value);
    }

    /// A tag that closes a collection, and the count V8 checks what it read against.
    fn end(&mut self, tag: u8, count: usize) {
        self.tag(tag);
        self.varint(count as u64);
    }

    fn number(&mut self, value: f64) {
        // Small integers are Smis in V8 and go out as zigzag `I`; everything else as a double.
        if value.fract() == 0.0
            && (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&value)
            && !(value == 0.0 && value.is_sign_negative())
        {
            self.tag(tag::INT32);
            let value = value as i32;
            self.varint(u64::from(((value << 1) ^ (value >> 31)) as u32));
        } else {
            self.double(tag::DOUBLE, value);
        }
    }

    fn double(&mut self, tag: u8, value: f64) {
        self.tag(tag);
        self.out.extend_from_slice(&value.to_le_bytes());
    }

    fn string(&mut self, value: &str) {
        if value.chars().all(|char| (char as u32) <= 0xFF) {
            self.tag(tag::ONE_BYTE_STRING);
            self.varint(value.chars().count() as u64);
            self.out.extend(value.chars().map(|char| char as u8));
            return;
        }
        let length = (value.encode_utf16().count() * 2) as u64;
        // V8 keeps two-byte string data 2-aligned for its reader.
        if (self.out.len() + 1 + varint_length(length)) & 1 == 1 {
            self.tag(tag::PADDING);
        }
        self.tag(tag::TWO_BYTE_STRING);
        self.varint(length);
        self.out.extend(value.encode_utf16().flat_map(u16::to_le_bytes));
    }

    fn bigint(&mut self, text: &str) -> Written {
        let (negative, words) = bigint::parse(text, self.limits.max_bigint_words)?;
        self.tag(tag::BIGINT);
        self.varint((words.len() as u64 * 8) << 1 | u64::from(negative));
        self.out.extend(words.into_iter().flat_map(u64::to_le_bytes));
        Ok(())
    }

    fn key(&mut self, key: &str) {
        match index_key(key) {
            Some(index) => self.number(f64::from(index)),
            None => self.string(key),
        }
    }

    fn regexp(&mut self, source: &str, flags: &str) {
        self.tag(tag::REGEXP);
        self.string(source);
        let bit = |flag| REGEXP_FLAGS.iter().find(|(name, _)| *name == flag).map_or(0, |(_, bit)| *bit);
        self.varint(u64::from(flags.chars().fold(0, |bits, flag| bits | bit(flag))));
    }

    fn array_buffer(&mut self, bytes: &[u8]) {
        self.tag(tag::ARRAY_BUFFER);
        self.varint(bytes.len() as u64);
        self.out.extend_from_slice(bytes);
    }

    /// Give the node the next object id, as V8 numbers objects in the order it meets them.
    fn assign(&mut self, index: usize) {
        self.ids.insert(index, self.next_id);
        self.assigned.push(index);
        self.next_id += 1;
    }

    fn write(&mut self, index: usize) -> Written {
        // A primitive node may be referenced any number of times, so the output is not bounded
        // by the graph's size.
        if self.out.len() > self.limits.max_serialized_len {
            return Err(Failure::TooLarge(self.limits.max_serialized_len));
        }
        let nodes = self.nodes;
        match nodes.get(index).ok_or(Failure::Graph)? {
            Node::Undefined => self.tag(tag::UNDEFINED),
            Node::Null { .. } => self.tag(tag::NULL),
            Node::Bool { value: true } => self.tag(tag::TRUE),
            Node::Bool { value: false } => self.tag(tag::FALSE),
            Node::Number { value } => self.number(*value),
            Node::Str { value } => self.string(value),
            Node::BigInt { value } => return self.bigint(value),
            node => return self.write_object(index, node),
        }
        Ok(())
    }

    /// Objects have identity: one met again is a reference to its first writing.
    fn write_object(&mut self, index: usize, node: &'a Node) -> Written {
        if let Some(id) = self.ids.get(&index) {
            let id = u64::from(*id);
            self.tag(tag::OBJECT_REFERENCE);
            self.varint(id);
            return Ok(());
        }
        if matches!(node, Node::View { .. } | Node::NodeBuffer { .. }) {
            return self.write_view(index, node);
        }
        // V8 throws when it runs out of stack; here the stack must never run out.
        if self.depth >= self.limits.max_depth {
            return Err(Failure::Depth);
        }
        self.depth += 1;
        self.assign(index);
        match node {
            Node::Date { value } => self.double(tag::DATE, *value),
            Node::RegExp { source, flags } => self.regexp(source, flags),
            Node::Buffer { bytes, .. } => self.array_buffer(bytes),
            Node::Map { entries } => {
                self.tag(tag::BEGIN_MAP);
                for (key, value) in entries {
                    self.write(*key)?;
                    self.write(*value)?;
                }
                self.end(tag::END_MAP, entries.len() * 2);
            }
            Node::Set { entries } => {
                self.tag(tag::BEGIN_SET);
                for value in entries {
                    self.write(*value)?;
                }
                self.end(tag::END_SET, entries.len());
            }
            Node::Object { entries } => {
                self.tag(tag::BEGIN_OBJECT);
                for (key, value) in entries {
                    self.key(key);
                    self.write(*value)?;
                }
                self.end(tag::END_OBJECT, entries.len());
            }
            Node::Array { length, entries } => {
                let (elements, properties) = Self::split_array(*length, entries);
                let dense = elements.len() == *length as usize;
                self.tag(if dense { tag::BEGIN_DENSE_ARRAY } else { tag::BEGIN_SPARSE_ARRAY });
                self.varint(u64::from(*length));
                for (_, value) in elements {
                    self.write(*value)?;
                }
                for (key, value) in properties {
                    self.key(key);
                    self.write(*value)?;
                }
                self.end(if dense { tag::END_DENSE_ARRAY } else { tag::END_SPARSE_ARRAY }, properties.len());
                self.varint(u64::from(*length));
            }
            _ => unreachable!("primitives and views are written by the callers"),
        }
        self.depth -= 1;
        Ok(())
    }

    /// An array's entries as V8 writes them: the elements of an array without holes in order and
    /// bare, then its other properties with their keys; every entry of a holey one with its key.
    ///
    /// The guest lists an array's keys as JavaScript orders them, indices first and ascending,
    /// so an array has no holes when its first `length` keys count up from zero.
    fn split_array(length: u32, entries: &Properties) -> (&Properties, &Properties) {
        let counts_up = |elements: &&Properties| {
            elements.iter().zip(0u32..).all(|((key, _), position)| index_key(key) == Some(position))
        };
        match entries.get(..length as usize).filter(counts_up) {
            Some(elements) => entries.split_at(elements.len()),
            None => (&[], entries),
        }
    }

    /// A typed array, `DataView` or `Buffer`: a host object when the serializer treats views as
    /// such, which is how `DefaultSerializer` copies just the bytes a view shows; otherwise V8's
    /// own form, the view's whole buffer and then the view of it.
    fn write_view(&mut self, index: usize, node: &'a Node) -> Written {
        match node {
            Node::NodeBuffer { bytes } if self.views_as_host_objects => {
                self.host_object(index, HOST_BUFFER_TYPE, bytes)
            }
            Node::NodeBuffer { bytes } => {
                // The graph carries a `Buffer` without its `ArrayBuffer`, which still takes an id.
                self.next_id += 1;
                self.array_buffer(bytes);
                self.assign(index);
                self.native_view(b'B', 0, bytes.len());
                Ok(())
            }
            Node::View { name, buffer, offset, length } => {
                // Only an `ArrayBuffer` node can back a view, so writing the buffer goes no deeper.
                let Some(Node::Buffer { bytes, .. }) = self.nodes.get(*buffer) else { return Err(Failure::Graph) };
                let end = offset.checked_add(*length).filter(|end| *end <= bytes.len()).ok_or(Failure::Graph)?;
                if self.views_as_host_objects {
                    let kind = HOST_VIEW_TYPES.iter().position(|kind| kind == name).ok_or(Failure::Graph)?;
                    return self.host_object(index, kind, &bytes[*offset..end]);
                }
                let kind = VIEW_KINDS.iter().find(|kind| kind.name == name).ok_or(Failure::Graph)?;
                self.write(*buffer)?;
                self.assign(index);
                self.native_view(kind.tag, *offset, *length);
                Ok(())
            }
            _ => unreachable!("only views are written here"),
        }
    }

    /// `DefaultSerializer._writeHostObject`. A plain `Serializer` has no such method, and V8
    /// then refuses the object.
    fn host_object(&mut self, index: usize, kind: usize, data: &[u8]) -> Written {
        if !self.defaults {
            return Err(Failure::HostObject(kind as u8));
        }
        self.assign(index);
        self.tag(tag::HOST_OBJECT);
        self.varint(kind as u64);
        self.varint(data.len() as u64);
        self.out.extend_from_slice(data);
        Ok(())
    }

    fn native_view(&mut self, kind: u8, offset: usize, length: usize) {
        self.tag(tag::ARRAY_BUFFER_VIEW);
        self.tag(kind);
        self.varint(offset as u64);
        self.varint(length as u64);
        // Flags: neither length-tracking nor backed by a resizable buffer.
        self.varint(0);
    }
}
