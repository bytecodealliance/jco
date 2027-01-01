//! `jco:node/child-process`: `spawnSync`, on which the guest builds `execSync` and `execFileSync`.
//!
//! The child runs on the host with the guest's own environment, working directory and umask
//! unless the call names others. Nothing here can sandbox a child, so the interface is off
//! until the embedder turns it on ([`NativeCode::executables`]): refused, as an interface the
//! workload was not granted is, whatever the workload lists. An embedder turns it on for the
//! programs it names, and a program is then found in that list and through no `PATH`, or for
//! any program, which grants whatever the host user may run. What a child is not handed is the host's own standard streams: `stdio: 'inherit'`
//! means the guest's streams, so the child's output is passed on to the component's WASI stdout
//! and stderr and its input is empty. Only an embedder that runs the guest as its own program
//! ([`ProcessIdentity::host_stdio`](crate::state::ProcessIdentity::host_stdio)) gives the child
//! its real descriptors.

use std::{
    os::unix::{fs::PermissionsExt as _, process::ExitStatusExt as _},
    path::Path,
    process::Stdio,
    time::Duration,
};

use tokio::{
    io::{AsyncRead, AsyncReadExt as _, AsyncWriteExt as _},
    process::{Child, Command},
    time::Instant,
};
use wash_runtime::wasmtime;

use crate::{
    bindings::jco::node::{
        child_process::{Host, ProcessError, SpawnOptions, SpawnOutput},
        console::OutputDestination,
    },
    errno::{self, NodeError, UvError},
    paths::{self, Access, Links},
    plugin::NodeView,
    state::{Capability, Native, NativeCode},
};

/// How much of a child's output is read at a time.
const CHUNK: usize = 8192;

fn process_error(error: NodeError, args: &[String]) -> ProcessError {
    ProcessError {
        name: error.name,
        message: error.message,
        code: error.code,
        errno: error.errno.and_then(|errno| i32::try_from(errno).ok()),
        syscall: error.syscall,
        path: error.path,
        spawnargs: args.to_vec(),
    }
}

/// A failure of the spawn itself, as Node words those: `spawnSync <file> ENOENT`.
fn spawn_error(error: UvError, file: &str, args: &[String]) -> ProcessError {
    let shared = NodeError {
        name: "Error".into(),
        message: format!("spawnSync {file} {}", error.code),
        code: Some(error.code.into()),
        errno: Some(error.node_errno()),
        syscall: Some(format!("spawnSync {file}")),
        path: Some(file.into()),
        ..NodeError::default()
    };
    process_error(shared, args)
}

/// `killSignal`: a name or a number, of a signal Node knows.
fn kill_signal(signal: &str) -> Option<i32> {
    match signal.parse::<i32>() {
        Ok(number) => errno::signal_name(number).map(|_| number),
        Err(_) => errno::signal_number(signal),
    }
}

fn signal_name(number: i32) -> String {
    errno::signal_name(number).map_or_else(|| number.to_string(), str::to_owned)
}

