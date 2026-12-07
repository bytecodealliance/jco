//! The failures a UDP socket reports, in Node's shapes.

use std::{io, net::SocketAddr};

use crate::{
    bindings::jco::node::dgram::{BufferErrorInfo, Errno, Error},
    errno::{self, NodeError},
};

crate::node_error_from!(Error { errno: Errno, syscall, address, port; none: info });

/// A libuv failure as Node's `exceptionWithHostPort` words it: `bind EADDRINUSE 127.0.0.1:41234`,
/// with the address as the guest gave it.
pub(super) fn socket_error(error: &io::Error, syscall: &str, at: Option<(&str, u16)>) -> Error {
    NodeError::host_port(errno::from_io(error), syscall, at).into()
}

/// [`socket_error`] for an OS errno the host raises itself.
pub(super) fn errno_error(errno: i32, syscall: &str, at: Option<(&str, u16)>) -> Error {
    socket_error(&io::Error::from_raw_os_error(errno), syscall, at)
}

/// A failed send to `target`, or to the connected peer when there is none.
pub(super) fn send_error(error: &io::Error, target: Option<SocketAddr>) -> Error {
    NodeError::socket(errno::from_io(error), "send", target).into()
}

/// `ERR_SOCKET_BUFFER_SIZE`, a `SystemError` with the libuv failure in `info`.
pub(super) fn buffer_size_error(error: &io::Error, receive: bool) -> Error {
    let uv = errno::from_io(error);
    let syscall = if receive { "uv_recv_buffer_size" } else { "uv_send_buffer_size" };
    let message = format!("Could not get or set buffer size: {syscall} returned {} ({})", uv.code, uv.description);
    Error {
        info: Some(BufferErrorInfo {
            errno: uv.node_errno() as f64,
            code: uv.code.into(),
            message: uv.description.into(),
            syscall: syscall.into(),
        }),
        ..NodeError::coded("SystemError", "ERR_SOCKET_BUFFER_SIZE", message).into()
    }
}

pub(super) fn not_running() -> Error {
    NodeError::coded("Error", "ERR_SOCKET_DGRAM_NOT_RUNNING", "Not running").into()
}

pub(super) fn already_connected() -> Error {
    NodeError::coded("Error", "ERR_SOCKET_DGRAM_IS_CONNECTED", "Already connected").into()
}

pub(super) fn not_connected() -> Error {
    NodeError::coded("Error", "ERR_SOCKET_DGRAM_NOT_CONNECTED", "Not connected").into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_errors_read_as_node_words_them() {
        let error = errno_error(libc::EADDRINUSE, "bind", Some(("127.0.0.1", 41234)));
        assert_eq!(error.message, "bind EADDRINUSE 127.0.0.1:41234");
        assert_eq!((error.code.as_deref(), error.syscall.as_deref()), (Some("EADDRINUSE"), Some("bind")));
        assert_eq!((error.address.as_deref(), error.port), (Some("127.0.0.1"), Some(41234)));
        assert!(matches!(error.errno, Some(Errno::Number(errno)) if errno == -i64::from(libc::EADDRINUSE)));

        // Node leaves a zero port out of the message and off the error.
        let error = errno_error(libc::EADDRNOTAVAIL, "bind", Some(("192.0.2.1", 0)));
        assert_eq!(error.message, "bind EADDRNOTAVAIL 192.0.2.1");
        assert_eq!((error.address.as_deref(), error.port), (Some("192.0.2.1"), None));
        assert_eq!(errno_error(libc::EBADF, "setTTL", None).message, "setTTL EBADF");

        let error = buffer_size_error(&io::Error::from_raw_os_error(libc::EBADF), true);
        assert_eq!(error.code.as_deref(), Some("ERR_SOCKET_BUFFER_SIZE"));
        assert_eq!(error.info.map(|info| info.syscall).as_deref(), Some("uv_recv_buffer_size"));
    }
}
