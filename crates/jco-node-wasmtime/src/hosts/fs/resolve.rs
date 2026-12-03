//! From the paths a guest names to the host files behind them, inside the instance's roots.
//!
//! [`locate`] is the check: where a guest path leads, or a refusal. [`resolve`] adds the anchor
//! ([`FsRoots::anchor`](crate::paths::FsRoots::anchor)) that keeps the call that follows where
//! the check looked, and is what a call on one path uses. The calls that walk (`cp`, recursive
//! `mkdir` and `readdir`, `glob`) locate where they start and anchor every step they take from
//! there, with [`reconfine`] for a link met on the way.

use std::{
    ffi::OsString,
    fs::{self, Metadata},
    io,
    ops::Deref,
    os::unix::ffi::OsStringExt as _,
    path::{Path as StdPath, PathBuf},
};

use super::error::os;
use crate::{
    bindings::jco::node::fs::Path,
    errno::NodeError,
    paths::{self, Access, Anchored, FsRoots, Links},
    state::NodeInstance,
};

/// A guest path: how it was written (for error messages) and where it is on the host (for
/// naming, never for I/O as it stands).
#[derive(Debug)]
pub(super) struct Located {
    pub shown: String,
    pub real: PathBuf,
}

impl Located {
    /// `syscall` failing on this path.
    pub fn fail(&self, syscall: &str, error: &io::Error) -> NodeError {
        NodeError::io(error, syscall, Some(&self.shown), None)
    }
}

/// A guest path located and anchored: `host` is what the host is asked to act on.
#[derive(Debug)]
pub(super) struct Resolved {
    located: Located,
    pub host: Anchored,
}

impl Deref for Resolved {
    type Target = Located;

    fn deref(&self) -> &Located {
        &self.located
    }
}

/// The path a guest handed over, as bytes: a `file:` URL is decoded, anything else kept as is.
pub(super) fn written(path: &Path) -> Result<OsString, NodeError> {
    match path {
        Path::Text(text) => Ok(OsString::from(text)),
        Path::Bytes(bytes) => Ok(OsString::from_vec(bytes.clone())),
        Path::FileUrl(url) if url.to_ascii_lowercase().contains("%2f") => Err(NodeError::coded(
            "TypeError",
            "ERR_INVALID_FILE_URL_PATH",
            "File URL path must not include encoded / characters",
        )),
        Path::FileUrl(url) => paths::from_file_url(url).ok_or_else(|| {
            NodeError::coded(
                "TypeError",
                "ERR_INVALID_FILE_URL_HOST",
                "File URL host must be \"localhost\" or empty on linux",
            )
        }),
    }
}

/// Where the guest's `path` is on the host, for an operation that reads or writes it and does or
/// does not follow a link in its last component. A path the instance may not touch fails here,
/// as `syscall` failing with `EACCES` (or `EROFS`), before anything on the host is opened.
pub(super) fn locate(
    node: &NodeInstance,
    path: &Path,
    syscall: &str,
    access: Access,
    links: Links,
) -> Result<Located, NodeError> {
    let raw = written(path)?;
    let shown = paths::shown(&raw);
    match node.host_path(StdPath::new(&raw), access, links) {
        Ok(real) => Ok(Located { shown, real }),
        Err(error) => Err(NodeError::io(&error, syscall, Some(&shown), None)),
    }
}

/// [`locate`] for a call that takes two paths (`rename`, `link`, `copyfile`, `cp`), whose
/// errors name both whichever of the two was refused.
pub(super) fn locate_pair(
    node: &NodeInstance,
    syscall: &str,
    (from, from_access, from_links): (&Path, Access, Links),
    (to, to_access, to_links): (&Path, Access, Links),
) -> Result<(Located, Located), NodeError> {
    let (from, to) = (written(from)?, written(to)?);
    let (from_shown, to_shown) = (paths::shown(&from), paths::shown(&to));
    let host = |path: &OsString, access, links| {
        node.host_path(StdPath::new(path), access, links)
            .map_err(|error| NodeError::io(&error, syscall, Some(&from_shown), Some(&to_shown)))
    };
    let (from_real, to_real) = (host(&from, from_access, from_links)?, host(&to, to_access, to_links)?);
    Ok((Located { shown: from_shown, real: from_real }, Located { shown: to_shown, real: to_real }))
}

