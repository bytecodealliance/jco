//! Reading and writing: through the instance's descriptors, and whole files by path.
//!
//! How much to read is the guest's to ask and the host's to allocate, so no buffer here is
//! sized by the request alone: a read is given no more room than the file can fill, and a whole
//! file is refused past the size Node itself refuses.

use std::{
    fs::File,
    io::{self, Read as _, Seek as _, Write as _},
    os::unix::fs::FileExt as _,
};

use super::{
    error::{MAX_IO, bad_descriptor, file_too_large, os},
    resolve::{access_of, resolve_new},
    sys::{flags_of, parse_mode},
};
use crate::{
    bindings::jco::node::fs::{
        Mode, OpenMode, Path, PathOrDescriptor, ReadFileOptions, ReadResult, ReadvResult, WriteFileOptions,
    },
    errno::NodeError,
    paths::Links,
    state::{NodeInstance, OpenFile},
};

/// The room given to one read from something that is not a regular file (a pipe, a terminal, a
/// device), which has no size to go by. Such a read may come back short, as it may in Node.
const STREAM_READ: u64 = 1 << 20;

/// Refuse another descriptor to an instance that already holds `open` of the `max` it may.
pub(super) fn check_room(open: usize, max: usize) -> io::Result<()> {
    if open < max { Ok(()) } else { Err(os(libc::EMFILE)) }
}

/// A second handle to the open file behind `descriptor` (same offset, same flags), so the
/// instance's descriptor table is not held locked while an operation on the file blocks.
fn handle(node: &NodeInstance, descriptor: u32, syscall: &str) -> Result<OpenFile, NodeError> {
    let descriptors = node.descriptors();
    let open = descriptors.get(descriptor).ok_or_else(|| bad_descriptor(syscall))?;
    let file = open.file.try_clone().map_err(|error| NodeError::io(&error, syscall, None, None))?;
    Ok(OpenFile { file, append: open.append })
}

/// Run `operation` on the open file behind `descriptor`.
pub(super) fn with_file<T>(
    node: &NodeInstance,
    descriptor: u32,
    syscall: &str,
    operation: impl FnOnce(&OpenFile) -> io::Result<T>,
) -> Result<T, NodeError> {
    operation(&handle(node, descriptor, syscall)?).map_err(|error| NodeError::io(&error, syscall, None, None))
}

pub(super) fn open(node: &NodeInstance, path: &Path, flags: &OpenMode, mode: &Mode) -> Result<u32, NodeError> {
    let flags = flags_of(flags)?;
    let mode = parse_mode(mode)?;
    let links = if flags & libc::O_NOFOLLOW == 0 { Links::Follow } else { Links::NoFollow };
    let path = resolve_new(node, path, "open", access_of(flags), links)?;
    check_room(node.descriptors().count(), node.limits.fs.max_open_files).map_err(|error| path.fail("open", &error))?;
    let file = path.host.open(flags, node.creation_mode(mode)).map_err(|error| path.fail("open", &error))?;
    Ok(node.descriptors().insert(OpenFile { file, append: flags & libc::O_APPEND != 0 }))
}

/// One `read` of up to `wanted` bytes, at `position` or at the file's own offset (which a
/// positioned read leaves alone).
fn read_once(file: &File, wanted: u64, position: Option<u64>) -> io::Result<Vec<u8>> {
    // A regular file can give no more than lies between the offset and its end. Files under
    // `/proc` claim to be empty, so that is never taken to mean less than a stream's worth.
    let mut reader = file;
    let available = match file.metadata() {
        Ok(metadata) if metadata.is_file() => {
            let offset = match position {
                Some(position) => position,
                None => reader.stream_position()?,
            };
            metadata.len().saturating_sub(offset).max(STREAM_READ)
        }
        _ => STREAM_READ,
    };
    let size = wanted.min(available).min(MAX_IO) as usize;

    let mut data = Vec::new();
    data.try_reserve_exact(size).map_err(|_| os(libc::ENOMEM))?;
    data.resize(size, 0);
    let read = match position {
        Some(position) => file.read_at(&mut data, position)?,
        None => reader.read(&mut data)?,
    };
    data.truncate(read);
    Ok(data)
}

pub(super) fn read(
    node: &NodeInstance,
    descriptor: u32,
    length: u32,
    position: Option<u64>,
) -> Result<ReadResult, NodeError> {
    with_file(node, descriptor, "read", |open| {
        let data = read_once(&open.file, u64::from(length), position)?;
        Ok(ReadResult { bytes_read: data.len() as u32, data })
    })
}

