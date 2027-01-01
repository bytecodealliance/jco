//! Directories: listing them, making them, and removing whole trees.

use std::{
    collections::VecDeque,
    fs::{self, DirBuilder},
    io,
    os::unix::fs::DirBuilderExt as _,
    path::{Path as StdPath, PathBuf},
};

use super::{
    error::{os, system_error},
    resolve::{guest_name, locate, metadata, resolve},
    stat::dirent,
    sys::{parse_mode, random_suffix},
};
use crate::{
    bindings::jco::node::fs::{DirectoryEntry, MkdirOptions, Path, ReaddirOptions, RemoveOptions},
    errno::NodeError,
    paths::{self, Access, Links},
    state::NodeInstance,
};

/// How many names `mkdtemp` tries before giving up on a prefix.
const MKDTEMP_ATTEMPTS: usize = 64;

/// Make the one directory `host`, a name in a directory that exists.
pub(super) fn make_directory(node: &NodeInstance, host: &StdPath, mode: u32) -> io::Result<()> {
    DirBuilder::new().mode(mode).create(node.fs_roots.anchor(host, Links::NoFollow)?)
}

/// Make the directory `host` and those above it that are missing, each anchored as it is made;
/// returns the first one that had to be, or nothing.
pub(super) fn make_directories(node: &NodeInstance, host: &StdPath, mode: u32) -> io::Result<Option<PathBuf>> {
    // Which of the path's directories are missing, deepest first.
    let mut missing = Vec::new();
    for candidate in host.ancestors() {
        match metadata(node, candidate, Links::Follow) {
            Ok(metadata) if metadata.is_dir() => break,
            // A file where the directory should be, or where one of its parents should be.
            Ok(_) if candidate == host => return Err(os(libc::EEXIST)),
            Ok(_) => return Err(os(libc::ENOTDIR)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => missing.push(candidate),
            Err(error) => return Err(error),
        }
    }

    for directory in missing.iter().rev() {
        if let Err(error) = make_directory(node, directory, mode)
            && error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(error);
        }
    }
    Ok(missing.last().map(|first| first.to_path_buf()))
}

/// List a directory in the order the OS returns it, as Node does; recursively, breadth first.
/// The walk goes down real directories only, each anchored as it is entered and never through a
/// link, so it stays below `path`.
pub(super) fn readdir(
    node: &NodeInstance,
    path: &Path,
    options: &ReaddirOptions,
) -> Result<Vec<DirectoryEntry>, NodeError> {
    let path = locate(node, path, "scandir", Access::Read, Links::Follow)?;
    let mut entries = Vec::new();
    // (host directory, its path below `path` as the guest is shown it)
    let mut pending = VecDeque::from([(path.real.clone(), String::new())]);
    let mut first = true;

    while let Some((directory, relative)) = pending.pop_front() {
        // The anchor is held while the directory's entries are looked at.
        let anchored = node.fs_roots.anchor(&directory, Links::Follow);
        let (listing, _anchor) = match anchored.and_then(|anchor| Ok((fs::read_dir(&anchor)?, anchor))) {
            Ok(listing) => listing,
            Err(error) if first => return Err(path.fail("scandir", &error)),
            // A directory that vanished or cannot be read part way is left out.
            Err(_) => continue,
        };
        first = false;
        let parent = if relative.is_empty() {
            path.shown.clone()
        } else {
            format!("{}/{relative}", path.shown.trim_end_matches('/'))
        };

        for entry in listing.flatten() {
            if entries.len() >= node.limits.fs.max_readdir_entries {
                return Err(path.fail("scandir", &os(libc::ENOMEM)));
            }
            // The name is kept as the bytes it is for the host, and shown as text to the guest.
            let name = entry.file_name();
            let shown = paths::shown(&name);
            let joined = if relative.is_empty() { shown } else { format!("{relative}/{shown}") };
            let metadata = fs::symlink_metadata(entry.path()).ok();
            if options.recursive && metadata.as_ref().is_some_and(fs::Metadata::is_dir) {
                pending.push_back((directory.join(&name), joined.clone()));
            }
            entries.push(if options.with_file_types {
                DirectoryEntry::Dirent(dirent(&name, &parent, metadata.as_ref()))
            } else {
                DirectoryEntry::Name(joined)
            });
        }
    }
    Ok(entries)
}

/// `mkdir`. Recursive, it reports the first directory it had to create, or nothing.
pub(super) fn mkdir(node: &NodeInstance, path: &Path, options: &MkdirOptions) -> Result<Option<String>, NodeError> {
    let mode = node.creation_mode(options.mode.as_ref().map(parse_mode).transpose()?.unwrap_or(0o777));
    if !options.recursive {
        let path = resolve(node, path, "mkdir", Access::Write, Links::NoFollow)?;
        return DirBuilder::new()
            .mode(mode)
            .create(&path.host)
            .map(|()| None)
            .map_err(|error| path.fail("mkdir", &error));
    }

    // A link to a directory is a directory that exists, so the path is followed to its end.
    let path = locate(node, path, "mkdir", Access::Write, Links::Follow)?;
    match make_directories(node, &path.real, mode) {
        Ok(first) => Ok(first.map(|first| guest_name(node, &first))),
        Err(error) => Err(path.fail("mkdir", &error)),
    }
}

/// `mkdtemp`: a new directory only its owner can enter, named `prefix` plus six random
/// characters.
pub(super) fn mkdtemp(node: &NodeInstance, prefix: &str) -> Result<String, NodeError> {
    let shown = format!("{prefix}XXXXXX");
    let fail = |error: &io::Error| NodeError::io(error, "mkdtemp", Some(&shown), None);
    for _ in 0..MKDTEMP_ATTEMPTS {
        let candidate = format!("{prefix}{}", random_suffix().map_err(|error| fail(&error))?);
        let host = node.host_path(&candidate, Access::Write, Links::NoFollow).map_err(|error| fail(&error))?;
        match make_directory(node, &host, 0o700) {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(fail(&error)),
        }
    }
    Err(fail(&os(libc::EEXIST)))
}

/// One attempt at `rm`. A tree is removed without following any link in it (`remove_dir_all`
/// opens each directory relative to its parent and refuses links), so nothing outside the path
/// named is touched.
pub(super) fn rm(node: &NodeInstance, path: &Path, options: &RemoveOptions) -> Result<(), NodeError> {
    let path = match resolve(node, path, "rm", Access::Write, Links::NoFollow) {
        // The directory that would hold it is not there either.
        Err(error) if error.code.as_deref() == Some("ENOENT") && options.force => return Ok(()),
        path => path?,
    };
    let metadata = match fs::symlink_metadata(&path.host) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound && options.force => return Ok(()),
        Err(error) => return Err(path.fail("rm", &error)),
    };
    if !metadata.is_dir() {
        return fs::remove_file(&path.host).map_err(|error| path.fail("rm", &error));
    }
    if !options.recursive {
        return Err(system_error(
            "ERR_FS_EISDIR",
            "Path is a directory",
            "rm",
            libc::EISDIR,
            "is a directory",
            &path.shown,
        ));
    }
    fs::remove_dir_all(&path.host).map_err(|error| path.fail("rm", &error))
}

/// Whether `fs.rm` tries again after this failure, given `maxRetries`.
pub(super) fn retryable(code: Option<&str>) -> bool {
    matches!(code, Some("EBUSY" | "EMFILE" | "ENFILE" | "ENOTEMPTY" | "EPERM"))
}
