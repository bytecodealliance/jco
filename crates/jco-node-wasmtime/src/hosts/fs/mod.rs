//! `jco:node/fs`: the host filesystem, with Node's descriptors, flags and error shapes.
//!
//! Relative paths resolve against the guest's own working directory (see
//! [`crate::state::VirtualProcess`]), and descriptors are numbers in a per-instance table rather
//! than the host's, so one guest can neither see nor disturb another's.
//!
//! # Confinement
//!
//! Every path goes through the instance's roots before the host is touched, and what the host
//! is then asked to act on is never that path as text but its anchor
//! ([`FsRoots::anchor`](crate::paths::FsRoots::anchor), through [`resolve`]): the directory
//! the call acts in, or the file it acts on, held open below the root with no link followed on
//! the way. A second process that swaps a directory for a link between the check and the call
//! therefore changes nothing: the call reaches what was checked, or fails. The calls that go
//! further than the path they were given check and anchor again at every step:
//!
//! - files are opened by name in their anchored directory, never through a link
//!   ([`Anchored::open`](crate::paths::Anchored::open));
//! - `cp` re-resolves every directory it enters and every link it follows, and replaces rather
//!   than writes through what it finds at a destination ([`copy`]);
//! - `glob` resolves every directory it lists, `..` and absolute patterns included ([`glob`]);
//! - recursive `rm` and `readdir` never follow a link ([`tree`]).
//!
//! # Blocking
//!
//! Every call here is blocking I/O, so each runs on Tokio's blocking pool
//! ([`NodeView::blocking`]) and the async workers stay free. Opening a FIFO nobody writes to
//! still occupies one of those threads until a writer appears.

mod copy;
mod error;
mod glob;
mod io;
mod resolve;
mod stat;
mod sys;
mod tree;

use std::{
    fs::{self, Permissions},
    os::unix::fs::{self as unix, PermissionsExt as _},
    path::Path as StdPath,
    sync::Arc,
    time::Duration,
};

use wash_runtime::wasmtime;

use self::{
    error::invalid_arg,
    io::with_file,
    resolve::{resolve, resolve_new, resolve_pair, written},
    stat::stats,
    sys::parse_mode,
};
use crate::{
    bindings::jco::node::fs::{
        CopyOptions, DirectoryEntry, Errno, Error, GlobEntry, GlobOptions, Host, MkdirOptions, Mode, OpenMode, Path,
        PathOrDescriptor, ReadFileOptions, ReadResult, ReaddirOptions, ReadvResult, RemoveOptions, StatOptions,
        StatfsResult, Stats, WriteFileOptions,
    },
    errno::NodeError,
    hosts::require,
    paths::{self, Access, Links},
    plugin::NodeView,
    state::{Capability, NodeInstance, lock},
};

type FsResult<T> = wasmtime::Result<Result<T, Error>>;

crate::node_error_from!(Error { errno: Errno, syscall, path, dest });

/// `stat` and `lstat`, which differ in the call they make and in whether a final link is
/// followed.
fn stat_path(
    node: &NodeInstance,
    path: &Path,
    options: &StatOptions,
    syscall: &str,
    links: Links,
) -> Result<Option<Stats>, NodeError> {
    // Nothing there is found out either while anchoring the path or by the call itself.
    let metadata = resolve(node, path, syscall, Access::Read, links).and_then(|path| {
        let metadata = if links == Links::Follow { fs::metadata(&path.host) } else { fs::symlink_metadata(&path.host) };
        metadata.map_err(|error| path.fail(syscall, &error))
    });
    match metadata {
        Ok(metadata) => Ok(Some(stats(&metadata, options.bigint))),
        Err(error) if error.code.as_deref() == Some("ENOENT") && !options.throw_if_no_entry => Ok(None),
        Err(error) => Err(error),
    }
}

impl NodeView<'_> {
    /// Run filesystem work on a blocking thread and hand its result to the guest. The guest
    /// waits for it either way; the async worker it called from does not.
    ///
    /// Not an `async fn`: the future must not borrow the view, which is not `Sync`.
    fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(&NodeInstance) -> Result<T, NodeError> + Send + 'static,
    ) -> impl Future<Output = FsResult<T>> + Send + 'static {
        let node = Arc::clone(&self.node);
        async move { Ok(tokio::task::spawn_blocking(move || work(&node)).await?.map_err(Error::from)) }
    }
}

macro_rules! granted {
    ($view:expr, $name:literal) => {
        require!($view, Capability::Fs);
        // Every call here blocks until it is done, which is the category Node files them under.
        let limits = &$view.node.limits.trace_events;
        lock(&$view.node.tracing).record($view.node.started, "node.fs.sync", $name, limits);
    };
}