/// Whether `execvp` would run `path`: a regular file someone may execute.
fn executable(path: &Path) -> bool {
    path.metadata().is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

/// The program `file` names: looked up in `path` when it has no slash, as `execvp` does, skipping
/// entries that are not executable.
fn program(file: &str, path: Option<&str>) -> std::path::PathBuf {
    let found = path.filter(|_| !file.contains('/')).and_then(|path| {
        std::env::split_paths(path).map(|directory| directory.join(file)).find(|path| executable(path))
    });
    found.unwrap_or_else(|| file.into())
}

/// The program to start for `file`, from the child's directory `cwd` with the search path `path`.
/// When the embedder listed the programs it allows, the list is all there is: `file` is one of
/// them, by path or by file name, or nothing is started (`None`).
fn permitted(native: &NativeCode, file: &str, path: Option<&str>, cwd: &Path) -> Option<std::path::PathBuf> {
    match &native.executables {
        Native::Any => Some(program(file, path)),
        Native::Listed(allowed) => NativeCode::allowed(allowed, Path::new(file), cwd).map(Path::to_path_buf),
        // Not reached through the interface, which is refused before it gets here.
        Native::Disabled => None,
    }
}

/// What one of the child's streams is connected to. `inherit` is the host's descriptor only
/// when the embedder said the host's streams are the guest's; otherwise an inherited output is
/// piped, to be relayed to the component's own stream, and an inherited input is empty.
fn stdio(kind: Option<&str>, host_stdio: bool, input: bool) -> Stdio {
    match kind {
        Some("inherit") if host_stdio => Stdio::inherit(),
        Some("inherit") if input => Stdio::null(),
        Some("ignore") => Stdio::null(),
        _ => Stdio::piped(),
    }
}

/// Where a child's inherited output is passed on to: the component's own standard streams.
trait Relay {
    async fn relay(&mut self, destination: OutputDestination, data: Vec<u8>) -> wasmtime::Result<()>;
}

impl Relay for NodeView<'_> {
    async fn relay(&mut self, destination: OutputDestination, data: Vec<u8>) -> wasmtime::Result<()> {
        self.write_stdio(destination, data).await
    }
}

/// Where what a child writes to a pipe goes.
enum Sink {
    /// To the guest, in the call's result, up to its limit.
    Kept(Vec<u8>),
    /// To the component's own stream as it arrives: `inherit`.
    Relayed(OutputDestination),
}

/// One of the child's output pipes while the child runs.
struct Capture<R> {
    /// `None` once the pipe has ended or is no longer listened to.
    source: Option<R>,
    sink: Sink,
    name: &'static str,
}

impl<R: AsyncRead + Unpin> Capture<R> {
    fn new(source: Option<R>, kind: Option<&str>, destination: OutputDestination, name: &'static str) -> Self {
        let sink = if kind == Some("inherit") { Sink::Relayed(destination) } else { Sink::Kept(Vec::new()) };
        Self { source, sink, name }
    }

    fn open(&self) -> bool {
        self.source.is_some()
    }

    /// Read some of the pipe into `chunk`; 0 is its end, which a failed read is too.
    async fn read(&mut self, chunk: &mut [u8]) -> usize {
        match &mut self.source {
            Some(source) => source.read(chunk).await.unwrap_or(0),
            None => 0,
        }
    }

    /// Take in what was read from the pipe: nothing is its end. Kept output stops at `limit`
    /// bytes, and going over is a failure: Node keeps what fits and fails the call.
    async fn absorb(&mut self, data: &[u8], limit: u64, relay: &mut impl Relay) -> wasmtime::Result<Option<Failure>> {
        if data.is_empty() {
            self.source = None;
            return Ok(None);
        }
        match &mut self.sink {
            Sink::Kept(kept) => {
                let room = usize::try_from(limit).unwrap_or(usize::MAX).saturating_sub(kept.len());
                kept.extend_from_slice(&data[..data.len().min(room)]);
                Ok((data.len() > room).then_some(Failure::Overflowed(self.name)))
            }
            Sink::Relayed(destination) => {
                relay.relay(*destination, data.to_vec()).await?;
                Ok(None)
            }
        }
    }

    /// The stream as the call returns it: `None` unless the guest piped it.
    fn finish(self, kind: Option<&str>) -> Option<Vec<u8>> {
        match self.sink {
            Sink::Kept(kept) if matches!(kind, None | Some("pipe")) => Some(kept),
            _ => None,
        }
    }
}

