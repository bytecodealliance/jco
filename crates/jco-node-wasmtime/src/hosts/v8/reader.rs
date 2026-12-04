//! The deserializer: V8 wire bytes in, graphs out.
//!
//! It refuses what V8's `ValueDeserializer` refuses, so that a guest sees the clone error Node
//! raises rather than a graph it cannot build.

use super::{
    Failure, bigint,
    graph::{self, Node},
    number::to_js_string,
    wire::{
        self, HOST_VIEW_TYPES, REGEXP_FLAGS, VIEW_BACKED_BY_RESIZABLE, VIEW_KINDS, VIEW_LENGTH_TRACKING, error_tag, tag,
    },
};
use crate::limits::V8Limits;

#[cfg(test)]
mod tests;

type Read<T> = Result<T, Failure>;

#[derive(Default)]
pub struct Reader {
    defaults: bool,
    data: Vec<u8>,
    at: usize,
    version: u32,
    /// Every value read so far, as the persistent codec Jco's provider encodes them with.
    nodes: Vec<Node>,
    /// The node of each object, by the id V8 gave it: the order objects were met in.
    ids: Vec<usize>,
    /// How many times a value read so far has been a reference to an earlier object.
    references: usize,
    depth: usize,
    /// Set when the value being read holds something a graph has no node for.
    unrepresentable: bool,
    /// What the host lets a session hold and a value be.
    limits: V8Limits,
}

impl Reader {
    pub(super) fn new(data: Vec<u8>, defaults: bool, limits: &V8Limits) -> Self {
        Self { defaults, data, limits: limits.clone(), ..Self::default() }
    }

    pub(super) fn version(&self) -> u32 {
        self.version
    }

    /// The bytes not yet read: what a `readValue` may have to work through.
    pub(super) fn remaining(&self) -> usize {
        self.data.len() - self.at
    }

    /// Reads the version header when there is one. Data without one is version 0.
    pub(super) fn read_header(&mut self) -> Read<()> {
        if self.data.get(self.at) != Some(&tag::VERSION) {
            return Ok(());
        }
        self.at += 1;
        let version = self.varint32().map_err(|_| Failure::Version)?;
        if !(wire::OLDEST_VERSION..=wire::VERSION).contains(&version) {
            return Err(Failure::Version);
        }
        self.version = version;
        Ok(())
    }

    // ---- Bytes ----

    fn byte(&mut self) -> Read<u8> {
        let byte = *self.data.get(self.at).ok_or(Failure::Clone)?;
        self.at += 1;
        Ok(byte)
    }

    /// The next tag, past any padding, without consuming it.
    fn peek_tag(&mut self) -> Option<u8> {
        while self.data.get(self.at) == Some(&tag::PADDING) {
            self.at += 1;
        }
        self.data.get(self.at).copied()
    }

    fn tag(&mut self) -> Read<u8> {
        self.peek_tag();
        self.byte()
    }

