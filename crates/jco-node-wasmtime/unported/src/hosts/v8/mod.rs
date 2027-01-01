//! `jco:node/v8`.
//!
//! The serializer and deserializer speak V8's ValueSerializer wire format (version 15), byte for
//! byte as Node writes it, including `DefaultSerializer`'s host-object framing of `Buffer`s and
//! typed arrays, so data round-trips with `v8.serialize`/`deserialize` in a real Node. Values
//! cross the boundary as Jco's structured-value graphs (`{ root, nodes }`), with object identity
//! kept per writer and reader as the contract requires. A graph has no node for an `Error` or a
//! primitive wrapper object (`new Number(1)`), so data holding one is read through and then
//! refused with `ERR_JCO_UNSUPPORTED_NODE_API`, as Jco's own provider refuses it.
//!
//! Everything a guest sizes is bounded: how deep values nest, how long a serialized buffer and a
//! BigInt may be, and how many nodes a session holds.
//!
//! What describes V8 itself has no V8 to describe here. The statistics are fixed figures in V8's
//! field layout, sized after a WebAssembly memory and telling nothing of the host process;
//! profiles carry no samples; heap snapshots are refused with `ERR_JCO_UNSUPPORTED_NODE_API`;
//! flags and coverage control are accepted and have no effect.

mod bigint;
mod graph;
use crate::hosts::number;
mod reader;
mod wire;
mod writer;

use std::time::SystemTime;

use serde_json::{Value as Json, json};
use wash_runtime::wasmtime::{self, component::Resource};

pub use self::{reader::Reader, writer::Writer};
use crate::{
    bindings::jco::node::v8::{
        Errno, Error, Host, HostProfile, HostReader, HostWriter, SnapshotOptions, StatisticsKind,
    },
    errno::NodeError,
    hosts::require,
    plugin::NodeView,
    state::Capability,
};

crate::node_error_from!(Error { errno: Errno, syscall });

type V8Result<T> = wasmtime::Result<Result<T, Error>>;

// ---- Limits -----------------------------------------------------------------------------------
//
// What a value may be and a session hold is the instance's `V8Limits`, which each writer and
// reader copies as it is opened.

/// Work on less input than this is done in place, and takes milliseconds at most; more is moved
/// off the async workers.
const OFFLOAD_THRESHOLD: usize = 16 << 10;

// ---- Errors -----------------------------------------------------------------------------------

fn error(message: impl Into<String>) -> Error {
    Error { name: "Error".into(), message: message.into(), code: None, errno: None, syscall: None }
}

fn coded(code: &str, message: impl Into<String>) -> Error {
    NodeError::coded("Error", code, message).into()
}

fn range_error(message: impl Into<String>) -> Error {
    Error { name: "RangeError".into(), ..error(message) }
}

fn unsupported(api: &str, detail: &str) -> Error {
    NodeError::unsupported(api, detail).into()
}

/// Why a value could not be written or read. The walks over a value hand this back through
/// every level of their recursion, where the guest's `Error` record would cost stack; it
/// becomes that record, with the error Node raises for the same thing, on the way out.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Failure {
    /// The bytes are not a value V8 would read.
    Clone,
    /// The header names a version V8 would not read.
    Version,
    /// The graph is not one Jco's encoder writes.
    Graph,
    /// The value nests deeper than the host allows.
    Depth,
    /// More bytes than the host allows, which is this many.
    TooLarge(usize),
    /// More nodes and entries than the host allows a session.
    Memory,
    /// A BigInt longer than the host converts.
    BigInt,
    /// The value holds an object that a graph has no node for.
    Unrepresentable,
    /// A view, by its place in `HOST_VIEW_TYPES`, for a serializer with no `_writeHostObject`
    /// to write it.
    HostObject(u8),
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Clone => error("Unable to deserialize cloned data."),
            Failure::Version => error("Unable to deserialize cloned data due to invalid or unsupported version."),
            Failure::Graph => coded("ERR_INVALID_ARG_VALUE", "The structured value graph is malformed"),
            // What V8 throws when it runs out of stack.
            Failure::Depth => range_error("Maximum call stack size exceeded"),
            Failure::TooLarge(limit) => {
                let message = format!("Cannot create a Buffer larger than {limit} bytes");
                Error { code: Some("ERR_BUFFER_TOO_LARGE".into()), ..range_error(message) }
            }
            Failure::Memory => coded("ERR_MEMORY_ALLOCATION_FAILED", "Failed to allocate memory"),
            Failure::BigInt => range_error("Maximum BigInt size exceeded"),
            // What Jco's own provider answers when its encoder meets such an object.
            Failure::Unrepresentable => unsupported(
                "v8 deserialization",
                "Only plain records, arrays, Map, Set, Date, RegExp, ArrayBuffer and typed views can cross this boundary",
            ),
            Failure::HostObject(kind) => {
                // A `Buffer` is a `Uint8Array` to `Object.prototype.toString`.
                let class = match usize::from(kind) {
                    wire::HOST_BUFFER_TYPE => "Uint8Array",
                    kind => wire::HOST_VIEW_TYPES.get(kind).copied().unwrap_or("Object"),
                };
                error(format!("[object {class}] could not be cloned."))
            }
        }
    }
}