fn anchored(node: &NodeInstance, located: Located, syscall: &str, links: Links) -> Result<Resolved, NodeError> {
    match node.fs_roots.anchor(&located.real, links) {
        Ok(host) => Ok(Resolved { located, host }),
        Err(error) => Err(located.fail(syscall, &error)),
    }
}

/// [`locate`] the guest's `path` and anchor it for the one call that follows: what it names
/// with [`Links::Follow`] (which must exist: a missing one is `syscall` failing with `ENOENT`
/// here), the name itself in its directory with [`Links::NoFollow`].
pub(super) fn resolve(
    node: &NodeInstance,
    path: &Path,
    syscall: &str,
    access: Access,
    links: Links,
) -> Result<Resolved, NodeError> {
    anchored(node, locate(node, path, syscall, access, links)?, syscall, links)
}

/// [`resolve`] for a path the call may create (an open): a final link is followed or not as
/// `links` says, and the path is then anchored as a name in its directory, there or not.
pub(super) fn resolve_new(
    node: &NodeInstance,
    path: &Path,
    syscall: &str,
    access: Access,
    links: Links,
) -> Result<Resolved, NodeError> {
    anchored(node, locate(node, path, syscall, access, links)?, syscall, Links::NoFollow)
}

/// [`resolve`] for a call that takes two paths. The second is what the call makes (the new name
/// of a `rename` or a `link`), so it is anchored as a name.
pub(super) fn resolve_pair(
    node: &NodeInstance,
    syscall: &str,
    from: (&Path, Access, Links),
    to: (&Path, Access, Links),
) -> Result<(Resolved, Resolved), NodeError> {
    let from_links = from.2;
    let (from, to) = locate_pair(node, syscall, from, to)?;
    let anchor = |located: &Located, links| {
        node.fs_roots
            .anchor(&located.real, links)
            .map_err(|error| NodeError::io(&error, syscall, Some(&from.shown), Some(&to.shown)))
    };
    let (from_host, to_host) = (anchor(&from, from_links)?, anchor(&to, Links::NoFollow)?);
    Ok((Resolved { located: from, host: from_host }, Resolved { located: to, host: to_host }))
}

/// Whether opening with `flags` can change the file or create it.
pub(super) fn access_of(flags: i32) -> Access {
    let writes = libc::O_WRONLY | libc::O_RDWR | libc::O_CREAT | libc::O_TRUNC | libc::O_APPEND;
    if flags & writes == 0 { Access::Read } else { Access::Write }
}

/// Check again a host path that was reached by walking down from a located one (`cp -r`
/// following links, a directory that may already exist as a link): where it leads once its own
/// links are followed, or `EACCES` when that is outside the roots.
pub(super) fn reconfine(node: &NodeInstance, host: &StdPath, access: Access, links: Links) -> io::Result<PathBuf> {
    if node.fs_roots == FsRoots::Unconfined {
        return Ok(host.to_path_buf());
    }
    let guest = node.fs_roots.guest_path(host).ok_or_else(|| os(libc::EACCES))?;
    node.fs_roots.resolve(StdPath::new("/"), &guest, access, links)
}

/// What is at the host path `host`, a step of a walk: the file or directory itself, which a
/// confined path may not reach through a link ([`Links::Follow`]), or whatever bears the name.
pub(super) fn metadata(node: &NodeInstance, host: &StdPath, links: Links) -> io::Result<Metadata> {
    let host = node.fs_roots.anchor(host, links)?;
    if links == Links::Follow { fs::metadata(&host) } else { fs::symlink_metadata(&host) }
}

/// The guest's name for a host path, for values handed back to it.
pub(super) fn guest_name(node: &NodeInstance, host: &StdPath) -> String {
    let guest = node.fs_roots.guest_path(host);
    paths::shown(guest.as_deref().unwrap_or(host).as_os_str())
}
