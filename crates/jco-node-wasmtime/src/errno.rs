//! libuv's view of OS errors.
//!
//! Node reports a failed system call as `CODE: description, syscall 'path'` with a negative
//! `errno`, and the guest half of `jco:node` rebuilds its `Error` from exactly those fields. The
//! names and descriptions here are libuv's (`uv_err_name`, `uv_strerror`), not the C library's,
//! because the two differ in wording and Node programs match on libuv's.
//!
//! [`NodeError`] is the one Rust shape of the `error` record every interface declares; each host
//! module turns it into its own WIT type with [`node_error_from!`](crate::node_error_from). The
//! signal table (`os.constants.signals`, `process.kill`, `spawnSync`'s `killSignal`) lives here
//! too, for the same reason: one list, looked up both ways.

use std::io;

use crate::state::Denied;

/// One libuv error: its symbolic name, its description, and the (positive) OS errno.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UvError {
    pub code: &'static str,
    pub description: &'static str,
    pub errno: i32,
}

impl UvError {
    /// The value Node exposes as `error.errno`: the negated OS errno.
    pub fn node_errno(&self) -> i64 {
        -i64::from(self.errno)
    }
}

macro_rules! uv_errors {
    ($(($name:ident, $description:literal)),* $(,)?) => {
        const TABLE: &[UvError] = &[
            $(UvError { code: stringify!($name), description: $description, errno: libc::$name },)*
        ];
    };
}

uv_errors![
    (E2BIG, "argument list too long"),
    (EACCES, "permission denied"),
    (EADDRINUSE, "address already in use"),
    (EADDRNOTAVAIL, "address not available"),
    (EAFNOSUPPORT, "address family not supported"),
    (EAGAIN, "resource temporarily unavailable"),
    (EALREADY, "connection already in progress"),
    (EBADF, "bad file descriptor"),
    (EBUSY, "resource busy or locked"),
    (ECANCELED, "operation canceled"),
    (ECONNABORTED, "software caused connection abort"),
    (ECONNREFUSED, "connection refused"),
    (ECONNRESET, "connection reset by peer"),
    (EDESTADDRREQ, "destination address required"),
    (EEXIST, "file already exists"),
    (EFAULT, "bad address in system call argument"),
    (EFBIG, "file too large"),
    (EHOSTUNREACH, "host is unreachable"),
    (EINTR, "interrupted system call"),
    (EINVAL, "invalid argument"),
    (EIO, "i/o error"),
    (EISCONN, "socket is already connected"),
    (EISDIR, "illegal operation on a directory"),
    (ELOOP, "too many symbolic links encountered"),
    (EMFILE, "too many open files"),
    (EMSGSIZE, "message too long"),
    (ENAMETOOLONG, "name too long"),
    (ENETDOWN, "network is down"),
    (ENETUNREACH, "network is unreachable"),
    (ENFILE, "file table overflow"),
    (ENOBUFS, "no buffer space available"),
    (ENODEV, "no such device"),
    (ENOENT, "no such file or directory"),
    (ENOMEM, "not enough memory"),
    (ENOPROTOOPT, "protocol not available"),
    (ENOSPC, "no space left on device"),
    (ENOSYS, "function not implemented"),
    (ENOTCONN, "socket is not connected"),
    (ENOTDIR, "not a directory"),
    (ENOTEMPTY, "directory not empty"),
    (ENOTSOCK, "socket operation on non-socket"),
    (ENOTSUP, "operation not supported on socket"),
    (EOVERFLOW, "value too large for defined data type"),
    (EPERM, "operation not permitted"),
    (EPIPE, "broken pipe"),
    (EPROTO, "protocol error"),
    (EPROTONOSUPPORT, "protocol not supported"),
    (EPROTOTYPE, "protocol wrong type for socket"),
    (ERANGE, "result too large"),
    (EROFS, "read-only file system"),
    (ESPIPE, "invalid seek"),
    (ESRCH, "no such process"),
    (ETIMEDOUT, "connection timed out"),
    (ETXTBSY, "text file is busy"),
    (EXDEV, "cross-device link not permitted"),
    (ENXIO, "no such device or address"),
    (EMLINK, "too many links"),
    (ENOTTY, "inappropriate ioctl for device"),
    (EILSEQ, "illegal byte sequence"),
    (ESOCKTNOSUPPORT, "socket type not supported"),
    (ENODATA, "no data available"),
];

