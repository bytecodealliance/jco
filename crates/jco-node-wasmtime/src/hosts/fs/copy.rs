//! `fs.copyFile` and `fs.cp`.
//!
//! Both end in [`copy_contents`], which copies the way libuv does and so leaves a file copied
//! onto itself alone. `cp` walks a tree with its own stack, checks every directory it enters
//! against the instance's roots again, and replaces what is in the way rather than writing
//! through it, so a link inside either tree cannot take the copy outside. The walk is over host
//! paths as names; each is anchored for the one thing done to it.

use std::{
    fs::{self, File, Metadata, Permissions},
    io,
    os::unix::fs::{MetadataExt as _, PermissionsExt as _, symlink},
    path::{Path as StdPath, PathBuf},
};

use super::{
    error::{os, system_error},
    resolve::{locate_pair, metadata, reconfine},
    sys,
    tree::{make_directories, make_directory},
};
use crate::{
    bindings::jco::node::fs::{CopyOptions, Path},
    errno::NodeError,
    paths::{Access, Links},
    state::NodeInstance,
};

/// `fs.constants.COPYFILE_EXCL`: fail if the destination exists.
const COPYFILE_EXCL: i32 = 1;

/// `fs.constants.COPYFILE_FICLONE_FORCE`: copy by reflink or not at all.
const COPYFILE_FICLONE_FORCE: i32 = 4;

/// Whether two files are one and the same on disk.
fn same_file(one: &Metadata, other: &Metadata) -> bool {
    (one.dev(), one.ino()) == (other.dev(), other.ino())
}

/// Copy the regular file `source` over `destination`, opened with `extra` flags, as libuv's
/// `uv_fs_copyfile` does: the destination is created with the source's mode and emptied only
/// once it is known to be another file. Copying a file onto itself (under one name or two)
/// therefore does nothing, where truncating first would destroy it.
fn copy_contents(node: &NodeInstance, source: &StdPath, destination: &StdPath, extra: i32) -> io::Result<()> {
    let mut from = node.fs_roots.open(source, libc::O_RDONLY, 0)?;
    let metadata = from.metadata()?;
    let mode = metadata.mode() & 0o7777;
    let mut to: File = node.fs_roots.open(destination, libc::O_WRONLY | libc::O_CREAT | extra, mode)?;
    if same_file(&metadata, &to.metadata()?) {
        return Ok(());
    }

    to.set_len(0)?;
    // An existing destination takes the source's mode too, unless it is someone else's file.
    if let Err(error) = to.set_permissions(Permissions::from_mode(mode))
        && error.raw_os_error() != Some(libc::EPERM)
    {
        return Err(error);
    }
    io::copy(&mut from, &mut to)?;
    Ok(())
}

pub(super) fn copy_file(node: &NodeInstance, source: &Path, destination: &Path, mode: i32) -> Result<(), NodeError> {
    let (source, destination) = locate_pair(
        node,
        "copyfile",
        (source, Access::Read, Links::Follow),
        (destination, Access::Write, Links::Follow),
    )?;
    let fail = |error: &io::Error| NodeError::io(error, "copyfile", Some(&source.shown), Some(&destination.shown));
    if mode & COPYFILE_FICLONE_FORCE != 0 {
        // A forced reflink has no portable implementation here.
        return Err(fail(&os(libc::ENOSYS)));
    }
    // `O_EXCL` makes "does not exist yet" part of the open, with nothing in between.
    let exclusive = if mode & COPYFILE_EXCL != 0 { libc::O_EXCL } else { 0 };
    copy_contents(node, &source.real, &destination.real, exclusive).map_err(|error| fail(&error))
}

/// Whether `destination` is, or lies below, the directory `source` describes: copying there
/// would copy the copy, and never end.
fn inside(node: &NodeInstance, source: &Metadata, destination: &StdPath) -> bool {
    let is_source =
        |ancestor| metadata(node, ancestor, Links::Follow).is_ok_and(|ancestor| same_file(source, &ancestor));
    destination.ancestors().any(is_source)
}

pub(super) fn cp(
    node: &NodeInstance,
    source: &Path,
    destination: &Path,
    options: &CopyOptions,
) -> Result<(), NodeError> {
    let links = if options.dereference { Links::Follow } else { Links::NoFollow };
    let (source, destination) =
        locate_pair(node, "cp", (source, Access::Read, links), (destination, Access::Write, Links::Follow))?;
    let found = metadata(node, &source.real, links).map_err(|error| source.fail("cp", &error))?;
    let invalid = |detail: &str| {
        system_error("ERR_FS_CP_EINVAL", "Invalid src or dest", "cp", libc::EINVAL, detail, &destination.shown)
    };

    // What Node refuses before copying anything.
    if metadata(node, &destination.real, Links::Follow).is_ok_and(|existing| same_file(&found, &existing)) {
        return Err(invalid("src and dest cannot be the same"));
    }
    if found.is_dir() && !options.recursive {
        return Err(system_error(
            "ERR_FS_EISDIR",
            "Recursive option not enabled, cannot copy a directory",
            "cp",
            libc::EISDIR,
            "src is a directory",
            &source.shown,
        ));
    }
    if found.is_dir() && inside(node, &found, &destination.real) {
        let detail = format!("cannot copy {} to a subdirectory of self {}", source.shown, destination.shown);
        return Err(invalid(&detail));
    }
    let exists = || metadata(node, &destination.real, Links::NoFollow).is_ok();
    if !found.is_dir() && options.error_on_exist && !options.force && exists() {
        return Err(system_error(
            "ERR_FS_CP_EEXIST",
            "Target already exists",
            "cp",
            libc::EEXIST,
            "target already exists",
            &destination.shown,
        ));
    }

    // The copy itself.
    if let Some(parent) = destination.real.parent() {
        make_directories(node, parent, 0o777).map_err(|error| destination.fail("mkdir", &error))?;
    }
    copy_tree(node, &source.real, &destination.real, options)
        .map_err(|error| NodeError::io(&error, "cp", Some(&source.shown), Some(&destination.shown)))
}