/// Why a child was signalled before it finished.
#[derive(Debug, PartialEq)]
enum Failure {
    TimedOut,
    /// The named stream went over the output limit.
    Overflowed(&'static str),
}

impl Failure {
    /// The error `spawnSync` reports. Going over the guest's own `maxBuffer` is `ENOBUFS`, as in
    /// Node; going over the host's `ceiling`, which the guest did not choose, is the error
    /// Node's other child-process calls raise for the same condition.
    fn error(&self, max_buffer: u64, ceiling: u64, file: &str, args: &[String]) -> ProcessError {
        match self {
            Failure::TimedOut => spawn_error(errno::from_errno(libc::ETIMEDOUT), file, args),
            Failure::Overflowed(_) if max_buffer <= ceiling => {
                spawn_error(errno::from_errno(libc::ENOBUFS), file, args)
            }
            Failure::Overflowed(stream) => {
                let message = format!("{stream} maxBuffer length exceeded");
                process_error(NodeError::coded("RangeError", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message), args)
            }
        }
    }
}

/// How a child ended, and what it wrote to the pipes the guest asked to have.
struct Finished {
    status: Option<std::process::ExitStatus>,
    stdout: Option<Vec<u8>>,
    stderr: Option<Vec<u8>>,
    failure: Option<Failure>,
}

/// Send the child a signal, if it is still there to get one: tokio reports no pid once it has
/// reaped the child, so a recycled pid is never signalled.
fn signal(child: &Child, number: i32) {
    if let Some(pid) = child.id() {
        // SAFETY: `kill` takes plain integers, and the pid is our unreaped child's.
        unsafe { libc::kill(pid as libc::pid_t, number) };
    }
}

async fn until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// Wait for `child` to exit and, like Node, for its pipes to close, whichever is later. Waiting
/// is all this does: no thread is held while the child runs.
///
/// `kinds` are the guest's `stdio` entries for stdout and stderr, `limit` what is kept of a
/// piped stream, and `relay` where an inherited one is passed on. Past `deadline` or `limit` the
/// child gets `kill_signal` and its output is no longer read, so only its exit is waited for.
async fn finish(
    child: &mut Child,
    kinds: [Option<&str>; 2],
    limit: u64,
    deadline: Option<Instant>,
    kill_signal: i32,
    relay: &mut impl Relay,
) -> wasmtime::Result<Finished> {
    let mut stdout = Capture::new(child.stdout.take(), kinds[0], OutputDestination::Stdout, "stdout");
    let mut stderr = Capture::new(child.stderr.take(), kinds[1], OutputDestination::Stderr, "stderr");
    let (mut stdout_chunk, mut stderr_chunk) = (vec![0u8; CHUNK], vec![0u8; CHUNK]);
    let mut status = None;
    let mut failure = None;
    while status.is_none() || stdout.open() || stderr.open() {
        let failed = tokio::select! {
            exited = child.wait(), if status.is_none() => {
                status = Some(exited.ok());
                None
            }
            read = stdout.read(&mut stdout_chunk), if stdout.open() => {
                stdout.absorb(&stdout_chunk[..read], limit, relay).await?
            }
            read = stderr.read(&mut stderr_chunk), if stderr.open() => {
                stderr.absorb(&stderr_chunk[..read], limit, relay).await?
            }
            () = until(deadline), if failure.is_none() && deadline.is_some() => Some(Failure::TimedOut),
        };
        if failed.is_some() && failure.is_none() {
            failure = failed;
            signal(child, kill_signal);
            (stdout.source, stderr.source) = (None, None);
        }
    }
    Ok(Finished { status: status.flatten(), stdout: stdout.finish(kinds[0]), stderr: stderr.finish(kinds[1]), failure })
}

impl Host for NodeView<'_> {
    async fn spawn_sync(
        &mut self,
        command: String,
        args: Vec<String>,
        options: SpawnOptions,
    ) -> wasmtime::Result<SpawnOutput> {
        // The function returns no `result`, so a refusal has nowhere to go but a trap.
        self.node.require(Capability::ChildProcess)?;

        // With a shell, Node runs `<shell> -c "<command> <args...>"`.
        let (file, arguments) = match &options.shell {
            Some(shell) => {
                let line = std::iter::once(command.as_str()).chain(args.iter().map(String::as_str));
                let shell = if shell.is_empty() { "/bin/sh".to_owned() } else { shell.clone() };
                (shell, vec!["-c".to_owned(), line.collect::<Vec<_>>().join(" ")])
            }
            None => (command, args),
        };
        let failed = |error: ProcessError| SpawnOutput {
            // Node reports pid 0 for a child that never started.
            pid: Some(0),
            status: None,
            signal: None,
            stdout: None,
            stderr: None,
            error: Some(error),
        };
        let Some(kill_signal) = kill_signal(&options.kill_signal) else {
            let unknown = format!("Unknown signal: {}", options.kill_signal);
            let error = NodeError::coded("TypeError", "ERR_UNKNOWN_SIGNAL", unknown);
            return Ok(failed(process_error(error, &arguments)));
        };

        // The child starts where the guest says, which is a place in the guest's own tree. What it
        // does from there is the host user's to do: this grant is not confined to the roots.
        let cwd = match &options.cwd {
            Some(cwd) if options.cwd_is_url => paths::from_file_url(cwd).unwrap_or_else(|| cwd.into()),
            Some(cwd) => cwd.into(),
            None => std::ffi::OsString::new(),
        };
        let cwd = match self.node.host_path(cwd, Access::Read, Links::Follow) {
            Ok(cwd) => cwd,
            Err(error) => return Ok(failed(spawn_error(errno::from_io(&error), &file, &arguments))),
        };
        // The directory is held open until the child has started in it, so one swapped for a
        // link once it was checked does not start the child somewhere else.
        let directory = match self.node.fs_roots.anchor(&cwd, Links::Follow) {
            Ok(directory) if std::fs::metadata(&directory).is_ok_and(|found| found.is_dir()) => directory,
            Ok(_) => return Ok(failed(spawn_error(errno::from_errno(libc::ENOENT), &file, &arguments))),
            Err(error) => return Ok(failed(spawn_error(errno::from_io(&error), &file, &arguments))),
        };
        let (environment, umask) = {
            let process = self.node.process();
            let environment: Vec<(String, String)> = match &options.env {
                Some(environment) => environment.clone(),
                None => process.environment.iter().map(|(name, value)| (name.clone(), value.clone())).collect(),
            };
            (environment, process.umask as libc::mode_t)
        };
        // A child found through PATH is found through the PATH it will run with.
        let path = environment.iter().find(|(name, _)| name == "PATH").map(|(_, path)| path.as_str());

        let kinds = options.stdio.clone().unwrap_or_default();
        let kind = |index: usize| kinds.get(index).map(String::as_str);
        let host_stdio = self.node.identity.host_stdio;
        // Which program that is: the embedder's list decides when there is one, without any PATH.
        let Some(program) = permitted(&self.node.native, &file, path, &cwd) else {
            return Ok(failed(spawn_error(errno::from_errno(libc::EACCES), &file, &arguments)));
        };
        let mut builder = Command::new(program);
        builder
            .arg0(&file)
            .args(&arguments)
            .current_dir(&directory)
            .env_clear()
            .envs(environment)
            .stdin(stdio(kind(0), host_stdio, true))
            .stdout(stdio(kind(1), host_stdio, false))
            .stderr(stdio(kind(2), host_stdio, false))
            // If the instance goes while the child runs, this call is dropped and the child with it.
            .kill_on_drop(true);
        if let Some(uid) = options.uid {
            builder.uid(uid);
        }
        if let Some(gid) = options.gid {
            builder.gid(gid);
        }
        // SAFETY: `umask` is async-signal-safe and cannot fail. The child gets the guest's
        // `process.umask()`, as a child of a Node process would, in place of the host's.
        unsafe {
            builder.pre_exec(move || {
                libc::umask(umask);
                Ok(())
            });
        }
        let mut child = match builder.spawn() {
            Ok(child) => child,
            Err(error) => return Ok(failed(spawn_error(errno::from_io(&error), &file, &arguments))),
        };
        drop(directory);
        let pid = child.id();

        // The input is written beside the reads below, so a child that fills its output pipe
        // before it has read everything cannot deadlock. Dropping `stdin` ends its input.
        if let Some(mut stdin) = child.stdin.take() {
            let input = options.input.clone().unwrap_or_default();
            tokio::spawn(async move { drop(stdin.write_all(&input).await) });
        }
        let ceiling = self.node.limits.child_process.max_output;
        let limit = options.max_buffer.min(ceiling);
        let deadline = (options.timeout > 0).then(|| Instant::now() + Duration::from_millis(options.timeout));
        let finished = finish(&mut child, [kind(1), kind(2)], limit, deadline, kill_signal, self).await?;
        Ok(SpawnOutput {
            pid,
            status: finished.status.and_then(|status| status.code()),
            signal: finished.status.and_then(|status| status.signal()).map(signal_name),
            stdout: finished.stdout,
            stderr: finished.stderr,
            error: finished.failure.map(|failure| failure.error(options.max_buffer, ceiling, &file, &arguments)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawn_failures_read_like_node() {
        let error = spawn_error(errno::from_errno(libc::ENOENT), "nope", &["a".into()]);
        assert_eq!(error.message, "spawnSync nope ENOENT");
        assert_eq!(error.errno, Some(-2));
        assert_eq!(error.syscall.as_deref(), Some("spawnSync nope"));
        assert_eq!(error.spawnargs, ["a"]);
    }

    #[test]
    fn kill_signals_are_names_or_numbers_node_knows() {
        assert_eq!(kill_signal("SIGKILL"), Some(libc::SIGKILL));
        assert_eq!(kill_signal("9"), Some(9));
        assert_eq!(signal_name(libc::SIGTERM), "SIGTERM");
        // These used to become SIGTERM, or a `kill` that failed and left the child running.
        for unknown in ["SIGNOPE", "99999", "0", "-9", ""] {
            assert_eq!(kill_signal(unknown), None, "{unknown:?}");
        }
    }

    #[test]
    fn inherit_is_the_hosts_descriptor_only_when_the_embedder_says_so() {
        let describe = |stdio: Stdio| format!("{stdio:?}");
        let (inherit, null, piped) = (describe(Stdio::inherit()), describe(Stdio::null()), describe(Stdio::piped()));
        assert_eq!(describe(stdio(Some("inherit"), true, true)), inherit);
        assert_eq!(describe(stdio(Some("inherit"), true, false)), inherit);
        // Otherwise the host's input is not the child's to read, and its output is relayed.
        assert_eq!(describe(stdio(Some("inherit"), false, true)), null);
        assert_eq!(describe(stdio(Some("inherit"), false, false)), piped);
        assert_eq!(describe(stdio(Some("ignore"), false, false)), null);
        assert_eq!(describe(stdio(None, false, true)), piped);
    }

    /// Collects what would go to the component's streams.
    impl Relay for Vec<u8> {
        async fn relay(&mut self, _destination: OutputDestination, data: Vec<u8>) -> wasmtime::Result<()> {
            self.extend(data);
            Ok(())
        }
    }

    /// Run `sh -c script` to its end the way `spawn_sync` does, collecting what is relayed.
    async fn run(script: &str, kinds: [Option<&str>; 2], limit: u64, timeout: Option<u64>) -> (Finished, Vec<u8>) {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]).stdin(Stdio::null()).kill_on_drop(true);
        command.stdout(stdio(kinds[0], false, false)).stderr(stdio(kinds[1], false, false));
        let mut child = command.spawn().unwrap();
        let deadline = timeout.map(|ms| Instant::now() + Duration::from_millis(ms));
        let mut relayed = Vec::new();
        let finished = finish(&mut child, kinds, limit, deadline, libc::SIGTERM, &mut relayed).await.unwrap();
        (finished, relayed)
    }

    #[tokio::test]
    async fn piped_output_is_kept_and_inherited_output_relayed() {
        let (finished, relayed) = run("echo out; echo err >&2; exit 3", [None, Some("inherit")], 1024, None).await;
        assert_eq!(finished.status.unwrap().code(), Some(3));
        assert_eq!(finished.stdout.as_deref(), Some(&b"out\n"[..]));
        // The inherited stream went to the guest's own stderr, not the host's, and is not returned.
        assert_eq!(finished.stderr, None);
        assert_eq!(relayed, b"err\n");
        assert_eq!(finished.failure, None);

        let (finished, _) = run("echo out", [Some("ignore"), Some("pipe")], 1024, None).await;
        assert_eq!((finished.stdout, finished.stderr), (None, Some(Vec::new())));
    }

    #[tokio::test]
    async fn output_past_the_limit_ends_the_child_and_keeps_what_fits() {
        // `yes` never stops by itself: without the limit this would fill memory for ever.
        let (finished, _) = run("exec yes", [None, None], 10_000, None).await;
        assert_eq!(finished.failure, Some(Failure::Overflowed("stdout")));
        assert_eq!(finished.stdout.unwrap().len(), 10_000);
        assert_eq!(finished.status.unwrap().signal(), Some(libc::SIGTERM));
    }

    #[tokio::test]
    async fn a_child_past_its_deadline_is_signalled() {
        let started = std::time::Instant::now();
        let (finished, _) = run("echo early; exec sleep 60", [None, None], 1024, Some(100)).await;
        assert_eq!(finished.failure, Some(Failure::TimedOut));
        assert_eq!(finished.status.unwrap().signal(), Some(libc::SIGTERM));
        assert_eq!(finished.stdout.as_deref(), Some(&b"early\n"[..]));
        assert!(started.elapsed() < Duration::from_secs(30));
    }

    #[test]
    fn going_over_the_hosts_ceiling_is_nodes_maxbuffer_error() {
        let own = Failure::Overflowed("stdout").error(1024, 4096, "yes", &[]);
        assert_eq!(own.code.as_deref(), Some("ENOBUFS"));
        let hosts = Failure::Overflowed("stdout").error(4097, 4096, "yes", &[]);
        assert_eq!(hosts.name, "RangeError");
        assert_eq!(hosts.code.as_deref(), Some("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"));
        assert_eq!(hosts.message, "stdout maxBuffer length exceeded");
        assert_eq!(Failure::TimedOut.error(1024, 4096, "yes", &[]).code.as_deref(), Some("ETIMEDOUT"));
    }

    #[test]
    fn listed_programs_are_the_only_ones_started() {
        let anything = NativeCode::ANY;
        assert_eq!(permitted(&NativeCode::default(), "/bin/sh", None, Path::new("/")), None);
        assert_eq!(permitted(&anything, "/bin/sh", None, Path::new("/")), Some("/bin/sh".into()));

        let listed = vec!["/usr/bin/git".into(), "/opt/tools/convert".into()];
        let native = NativeCode { executables: Native::Listed(listed), ..NativeCode::default() };
        let start = |file: &str, path: Option<&str>| permitted(&native, file, path, Path::new("/opt/tools"));
        // By file name, whatever the guest's PATH says, or by path, from the child's directory.
        assert_eq!(start("git", Some("/evil:/bin")), Some("/usr/bin/git".into()));
        assert_eq!(start("git", None), Some("/usr/bin/git".into()));
        assert_eq!(start("./convert", None), Some("/opt/tools/convert".into()));
        assert_eq!(start("/usr/bin/git", None), Some("/usr/bin/git".into()));
        // Nothing else: not the default shell, not a program of the same name elsewhere.
        for refused in ["/bin/sh", "sh", "/evil/git", "./git", ""] {
            assert_eq!(start(refused, Some("/bin:/usr/bin")), None, "{refused:?}");
        }
    }

    #[test]
    fn path_lookup_skips_what_cannot_be_executed() {
        let base = std::env::temp_dir().join(format!("jco-node-path-{}", std::process::id()));
        let (first, second) = (base.join("first"), base.join("second"));
        for (directory, mode) in [(&first, 0o644), (&second, 0o755)] {
            std::fs::create_dir_all(directory).unwrap();
            std::fs::write(directory.join("tool"), "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(directory.join("tool"), std::fs::Permissions::from_mode(mode)).unwrap();
        }
        let path = std::env::join_paths([&first, &second]).unwrap();
        assert_eq!(program("tool", path.to_str()), second.join("tool"));
        assert_eq!(program("./tool", path.to_str()), Path::new("./tool"));
        assert_eq!(program("missing", path.to_str()), Path::new("missing"));
        std::fs::remove_dir_all(base).unwrap();
    }
}