/// A writer's or reader's result as the guest receives it.
fn reported<T>(result: Result<T, Failure>) -> Result<T, Error> {
    result.map_err(Error::from)
}

/// Run `work` on a writer or reader: in place when `size`, the input it works through, is
/// small, and otherwise on the blocking pool, where a long conversion stalls no other task.
async fn offload<T, R>(
    state: &mut T,
    size: usize,
    work: impl FnOnce(&mut T) -> R + Send + 'static,
) -> wasmtime::Result<R>
where
    T: Default + Send + 'static,
    R: Send + 'static,
{
    if size < OFFLOAD_THRESHOLD {
        return Ok(work(state));
    }
    let mut moved = std::mem::take(state);
    let (moved, result) = tokio::task::spawn_blocking(move || {
        let result = work(&mut moved);
        (moved, result)
    })
    .await?;
    *state = moved;
    Ok(result)
}

// ---- Statistics -------------------------------------------------------------------------------

/// The address space of a 32-bit WebAssembly memory, standing in for V8's heap limit.
const HEAP_LIMIT: u64 = 1 << 32;

/// One WebAssembly page, standing in for every size V8 would measure. The host has no heap of
/// the guest's to measure, and its own memory is not the guest's to know.
const HEAP_USED: u64 = 64 << 10;

fn statistics(kind: StatisticsKind) -> Json {
    match kind {
        StatisticsKind::Heap => json!({
            "total_heap_size": HEAP_USED,
            "total_heap_size_executable": 0,
            "total_physical_size": HEAP_USED,
            "total_available_size": HEAP_LIMIT - HEAP_USED,
            "used_heap_size": HEAP_USED,
            "heap_size_limit": HEAP_LIMIT,
            "malloced_memory": 0,
            "peak_malloced_memory": 0,
            "does_zap_garbage": 0,
            "number_of_native_contexts": 1,
            "number_of_detached_contexts": 0,
            "total_global_handles_size": 0,
            "used_global_handles_size": 0,
            "external_memory": 0,
        }),
        StatisticsKind::Spaces => json!([{
            "space_name": "old_space",
            "space_size": HEAP_USED,
            "space_used_size": HEAP_USED,
            "space_available_size": HEAP_LIMIT - HEAP_USED,
            "physical_space_size": HEAP_USED,
        }]),
        StatisticsKind::Code => json!({
            "code_and_metadata_size": HEAP_USED,
            "bytecode_and_metadata_size": 0,
            "external_script_source_size": 0,
            "cpu_profiler_metadata_size": 0,
        }),
        StatisticsKind::CppBrief | StatisticsKind::CppDetailed => json!({
            "committed_size_bytes": 0,
            "resident_size_bytes": 0,
            "used_size_bytes": 0,
            "space_statistics": [],
            "type_names": [],
            "detail_level": if matches!(kind, StatisticsKind::CppBrief) { "brief" } else { "detailed" },
        }),
    }
}

fn now_micros() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |since| since.as_micros() as u64)
}

pub struct Profile {
    cpu: bool,
    started: u64,
    stopped: bool,
}

// ---- Host -------------------------------------------------------------------------------------