/// `readv`: one read, dealt out to buffers of the lengths asked for. A buffer comes back only
/// as long as what was read into it, and the guest leaves the rest of its own untouched, so
/// nothing is allocated for lengths the file cannot fill.
pub(super) fn readv(
    node: &NodeInstance,
    descriptor: u32,
    lengths: &[u32],
    position: Option<u64>,
) -> Result<ReadvResult, NodeError> {
    with_file(node, descriptor, "read", |open| {
        let wanted = lengths.iter().map(|length| u64::from(*length)).sum();
        let data = read_once(&open.file, wanted, position)?;
        let mut rest = data.as_slice();
        let buffers = lengths
            .iter()
            .map(|length| {
                let (buffer, after) = rest.split_at(rest.len().min(*length as usize));
                rest = after;
                buffer.to_vec()
            })
            .collect();
        Ok(ReadvResult { bytes_read: data.len() as u32, buffers })
    })
}

pub(super) fn write(
    node: &NodeInstance,
    descriptor: u32,
    data: &[u8],
    position: Option<u64>,
) -> Result<u32, NodeError> {
    with_file(node, descriptor, "write", |open| {
        let written = match position {
            // An append-mode file ignores the position, as `pwrite` on Linux does.
            Some(position) if !open.append => open.file.write_at(data, position)?,
            _ => (&open.file).write(data)?,
        };
        Ok(written as u32)
    })
}

/// `writev`. With a position the buffers are written there one after another and the file's
/// own offset stays where it was, as with `pwritev`.
pub(super) fn writev(
    node: &NodeInstance,
    descriptor: u32,
    buffers: &[Vec<u8>],
    position: Option<u64>,
) -> Result<u32, NodeError> {
    with_file(node, descriptor, "write", |open| {
        let mut total = 0u64;
        for buffer in buffers {
            match position.filter(|_| !open.append) {
                Some(position) => open.file.write_all_at(buffer, position + total)?,
                None => (&open.file).write_all(buffer)?,
            }
            total += buffer.len() as u64;
        }
        // A guest's buffers come out of a 4 GiB memory, so their sum fits.
        Ok(total as u32)
    })
}

/// Everything from the file's offset to its end, or `ERR_FS_FILE_TOO_LARGE` when that is more
/// than `limit` bytes.
pub(super) fn read_to_end(file: &File, limit: u64) -> Result<Vec<u8>, NodeError> {
    let fail = |error: io::Error| NodeError::io(&error, "read", None, None);
    // Node checks the size before it reads.
    let size = file.metadata().map_err(fail)?.len();
    if size > limit {
        return Err(file_too_large(size));
    }

    // A device or a pipe has no size to check, so the read itself stops at the limit as well;
    // `/dev/zero` ends here rather than when the host runs out of memory. The buffer grows
    // fallibly (`read_to_end` reports a failed reservation as an error).
    let mut data = Vec::new();
    file.take(limit + 1).read_to_end(&mut data).map_err(fail)?;
    if data.len() as u64 > limit {
        return Err(file_too_large(data.len() as u64));
    }
    Ok(data)
}

pub(super) fn read_file(
    node: &NodeInstance,
    file: &PathOrDescriptor,
    options: &ReadFileOptions,
) -> Result<Vec<u8>, NodeError> {
    let file = match file {
        PathOrDescriptor::Descriptor(descriptor) => handle(node, *descriptor, "read")?.file,
        PathOrDescriptor::Path(path) => {
            // `readFile` takes any open flag, and `w+` empties the file first: that is a write.
            let flags = flags_of(&OpenMode::Symbolic(options.flag.clone().unwrap_or_else(|| "r".into())))?;
            let path = resolve_new(node, path, "open", access_of(flags), Links::Follow)?;
            path.host.open(flags, node.creation_mode(0o666)).map_err(|error| path.fail("open", &error))?
        }
    };
    // Reading a directory fails here, in `read`, with EISDIR and no path.
    // The most Node reads into one buffer.
    read_to_end(&file, MAX_IO)
}

/// `writeFile` and `appendFile`, which differ in the flag a path is opened with by default.
pub(super) fn write_file(
    node: &NodeInstance,
    file: &PathOrDescriptor,
    data: &[u8],
    options: &WriteFileOptions,
    default_flag: &str,
) -> Result<(), NodeError> {
    let mut file = match file {
        PathOrDescriptor::Descriptor(descriptor) => handle(node, *descriptor, "write")?.file,
        PathOrDescriptor::Path(path) => {
            let flag = options.flag.as_deref().unwrap_or(default_flag);
            let flags = flags_of(&OpenMode::Symbolic(flag.to_owned()))?;
            let path = resolve_new(node, path, "open", access_of(flags), Links::Follow)?;
            let mode = options.mode.as_ref().map(parse_mode).transpose()?.unwrap_or(0o666);
            path.host.open(flags, node.creation_mode(mode)).map_err(|error| path.fail("open", &error))?
        }
    };
    file.write_all(data).map_err(|error| NodeError::io(&error, "write", None, None))?;
    if options.flush {
        file.sync_all().map_err(|error| NodeError::io(&error, "fsync", None, None))?;
    }
    Ok(())
}
