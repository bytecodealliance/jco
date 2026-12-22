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
