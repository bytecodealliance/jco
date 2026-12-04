//! The errors `node:sqlite` raises, and the C strings that carry them.

use std::ffi::{CStr, CString, c_char, c_int};

use libsqlite3_sys as ffi;

use crate::{bindings::jco::node::sqlite::Error, errno::NodeError};

// A refused grant and Node's own coded errors carry no SQLite result code.
crate::node_error_from!(Error {; none: errcode, errstr});

pub(super) fn coded(name: &str, code: &str, message: impl Into<String>) -> Error {
    NodeError::coded(name, code, message).into()
}

pub(super) fn invalid_state(message: &str) -> Error {
    coded("Error", "ERR_INVALID_STATE", message)
}

pub(super) fn not_open() -> Error {
    invalid_state("database is not open")
}

pub(super) fn finalized() -> Error {
    invalid_state("statement has been finalized")
}

fn errstr(code: c_int) -> String {
    // SAFETY: sqlite3_errstr returns a static string for any code.
    unsafe { CStr::from_ptr(ffi::sqlite3_errstr(code)) }.to_string_lossy().into_owned()
}

/// `ERR_SQLITE_ERROR` with a result code and message of the host's own, for failures SQLite
/// would report but is never asked about.
pub(super) fn failure(code: c_int, message: impl Into<String>) -> Error {
    Error {
        name: "Error".into(),
        message: message.into(),
        code: Some("ERR_SQLITE_ERROR".into()),
        errcode: Some(code),
        errstr: Some(errstr(code)),
    }
}

/// `ERR_SQLITE_ERROR` from the connection's last failure, as Node's `THROW_ERR_SQLITE_ERROR`.
pub(super) fn sqlite_error(db: *mut ffi::sqlite3, fallback: c_int) -> Error {
    if db.is_null() {
        return failure(fallback, errstr(fallback));
    }
    // SAFETY: a live connection.
    let code = unsafe { ffi::sqlite3_extended_errcode(db) };
    // SAFETY: a live connection; the message stays valid until the next call on it.
    let message = unsafe { CStr::from_ptr(ffi::sqlite3_errmsg(db)) }.to_string_lossy().into_owned();
    failure(code, message)
}

pub(super) fn text(pointer: *const c_char) -> Option<String> {
    // SAFETY: SQLite hands back NUL-terminated strings or null.
    (!pointer.is_null()).then(|| unsafe { CStr::from_ptr(pointer) }.to_string_lossy().into_owned())
}

pub(super) fn c_string(value: &str) -> Result<CString, Error> {
    CString::new(value)
        .map_err(|_| coded("TypeError", "ERR_INVALID_ARG_VALUE", "The argument must not contain null bytes"))
}

/// A buffer length as the C API's `int`, refusing what it cannot express instead of wrapping.
pub(super) fn c_length(length: usize) -> Result<c_int, Error> {
    c_int::try_from(length).map_err(|_| sqlite_error(std::ptr::null_mut(), ffi::SQLITE_TOOBIG))
}
