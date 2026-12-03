//! Node's error shapes for filesystem failures, as the shared [`NodeError`].

use std::io;

use crate::errno::{self, NodeError};

/// The most one call reads into memory or asks of one `read`: Node's `kIoMaxLength`, 2 GiB - 1.
pub(super) const MAX_IO: u64 = 0x7FFF_FFFF;

/// An `io::Error` for a failure the host decides on rather than the OS.
pub(super) fn os(errno: i32) -> io::Error {
    io::Error::from_raw_os_error(errno)
}

pub(super) fn bad_descriptor(syscall: &str) -> NodeError {
    NodeError::io(&os(libc::EBADF), syscall, None, None)
}

/// The `TypeError` Node's argument validation raises.
pub(super) fn invalid_arg(message: String) -> NodeError {
    NodeError::coded("TypeError", "ERR_INVALID_ARG_VALUE", message)
}

/// What `fs.readFile` raises for a file it will not hold in memory.
pub(super) fn file_too_large(size: u64) -> NodeError {
    NodeError::coded("RangeError", "ERR_FS_FILE_TOO_LARGE", format!("File size ({size}) is greater than 2 GiB"))
}

/// Node's `SystemError` for `fs.cp` and `fs.rm`, which describe failures in their own words
/// (`detail`) instead of libuv's. Unlike a libuv failure, its `errno` is the positive OS number.
pub(super) fn system_error(
    code: &str,
    summary: &str,
    syscall: &str,
    errno: i32,
    detail: &str,
    path: &str,
) -> NodeError {
    let uv = errno::from_errno(errno);
    NodeError {
        name: "SystemError".into(),
        message: format!("{summary}: {syscall} returned {} ({detail}) {path}", uv.code),
        code: Some(code.into()),
        errno: Some(i64::from(uv.errno)),
        syscall: Some(syscall.into()),
        path: Some(path.into()),
        ..NodeError::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rm_and_cp_word_their_own_errors() {
        let error =
            system_error("ERR_FS_EISDIR", "Path is a directory", "rm", libc::EISDIR, "is a directory", "/tmp/dir");
        assert_eq!(error.name, "SystemError");
        assert_eq!(error.message, "Path is a directory: rm returned EISDIR (is a directory) /tmp/dir");
        assert_eq!(error.errno, Some(i64::from(libc::EISDIR)));
    }

    #[test]
    fn oversized_files_are_refused_as_node_refuses_them() {
        let error = file_too_large(1 << 32);
        assert_eq!((error.name.as_str(), error.code.as_deref()), ("RangeError", Some("ERR_FS_FILE_TOO_LARGE")));
    }
}