    /// A base-128 varint. As in V8, bits beyond the width read are dropped, not refused.
    pub(super) fn varint(&mut self) -> Read<u64> {
        let mut value = 0u64;
        let mut shift = 0;
        loop {
            let byte = self.byte()?;
            if shift < u64::BITS {
                value |= u64::from(byte & 0x7F) << shift;
                shift += 7;
            }
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
    }

    /// The 32-bit varint V8 writes counts, lengths and flags as.
    fn varint32(&mut self) -> Read<u32> {
        Ok(self.varint()? as u32)
    }

    fn length(&mut self) -> Read<usize> {
        Ok(self.varint32()? as usize)
    }

    pub(super) fn bytes(&mut self, length: usize) -> Read<&[u8]> {
        let end = self.at.checked_add(length).filter(|end| *end <= self.data.len()).ok_or(Failure::Clone)?;
        let bytes = &self.data[self.at..end];
        self.at = end;
        Ok(bytes)
    }

    pub(super) fn double(&mut self) -> Read<f64> {
        let bytes = self.bytes(8)?;
        Ok(f64::from_le_bytes(bytes.try_into().map_err(|_| Failure::Clone)?))
    }

    /// The tag that closes a collection, and after it the count V8 wrote, which must be the
    /// number of items read.
    fn end(&mut self, count: usize) -> Read<()> {
        self.at += 1;
        if self.length()? == count { Ok(()) } else { Err(Failure::Clone) }
    }

    // ---- Nodes ----

    /// Make room for one more node or reference. Two bytes of input can become a node, or an
    /// entry of one, many times their size, so their number is capped.
    fn charge(&mut self) -> Read<()> {
        if self.nodes.len() + self.references < self.limits.max_nodes { Ok(()) } else { Err(Failure::Memory) }
    }

    fn push(&mut self, node: Node) -> Read<usize> {
        self.charge()?;
        self.nodes.push(node);
        Ok(self.nodes.len() - 1)
    }

    /// Give an object its id and its node before reading what it contains, as V8 does, so that
    /// its contents can refer back to it.
    fn reserve(&mut self) -> Read<usize> {
        let index = self.push(Node::Undefined)?;
        self.ids.push(index);
        Ok(index)
    }

    /// An object in one piece: nothing inside it can refer to it.
    fn object(&mut self, node: Node) -> Read<usize> {
        let index = self.reserve()?;
        self.nodes[index] = node;
        Ok(index)
    }

    /// An object V8 reads and a graph cannot carry: it takes its id, and fails the whole value
    /// once that has been read through.
    fn unrepresentable(&mut self) -> Read<usize> {
        self.unrepresentable = true;
        self.reserve()
    }

    // ---- Values that hold no other value ----

    fn string_body(&mut self, tag: u8) -> Read<String> {
        let length = self.length()?;
        let bytes = self.bytes(length)?;
        Ok(match tag {
            tag::UTF8_STRING => String::from_utf8_lossy(bytes).into_owned(),
            tag::ONE_BYTE_STRING => bytes.iter().map(|byte| char::from(*byte)).collect(),
            tag::TWO_BYTE_STRING => {
                let (units, odd) = bytes.as_chunks::<2>();
                if !odd.is_empty() {
                    return Err(Failure::Clone);
                }
                char::decode_utf16(units.iter().map(|unit| u16::from_le_bytes(*unit)))
                    .map(|unit| unit.unwrap_or(char::REPLACEMENT_CHARACTER))
                    .collect()
            }
            _ => return Err(Failure::Clone),
        })
    }

    /// V8's `ReadString`: a string value, which before version 12 was bare UTF-8.
    fn string(&mut self) -> Read<String> {
        let tag = if self.version < 12 { tag::UTF8_STRING } else { self.tag()? };
        self.string_body(tag)
    }

    fn bigint(&mut self) -> Read<String> {
        let bitfield = self.varint32()?;
        let negative = bitfield & 1 == 1;
        let length = (bitfield >> 1) as usize;
        if negative && length == 0 {
            return Err(Failure::Clone);
        }
        let max_words = self.limits.max_bigint_words;
        let words = bigint::words(self.bytes(length)?, max_words)?;
        Ok(bigint::format(negative && !words.is_empty(), words))
    }

    fn regexp(&mut self) -> Read<usize> {
        let source = self.string()?;
        let bits = self.varint32()?;
        let known = REGEXP_FLAGS.iter().fold(0, |known, (_, bit)| known | bit);
        // `u` and `v` exclude each other.
        if bits & !known != 0 || bits & (16 | 256) == (16 | 256) {
            return Err(Failure::Clone);
        }
        let flags = REGEXP_FLAGS.iter().filter(|(_, bit)| bits & bit != 0).map(|(flag, _)| *flag).collect();
        self.object(Node::RegExp { source, flags })
    }

    fn array_buffer(&mut self, resizable: bool) -> Read<usize> {
        let length = self.length()?;
        if resizable && self.length()? < length {
            return Err(Failure::Clone);
        }
        let bytes = self.bytes(length)?.to_vec();
        self.object(Node::Buffer { bytes, resizable })
    }

    /// The view that follows the `ArrayBuffer` at `buffer`.
    fn view(&mut self, buffer: usize) -> Read<usize> {
        let kind = self.byte()?;
        let offset = self.length()?;
        let mut length = self.length()?;
        let flags = if self.version >= 14 { self.varint32()? } else { 0 };
        let kind = VIEW_KINDS.iter().find(|view| view.tag == kind).ok_or(Failure::Clone)?;
        let Node::Buffer { bytes, resizable } = &self.nodes[buffer] else { return Err(Failure::Clone) };

        // The view must lie inside its buffer, on element boundaries, and agree with the buffer
        // about being resizable.
        let room = bytes.len().checked_sub(offset).ok_or(Failure::Clone)?;
        let tracks_length = flags & VIEW_LENGTH_TRACKING != 0;
        let backed_by_resizable = flags & VIEW_BACKED_BY_RESIZABLE != 0;
        if length > room
            || offset % kind.element != 0
            || length % kind.element != 0
            || backed_by_resizable != *resizable
            || (tracks_length && !resizable)
        {
            return Err(Failure::Clone);
        }
        if tracks_length {
            // A length-tracking view is as long as its buffer allows; a graph's view is fixed.
            length = room - room % kind.element;
        }
        self.object(Node::View { name: kind.name.into(), buffer, offset, length })
    }

    /// `DefaultDeserializer._readHostObject`: a copy of a view's bytes.
    fn host_object(&mut self) -> Read<usize> {
        let index = self.reserve()?;
        let kind = self.length()?;
        let length = self.length()?;
        let bytes = self.bytes(length)?.to_vec();
        let name = *HOST_VIEW_TYPES.get(kind).ok_or(Failure::Clone)?;
        self.nodes[index] = match VIEW_KINDS.iter().find(|view| view.name == name) {
            None => Node::NodeBuffer { bytes },
            Some(view) => {
                // Node gives a typed array the whole elements the bytes hold.
                let length = length - length % view.element;
                let buffer = self.push(Node::Buffer { bytes, resizable: false })?;
                Node::View { name: name.into(), buffer, offset: 0, length }
            }
        };
        Ok(index)
    }

    /// A primitive value, which has no identity: no id, and no node until it is given one.
    fn primitive(&mut self, tag: u8) -> Read<Node> {
        Ok(match tag {
            tag::UNDEFINED => Node::Undefined,
            tag::NULL => Node::Null { value: () },
            tag::TRUE => Node::Bool { value: true },
            tag::FALSE => Node::Bool { value: false },
            tag::INT32 => {
                let raw = self.varint32()?;
                Node::Number { value: f64::from(((raw >> 1) as i32) ^ -((raw & 1) as i32)) }
            }
            tag::UINT32 => Node::Number { value: f64::from(self.varint32()?) },
            tag::DOUBLE => Node::Number { value: self.double()? },
            tag::BIGINT => Node::BigInt { value: self.bigint()? },
            tag::UTF8_STRING | tag::ONE_BYTE_STRING | tag::TWO_BYTE_STRING => {
                Node::Str { value: self.string_body(tag)? }
            }
            // Shared and transferred buffers, shared objects and WebAssembly objects need the
            // embedder to supply them, and nothing here does.
            _ => return Err(Failure::Clone),
        })
    }

    /// Every value that is read without reading another.
    fn leaf(&mut self, tag: u8) -> Read<usize> {
        match tag {
            tag::OBJECT_REFERENCE => {
                self.charge()?;
                self.references += 1;
                let id = self.varint32()? as usize;
                self.ids.get(id).copied().ok_or(Failure::Clone)
            }
            tag::DATE => {
                let value = self.double()?;
                self.object(Node::Date { value })
            }
            tag::REGEXP => self.regexp(),
            tag::ARRAY_BUFFER => self.array_buffer(false),
            tag::RESIZABLE_ARRAY_BUFFER => self.array_buffer(true),
            // A plain `Deserializer` has no `_readHostObject`.
            tag::HOST_OBJECT if self.defaults => self.host_object(),
            // The primitive wrapper objects: `new Boolean(true)` and the like.
            tag::TRUE_OBJECT | tag::FALSE_OBJECT => self.unrepresentable(),
            tag::NUMBER_OBJECT => {
                self.double()?;
                self.unrepresentable()
            }
            tag::BIGINT_OBJECT => {
                self.bigint()?;
                self.unrepresentable()
            }
            tag::STRING_OBJECT => {
                self.string()?;
                self.unrepresentable()
            }
            _ => {
                let node = self.primitive(tag)?;
                self.push(node)
            }
        }
    }

    // ---- Values that hold others ----
    //
    // `value` and these call each other once per level of nesting, so they keep little on the
    // stack.

    /// V8's `ReadObject`: any value, as the index of its node.
    fn value(&mut self) -> Read<usize> {
        // V8 throws when it runs out of stack; here the stack must never run out.
        if self.depth >= self.limits.max_depth {
            return Err(Failure::Depth);
        }
        self.depth += 1;
        let tag = self.tag()?;
        let read = match tag {
            tag::BEGIN_OBJECT => self.properties_object(),
            tag::BEGIN_DENSE_ARRAY => self.dense_array(),
            tag::BEGIN_SPARSE_ARRAY => self.sparse_array(),
            tag::BEGIN_MAP => self.map(),
            tag::BEGIN_SET => self.set(),
            tag::ERROR => self.error_object(),
            // A count V8 itself only reads past.
            tag::VERIFY_OBJECT_COUNT => self.varint().and_then(|_| self.value()),
            _ => self.leaf(tag),
        };
        self.depth -= 1;
        let index = read?;
        // A view consumes the buffer read before it, even one a reference names.
        if matches!(self.nodes[index], Node::Buffer { .. }) && self.peek_tag() == Some(tag::ARRAY_BUFFER_VIEW) {
            self.at += 1;
            return self.view(index);
        }
        Ok(index)
    }

    /// A property key: V8 writes array indices as numbers and every other key as a string. It
    /// reads any value and then refuses the others; refusing them unread keeps keys from nesting.
    fn key(&mut self) -> Read<String> {
        let tag = self.tag()?;
        match self.primitive(tag)? {
            Node::Str { value } => Ok(value),
            Node::Number { value } => Ok(to_js_string(value)),
            _ => Err(Failure::Clone),
        }
    }

    /// Key/value pairs up to the `end` tag and the count after it, added to `entries`.
    fn properties(&mut self, end: u8, entries: &mut Vec<(String, usize)>) -> Read<()> {
        let mut count = 0;
        while self.peek_tag() != Some(end) {
            let key = self.key()?;
            entries.push((key, self.value()?));
            count += 1;
        }
        self.end(count)
    }

    fn properties_object(&mut self) -> Read<usize> {
        let index = self.reserve()?;
        let mut entries = Vec::new();
        self.properties(tag::END_OBJECT, &mut entries)?;
        self.nodes[index] = Node::Object { entries };
        Ok(index)
    }

    fn dense_array(&mut self) -> Read<usize> {
        let length = self.varint32()?;
        // Every element takes a byte at least, which bounds the loop by the input.
        if length as usize > self.remaining() {
            return Err(Failure::Clone);
        }
        let index = self.reserve()?;
        let mut entries = Vec::new();
        for position in 0..length {
            if self.peek_tag() == Some(tag::THE_HOLE) {
                self.at += 1;
                continue;
            }
            entries.push((position.to_string(), self.value()?));
        }
        self.properties(tag::END_DENSE_ARRAY, &mut entries)?;
        self.array(index, length, entries)
    }

    fn sparse_array(&mut self) -> Read<usize> {
        let length = self.varint32()?;
        let index = self.reserve()?;
        let mut entries = Vec::new();
        self.properties(tag::END_SPARSE_ARRAY, &mut entries)?;
        self.array(index, length, entries)
    }

    /// The length V8 repeats after an array, then the array.
    fn array(&mut self, index: usize, length: u32, entries: Vec<(String, usize)>) -> Read<usize> {
        if self.varint32()? != length {
            return Err(Failure::Clone);
        }
        self.nodes[index] = Node::Array { length, entries };
        Ok(index)
    }

    fn map(&mut self) -> Read<usize> {
        let index = self.reserve()?;
        let mut entries = Vec::new();
        while self.peek_tag() != Some(tag::END_MAP) {
            let key = self.value()?;
            entries.push((key, self.value()?));
        }
        self.end(entries.len() * 2)?;
        self.nodes[index] = Node::Map { entries };
        Ok(index)
    }

    fn set(&mut self) -> Read<usize> {
        let index = self.reserve()?;
        let mut entries = Vec::new();
        while self.peek_tag() != Some(tag::END_SET) {
            entries.push(self.value()?);
        }
        self.end(entries.len())?;
        self.nodes[index] = Node::Set { entries };
        Ok(index)
    }

    /// An `Error`: an optional prototype, message and stack, then a cause, which may be the
    /// error itself.
    fn error_object(&mut self) -> Read<usize> {
        let index = self.unrepresentable()?;
        let mut part = self.error_texts()?;
        if part == error_tag::CAUSE {
            self.value()?;
            part = self.byte()?;
        }
        if part == error_tag::END { Ok(index) } else { Err(Failure::Clone) }
    }

    /// What an error has before its cause, read up to the part that follows.
    fn error_texts(&mut self) -> Read<u8> {
        let mut part = self.byte()?;
        if error_tag::PROTOTYPES.contains(&part) {
            part = self.byte()?;
        }
        for text in [error_tag::MESSAGE, error_tag::STACK] {
            if part == text {
                self.string()?;
                part = self.byte()?;
            }
        }
        Ok(part)
    }

    // ---- Graphs ----

    fn value_to_graph(&mut self) -> Read<String> {
        let root = self.value()?;
        // V8 reads headerless data as its legacy format: one value, taking all of the buffer.
        if self.version == 0 && self.peek_tag().is_some() {
            return Err(Failure::Clone);
        }
        if self.unrepresentable {
            return Err(Failure::Unrepresentable);
        }
        graph::render(root, &self.nodes)
    }

    /// Read the next value as a graph of every node read so far, which is what the guest's
    /// decode session expects. A value that cannot be read leaves the reader where it was.
    pub(super) fn read_value(&mut self) -> Read<String> {
        let start = (self.at, self.nodes.len(), self.ids.len(), self.references);
        let graph = self.value_to_graph();
        self.depth = 0;
        self.unrepresentable = false;
        if graph.is_err() {
            self.at = start.0;
            self.nodes.truncate(start.1);
            self.ids.truncate(start.2);
            self.references = start.3;
        }
        graph
    }
}
