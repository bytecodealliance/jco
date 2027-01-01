//! The behaviour that needs a real directory to show: confinement while walking a tree, copies
//! onto and into themselves, positioned vectored I/O, and the ceilings on what a guest can ask.

use std::{
    fs,
    os::unix::fs::{MetadataExt as _, PermissionsExt as _, symlink},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use rustix::fs::{CWD, RenameFlags, renameat_with};

use super::{copy, glob, io, resolve, sys, tree};
use crate::{
    bindings::jco::node::fs::{
        CopyOptions, DirectoryEntry, GlobEntry, GlobExclude, GlobOptions, MkdirOptions, Mode, Numeric, OpenMode, Path,
        PathOrDescriptor, ReadFileOptions, ReaddirOptions, RemoveOptions, StatOptions, WriteFileOptions,
    },
    errno::NodeError,
    paths::{Access, FsRoots, Links, Root},
    state::{InstanceTemplate, NodeInstance, ProcessIdentity},
};

/// A scratch directory holding `root/` (mounted at `/data`, where the guest starts) and
/// `outside/secret` (the rest of the host), with an instance confined to the mount.
struct Scratch {
    base: PathBuf,
    node: Arc<NodeInstance>,
}

impl Scratch {
    fn new(name: &str) -> Self {
        let base = std::env::temp_dir().join(format!("jco-node-fs-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("root")).unwrap();
        fs::create_dir_all(base.join("outside")).unwrap();
        fs::write(base.join("outside/secret"), b"out").unwrap();
        let base = base.canonicalize().unwrap();

        let identity = ProcessIdentity { cwd: "/data".into(), ..ProcessIdentity::default() };
        let template = InstanceTemplate { identity, ..InstanceTemplate::default() };
        let roots = FsRoots::Confined(vec![Root::new("/data", base.join("root"), false).unwrap()]);
        Self { node: NodeInstance::new(&template, roots), base }
    }

    /// A host path below the mount.
    fn root(&self, below: &str) -> PathBuf {
        self.base.join("root").join(below)
    }

    /// A host path the guest must never reach.
    fn outside(&self, below: &str) -> PathBuf {
        self.base.join("outside").join(below)
    }

    /// Create a file below the mount, with its parent directories.
    fn file(&self, below: &str, contents: &str) {
        let path = self.root(below);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    fn secret_is_untouched(&self) -> bool {
        fs::read(self.outside("secret")).unwrap() == b"out" && fs::read_dir(self.outside("")).unwrap().count() == 1
    }

    fn open(&self, path: &str, flags: &str) -> u32 {
        io::open(&self.node, &text(path), &OpenMode::Symbolic(flags.into()), &Mode::Number(0o644)).unwrap()
    }

    fn glob(&self, patterns: &[&str], exclude: Option<&str>) -> Result<Vec<String>, NodeError> {
        let patterns: Vec<String> = patterns.iter().map(|pattern| (*pattern).to_owned()).collect();
        let exclude = exclude.map(|pattern| GlobExclude::Pattern(pattern.into()));
        let options = GlobOptions { cwd: None, exclude, with_file_types: false };
        let entries = glob::glob(&self.node, &patterns, &options)?;
        let mut found: Vec<String> = entries
            .into_iter()
            .map(|entry| match entry {
                GlobEntry::Path(path) => path,
                GlobEntry::Dirent(entry) => entry.name,
            })
            .collect();
        found.sort();
        Ok(found)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn text(path: &str) -> Path {
    Path::Text(path.into())
}

fn code(error: &NodeError) -> &str {
    error.code.as_deref().unwrap_or_default()
}

fn copy_options(dereference: bool) -> CopyOptions {
    CopyOptions {
        dereference,
        error_on_exist: false,
        force: true,
        preserve_timestamps: false,
        recursive: true,
        verbatim_symlinks: true,
    }
}

const REMOVE_TREE: RemoveOptions = RemoveOptions { force: false, max_retries: 0, recursive: true, retry_delay: 0 };

#[test]
fn cp_does_not_follow_a_link_out_of_the_roots() {
    let scratch = Scratch::new("cp-source-link");
    scratch.file("tree/file", "in");
    symlink(scratch.outside(""), scratch.root("tree/leak")).unwrap();

    // Following links, the one that leaves the mount is refused and nothing of it is copied.
    let error = copy::cp(&scratch.node, &text("tree"), &text("followed"), &copy_options(true)).unwrap_err();
    assert_eq!(code(&error), "EACCES");
    assert!(!scratch.root("followed/leak").exists());

    // Not following them, the link is copied as a link and its target is never read.
    copy::cp(&scratch.node, &text("tree"), &text("kept"), &copy_options(false)).unwrap();
    assert!(scratch.root("kept/leak").symlink_metadata().unwrap().file_type().is_symlink());
    assert_eq!(fs::read(scratch.root("kept/file")).unwrap(), b"in");
}

#[test]
fn cp_does_not_write_through_a_link_at_the_destination() {
    let scratch = Scratch::new("cp-destination-link");
    scratch.file("source/secret", "new");
    scratch.file("source/sub/planted", "new");

    // A file in the way that is a link is replaced, not written through.
    fs::create_dir_all(scratch.root("file-link")).unwrap();
    symlink(scratch.outside("secret"), scratch.root("file-link/secret")).unwrap();
    copy::cp(&scratch.node, &text("source"), &text("file-link"), &copy_options(false)).unwrap();
    assert_eq!(fs::read(scratch.root("file-link/secret")).unwrap(), b"new");
    assert!(scratch.root("file-link/secret").symlink_metadata().unwrap().is_file());
    assert!(scratch.secret_is_untouched());

    // A directory in the way that is a link out of the mount is not entered.
    fs::create_dir_all(scratch.root("directory-link")).unwrap();
    symlink(scratch.outside(""), scratch.root("directory-link/sub")).unwrap();
    let error = copy::cp(&scratch.node, &text("source"), &text("directory-link"), &copy_options(false)).unwrap_err();
    assert_eq!(code(&error), "EACCES");
    assert!(scratch.secret_is_untouched());
}

#[test]
fn rm_removes_a_link_and_not_what_it_points_to() {
    let scratch = Scratch::new("rm-link");
    scratch.file("tree/sub/file", "in");
    symlink(scratch.outside(""), scratch.root("tree/sub/leak")).unwrap();

    tree::rm(&scratch.node, &text("tree"), &REMOVE_TREE).unwrap();
    assert!(!scratch.root("tree").exists());
    assert!(scratch.secret_is_untouched());

    // Nor can the walk be started outside.
    let error = tree::rm(&scratch.node, &text("../outside"), &REMOVE_TREE).unwrap_err();
    assert_eq!(code(&error), "EACCES");
}

#[test]
fn recursive_readdir_stays_below_its_directory() {
    let scratch = Scratch::new("readdir-link");
    scratch.file("tree/sub/file", "in");
    symlink(scratch.outside(""), scratch.root("tree/leak")).unwrap();

    let options = ReaddirOptions { recursive: true, with_file_types: false };
    let mut names: Vec<String> = tree::readdir(&scratch.node, &text("tree"), &options)
        .unwrap()
        .into_iter()
        .map(|entry| match entry {
            DirectoryEntry::Name(name) => name,
            DirectoryEntry::Dirent(entry) => entry.name,
        })
        .collect();
    names.sort();
    assert_eq!(names, ["leak", "sub", "sub/file"]);
}

#[test]
fn glob_matches_only_inside_the_roots() {
    let scratch = Scratch::new("glob-confined");
    scratch.file("tree/a.txt", "");
    scratch.file("tree/sub/b.txt", "");
    scratch.file("tree/.hidden/c.txt", "");
    symlink(scratch.outside(""), scratch.root("leak")).unwrap();
    symlink("tree/sub", scratch.root("inside")).unwrap();

    // Through a link, through `..`, by absolute path, and by the host's own name for the mount.
    let host = format!("{}/*", scratch.outside("").display());
    assert_eq!(scratch.glob(&["leak/*", "../outside/*", "/etc/*", "**/secret", &host], None).unwrap(), [""; 0]);

    // Inside, it behaves as `fs.glob` does: `**` skips hidden directories and links, a named
    // link is followed, and an absolute pattern gives absolute paths.
    assert_eq!(scratch.glob(&["**/*.txt"], None).unwrap(), ["tree/a.txt", "tree/sub/b.txt"]);
    assert_eq!(
        scratch.glob(&["inside/*", "/data/tree/*.{txt,md}"], None).unwrap(),
        ["/data/tree/a.txt", "inside/b.txt"]
    );
    assert_eq!(scratch.glob(&["tree/**"], Some("tree/sub/**")).unwrap(), ["tree", "tree/a.txt"]);
    assert_eq!(
        scratch.glob(&["tree/.hidden/*", "tree/*/b.txt"], None).unwrap(),
        ["tree/.hidden/c.txt", "tree/sub/b.txt"]
    );
}

#[test]
fn glob_refuses_patterns_it_cannot_bound() {
    let scratch = Scratch::new("glob-bounds");
    scratch.file("a/a/a/a/a/a/a/a/file", "");

    assert_eq!(code(&scratch.glob(&[&"{a,b}".repeat(30)], None).unwrap_err()), "ERR_OUT_OF_RANGE");
    assert_eq!(code(&scratch.glob(&["*"], Some(&"{a,b}".repeat(30))).unwrap_err()), "ERR_OUT_OF_RANGE");
    assert_eq!(code(&scratch.glob(&[&"../".repeat(1_000_000)], None).unwrap_err()), "ERR_OUT_OF_RANGE");

    // Many `**` reach each directory by many routes; each is walked once, so this ends at once.
    let stars = format!("{}file", "**/a/**/".repeat(400));
    assert_eq!(scratch.glob(&[&stars], None).unwrap(), [""; 0]);
    assert_eq!(scratch.glob(&["**/**/**/**/**/**/file"], None).unwrap(), ["a/a/a/a/a/a/a/a/file"]);
}

#[test]
fn cp_refuses_to_copy_a_directory_into_itself() {
    let scratch = Scratch::new("cp-self");
    scratch.file("tree/file", "in");

    let error = copy::cp(&scratch.node, &text("tree"), &text("tree/sub/copy"), &copy_options(false)).unwrap_err();
    assert_eq!((error.name.as_str(), code(&error)), ("SystemError", "ERR_FS_CP_EINVAL"));
    assert!(error.message.contains("cannot copy tree to a subdirectory of self tree/sub/copy"), "{}", error.message);
    assert!(!scratch.root("tree/sub").exists());

    // The same directory under another name is no better.
    symlink("tree", scratch.root("alias")).unwrap();
    let error = copy::cp(&scratch.node, &text("tree"), &text("alias/copy"), &copy_options(false)).unwrap_err();
    assert_eq!(code(&error), "ERR_FS_CP_EINVAL");
    let error = copy::cp(&scratch.node, &text("tree"), &text("alias"), &copy_options(false)).unwrap_err();
    assert!(error.message.contains("src and dest cannot be the same"), "{}", error.message);

    // A sibling is fine.
    copy::cp(&scratch.node, &text("tree"), &text("tree-copy"), &copy_options(false)).unwrap();
    assert_eq!(fs::read(scratch.root("tree-copy/file")).unwrap(), b"in");
}

#[test]
fn copying_a_file_onto_itself_leaves_it_alone() {
    const COPYFILE_EXCL: i32 = 1;
    let scratch = Scratch::new("copyfile-self");
    scratch.file("file", "contents");
    fs::hard_link(scratch.root("file"), scratch.root("hardlink")).unwrap();
    fs::set_permissions(scratch.root("file"), fs::Permissions::from_mode(0o640)).unwrap();

    copy::copy_file(&scratch.node, &text("file"), &text("file"), 0).unwrap();
    copy::copy_file(&scratch.node, &text("file"), &text("hardlink"), 0).unwrap();
    assert_eq!(fs::read(scratch.root("file")).unwrap(), b"contents");

    // An ordinary copy carries the contents and the mode, over what was there.
    scratch.file("copy", "something longer than the source");
    copy::copy_file(&scratch.node, &text("file"), &text("copy"), 0).unwrap();
    assert_eq!(fs::read(scratch.root("copy")).unwrap(), b"contents");
    assert_eq!(scratch.root("copy").metadata().unwrap().mode() & 0o777, 0o640);

    // Exclusive copies fail on an existing destination, and name both paths.
    let error = copy::copy_file(&scratch.node, &text("file"), &text("copy"), COPYFILE_EXCL).unwrap_err();
    assert_eq!(error.message, "EEXIST: file already exists, copyfile 'file' -> 'copy'");
    copy::copy_file(&scratch.node, &text("file"), &text("fresh"), COPYFILE_EXCL).unwrap();
}

#[test]
fn positioned_vectored_io_leaves_the_offset_alone() {
    let scratch = Scratch::new("vectored");
    scratch.file("file", "0123456789");
    let descriptor = scratch.open("file", "r+");
    let read = |length| io::read(&scratch.node, descriptor, length, None).unwrap().data;

    let result = io::readv(&scratch.node, descriptor, &[2, 3], Some(4)).unwrap();
    assert_eq!((result.bytes_read, result.buffers), (5, vec![b"45".to_vec(), b"678".to_vec()]));
    assert_eq!(read(2), b"01");

    assert_eq!(io::writev(&scratch.node, descriptor, &[b"ab".to_vec(), b"cd".to_vec()], Some(6)).unwrap(), 4);
    assert_eq!(read(2), b"23");
    assert_eq!(fs::read(scratch.root("file")).unwrap(), b"012345abcd");

    // Without a position both go through the offset, as before.
    let result = io::readv(&scratch.node, descriptor, &[1, 1], None).unwrap();
    assert_eq!(result.buffers, [b"4", b"5"]);
    assert_eq!(io::writev(&scratch.node, descriptor, &[b"X".to_vec()], None).unwrap(), 1);
    assert_eq!(fs::read(scratch.root("file")).unwrap(), b"012345Xbcd");
}

#[test]
fn reads_are_sized_by_the_file_not_by_the_request() {
    let scratch = Scratch::new("read-bounds");
    scratch.file("file", "short");
    let descriptor = scratch.open("file", "r");

    // Asking for 4 GiB, or for a thousand times that, allocates what the file holds.
    let result = io::read(&scratch.node, descriptor, u32::MAX, Some(0)).unwrap();
    assert_eq!((result.bytes_read, result.data.as_slice()), (5, b"short".as_slice()));
    let result = io::readv(&scratch.node, descriptor, &[u32::MAX; 1000], Some(1)).unwrap();
    assert_eq!(result.bytes_read, 4);
    assert_eq!(result.buffers[0], b"hort");
    assert!(result.buffers[1..].iter().all(Vec::is_empty));

    // A whole file is read up to the limit and refused beyond it, endless devices included.
    let zero = fs::File::open("/dev/zero").unwrap();
    assert_eq!(code(&io::read_to_end(&zero, 1 << 16).unwrap_err()), "ERR_FS_FILE_TOO_LARGE");
    let file = PathOrDescriptor::Path(text("file"));
    assert_eq!(io::read_file(&scratch.node, &file, &ReadFileOptions { flag: None }).unwrap(), b"short");
}

#[test]
fn an_instance_cannot_hold_every_descriptor() {
    assert!(io::check_room(3, 4).is_ok());
    assert_eq!(io::check_room(4, 4).unwrap_err().raw_os_error(), Some(libc::EMFILE));
}

#[test]
fn errors_on_two_paths_name_both() {
    let scratch = Scratch::new("two-paths");
    scratch.file("file", "in");
    let pair = |from: &str, to: &str| {
        let (from, to) = (text(from), text(to));
        resolve::resolve_pair(
            &scratch.node,
            "rename",
            (&from, Access::Write, Links::NoFollow),
            (&to, Access::Write, Links::NoFollow),
        )
    };

    // Whichever of the two is refused.
    let error = pair("file", "/etc/passwd").unwrap_err();
    assert_eq!(error.message, "EACCES: permission denied, rename 'file' -> '/etc/passwd'");
    assert_eq!((error.path.as_deref(), error.dest.as_deref()), (Some("file"), Some("/etc/passwd")));
    let error = pair("/etc/passwd", "file").unwrap_err();
    assert_eq!(error.message, "EACCES: permission denied, rename '/etc/passwd' -> 'file'");

    let (from, to) = pair("file", "renamed").unwrap();
    assert_eq!((&from.real, &to.real), (&scratch.root("file"), &scratch.root("renamed")));
}

#[test]
fn an_open_checks_what_it_opened() {
    let scratch = Scratch::new("open-race");
    scratch.file("file", "in");
    symlink(scratch.outside("secret"), scratch.root("swapped-file")).unwrap();
    symlink(scratch.outside(""), scratch.root("swapped-directory")).unwrap();
    let open = |below: &str| scratch.node.fs_roots.open(&scratch.root(below), libc::O_RDONLY, 0);
    let errno = |below: &str| open(below).unwrap_err().raw_os_error();

    // Resolving refuses both links. Had they been put there after the check, the open would
    // still not hand out what they lead to.
    assert!(open("file").is_ok());
    assert_eq!(errno("swapped-file"), Some(libc::ELOOP));
    assert_eq!(errno("swapped-directory/secret"), Some(libc::EACCES));

    // The same check as a walk makes it, on a path it has reached.
    let reconfine = |below: &str| resolve::reconfine(&scratch.node, &scratch.root(below), Access::Read, Links::Follow);
    assert_eq!(reconfine("file").unwrap(), scratch.root("file"));
    assert_eq!(reconfine("swapped-file").unwrap_err().raw_os_error(), Some(libc::EACCES));
    assert_eq!(reconfine("swapped-directory/secret").unwrap_err().raw_os_error(), Some(libc::EACCES));
}

/// What a guest must leave exactly as it was: `outside/` and the one file in it.
fn outside_state(scratch: &Scratch) -> impl PartialEq + std::fmt::Debug {
    let (directory, secret) = (scratch.outside("").metadata().unwrap(), scratch.outside("secret").metadata().unwrap());
    let names: Vec<_> = fs::read_dir(scratch.outside("")).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    let times = (directory.mtime_nsec(), secret.mtime(), secret.mtime_nsec(), secret.ctime_nsec());
    (names, fs::read(scratch.outside("secret")).unwrap(), secret.mode(), secret.ino(), times)
}

/// Ends the attacker when the test does, however it ends.
struct Stop(Arc<AtomicBool>);

impl Drop for Stop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

#[test]
fn a_link_swapped_in_behind_the_check_leads_nowhere() {
    let scratch = Scratch::new("swap");
    scratch.file("dir/secret", "in");
    scratch.file("dir/inside-only", "");
    symlink(scratch.outside(""), scratch.root("link")).unwrap();
    let before = outside_state(&scratch);

    // The attacker: a second process with write access to the mount, which makes `dir` by turns
    // the directory the guest means and a link out of the mount, as fast as it can.
    let stop = Stop(Arc::new(AtomicBool::new(false)));
    let attacker = std::thread::spawn({
        let (stop, directory, link) = (Arc::clone(&stop.0), scratch.root("dir"), scratch.root("link"));
        move || {
            while !stop.load(Ordering::Relaxed) {
                renameat_with(CWD, &directory, CWD, &link, RenameFlags::EXCHANGE).unwrap();
            }
        }
    });

    // The guest, doing to `dir/secret` everything that would show or damage the file of that
    // name outside. Any call may fail, when it finds the link; none may reach through it.
    let node = &*scratch.node;
    let secret = PathOrDescriptor::Path(text("dir/secret"));
    let write = WriteFileOptions { flag: None, mode: None, flush: false };
    let resolve = |path: &str, links| resolve::resolve(node, &text(path), "test", Access::Write, links);
    let rename = |from: &str, to: &str| {
        let (from, to) = (&text(from), &text(to));
        let pair = (Access::Write, Links::NoFollow);
        let (from, to) = resolve::resolve_pair(node, "rename", (from, pair.0, pair.1), (to, pair.0, pair.1)).ok()?;
        fs::rename(&from.host, &to.host).ok()
    };
    let deadline = Instant::now() + Duration::from_millis(500);
    while Instant::now() < deadline {
        // stat, readFile and readdir see the mount's own files or nothing.
        let options = StatOptions { bigint: false, throw_if_no_entry: true };
        if let Ok(Some(stats)) = super::stat_path(node, &text("dir/secret"), &options, "stat", Links::Follow) {
            assert!(matches!(stats.size, Numeric::Number(size) if size == 2.0), "stat saw the file outside");
        }
        if let Ok(contents) = io::read_file(node, &secret, &ReadFileOptions { flag: None }) {
            assert_eq!(contents, b"in", "readFile read the file outside");
        }
        if let Ok(entries) =
            tree::readdir(node, &text("dir"), &ReaddirOptions { recursive: true, with_file_types: false })
        {
            let inside = |entry: &DirectoryEntry| matches!(entry, DirectoryEntry::Name(name) if name == "inside-only");
            assert!(entries.iter().any(inside), "readdir listed the directory outside");
        }

        // chmod, utimes, rename, unlink, writeFile, mkdir, rm and cp change them or nothing.
        if let Ok(path) = resolve("dir/secret", Links::Follow) {
            let _ = fs::set_permissions(&path.host, fs::Permissions::from_mode(0o600));
            let _ = sys::set_times(&path.host, 1.0, 1.0, true);
        }
        rename("dir/secret", "dir/moved");
        rename("dir/moved", "dir/secret");
        if let Ok(path) = resolve("dir/secret", Links::NoFollow) {
            let _ = fs::remove_file(&path.host);
        }
        let _ = io::write_file(node, &secret, b"in", &write, "w");
        let _ = tree::mkdir(node, &text("dir/made"), &MkdirOptions { recursive: false, mode: None });
        let _ = tree::mkdir(node, &text("dir/made/deep/er"), &MkdirOptions { recursive: true, mode: None });
        let _ = tree::rm(node, &text("dir/made"), &REMOVE_TREE);
        let _ = copy::cp(node, &text("dir"), &text("dir/../copy"), &copy_options(false));
        let _ = copy::copy_file(node, &text("dir/secret"), &text("dir/copied"), 0);
        let _ = tree::rm(node, &text("dir/copied"), &REMOVE_TREE);
    }

    drop(stop);
    attacker.join().unwrap();
    assert_eq!(outside_state(&scratch), before);
}

#[test]
fn recursive_mkdir_reports_what_is_in_the_way() {
    let scratch = Scratch::new("mkdir");
    scratch.file("file", "in");
    let mkdir = |path: &str| tree::mkdir(&scratch.node, &text(path), &MkdirOptions { recursive: true, mode: None });

    // The first directory made, as the guest names it.
    assert_eq!(mkdir("a/b/c").unwrap().as_deref(), Some("/data/a"));
    assert_eq!(mkdir("a/b/c/d").unwrap().as_deref(), Some("/data/a/b/c/d"));
    assert_eq!(mkdir("a/b").unwrap(), None);

    // A file as the path itself exists; a file as one of its parents is not a directory.
    assert_eq!(code(&mkdir("file").unwrap_err()), "EEXIST");
    assert_eq!(code(&mkdir("file/x/y").unwrap_err()), "ENOTDIR");
}

#[test]
fn created_files_honour_the_guests_umask() {
    let scratch = Scratch::new("umask");
    scratch.node.process().umask = 0o077;
    let options = WriteFileOptions { flag: None, mode: None, flush: false };
    io::write_file(&scratch.node, &PathOrDescriptor::Path(text("private")), b"x", &options, "w").unwrap();
    assert_eq!(scratch.root("private").metadata().unwrap().mode() & 0o077, 0);

    let made = tree::mkdtemp(&scratch.node, "tmp-").unwrap();
    assert_eq!(scratch.root(&made).metadata().unwrap().mode() & 0o777, 0o700);
}

#[test]
fn file_urls_may_not_hide_a_separator() {
    let encoded = resolve::written(&Path::FileUrl("file:///data/a%2Fb".into())).unwrap_err();
    assert_eq!(code(&encoded), "ERR_INVALID_FILE_URL_PATH");
    let elsewhere = resolve::written(&Path::FileUrl("file://elsewhere/data".into())).unwrap_err();
    assert_eq!(code(&elsewhere), "ERR_INVALID_FILE_URL_HOST");
    assert_eq!(resolve::written(&Path::FileUrl("file:///data/a%20b".into())).unwrap(), "/data/a b");
}

#[test]
fn a_read_only_root_cannot_be_emptied_through_read_file() {
    let scratch = Scratch::new("read-only");
    scratch.file("file", "kept");
    let roots = FsRoots::Confined(vec![Root::new("/data", scratch.root(""), true).unwrap()]);
    let node = NodeInstance::new(&InstanceTemplate::default(), roots);
    let file = PathOrDescriptor::Path(text("/data/file"));

    // `readFile` with a flag that truncates is a write, whatever the call is named.
    let error = io::read_file(&node, &file, &ReadFileOptions { flag: Some("w+".into()) }).unwrap_err();
    assert_eq!(code(&error), "EROFS");
    assert_eq!(io::read_file(&node, &file, &ReadFileOptions { flag: None }).unwrap(), b"kept");
}
