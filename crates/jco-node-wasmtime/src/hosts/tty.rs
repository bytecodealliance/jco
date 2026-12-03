//! `jco:node/tty`: the terminals on the host's standard descriptors, for an embedder that says
//! they are the guest's.
//!
//! Jco's Node provider hands the guest the embedding process's descriptors 0 to 2. A host that
//! serves many workloads cannot: its stdin and its terminal are not any one guest's. So the
//! descriptors are real only where the embedder set
//! [`ProcessIdentity::host_stdio`](crate::state::ProcessIdentity::host_stdio) (`jco-node-run`
//! does). Anywhere else no descriptor is a terminal: `isatty` answers `false`, opening a handle
//! fails the way `uv_tty_init` does on a file, and there is nothing to read or write. The same
//! holds where the host's streams are real but not terminals (under a service manager, say),
//! except that libuv, and so this, accepts a pipe or socket for a handle.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io,
    sync::{Arc, Mutex, Weak},
};

use wash_runtime::wasmtime;

use crate::{
    bindings::jco::node::tty::{Direction, Errno, Error, ErrorInfo, Host, TerminalSize},
    errno::{self, NodeError},
    hosts::require,
    plugin::NodeView,
    state::{Capability, NodeInstance, lock},
};

type TtyResult<T> = wasmtime::Result<Result<T, Error>>;

/// How long a blocked read or write goes without checking that its instance still exists, in
/// milliseconds. The thread it blocks is released within this of the instance going away.
const ABANDON_CHECK_MS: libc::c_int = 100;

/// The variables `getColorDepth()` and `hasColors()` consult. `environment` hands out these and
/// no others unless the guest may read its whole environment anyway (the `process` grant).
const COLOR_VARIABLES: &[&str] = &[
    "AGENT_NAME",
    "APPVEYOR",
    "BUILDKITE",
    "CI",
    "CI_NAME",
    "CIRCLECI",
    "COLORTERM",
    "DRONE",
    "FORCE_COLOR",
    "GITEA_ACTIONS",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "NODE_DISABLE_COLORS",
    "NO_COLOR",
    "TEAMCITY_VERSION",
    "TERM",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "TF_BUILD",
    "TMUX",
    "TRAVIS",
];

/// The settings each terminal had before the first instance put it in raw mode, and how many
/// instances hold it there. Raw mode is the terminal's, not an instance's: were each instance to
/// save what it found, the second would save the first one's raw settings as the ones to restore.
static RAW: Mutex<BTreeMap<i32, (libc::termios, usize)>> = Mutex::new(BTreeMap::new());

/// One instance's open handles, and the descriptors it holds in raw mode.
#[derive(Default)]
pub(crate) struct Terminals {
    handles: HashMap<(u32, bool), u32>,
    raw: HashSet<u32>,
}

impl Drop for Terminals {
    fn drop(&mut self) {
        for fd in self.raw.drain() {
            let _ = leave_raw(fd as i32);
        }
    }
}

