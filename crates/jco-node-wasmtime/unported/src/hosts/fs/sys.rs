//! The system calls `std::fs` has no wrapper for, and the conversions of Node's arguments
//! (open flags, modes, timestamps) into what they take.

use std::{
    ffi::CString,
    fs::File,
    io,
    os::{fd::AsRawFd as _, unix::ffi::OsStrExt as _},
    path::Path,
};

use super::error::invalid_arg;
use crate::{
    bindings::jco::node::fs::{Mode, OpenMode},
    errno::NodeError,
};

fn c_path(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))
}

/// Turn a libc status into a result, reading `errno` on failure.
fn check(status: libc::c_int) -> io::Result<()> {
    if status == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// A mode as Node's `parseFileMode` reads it: a number, or a string of octal digits and nothing
/// else (no sign, no `0o`).
pub(super) fn parse_mode(mode: &Mode) -> Result<u32, NodeError> {
    match mode {
        Mode::Number(number) => Ok(*number),
        Mode::Symbolic(text) => Some(text)
            .filter(|text| text.bytes().all(|digit| (b'0'..=b'7').contains(&digit)))
            .and_then(|text| u32::from_str_radix(text, 8).ok())
            .ok_or_else(|| {
                invalid_arg(format!(
                    "The argument 'mode' must be a 32-bit unsigned integer or an octal string. Received '{text}'"
                ))
            }),
    }
}

/// `fs.open` flag strings, as `lib/internal/fs/utils.js` `stringToFlags` maps them.
pub(super) fn parse_flags(flags: &str) -> Option<i32> {
    use libc::{O_APPEND, O_CREAT, O_EXCL, O_RDONLY, O_RDWR, O_SYNC, O_TRUNC, O_WRONLY};
    Some(match flags {
        "r" => O_RDONLY,
        "rs" | "sr" => O_RDONLY | O_SYNC,
        "r+" => O_RDWR,
        "rs+" | "sr+" => O_RDWR | O_SYNC,
        "w" => O_TRUNC | O_CREAT | O_WRONLY,
        "wx" | "xw" => O_TRUNC | O_CREAT | O_WRONLY | O_EXCL,
        "w+" => O_TRUNC | O_CREAT | O_RDWR,
        "wx+" | "xw+" => O_TRUNC | O_CREAT | O_RDWR | O_EXCL,
        "a" => O_APPEND | O_CREAT | O_WRONLY,
        "ax" | "xa" => O_APPEND | O_CREAT | O_WRONLY | O_EXCL,
        "as" | "sa" => O_APPEND | O_CREAT | O_WRONLY | O_SYNC,
        "a+" => O_APPEND | O_CREAT | O_RDWR,
        "ax+" | "xa+" => O_APPEND | O_CREAT | O_RDWR | O_EXCL,
        "as+" | "sa+" => O_APPEND | O_CREAT | O_RDWR | O_SYNC,
        _ => return None,
    })
}

pub(super) fn flags_of(mode: &OpenMode) -> Result<i32, NodeError> {
    match mode {
        OpenMode::Number(number) => Ok(*number),
        OpenMode::Symbolic(text) => {
            parse_flags(text).ok_or_else(|| invalid_arg(format!("The argument 'flags' is invalid. Received '{text}'")))
        }
    }
}

pub(super) fn access(path: &Path, mode: i32) -> io::Result<()> {
    let path = c_path(path)?;
    // SAFETY: `path` is a valid NUL-terminated string.
    check(unsafe { libc::access(path.as_ptr(), mode) })
}

fn timespec(seconds: f64) -> libc::timespec {
    let whole = seconds.floor();
    libc::timespec { tv_sec: whole as libc::time_t, tv_nsec: ((seconds - whole) * 1e9) as libc::c_long }
}

/// Set a path's access and modification times, given in seconds since the epoch.
pub(super) fn set_times(path: &Path, atime: f64, mtime: f64, follow: bool) -> io::Result<()> {
    let path = c_path(path)?;
    let times = [timespec(atime), timespec(mtime)];
    let flags = if follow { 0 } else { libc::AT_SYMLINK_NOFOLLOW };
    // SAFETY: `path` is NUL-terminated and `times` is the two-element array `utimensat` reads.
    check(unsafe { libc::utimensat(libc::AT_FDCWD, path.as_ptr(), times.as_ptr(), flags) })
}

/// [`set_times`] for an open file.
pub(super) fn set_file_times(file: &File, atime: f64, mtime: f64) -> io::Result<()> {
    let times = [timespec(atime), timespec(mtime)];
    // SAFETY: the descriptor is open while `file` is borrowed, and `times` is the two-element
    // array read.
    check(unsafe { libc::futimens(file.as_raw_fd(), times.as_ptr()) })
}

/// `statfs(2)` for the filesystem holding `path`.
pub(super) fn statfs(path: &Path) -> io::Result<libc::statfs> {
    let path = c_path(path)?;
    // SAFETY: `statfs` is plain data, valid when zeroed.
    let mut info: libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: `path` is NUL-terminated and `info` is a valid, writable `statfs`.
    check(unsafe { libc::statfs(path.as_ptr(), &mut info) })?;
    Ok(info)
}

/// Six characters for a `mkdtemp` name, from the kernel's generator.
pub(super) fn random_suffix() -> io::Result<String> {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut bytes = [0u8; 6];
    // SAFETY: `bytes` is six writable bytes, which is what is asked for.
    let filled = unsafe { libc::getrandom(bytes.as_mut_ptr().cast(), bytes.len(), 0) };
    if filled != bytes.len() as isize {
        return Err(io::Error::last_os_error());
    }
    Ok(bytes.iter().map(|byte| ALPHABET[usize::from(*byte) % ALPHABET.len()] as char).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_flags_follow_node() {
        assert_eq!(parse_flags("r"), Some(libc::O_RDONLY));
        assert_eq!(parse_flags("w"), Some(libc::O_TRUNC | libc::O_CREAT | libc::O_WRONLY));
        assert_eq!(parse_flags("ax+"), Some(libc::O_APPEND | libc::O_CREAT | libc::O_RDWR | libc::O_EXCL));
        assert_eq!(parse_flags("rw"), None);
    }

    #[test]
    fn modes_may_be_octal_strings() {
        assert_eq!(parse_mode(&Mode::Symbolic("755".into())).unwrap(), 0o755);
        assert_eq!(parse_mode(&Mode::Number(0o600)).unwrap(), 0o600);
        // Node takes digits only: no sign, no prefix, nothing empty.
        for refused in ["rwx", "+755", "0o755", "0o0o7", "", "8"] {
            let error = parse_mode(&Mode::Symbolic(refused.into())).unwrap_err();
            assert_eq!(error.code.as_deref(), Some("ERR_INVALID_ARG_VALUE"), "{refused}");
        }
    }
}