impl Host for NodeView<'_> {
    async fn cached_data_version_tag(&mut self) -> V8Result<u32> {
        require!(self, Capability::V8);
        // Stable for this build, as V8's tag is for a V8 version and flag set.
        let tag = env!("CARGO_PKG_VERSION")
            .bytes()
            .fold(0x811C_9DC5u32, |hash, byte| (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193));
        Ok(Ok(tag.max(1)))
    }

    async fn statistics(&mut self, kind: StatisticsKind) -> V8Result<String> {
        require!(self, Capability::V8);
        Ok(Ok(statistics(kind).to_string()))
    }

    async fn get_heap_snapshot(&mut self, _options: SnapshotOptions) -> V8Result<Vec<u8>> {
        require!(self, Capability::V8);
        Ok(Err(unsupported("v8.getHeapSnapshot()", "the host has no V8 heap to snapshot")))
    }

    async fn write_heap_snapshot(&mut self, _filename: Option<String>, _options: SnapshotOptions) -> V8Result<String> {
        require!(self, Capability::V8);
        Ok(Err(unsupported("v8.writeHeapSnapshot()", "the host has no V8 heap to snapshot")))
    }

    async fn set_flags_from_string(&mut self, _flags: String) -> V8Result<()> {
        require!(self, Capability::V8);
        Ok(Ok(()))
    }

    async fn take_coverage(&mut self) -> V8Result<()> {
        require!(self, Capability::V8);
        Ok(Ok(()))
    }

    async fn stop_coverage(&mut self) -> V8Result<()> {
        require!(self, Capability::V8);
        Ok(Ok(()))
    }

    async fn set_heap_snapshot_near_heap_limit(&mut self, _limit: u32) -> V8Result<()> {
        require!(self, Capability::V8);
        Ok(Ok(()))
    }

    async fn open_writer(&mut self, defaults: bool) -> V8Result<Resource<Writer>> {
        require!(self, Capability::V8);
        Ok(Ok(self.table.push(Writer::new(defaults, &self.node.limits.v8))?))
    }

    async fn open_reader(&mut self, data: Vec<u8>, defaults: bool) -> V8Result<Resource<Reader>> {
        require!(self, Capability::V8);
        let limits = &self.node.limits.v8;
        if data.len() > limits.max_serialized_len {
            return Ok(Err(Failure::TooLarge(limits.max_serialized_len).into()));
        }
        Ok(Ok(self.table.push(Reader::new(data, defaults, limits))?))
    }

    async fn start_profile(&mut self, cpu: bool) -> V8Result<Resource<Profile>> {
        require!(self, Capability::V8);
        Ok(Ok(self.table.push(Profile { cpu, started: now_micros(), stopped: false })?))
    }

    async fn release_writer(&mut self, handle: Resource<Writer>) -> wasmtime::Result<()> {
        self.table.delete(handle)?;
        Ok(())
    }

    async fn release_reader(&mut self, handle: Resource<Reader>) -> wasmtime::Result<()> {
        self.table.delete(handle)?;
        Ok(())
    }

    async fn release_profile(&mut self, handle: Resource<Profile>) -> wasmtime::Result<()> {
        self.table.delete(handle)?;
        Ok(())
    }
}

