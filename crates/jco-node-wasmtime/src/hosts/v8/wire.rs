//! What the writer and the reader share of V8's ValueSerializer wire format: its version, its
//! tags, its varints, and the typed-array kinds as V8 and Node's `DefaultSerializer` number them.

/// The format version written, and the newest one read.
pub const VERSION: u32 = 15;

/// The oldest version V8 still reads, apart from the headerless version 0.
pub const OLDEST_VERSION: u32 = 13;

/// V8's `SerializationTag`s.
pub mod tag {
    pub const VERSION: u8 = 0xFF;
    pub const PADDING: u8 = 0;
    pub const VERIFY_OBJECT_COUNT: u8 = b'?';
    pub const THE_HOLE: u8 = b'-';
    pub const UNDEFINED: u8 = b'_';
    pub const NULL: u8 = b'0';
    pub const TRUE: u8 = b'T';
    pub const FALSE: u8 = b'F';
    pub const INT32: u8 = b'I';
    pub const UINT32: u8 = b'U';
    pub const DOUBLE: u8 = b'N';
    pub const BIGINT: u8 = b'Z';
    pub const UTF8_STRING: u8 = b'S';
    pub const ONE_BYTE_STRING: u8 = b'"';
    pub const TWO_BYTE_STRING: u8 = b'c';
    pub const OBJECT_REFERENCE: u8 = b'^';
    pub const BEGIN_OBJECT: u8 = b'o';
    pub const END_OBJECT: u8 = b'{';
    pub const BEGIN_SPARSE_ARRAY: u8 = b'a';
    pub const END_SPARSE_ARRAY: u8 = b'@';
    pub const BEGIN_DENSE_ARRAY: u8 = b'A';
    pub const END_DENSE_ARRAY: u8 = b'$';
    pub const DATE: u8 = b'D';
    pub const TRUE_OBJECT: u8 = b'y';
    pub const FALSE_OBJECT: u8 = b'x';
    pub const NUMBER_OBJECT: u8 = b'n';
    pub const BIGINT_OBJECT: u8 = b'z';
    pub const STRING_OBJECT: u8 = b's';
    pub const REGEXP: u8 = b'R';
    pub const BEGIN_MAP: u8 = b';';
    pub const END_MAP: u8 = b':';
    pub const BEGIN_SET: u8 = b'\'';
    pub const END_SET: u8 = b',';
    pub const ARRAY_BUFFER: u8 = b'B';
    pub const RESIZABLE_ARRAY_BUFFER: u8 = b'~';
    pub const ARRAY_BUFFER_VIEW: u8 = b'V';
    pub const HOST_OBJECT: u8 = b'\\';
    pub const ERROR: u8 = b'r';
}

/// V8's `ErrorTag`s, which follow [`tag::ERROR`] in this order.
pub mod error_tag {
    /// `EvalError`, `RangeError`, `ReferenceError`, `SyntaxError`, `TypeError`, `URIError`.
    pub const PROTOTYPES: &[u8] = b"ERFSTU";
    pub const MESSAGE: u8 = b'm';
    pub const STACK: u8 = b's';
    pub const CAUSE: u8 = b'c';
    pub const END: u8 = b'.';
}

/// A RegExp's flags with the bits V8 serializes them as. Bit 64 is the experimental linear flag,
/// which V8 refuses to read.
pub const REGEXP_FLAGS: [(char, u32); 8] =
    [('d', 128), ('g', 1), ('i', 2), ('m', 4), ('s', 32), ('u', 16), ('v', 256), ('y', 8)];

/// An `ArrayBufferView` kind that V8 serializes natively.
pub struct ViewKind {
    pub name: &'static str,
    /// V8's `ArrayBufferViewTag`.
    pub tag: u8,
    /// Bytes per element; a view's offset and length are multiples of it.
    pub element: usize,
}

const fn kind(name: &'static str, tag: u8, element: usize) -> ViewKind {
    ViewKind { name, tag, element }
}

pub const VIEW_KINDS: [ViewKind; 13] = [
    kind("Int8Array", b'b', 1),
    kind("Uint8Array", b'B', 1),
    kind("Uint8ClampedArray", b'C', 1),
    kind("Int16Array", b'w', 2),
    kind("Uint16Array", b'W', 2),
    kind("Int32Array", b'd', 4),
    kind("Uint32Array", b'D', 4),
    kind("Float16Array", b'h', 2),
    kind("Float32Array", b'f', 4),
    kind("Float64Array", b'F', 8),
    kind("BigInt64Array", b'q', 8),
    kind("BigUint64Array", b'Q', 8),
    kind("DataView", b'?', 1),
];

/// Node's `arrayBufferViewTypes`, by the index `DefaultSerializer` writes for a host object.
pub const HOST_VIEW_TYPES: [&str; 14] = [
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "DataView",
    "Buffer",
    "BigInt64Array",
    "BigUint64Array",
    "Float16Array",
];

/// `Buffer` in [`HOST_VIEW_TYPES`]: Node's `FastBuffer`.
pub const HOST_BUFFER_TYPE: usize = 10;

/// View flag bits, written from version 14 on.
pub const VIEW_LENGTH_TRACKING: u32 = 1;
pub const VIEW_BACKED_BY_RESIZABLE: u32 = 2;

pub fn write_varint(out: &mut Vec<u8>, mut value: u64) {
    loop {
        let byte = (value & 0x7F) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

pub fn varint_length(mut value: u64) -> usize {
    let mut length = 1;
    while value >= 0x80 {
        value >>= 7;
        length += 1;
    }
    length
}
