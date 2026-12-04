//! What the host knows about a file, in the shapes Node's `Stats`, `Dirent` and `statfs` take.

use std::{
    ffi::OsStr,
    fs::Metadata,
    os::unix::fs::{FileTypeExt as _, MetadataExt as _},
    time::UNIX_EPOCH,
};

use crate::{
    bindings::jco::node::fs::{Dirent, FileType, Numeric, StatfsResult, Stats},
    paths,
};

/// A count or size as the guest asked for it: a `bigint`, or a double.
fn numeric(value: i128, bigint: bool) -> Numeric {
    if bigint { Numeric::Bigint(value as i64) } else { Numeric::Number(value as f64) }
}

pub(super) fn file_type(metadata: &Metadata) -> FileType {
    let kind = metadata.file_type();
    if kind.is_file() {
        FileType::File
    } else if kind.is_dir() {
        FileType::Directory
    } else if kind.is_symlink() {
        FileType::Symlink
    } else if kind.is_block_device() {
        FileType::Block
    } else if kind.is_char_device() {
        FileType::Character
    } else if kind.is_fifo() {
        FileType::Fifo
    } else if kind.is_socket() {
        FileType::Socket
    } else {
        FileType::Unknown
    }
}

pub(super) fn stats(metadata: &Metadata, bigint: bool) -> Stats {
    let integer = |value: u64| numeric(i128::from(value), bigint);
    let nanos = |seconds: i64, nanoseconds: i64| i128::from(seconds) * 1_000_000_000 + i128::from(nanoseconds);
    let time = |total: i128| {
        if bigint { Numeric::Bigint((total / 1_000_000) as i64) } else { Numeric::Number(total as f64 / 1e6) }
    };
    let atime = nanos(metadata.atime(), metadata.atime_nsec());
    let mtime = nanos(metadata.mtime(), metadata.mtime_nsec());
    let ctime = nanos(metadata.ctime(), metadata.ctime_nsec());
    let birthtime = metadata
        .created()
        .ok()
        .and_then(|created| created.duration_since(UNIX_EPOCH).ok())
        .map_or(ctime, |since| since.as_nanos() as i128);
    let exact = |total: i128| bigint.then_some(total as i64);
    Stats {
        dev: integer(metadata.dev()),
        ino: integer(metadata.ino()),
        mode: integer(u64::from(metadata.mode())),
        nlink: integer(metadata.nlink()),
        uid: integer(u64::from(metadata.uid())),
        gid: integer(u64::from(metadata.gid())),
        rdev: integer(metadata.rdev()),
        size: integer(metadata.size()),
        blksize: integer(metadata.blksize()),
        blocks: integer(metadata.blocks()),
        atime_ms: time(atime),
        mtime_ms: time(mtime),
        ctime_ms: time(ctime),
        birthtime_ms: time(birthtime),
        atime_ns: exact(atime),
        mtime_ns: exact(mtime),
        ctime_ns: exact(ctime),
        birthtime_ns: exact(birthtime),
        file_type: file_type(metadata),
    }
}

pub(super) fn statfs_result(info: &libc::statfs, bigint: bool) -> StatfsResult {
    StatfsResult {
        type_: numeric(info.f_type as i128, bigint),
        bsize: numeric(info.f_bsize as i128, bigint),
        blocks: numeric(info.f_blocks as i128, bigint),
        bfree: numeric(info.f_bfree as i128, bigint),
        bavail: numeric(info.f_bavail as i128, bigint),
        files: numeric(info.f_files as i128, bigint),
        ffree: numeric(info.f_ffree as i128, bigint),
    }
}

/// A directory entry called `name` in the directory the guest knows as `parent`.
pub(super) fn dirent(name: &OsStr, parent: &str, metadata: Option<&Metadata>) -> Dirent {
    Dirent {
        name: paths::shown(name),
        parent_path: parent.to_owned(),
        file_type: metadata.map_or(FileType::Unknown, file_type),
    }
}