/// What libuv reports for an errno it has no name for.
const UNKNOWN: UvError = UvError { code: "UNKNOWN", description: "unknown error", errno: 4094 };

/// Look an OS errno up; an unrecognised one is libuv's `UNKNOWN`.
pub fn from_errno(errno: i32) -> UvError {
    TABLE.iter().copied().find(|entry| entry.errno == errno).unwrap_or(UNKNOWN)
}

/// Look a symbolic name such as `ENOENT` up.
pub fn from_code(code: &str) -> Option<UvError> {
    TABLE.iter().copied().find(|entry| entry.code == code)
}

/// The libuv error for a failed `std::io` operation.
pub fn from_io(error: &io::Error) -> UvError {
    if let Some(errno) = error.raw_os_error() {
        return from_errno(errno);
    }
    let errno = match error.kind() {
        io::ErrorKind::NotFound => libc::ENOENT,
        io::ErrorKind::PermissionDenied => libc::EACCES,
        io::ErrorKind::AlreadyExists => libc::EEXIST,
        io::ErrorKind::InvalidInput | io::ErrorKind::InvalidData => libc::EINVAL,
        io::ErrorKind::TimedOut => libc::ETIMEDOUT,
        io::ErrorKind::ConnectionRefused => libc::ECONNREFUSED,
        io::ErrorKind::ConnectionReset => libc::ECONNRESET,
        io::ErrorKind::ConnectionAborted => libc::ECONNABORTED,
        io::ErrorKind::NotConnected => libc::ENOTCONN,
        io::ErrorKind::AddrInUse => libc::EADDRINUSE,
        io::ErrorKind::AddrNotAvailable => libc::EADDRNOTAVAIL,
        io::ErrorKind::BrokenPipe => libc::EPIPE,
        io::ErrorKind::WouldBlock => libc::EAGAIN,
        io::ErrorKind::Interrupted => libc::EINTR,
        io::ErrorKind::Unsupported => libc::ENOSYS,
        io::ErrorKind::OutOfMemory => libc::ENOMEM,
        _ => return UNKNOWN,
    };
    from_errno(errno)
}

/// Every errno with a libuv name, as `os.constants.errno` lists them.
pub fn all() -> &'static [UvError] {
    TABLE
}

/// Node's message for a failed system call: `ENOENT: no such file or directory, open '/x'`,
/// with `-> '/y'` appended for the two-path calls (`rename`, `link`, `copyfile`, ...).
pub fn syscall_message(error: UvError, syscall: &str, path: Option<&str>, dest: Option<&str>) -> String {
    let mut message = format!("{}: {}, {syscall}", error.code, error.description);
    if let Some(path) = path {
        message.push_str(&format!(" '{path}'"));
        if let Some(dest) = dest {
            message.push_str(&format!(" -> '{dest}'"));
        }
    }
    message
}

/// A Node.js `Error` as the guest half of `jco:node` rebuilds it: the union of the fields the
/// interfaces' `error` records carry. A record without one of the fields drops it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NodeError {
    pub name: String,
    pub message: String,
    pub code: Option<String>,
    /// Node's `error.errno`: the negated OS errno for a libuv failure.
    pub errno: Option<i64>,
    pub syscall: Option<String>,
    pub path: Option<String>,
    pub dest: Option<String>,
    pub hostname: Option<String>,
    pub address: Option<String>,
    pub port: Option<u16>,
}

impl NodeError {
    /// An error with a `code` and nothing from the OS: argument validation (`TypeError`,
    /// `RangeError`) and Jco's own `ERR_JCO_*` refusals.
    pub fn coded(name: &str, code: &str, message: impl Into<String>) -> Self {
        Self { name: name.into(), message: message.into(), code: Some(code.into()), ..Self::default() }
    }