impl HostWriter for NodeView<'_> {
    async fn write_header(&mut self, self_: Resource<Writer>) -> V8Result<()> {
        Ok(reported(self.table.get_mut(&self_)?.write_header()))
    }

    async fn write_value(&mut self, self_: Resource<Writer>, graph: String) -> V8Result<bool> {
        let writer = self.table.get_mut(&self_)?;
        let written = offload(writer, graph.len(), move |writer| writer.write_value(&graph)).await?;
        // `Serializer.writeValue` returns true whenever it returns.
        Ok(reported(written).map(|()| true))
    }

    async fn release_buffer(&mut self, self_: Resource<Writer>) -> V8Result<Vec<u8>> {
        Ok(Ok(self.table.get_mut(&self_)?.release_buffer()))
    }

    async fn write_uint32(&mut self, self_: Resource<Writer>, value: f64) -> V8Result<()> {
        Ok(reported(self.table.get_mut(&self_)?.write_varint(u64::from(to_uint32(value)))))
    }

    async fn write_uint64(&mut self, self_: Resource<Writer>, hi: f64, lo: f64) -> V8Result<()> {
        let value = (u64::from(to_uint32(hi)) << 32) | u64::from(to_uint32(lo));
        Ok(reported(self.table.get_mut(&self_)?.write_varint(value)))
    }

    async fn write_double(&mut self, self_: Resource<Writer>, value: f64) -> V8Result<()> {
        Ok(reported(self.table.get_mut(&self_)?.write_raw_bytes(&value.to_le_bytes())))
    }

    async fn write_raw_bytes(&mut self, self_: Resource<Writer>, data: Vec<u8>) -> V8Result<()> {
        Ok(reported(self.table.get_mut(&self_)?.write_raw_bytes(&data)))
    }

    async fn set_treat_views_as_host_objects(&mut self, self_: Resource<Writer>, flag: bool) -> V8Result<()> {
        self.table.get_mut(&self_)?.set_treat_views_as_host_objects(flag);
        Ok(Ok(()))
    }

    async fn drop(&mut self, rep: Resource<Writer>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

/// ECMAScript `ToUint32`.
fn to_uint32(value: f64) -> u32 {
    if !value.is_finite() {
        return 0;
    }
    value.trunc().rem_euclid(4_294_967_296.0) as u32
}

impl HostReader for NodeView<'_> {
    async fn read_header(&mut self, self_: Resource<Reader>) -> V8Result<bool> {
        Ok(reported(self.table.get_mut(&self_)?.read_header()).map(|()| true))
    }

    async fn read_value(&mut self, self_: Resource<Reader>) -> V8Result<String> {
        let reader = self.table.get_mut(&self_)?;
        let remaining = reader.remaining();
        Ok(reported(offload(reader, remaining, Reader::read_value).await?))
    }

    async fn get_wire_format_version(&mut self, self_: Resource<Reader>) -> V8Result<u32> {
        Ok(Ok(self.table.get(&self_)?.version()))
    }

    async fn read_uint32(&mut self, self_: Resource<Reader>) -> V8Result<u32> {
        let reader = self.table.get_mut(&self_)?;
        // V8 keeps the low 32 bits of a longer varint.
        Ok(reader.varint().map(|value| value as u32).map_err(|_| error("ReadUint32() failed")))
    }

    async fn read_uint64(&mut self, self_: Resource<Reader>) -> V8Result<(u32, u32)> {
        let reader = self.table.get_mut(&self_)?;
        Ok(reader.varint().map(|value| ((value >> 32) as u32, value as u32)).map_err(|_| error("ReadUint64() failed")))
    }

    async fn read_double(&mut self, self_: Resource<Reader>) -> V8Result<f64> {
        Ok(self.table.get_mut(&self_)?.double().map_err(|_| error("ReadDouble() failed")))
    }

    async fn read_raw_bytes(&mut self, self_: Resource<Reader>, length: f64) -> V8Result<Vec<u8>> {
        let reader = self.table.get_mut(&self_)?;
        let failed = || error("ReadRawBytes() failed");
        if length < 0.0 || length.fract() != 0.0 {
            return Ok(Err(failed()));
        }
        Ok(reader.bytes(length as usize).map(<[u8]>::to_vec).map_err(|_| failed()))
    }

    async fn drop(&mut self, rep: Resource<Reader>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

impl HostProfile for NodeView<'_> {
    async fn stop(&mut self, self_: Resource<Profile>) -> V8Result<Option<String>> {
        let profile = self.table.get_mut(&self_)?;
        if profile.stopped {
            return Ok(Ok(None));
        }
        profile.stopped = true;
        let end = now_micros();
        // A host-side profile has no guest frames to sample: a root and no samples.
        let data = if profile.cpu {
            json!({
                "nodes": [{
                    "id": 1,
                    "callFrame": { "functionName": "(root)", "scriptId": "0", "url": "", "lineNumber": -1, "columnNumber": -1 },
                    "hitCount": 0,
                    "children": [],
                }],
                "startTime": profile.started,
                "endTime": end,
                "samples": [],
                "timeDeltas": [],
            })
        } else {
            json!({ "version": 1, "startTime": profile.started / 1000, "endTime": end / 1000, "statistics": [] })
        };
        Ok(Ok(Some(data.to_string())))
    }

    async fn drop(&mut self, rep: Resource<Profile>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