/// Work left in a tree copy.
enum Step {
    Copy {
        source: PathBuf,
        destination: PathBuf,
    },
    /// Give a directory its source's timestamps, once everything in it has been copied.
    Timestamps {
        destination: PathBuf,
        source: Metadata,
    },
}

fn copy_tree(node: &NodeInstance, source: &StdPath, destination: &StdPath, options: &CopyOptions) -> io::Result<()> {
    // Next step last. A stack rather than recursion: the tree's depth is the guest's to choose.
    let mut pending = vec![Step::Copy { source: source.to_path_buf(), destination: destination.to_path_buf() }];

    while let Some(step) = pending.pop() {
        let (source, destination) = match step {
            Step::Copy { source, destination } => (source, destination),
            Step::Timestamps { destination, source } => {
                preserve_timestamps(node, &destination, &source)?;
                continue;
            }
        };

        // A link the copy follows is followed only to where the instance may read.
        let links = if options.dereference { Links::Follow } else { Links::NoFollow };
        let source = if options.dereference { reconfine(node, &source, Access::Read, links)? } else { source };
        let found = metadata(node, &source, links)?;

        if found.is_dir() {
            // An existing destination may be a link to a directory; what it leads to is
            // checked before anything is put inside.
            let destination = reconfine(node, &destination, Access::Write, Links::Follow)?;
            if let Err(error) = make_directory(node, &destination, 0o777)
                && error.kind() != io::ErrorKind::AlreadyExists
            {
                return Err(error);
            }
            let listing = fs::read_dir(node.fs_roots.anchor(&source, Links::Follow)?)?;
            let names = listing.map(|entry| entry.map(|entry| entry.file_name())).collect::<io::Result<Vec<_>>>()?;
            if options.preserve_timestamps {
                pending.push(Step::Timestamps { destination: destination.clone(), source: found });
            }
            pending.extend(
                names
                    .iter()
                    .rev()
                    .map(|name| Step::Copy { source: source.join(name), destination: destination.join(name) }),
            );
        } else if found.file_type().is_symlink() {
            copy_link(node, &source, &destination, options)?;
        } else if copy_regular(node, &source, &destination, options)? && options.preserve_timestamps {
            preserve_timestamps(node, &destination, &found)?;
        }
    }
    Ok(())
}

/// Recreate the link `source` at `destination`, replacing what is there.
fn copy_link(node: &NodeInstance, source: &StdPath, destination: &StdPath, options: &CopyOptions) -> io::Result<()> {
    let mut target = fs::read_link(node.fs_roots.anchor(source, Links::NoFollow)?)?;
    if !options.verbatim_symlinks && target.is_relative() {
        // Node makes a relative target absolute against the link's directory: the directory as
        // the guest names it, not the host's name for it.
        let directory = source.parent().unwrap_or(StdPath::new("/"));
        target = node.fs_roots.guest_path(directory).unwrap_or_else(|| directory.to_path_buf()).join(target);
    }
    let destination = node.fs_roots.anchor(destination, Links::NoFollow)?;
    if fs::symlink_metadata(&destination).is_ok() {
        fs::remove_file(&destination)?;
    }
    symlink(target, &destination)
}

/// Copy the regular file `source` to `destination`; `false` when an existing destination was
/// left alone because the copy was not forced.
fn copy_regular(
    node: &NodeInstance,
    source: &StdPath,
    destination: &StdPath,
    options: &CopyOptions,
) -> io::Result<bool> {
    let existing = node.fs_roots.anchor(destination, Links::NoFollow)?;
    if fs::symlink_metadata(&existing).is_ok() {
        if !options.force {
            return if options.error_on_exist { Err(os(libc::EEXIST)) } else { Ok(false) };
        }
        // As Node does, the old entry is removed rather than overwritten: were it a link, the
        // copy would otherwise be written to wherever the link leads.
        fs::remove_file(&existing)?;
    }
    copy_contents(node, source, destination, libc::O_EXCL)?;
    Ok(true)
}

fn preserve_timestamps(node: &NodeInstance, destination: &StdPath, source: &Metadata) -> io::Result<()> {
    let seconds = |whole: i64, nanoseconds: i64| whole as f64 + nanoseconds as f64 / 1e9;
    sys::set_times(
        &node.fs_roots.anchor(destination, Links::Follow)?,
        seconds(source.atime(), source.atime_nsec()),
        seconds(source.mtime(), source.mtime_nsec()),
        true,
    )
}