    /// `ERR_JCO_UNSUPPORTED_NODE_API`, as Jco's shims word an API a host cannot provide.
    pub fn unsupported(api: &str, reason: &str) -> Self {
        Self::coded(
            "Error",
            "ERR_JCO_UNSUPPORTED_NODE_API",
            format!("{api} is not supported in a WebAssembly component: {reason}"),
        )
    }

    /// A failed system call on a path: `ENOENT: no such file or directory, open '/x'`.
    pub fn uv(error: UvError, syscall: &str, path: Option<&str>, dest: Option<&str>) -> Self {
        Self {
            name: "Error".into(),
            message: syscall_message(error, syscall, path, dest),
            code: Some(error.code.into()),
            errno: Some(error.node_errno()),
            syscall: Some(syscall.into()),
            path: path.map(str::to_owned),
            dest: dest.map(str::to_owned),
            ..Self::default()
        }
    }

    /// [`uv`](Self::uv) for a failed `std::io` operation.
    pub fn io(error: &io::Error, syscall: &str, path: Option<&str>, dest: Option<&str>) -> Self {
        Self::uv(from_io(error), syscall, path, dest)
    }

    /// A failed socket call, worded as Node words those: `connect ECONNREFUSED 1.2.3.4:5`.
    pub fn socket(error: UvError, syscall: &str, address: Option<std::net::SocketAddr>) -> Self {
        let at = address.map(|address| (address.ip().to_string(), address.port()));
        Self::host_port(error, syscall, at.as_ref().map(|(host, port)| (host.as_str(), *port)))
    }

    /// Node's `exceptionWithHostPort`: [`socket`](Self::socket) for an address that is whatever
    /// text the guest gave. A zero port is left out of the message and off the error.
    pub fn host_port(error: UvError, syscall: &str, at: Option<(&str, u16)>) -> Self {
        let message = match at {
            Some((host, 0)) => format!("{syscall} {} {host}", error.code),
            Some((host, port)) => format!("{syscall} {} {host}:{port}", error.code),
            None => format!("{syscall} {}", error.code),
        };
        Self {
            name: "Error".into(),
            message,
            code: Some(error.code.into()),
            errno: Some(error.node_errno()),
            syscall: Some(syscall.into()),
            address: at.map(|(host, _)| host.into()),
            port: at.map(|(_, port)| port).filter(|port| *port > 0),
            ..Self::default()
        }
    }
}

impl From<Denied> for NodeError {
    /// The refusal Jco's default provider raises for the interface.
    fn from(denied: Denied) -> Self {
        Self::coded("Error", &denied.code(), denied.message())
    }
}

/// Implement `From<NodeError>` and `From<Denied>` for an interface's WIT `error` record.
///
/// Name the optional fields the record has after `name`, `message` and `code`; `errno` takes the
/// interface's own `errno` variant. Fields [`NodeError`] has no counterpart for are listed after
/// `none:` and left empty:
///
/// ```ignore
/// node_error_from!(Error { errno: Errno, syscall, path, dest });
/// node_error_from!(Error { errno: Errno, syscall; none: info });
/// ```
#[macro_export]
macro_rules! node_error_from {
    ($error:ident { $($field:ident $(: $errno:ident)?),* $(; none: $($empty:ident),*)? }) => {
        impl From<$crate::errno::NodeError> for $error {
            fn from(error: $crate::errno::NodeError) -> Self {
                Self {
                    name: error.name,
                    message: error.message,
                    code: error.code,
                    $($field: $crate::node_error_from!(@field error $field $($errno)?),)*
                    $($($empty: None,)*)?
                }
            }
        }

        impl From<$crate::state::Denied> for $error {
            fn from(denied: $crate::state::Denied) -> Self {
                $crate::errno::NodeError::from(denied).into()
            }
        }
    };
    (@field $error:ident errno $errno:ident) => { $error.errno.map($errno::Number) };
    (@field $error:ident $field:ident) => { $error.$field };
}

/// The signals Node knows by name, in the order `os.constants.signals` lists them.
macro_rules! signals {
    ($($name:ident),* $(,)?) => { &[$((stringify!($name), libc::$name),)*] };
}