/// Put `fd` in raw mode on behalf of one more holder.
fn enter_raw(fd: i32) -> io::Result<()> {
    let mut raw = lock(&RAW);
    if let Some((_, holders)) = raw.get_mut(&fd) {
        *holders += 1;
        return Ok(());
    }
    // SAFETY: `termios` is plain data, valid when zeroed, and `tcgetattr` fills it in.
    let mut settings: libc::termios = unsafe { std::mem::zeroed() };
    // SAFETY: `settings` is a valid, writable `termios`.
    if unsafe { libc::tcgetattr(fd, &mut settings) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let cooked = settings;
    // The same changes libuv's `UV_TTY_MODE_RAW` makes.
    settings.c_iflag &= !(libc::BRKINT | libc::ICRNL | libc::INPCK | libc::ISTRIP | libc::IXON);
    settings.c_oflag |= libc::ONLCR;
    settings.c_cflag |= libc::CS8;
    settings.c_lflag &= !(libc::ECHO | libc::ICANON | libc::IEXTEN | libc::ISIG);
    settings.c_cc[libc::VMIN] = 1;
    settings.c_cc[libc::VTIME] = 0;
    // SAFETY: `settings` is a fully initialised `termios`.
    if unsafe { libc::tcsetattr(fd, libc::TCSADRAIN, &settings) } != 0 {
        return Err(io::Error::last_os_error());
    }
    raw.insert(fd, (cooked, 1));
    Ok(())
}

/// Give up one hold on `fd`'s raw mode; the last one puts the terminal's settings back.
fn leave_raw(fd: i32) -> io::Result<()> {
    let mut raw = lock(&RAW);
    match raw.get_mut(&fd) {
        None => return Ok(()),
        Some((_, holders)) if *holders > 1 => {
            *holders -= 1;
            return Ok(());
        }
        Some(_) => {}
    }
    if let Some((cooked, _)) = raw.remove(&fd) {
        // SAFETY: `cooked` is the `termios` read from this descriptor when raw mode began.
        if unsafe { libc::tcsetattr(fd, libc::TCSADRAIN, &cooked) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn is_terminal(fd: u32) -> bool {
    // SAFETY: `isatty` only inspects the descriptor.
    fd <= 2 && unsafe { libc::isatty(fd as i32) } == 1
}

/// Whether `uv_tty_init` accepts the descriptor. libuv refuses only what `uv_guess_handle` calls
/// a file or cannot name, so a pipe or socket on standard output is accepted, as in Node.
fn tty_initializable(fd: u32) -> bool {
    if fd > 2 {
        return false;
    }
    // SAFETY: `stat` is plain data, valid when zeroed, and `fstat` fills it in.
    let mut status: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `status` is a valid, writable `stat`.
    if unsafe { libc::fstat(fd as i32, &mut status) } != 0 {
        return false;
    }
    match status.st_mode & libc::S_IFMT {
        libc::S_IFCHR => is_terminal(fd),
        libc::S_IFIFO | libc::S_IFSOCK => true,
        _ => false,
    }
}

crate::node_error_from!(Error { errno: Errno, syscall; none: info });

fn failed(error: &io::Error, syscall: &str) -> Error {
    NodeError::io(error, syscall, None, None).into()
}

/// A call on a descriptor the instance holds no handle for.
fn no_handle(syscall: &str) -> Error {
    failed(&io::Error::from_raw_os_error(libc::EBADF), syscall)
}

/// Node's `ERR_TTY_INIT_FAILED`, raised when a descriptor is not a terminal.
fn init_failed() -> Error {
    let invalid = errno::from_errno(libc::EINVAL);
    let info = ErrorInfo {
        errno: Some(Errno::Number(invalid.node_errno())),
        code: Some(invalid.code.into()),
        message: Some(invalid.description.into()),
        syscall: Some("uv_tty_init".into()),
    };
    let shared = NodeError {
        name: "SystemError".into(),
        message: format!("TTY initialization failed: uv_tty_init returned {} ({})", invalid.code, invalid.description),
        code: Some("ERR_TTY_INIT_FAILED".into()),
        errno: Some(invalid.node_errno()),
        syscall: Some("uv_tty_init".into()),
        ..NodeError::default()
    };
    Error { info: Some(info), ..shared.into() }
}

/// Block until `fd` is ready for `events` (or has failed, which the caller's read or write then
/// reports). `false` when the instance went away first: nobody is left to hand a result to.
fn ready(fd: i32, events: libc::c_short, owner: &Weak<NodeInstance>) -> bool {
    loop {
        if owner.strong_count() == 0 {
            return false;
        }
        let mut poll = libc::pollfd { fd, events, revents: 0 };
        // SAFETY: `poll` is one valid `pollfd`, and the timeout bounds the wait.
        if unsafe { libc::poll(&mut poll, 1, ABANDON_CHECK_MS) } != 0 {
            return true;
        }
    }
}

/// Read up to `max` bytes of terminal input, blocking until some arrives. Nothing is the end of
/// input. For a blocking thread only.
fn read(fd: i32, max: usize, owner: &Weak<NodeInstance>) -> io::Result<Vec<u8>> {
    let mut buffer = vec![0u8; max.max(1)];
    while ready(fd, libc::POLLIN, owner) {
        // SAFETY: `buffer` is writable for the length passed.
        let count = unsafe { libc::read(fd, buffer.as_mut_ptr().cast(), buffer.len()) };
        if count >= 0 {
            buffer.truncate(count as usize);
            return Ok(buffer);
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EAGAIN | libc::EINTR) => {}
            // A hung-up pseudo-terminal reads as EIO on Linux; that is the end of input.
            Some(libc::EIO) => break,
            _ => return Err(error),
        }
    }
    Ok(Vec::new())
}

/// Write all of `data`, waiting for the descriptor whenever it is full. For a blocking thread
/// only. It goes out a pipe buffer's worth at a time: that much a descriptor that polled ready
/// takes without blocking, so the wait stays in `ready`, where it can be given up.
fn write(fd: i32, data: &[u8], owner: &Weak<NodeInstance>) -> io::Result<()> {
    let mut written = 0;
    while written < data.len() && ready(fd, libc::POLLOUT, owner) {
        // SAFETY: the pointer and length describe the start of the unwritten tail of `data`.
        let count =
            unsafe { libc::write(fd, data[written..].as_ptr().cast(), (data.len() - written).min(libc::PIPE_BUF)) };
        if count >= 0 {
            written += count as usize;
            continue;
        }
        let error = io::Error::last_os_error();
        if !matches!(error.raw_os_error(), Some(libc::EAGAIN | libc::EINTR)) {
            return Err(error);
        }
    }
    Ok(())
}

/// The part of `environment` the terminal's colour detection may see.
fn color_environment(environment: &BTreeMap<String, String>, all: bool) -> Vec<(String, String)> {
    environment
        .iter()
        .filter(|(name, _)| all || COLOR_VARIABLES.contains(&name.as_str()))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect()
}

impl NodeView<'_> {
    /// Whether the host's standard descriptors are this guest's to use as terminals.
    fn host_terminals(&self) -> bool {
        self.node.identity.host_stdio
    }

    fn has_handle(&self, fd: u32, direction: Direction) -> bool {
        lock(&self.node.terminals).handles.contains_key(&(fd, matches!(direction, Direction::Read)))
    }
}

impl Host for NodeView<'_> {
    async fn is_tty(&mut self, fd: u32) -> TtyResult<bool> {
        require!(self, Capability::Tty);
        Ok(Ok(self.host_terminals() && is_terminal(fd)))
    }

    async fn open(&mut self, fd: u32, direction: Direction) -> TtyResult<()> {
        require!(self, Capability::Tty);
        if !self.host_terminals() || !tty_initializable(fd) {
            return Ok(Err(init_failed()));
        }
        *lock(&self.node.terminals).handles.entry((fd, matches!(direction, Direction::Read))).or_insert(0) += 1;
        Ok(Ok(()))
    }

    async fn close(&mut self, fd: u32, direction: Direction) -> TtyResult<()> {
        require!(self, Capability::Tty);
        let reading = matches!(direction, Direction::Read);
        let mut terminals = lock(&self.node.terminals);
        let Some(count) = terminals.handles.get_mut(&(fd, reading)) else { return Ok(Ok(())) };
        *count -= 1;
        if *count > 0 {
            return Ok(Ok(()));
        }
        terminals.handles.remove(&(fd, reading));
        if reading && terminals.raw.remove(&fd) {
            let _ = leave_raw(fd as i32);
        }
        Ok(Ok(()))
    }

    async fn window_size(&mut self, fd: u32) -> TtyResult<TerminalSize> {
        require!(self, Capability::Tty);
        if !self.has_handle(fd, Direction::Write) {
            return Ok(Err(no_handle("getWindowSize")));
        }
        // SAFETY: `winsize` is plain data, valid when zeroed.
        let mut size: libc::winsize = unsafe { std::mem::zeroed() };
        // SAFETY: `TIOCGWINSZ` writes one `winsize` through the pointer.
        if unsafe { libc::ioctl(fd as i32, libc::TIOCGWINSZ, &mut size) } != 0 {
            return Ok(Err(failed(&io::Error::last_os_error(), "getWindowSize")));
        }
        Ok(Ok(TerminalSize { columns: u32::from(size.ws_col), rows: u32::from(size.ws_row) }))
    }

    async fn set_raw_mode(&mut self, fd: u32, enabled: bool) -> TtyResult<()> {
        require!(self, Capability::Tty);
        let mut terminals = lock(&self.node.terminals);
        if !terminals.handles.contains_key(&(fd, true)) {
            return Ok(Err(no_handle("setRawMode")));
        }
        // The instance holds raw mode at most once, however often it asks.
        let changed = match (enabled, terminals.raw.contains(&fd)) {
            (true, false) => enter_raw(fd as i32).map(|()| terminals.raw.insert(fd)),
            (false, true) => leave_raw(fd as i32).map(|()| terminals.raw.remove(&fd)),
            _ => Ok(true),
        };
        Ok(changed.map(|_| ()).map_err(|error| failed(&error, "setRawMode")))
    }

    async fn read(&mut self, fd: u32, max_bytes: u32) -> TtyResult<Vec<u8>> {
        require!(self, Capability::Tty);
        if !self.has_handle(fd, Direction::Read) {
            return Ok(Err(no_handle("read")));
        }
        // The read blocks, so it runs off the async workers, and only for as long as there is
        // an instance to read for.
        let owner = Arc::downgrade(&self.node);
        let max = max_bytes.min(self.node.limits.tty.max_read) as usize;
        let input = tokio::task::spawn_blocking(move || read(fd as i32, max, &owner)).await?;
        Ok(input.map_err(|error| failed(&error, "read")))
    }

    async fn write(&mut self, fd: u32, data: Vec<u8>) -> TtyResult<()> {
        require!(self, Capability::Tty);
        if !self.has_handle(fd, Direction::Write) {
            return Ok(Err(no_handle("write")));
        }
        // A terminal that is not being read (or the pipe in its place) blocks the writer.
        let owner = Arc::downgrade(&self.node);
        let written = tokio::task::spawn_blocking(move || write(fd as i32, &data, &owner)).await?;
        Ok(written.map_err(|error| failed(&error, "write")))
    }

    async fn environment(&mut self) -> TtyResult<Vec<(String, String)>> {
        require!(self, Capability::Tty);
        let all = self.node.allows(Capability::Process);
        Ok(Ok(color_environment(&self.node.process().environment, all)))
    }
}

#[cfg(test)]
mod tests {
    use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};

    use super::*;

    fn pipe() -> (OwnedFd, OwnedFd) {
        let mut ends = [0; 2];
        // SAFETY: `ends` has room for the two descriptors, which nothing else owns yet.
        unsafe {
            assert_eq!(libc::pipe(ends.as_mut_ptr()), 0);
            (OwnedFd::from_raw_fd(ends[0]), OwnedFd::from_raw_fd(ends[1]))
        }
    }

    /// The slave side of a new pseudo-terminal, with its master kept open beside it.
    fn terminal() -> (OwnedFd, OwnedFd) {
        // SAFETY: plain libc calls on descriptors this function owns; `name` outlives its use.
        unsafe {
            let master = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY);
            assert!(master >= 0 && libc::grantpt(master) == 0 && libc::unlockpt(master) == 0);
            let mut name = [0 as libc::c_char; 128];
            assert_eq!(libc::ptsname_r(master, name.as_mut_ptr(), name.len()), 0);
            let slave = libc::open(name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY);
            assert!(slave >= 0);
            (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave))
        }
    }

    fn canonical(fd: i32) -> bool {
        // SAFETY: `termios` is plain data that `tcgetattr` fills in.
        let mut settings: libc::termios = unsafe { std::mem::zeroed() };
        // SAFETY: `settings` is a valid, writable `termios`.
        assert_eq!(unsafe { libc::tcgetattr(fd, &mut settings) }, 0);
        settings.c_lflag & libc::ICANON != 0
    }

    #[test]
    fn a_non_terminal_fails_like_uv_tty_init() {
        let error = init_failed();
        assert_eq!(error.name, "SystemError");
        assert_eq!(error.message, "TTY initialization failed: uv_tty_init returned EINVAL (invalid argument)");
        assert!(matches!(error.errno, Some(Errno::Number(-22))));
        assert_eq!(error.info.unwrap().code.as_deref(), Some("EINVAL"));
    }

    #[test]
    fn raw_mode_ends_with_its_last_holder_and_restores_the_first_settings() {
        let (_master, slave) = terminal();
        let fd = slave.as_raw_fd();
        assert!(canonical(fd));

        // Two instances in turn: the second must not save the first one's raw settings.
        enter_raw(fd).unwrap();
        enter_raw(fd).unwrap();
        assert!(!canonical(fd));
        leave_raw(fd).unwrap();
        assert!(!canonical(fd));
        leave_raw(fd).unwrap();
        assert!(canonical(fd));

        // Leaving once more changes nothing, and a non-terminal cannot enter.
        leave_raw(fd).unwrap();
        assert!(canonical(fd));
        let (reader, _writer) = pipe();
        assert_eq!(enter_raw(reader.as_raw_fd()).unwrap_err().raw_os_error(), Some(libc::ENOTTY));
    }

    #[test]
    fn reads_are_capped_and_given_up_when_the_instance_goes() {
        let node = NodeInstance::new(&Default::default(), Default::default());
        let owner = Arc::downgrade(&node);
        let (reader, writer) = pipe();
        write(writer.as_raw_fd(), b"hello", &owner).unwrap();
        assert_eq!(read(reader.as_raw_fd(), 2, &owner).unwrap(), b"he");
        assert_eq!(read(reader.as_raw_fd(), 64, &owner).unwrap(), b"llo");

        // No input and no instance left: the blocked thread comes back instead of staying.
        let blocked = std::thread::spawn(move || read(reader.as_raw_fd(), 64, &owner));
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(!blocked.is_finished());
        drop(node);
        assert_eq!(blocked.join().unwrap().unwrap(), b"");
        drop(writer);
    }

    #[test]
    fn a_write_to_a_full_pipe_is_given_up_when_the_instance_goes() {
        let node = NodeInstance::new(&Default::default(), Default::default());
        let owner = Arc::downgrade(&node);
        let (reader, writer) = pipe();
        // More than a pipe holds, with nobody reading.
        let blocked = std::thread::spawn(move || write(writer.as_raw_fd(), &vec![0u8; 1 << 20], &owner));
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(!blocked.is_finished());
        drop(node);
        blocked.join().unwrap().unwrap();
        drop(reader);
    }

    #[test]
    fn only_colour_variables_leave_through_the_tty_grant() {
        let environment: BTreeMap<String, String> =
            [("TERM", "xterm-256color"), ("NO_COLOR", "1"), ("SECRET_TOKEN", "hunter2")]
                .map(|(name, value)| (name.to_owned(), value.to_owned()))
                .into();
        let names = |all| color_environment(&environment, all).into_iter().map(|(name, _)| name).collect::<Vec<_>>();
        assert_eq!(names(false), ["NO_COLOR", "TERM"]);
        assert_eq!(names(true), ["NO_COLOR", "SECRET_TOKEN", "TERM"]);
    }
}