impl Host for NodeView<'_> {
    async fn access(&mut self, path: Path, mode: i32) -> FsResult<()> {
        granted!(self, "access");
        self.blocking(move |node| {
            let path = resolve(node, &path, "access", Access::Read, Links::Follow)?;
            sys::access(&path.host, mode).map_err(|error| path.fail("access", &error))
        })
        .await
    }

    async fn append_file(&mut self, file: PathOrDescriptor, data: Vec<u8>, options: WriteFileOptions) -> FsResult<()> {
        granted!(self, "append_file");
        self.blocking(move |node| io::write_file(node, &file, &data, &options, "a")).await
    }

    async fn chmod(&mut self, path: Path, mode: Mode) -> FsResult<()> {
        granted!(self, "chmod");
        self.blocking(move |node| {
            let path = resolve(node, &path, "chmod", Access::Write, Links::Follow)?;
            let mode = parse_mode(&mode)?;
            fs::set_permissions(&path.host, Permissions::from_mode(mode)).map_err(|error| path.fail("chmod", &error))
        })
        .await
    }

    async fn chown(&mut self, path: Path, uid: u32, gid: u32) -> FsResult<()> {
        granted!(self, "chown");
        self.blocking(move |node| {
            let path = resolve(node, &path, "chown", Access::Write, Links::Follow)?;
            unix::chown(&path.host, Some(uid), Some(gid)).map_err(|error| path.fail("chown", &error))
        })
        .await
    }

    async fn close(&mut self, descriptor: u32) -> FsResult<()> {
        granted!(self, "close");
        Ok(self.node.descriptors().remove(descriptor).map(drop).ok_or_else(|| error::bad_descriptor("close").into()))
    }

    async fn copy_file(&mut self, source: Path, destination: Path, mode: i32) -> FsResult<()> {
        granted!(self, "copy_file");
        self.blocking(move |node| copy::copy_file(node, &source, &destination, mode)).await
    }

    async fn cp(&mut self, source: Path, destination: Path, options: CopyOptions) -> FsResult<()> {
        granted!(self, "cp");
        self.blocking(move |node| copy::cp(node, &source, &destination, &options)).await
    }

    async fn exists(&mut self, path: Path) -> FsResult<bool> {
        granted!(self, "exists");
        self.blocking(move |node| {
            // A path the instance may not see does not exist, as far as it can tell.
            let found = resolve(node, &path, "access", Access::Read, Links::Follow);
            Ok(found.is_ok_and(|path| fs::metadata(path.host).is_ok()))
        })
        .await
    }

    async fn fchmod(&mut self, descriptor: u32, mode: Mode) -> FsResult<()> {
        granted!(self, "fchmod");
        self.blocking(move |node| {
            let mode = parse_mode(&mode)?;
            with_file(node, descriptor, "fchmod", |open| open.file.set_permissions(Permissions::from_mode(mode)))
        })
        .await
    }

    async fn fchown(&mut self, descriptor: u32, uid: u32, gid: u32) -> FsResult<()> {
        granted!(self, "fchown");
        self.blocking(move |node| {
            with_file(node, descriptor, "fchown", |open| unix::fchown(&open.file, Some(uid), Some(gid)))
        })
        .await
    }

    async fn fdatasync(&mut self, descriptor: u32) -> FsResult<()> {
        granted!(self, "fdatasync");
        self.blocking(move |node| with_file(node, descriptor, "fdatasync", |open| open.file.sync_data())).await
    }

    async fn fstat(&mut self, descriptor: u32, options: StatOptions) -> FsResult<Stats> {
        granted!(self, "fstat");
        self.blocking(move |node| {
            let metadata = with_file(node, descriptor, "fstat", |open| open.file.metadata())?;
            Ok(stats(&metadata, options.bigint))
        })
        .await
    }

    async fn fsync(&mut self, descriptor: u32) -> FsResult<()> {
        granted!(self, "fsync");
        self.blocking(move |node| with_file(node, descriptor, "fsync", |open| open.file.sync_all())).await
    }

    async fn ftruncate(&mut self, descriptor: u32, length: u32) -> FsResult<()> {
        granted!(self, "ftruncate");
        self.blocking(move |node| with_file(node, descriptor, "ftruncate", |open| open.file.set_len(u64::from(length))))
            .await
    }

    async fn futimes(&mut self, descriptor: u32, atime: f64, mtime: f64) -> FsResult<()> {
        granted!(self, "futimes");
        self.blocking(move |node| {
            with_file(node, descriptor, "futime", |open| sys::set_file_times(&open.file, atime, mtime))
        })
        .await
    }

    async fn glob(&mut self, patterns: Vec<String>, options: GlobOptions) -> FsResult<Vec<GlobEntry>> {
        granted!(self, "glob");
        self.blocking(move |node| glob::glob(node, &patterns, &options)).await
    }

    async fn lchown(&mut self, path: Path, uid: u32, gid: u32) -> FsResult<()> {
        granted!(self, "lchown");
        self.blocking(move |node| {
            let path = resolve(node, &path, "lchown", Access::Write, Links::NoFollow)?;
            unix::lchown(&path.host, Some(uid), Some(gid)).map_err(|error| path.fail("lchown", &error))
        })
        .await
    }

    async fn link(&mut self, existing_path: Path, new_path: Path) -> FsResult<()> {
        granted!(self, "link");
        self.blocking(move |node| {
            let (existing, new) = resolve_pair(
                node,
                "link",
                (&existing_path, Access::Read, Links::NoFollow),
                (&new_path, Access::Write, Links::NoFollow),
            )?;
            fs::hard_link(&existing.host, &new.host)
                .map_err(|error| NodeError::io(&error, "link", Some(&existing.shown), Some(&new.shown)))
        })
        .await
    }

    async fn lstat(&mut self, path: Path, options: StatOptions) -> FsResult<Option<Stats>> {
        granted!(self, "lstat");
        self.blocking(move |node| stat_path(node, &path, &options, "lstat", Links::NoFollow)).await
    }

    async fn lutimes(&mut self, path: Path, atime: f64, mtime: f64) -> FsResult<()> {
        granted!(self, "lutimes");
        self.blocking(move |node| {
            let path = resolve(node, &path, "lutime", Access::Write, Links::NoFollow)?;
            sys::set_times(&path.host, atime, mtime, false).map_err(|error| path.fail("lutime", &error))
        })
        .await
    }

    async fn mkdir(&mut self, path: Path, options: MkdirOptions) -> FsResult<Option<String>> {
        granted!(self, "mkdir");
        self.blocking(move |node| tree::mkdir(node, &path, &options)).await
    }

    async fn mkdtemp(&mut self, prefix: String) -> FsResult<String> {
        granted!(self, "mkdtemp");
        self.blocking(move |node| tree::mkdtemp(node, &prefix)).await
    }

    async fn open(&mut self, path: Path, flags: OpenMode, mode: Mode) -> FsResult<u32> {
        granted!(self, "open");
        self.blocking(move |node| io::open(node, &path, &flags, &mode)).await
    }

    async fn read_file(&mut self, file: PathOrDescriptor, options: ReadFileOptions) -> FsResult<Vec<u8>> {
        granted!(self, "read_file");
        self.blocking(move |node| io::read_file(node, &file, &options)).await
    }

    async fn readdir(&mut self, path: Path, options: ReaddirOptions) -> FsResult<Vec<DirectoryEntry>> {
        granted!(self, "readdir");
        self.blocking(move |node| tree::readdir(node, &path, &options)).await
    }

    async fn readlink(&mut self, path: Path) -> FsResult<String> {
        granted!(self, "readlink");
        self.blocking(move |node| {
            let path = resolve(node, &path, "readlink", Access::Read, Links::NoFollow)?;
            fs::read_link(&path.host)
                .map(|target| paths::shown(target.as_os_str()))
                .map_err(|error| path.fail("readlink", &error))
        })
        .await
    }

    async fn realpath(&mut self, path: Path) -> FsResult<String> {
        granted!(self, "realpath");
        self.blocking(move |node| {
            let path = resolve(node, &path, "lstat", Access::Read, Links::Follow)?;
            fs::canonicalize(&path.host)
                // The guest is told where the file is in its own tree, not in the host's.
                .map(|real| resolve::guest_name(node, &real))
                // Node resolves link by link with `lstat`, and names that call when one is missing.
                .map_err(|error| path.fail("lstat", &error))
        })
        .await
    }

    async fn rename(&mut self, old_path: Path, new_path: Path) -> FsResult<()> {
        granted!(self, "rename");
        self.blocking(move |node| {
            let (old, new) = resolve_pair(
                node,
                "rename",
                (&old_path, Access::Write, Links::NoFollow),
                (&new_path, Access::Write, Links::NoFollow),
            )?;
            fs::rename(&old.host, &new.host)
                .map_err(|error| NodeError::io(&error, "rename", Some(&old.shown), Some(&new.shown)))
        })
        .await
    }

    async fn rm(&mut self, path: Path, options: RemoveOptions) -> FsResult<()> {
        granted!(self, "rm");
        // The wait between attempts is the guest's to choose, so it is spent here, where
        // dropping the call ends it, and not asleep on a blocking thread.
        let mut retries = 0;
        loop {
            let path = path.clone();
            match self.blocking(move |node| tree::rm(node, &path, &options)).await? {
                Err(error) if retries < options.max_retries && tree::retryable(error.code.as_deref()) => {
                    retries += 1;
                    tokio::time::sleep(Duration::from_millis(u64::from(options.retry_delay))).await;
                }
                done => return Ok(done),
            }
        }
    }

    // `recursive` no longer exists for `rmdir` (Node refuses it before calling), and the retry
    // options only ever applied to it.
    async fn rmdir(&mut self, path: Path, _options: RemoveOptions) -> FsResult<()> {
        granted!(self, "rmdir");
        self.blocking(move |node| {
            let path = resolve(node, &path, "rmdir", Access::Write, Links::NoFollow)?;
            fs::remove_dir(&path.host).map_err(|error| path.fail("rmdir", &error))
        })
        .await
    }

    async fn stat(&mut self, path: Path, options: StatOptions) -> FsResult<Option<Stats>> {
        granted!(self, "stat");
        self.blocking(move |node| stat_path(node, &path, &options, "stat", Links::Follow)).await
    }

    async fn statfs(&mut self, path: Path, bigint: bool) -> FsResult<StatfsResult> {
        granted!(self, "statfs");
        self.blocking(move |node| {
            let path = resolve(node, &path, "statfs", Access::Read, Links::Follow)?;
            let info = sys::statfs(&path.host).map_err(|error| path.fail("statfs", &error))?;
            Ok(stat::statfs_result(&info, bigint))
        })
        .await
    }

    async fn symlink(&mut self, target: Path, path: Path, type_: Option<String>) -> FsResult<()> {
        granted!(self, "symlink");
        self.blocking(move |node| {
            if let Some(kind) = type_.as_deref().filter(|kind| !matches!(*kind, "dir" | "file" | "junction")) {
                return Err(invalid_arg(format!("invalid symlink type: {kind}")));
            }
            // The target is stored as written: a relative one is relative to the link, not to
            // the guest's working directory.
            let target = match &target {
                // A URL names an absolute path; it is stored as the guest reads it.
                Path::FileUrl(_) => node.guest_path(StdPath::new(&written(&target)?)).into_os_string(),
                _ => written(&target)?,
            };
            let path = resolve(node, &path, "symlink", Access::Write, Links::NoFollow)?;
            unix::symlink(&target, &path.host)
                .map_err(|error| NodeError::io(&error, "symlink", Some(&paths::shown(&target)), Some(&path.shown)))
        })
        .await
    }

    async fn truncate(&mut self, path: Path, length: u32) -> FsResult<()> {
        granted!(self, "truncate");
        self.blocking(move |node| {
            let path = resolve_new(node, &path, "open", Access::Write, Links::Follow)?;
            let file = path.host.open(libc::O_WRONLY, 0).map_err(|error| path.fail("open", &error))?;
            file.set_len(u64::from(length)).map_err(|error| NodeError::io(&error, "ftruncate", None, None))
        })
        .await
    }

    async fn unlink(&mut self, path: Path) -> FsResult<()> {
        granted!(self, "unlink");
        self.blocking(move |node| {
            let path = resolve(node, &path, "unlink", Access::Write, Links::NoFollow)?;
            fs::remove_file(&path.host).map_err(|error| path.fail("unlink", &error))
        })
        .await
    }

    async fn utimes(&mut self, path: Path, atime: f64, mtime: f64) -> FsResult<()> {
        granted!(self, "utimes");
        self.blocking(move |node| {
            let path = resolve(node, &path, "utime", Access::Write, Links::Follow)?;
            sys::set_times(&path.host, atime, mtime, true).map_err(|error| path.fail("utime", &error))
        })
        .await
    }

    async fn write_file(&mut self, file: PathOrDescriptor, data: Vec<u8>, options: WriteFileOptions) -> FsResult<()> {
        granted!(self, "write_file");
        self.blocking(move |node| io::write_file(node, &file, &data, &options, "w")).await
    }

    async fn read(&mut self, descriptor: u32, length: u32, position: Option<u64>) -> FsResult<ReadResult> {
        granted!(self, "read");
        self.blocking(move |node| io::read(node, descriptor, length, position)).await
    }

    async fn write(&mut self, descriptor: u32, data: Vec<u8>, position: Option<u64>) -> FsResult<u32> {
        granted!(self, "write");
        self.blocking(move |node| io::write(node, descriptor, &data, position)).await
    }

    async fn readv(&mut self, descriptor: u32, lengths: Vec<u32>, position: Option<u64>) -> FsResult<ReadvResult> {
        granted!(self, "readv");
        self.blocking(move |node| io::readv(node, descriptor, &lengths, position)).await
    }

    async fn writev(&mut self, descriptor: u32, buffers: Vec<Vec<u8>>, position: Option<u64>) -> FsResult<u32> {
        granted!(self, "writev");
        self.blocking(move |node| io::writev(node, descriptor, &buffers, position)).await
    }
}

#[cfg(test)]
mod tests;