pub const SIGNALS: &[(&str, i32)] = signals![
    SIGHUP, SIGINT, SIGQUIT, SIGILL, SIGTRAP, SIGABRT, SIGIOT, SIGBUS, SIGFPE, SIGKILL, SIGUSR1, SIGSEGV, SIGUSR2,
    SIGPIPE, SIGALRM, SIGTERM, SIGCHLD, SIGSTKFLT, SIGCONT, SIGSTOP, SIGTSTP, SIGTTIN, SIGTTOU, SIGURG, SIGXCPU,
    SIGXFSZ, SIGVTALRM, SIGPROF, SIGWINCH, SIGIO, SIGPOLL, SIGPWR, SIGSYS,
];

/// The number of a signal given by name (`SIGTERM`); `None` for a name Node does not know, which
/// Node reports as `ERR_UNKNOWN_SIGNAL`.
pub fn signal_number(name: &str) -> Option<i32> {
    SIGNALS.iter().find(|(known, _)| *known == name).map(|(_, number)| *number)
}

/// The name of a signal number; `None` for one without a name. Aliases (`SIGIOT`, `SIGPOLL`)
/// resolve to the name listed first, as Node's lookup does.
pub fn signal_name(number: i32) -> Option<&'static str> {
    SIGNALS.iter().find(|(_, known)| *known == number).map(|(name, _)| *name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_a_path_error_the_way_node_does() {
        let error = from_errno(libc::ENOENT);
        assert_eq!(error.node_errno(), -2);
        assert_eq!(
            syscall_message(error, "open", Some("/missing"), None),
            "ENOENT: no such file or directory, open '/missing'"
        );
        assert_eq!(
            syscall_message(from_errno(libc::EXDEV), "rename", Some("/a"), Some("/b")),
            "EXDEV: cross-device link not permitted, rename '/a' -> '/b'"
        );
    }

    #[test]
    fn an_unnamed_errno_is_unknown() {
        assert_eq!(from_errno(9999).code, "UNKNOWN");
        assert_eq!(from_code("EPERM").map(|e| e.errno), Some(libc::EPERM));
    }

    #[test]
    fn signals_look_up_both_ways() {
        assert_eq!(signal_number("SIGKILL"), Some(libc::SIGKILL));
        assert_eq!(signal_number("JCO_BAD_SIGNAL"), None);
        assert_eq!(signal_name(libc::SIGTERM), Some("SIGTERM"));
        // SIGIOT is SIGABRT under another name; the first listed wins.
        assert_eq!(signal_name(libc::SIGABRT), Some("SIGABRT"));
        assert_eq!(signal_name(0), None);
    }

    #[test]
    fn node_errors_carry_what_node_reports() {
        let error = NodeError::io(&io::Error::from_raw_os_error(libc::EACCES), "open", Some("/x"), None);
        assert_eq!(error.message, "EACCES: permission denied, open '/x'");
        assert_eq!((error.code.as_deref(), error.errno), (Some("EACCES"), Some(-13)));

        let address = "127.0.0.1:80".parse().unwrap();
        let error = NodeError::socket(from_errno(libc::ECONNREFUSED), "connect", Some(address));
        assert_eq!(error.message, "connect ECONNREFUSED 127.0.0.1:80");
        assert_eq!((error.address.as_deref(), error.port), (Some("127.0.0.1"), Some(80)));

        // Node leaves a zero port out of the message and off the error.
        let error = NodeError::socket(from_errno(libc::EADDRNOTAVAIL), "bind", Some("192.0.2.1:0".parse().unwrap()));
        assert_eq!(error.message, "bind EADDRNOTAVAIL 192.0.2.1");
        assert_eq!((error.address.as_deref(), error.port), (Some("192.0.2.1"), None));

        let denied = NodeError::from(Denied(crate::state::Capability::Fs));
        assert_eq!(denied.code.as_deref(), Some("ERR_JCO_FS_ADAPTER_REQUIRED"));
        assert_eq!(denied.message, "node:fs requires an explicitly configured filesystem host provider");
    }
}
