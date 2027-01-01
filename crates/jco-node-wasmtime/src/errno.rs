//! Convert errors to Node's coded error records.

use crate::state::Denied;

/// The fields the interfaces use to describe a Node.js error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeError {
    pub name: String,
    pub message: String,
    pub code: Option<String>,
}

impl NodeError {
    /// Create a Node.js error with a machine-readable code.
    pub fn coded(name: &str, code: &str, message: impl Into<String>) -> Self {
        Self { name: name.into(), message: message.into(), code: Some(code.into()) }
    }
}

impl From<Denied> for NodeError {
    /// The refusal Jco's default provider raises for the interface.
    fn from(denied: Denied) -> Self {
        Self::coded("Error", &denied.code(), denied.message())
    }
}

impl From<NodeError> for crate::bindings::jco::node::crypto_kdf::Error {
    fn from(error: NodeError) -> Self {
        Self { name: error.name, message: error.message, code: error.code }
    }
}

impl From<NodeError> for crate::bindings::jco::node::zlib::Error {
    fn from(error: NodeError) -> Self {
        Self { name: error.name, message: error.message, code: error.code, errno: None, syscall: None }
    }
}

impl From<NodeError> for crate::bindings::jco::node::os::Error {
    fn from(error: NodeError) -> Self {
        Self { name: error.name, message: error.message, code: error.code, errno: None, syscall: None, info: None }
    }
}

impl From<Denied> for crate::bindings::jco::node::crypto_kdf::Error {
    fn from(denied: Denied) -> Self {
        NodeError::from(denied).into()
    }
}

impl From<Denied> for crate::bindings::jco::node::zlib::Error {
    fn from(denied: Denied) -> Self {
        NodeError::from(denied).into()
    }
}

impl From<Denied> for crate::bindings::jco::node::os::Error {
    fn from(denied: Denied) -> Self {
        NodeError::from(denied).into()
    }
}

/// A failed system call as libuv reports it: Node programs match on libuv's names and wording,
/// which differ from the C library's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UvError {
    /// The symbolic name, e.g. `ENOENT`.
    pub code: &'static str,
    pub description: &'static str,
    /// Node's `error.errno`: the negated errno.
    pub errno: i64,
}

/// The errors the interfaces' system calls fail with, by errno.
const UV_ERRORS: &[(i32, &str, &str)] = &[
    (1, "EPERM", "operation not permitted"),
    (2, "ENOENT", "no such file or directory"),
    (3, "ESRCH", "no such process"),
    (4, "EINTR", "interrupted system call"),
    (5, "EIO", "i/o error"),
    (12, "ENOMEM", "not enough memory"),
    (13, "EACCES", "permission denied"),
    (23, "ENFILE", "file table overflow"),
    (24, "EMFILE", "too many open files"),
];

impl UvError {
    pub const ENOENT: UvError = UvError::from_errno(2);
    pub const ESRCH: UvError = UvError::from_errno(3);
    /// What libuv reports for a failure it has no name for.
    pub const UNKNOWN: UvError = UvError { code: "UNKNOWN", description: "unknown error", errno: -4094 };

    /// Look an errno up. One without an entry is [`UNKNOWN`](Self::UNKNOWN).
    pub const fn from_errno(errno: i32) -> UvError {
        let mut index = 0;
        while index < UV_ERRORS.len() {
            let (number, code, description) = UV_ERRORS[index];
            if number == errno {
                return UvError { code, description, errno: -(number as i64) };
            }
            index += 1;
        }
        UvError::UNKNOWN
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errnos_carry_libuvs_names() {
        assert_eq!(UvError::ESRCH, UvError { code: "ESRCH", description: "no such process", errno: -3 });
        assert_eq!(UvError::from_errno(9999), UvError::UNKNOWN);
    }
}
