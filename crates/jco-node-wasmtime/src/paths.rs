//! Where a guest's paths lead on the host.
//!
//! Several interfaces take paths (`fs`, `sqlite`, `process.loadEnvFile`, `spawnSync`'s `cwd`,
//! `wasi` preopens, the trace log), and all of them must agree on what a path means and on what
//! the guest may reach. [`FsRoots`] is that one answer. A workload on a wasmCloud host sees
//! exactly the directories the host mounted for it (its volume mounts, which are also its WASI
//! preopens) at their mount paths, and nothing else: no `/proc`, no host configuration, no other
//! workload's files. An embedder running its own code on its own machine can lift the
//! confinement instead.
//!
//! A confined path is resolved in three steps: joined to the guest's virtual working directory
//! and normalised lexically, walked one component at a time with every symbolic link expanded
//! by hand, and mapped to the root whose mount path contains what is left. The walk is of the
//! guest's namespace: a link's target is a guest path like any other (an absolute one is what
//! the guest itself wrote with `fs.symlink('/data/x', ..)`, never a host path), so a link may
//! lead from one root into another, and one that leads out of every root (or whose target has a
//! `..` that does) is seen for what it reaches and refused.
//!
//! That check is on paths, and a second process that can write below a root could swap a
//! directory for a link between the check and the use. So nothing is done to a resolved path as
//! it stands: it is first anchored ([`FsRoots::anchor`]), which opens the directory the call
//! acts in (or the file it acts on) below the root with no link followed on the way (`openat2`
//! with `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS`), and hands back a path that starts at that open
//! descriptor: `/proc/self/fd/N/name`, which is an `*at` call on `(N, name)` spelled so that
//! every path-taking function can make it. Whatever is swapped afterwards, the call reaches what
//! was checked or fails. It needs `/proc` mounted, and fails closed without it.

use std::{
    ffi::{CString, OsStr, OsString},
    fs::File,
    io,
    ops::Deref,
    os::{
        fd::{AsFd as _, AsRawFd as _, BorrowedFd, FromRawFd as _, OwnedFd},
        unix::ffi::{OsStrExt as _, OsStringExt as _},
    },
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use rustix::fs::{CWD, FileType, Mode, OFlags, ResolveFlags};

/// How many symbolic links one path may pass through, as Linux allows.
const MAX_LINKS: usize = 40;

/// One directory a guest may reach.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Root {
    /// Where the guest sees it: an absolute, normalised path.
    pub guest: PathBuf,
    /// The host directory behind it, with every symbolic link resolved.
    pub host: PathBuf,
    /// Whether the guest may only read below it.
    pub read_only: bool,
}

impl Root {
    /// A root showing the host directory `host` at the guest path `guest`. Fails when `host`
    /// cannot be resolved to a real directory.
    pub fn new(guest: impl AsRef<Path>, host: impl AsRef<Path>, read_only: bool) -> io::Result<Self> {
        Ok(Self { guest: normalize(guest.as_ref()), host: host.as_ref().canonicalize()?, read_only })
    }
}

/// What an operation does to the path it names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Read,
    /// Creating, changing or removing: refused below a read-only root.
    Write,
}

/// Whether an operation acts on what a final symbolic link points to or on the link itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Links {
    /// `open`, `stat`, `readdir`, ...: the result has no link left in it.
    Follow,
    /// `lstat`, `readlink`, `unlink`, `rename`, `symlink`, ...: the parent is resolved and the
    /// final name kept as it is.
    NoFollow,
}

/// The part of the host filesystem an instance may reach through paths.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FsRoots {
    /// Every path means the host path of the same name: for an embedder running its own code.
    Unconfined,
    /// Only what lies below these roots; none at all refuses every path.
    Confined(Vec<Root>),
}

impl Default for FsRoots {
    /// Nothing is reachable until the host mounts something.
    fn default() -> Self {
        Self::Confined(Vec::new())
    }
}

fn denied() -> io::Error {
    io::Error::from_raw_os_error(libc::EACCES)
}

impl FsRoots {
    /// The host path behind the guest's `path`, taken relative to its working directory `cwd`.
    ///
    /// Fails with `EACCES` for a path outside every root (including one that leaves its root
    /// through `..` or a symbolic link), `EROFS` for [`Access::Write`] below a read-only root,
    /// and `ELOOP` for a chain of more than 40 links.
    pub fn resolve(&self, cwd: &Path, path: &Path, access: Access, links: Links) -> io::Result<PathBuf> {
        let roots = match self {
            // As the host itself would read it; nothing to check, so nothing is rewritten.
            FsRoots::Unconfined => return Ok(if path.is_absolute() { path.to_path_buf() } else { cwd.join(path) }),
            FsRoots::Confined(roots) => roots,
        };

        // What the path really names decides, not how it was spelled: the root is the one the
        // path ends in once its links are expanded.
        let guest = expand_links(roots, &normalize(&cwd.join(path)), links)?;
        let (root, host) = locate(roots, &guest).ok_or_else(denied)?;
        if access == Access::Write && root.read_only {
            return Err(io::Error::from_raw_os_error(libc::EROFS));
        }
        Ok(host)
    }

    /// The guest's name for the host path `host`, the inverse of [`resolve`](Self::resolve):
    /// what `realpath` and the like hand back. `None` for a path outside every root.
    pub fn guest_path(&self, host: &Path) -> Option<PathBuf> {
        let roots = match self {
            FsRoots::Unconfined => return Some(host.to_path_buf()),
            FsRoots::Confined(roots) => roots,
        };
        roots
            .iter()
            .filter_map(|root| Some((root, host.strip_prefix(&root.host).ok()?)))
            .max_by_key(|(root, _)| root.host.components().count())
            .map(|(root, below)| root.guest.join(below))
    }

    /// Pin a host path that [`resolve`](Self::resolve) returned, so that what is done to it next
    /// cannot be led elsewhere: every path-taking call made for a guest goes through here.
    ///
    /// With [`Links::Follow`] the path names something that exists and has no link left in it:
    /// that file or directory itself is held open, and the path handed back is the descriptor's.
    /// With [`Links::NoFollow`] the call acts on a name (it creates, removes, renames or inspects
    /// the entry, whatever that is): the directory holding it is held open, and the path handed
    /// back is the name in that directory. Either way the walk down from the root follows no
    /// link, so one swapped in after the check fails with `EACCES`.
    ///
    /// Unconfined, the path is handed back as it is and nothing is opened.
    pub fn anchor(&self, host: &Path, links: Links) -> io::Result<Anchored> {
        let FsRoots::Confined(roots) = self else {
            return Ok(Anchored { path: host.to_path_buf(), pin: None, links });
        };
        let (root, below) = roots
            .iter()
            .filter_map(|root| Some((root, host.strip_prefix(&root.host).ok()?)))
            .max_by_key(|(root, _)| root.host.components().count())
            .ok_or_else(denied)?;
        anchor_below(root, below, links)
    }

    /// Open a host path that [`resolve`](Self::resolve) returned, with `open(2)`'s numeric
    /// `flags`. The file may not exist yet, so it is its directory that is anchored, and a link
    /// swapped in under the name itself is refused.
    pub fn open(&self, host: &Path, flags: i32, mode: u32) -> io::Result<File> {
        self.anchor(host, Links::NoFollow)?.open(flags, mode)
    }

    /// Whether any path at all can resolve.
    pub fn is_empty(&self) -> bool {
        matches!(self, FsRoots::Confined(roots) if roots.is_empty())
    }
}

/// A host path made safe to act on by [`FsRoots::anchor`]. It is used as the [`Path`] it derefs
/// to, and for no longer than it lives: a confined one starts at a descriptor it holds open.
#[derive(Debug)]
pub struct Anchored {
    path: PathBuf,
    /// What the path starts from; nothing for an unconfined path.
    pin: Option<OwnedFd>,
    links: Links,
}

impl Anchored {
    /// A path used as it stands, with nothing held: one the host chose (a library an embedder
    /// listed, a name left to the loader's search path) and no guest path was resolved to.
    pub fn unpinned(path: PathBuf) -> Self {
        Self { path, pin: None, links: Links::Follow }
    }

    /// `open(2)` on the path. A confined name is opened as what it is, never through a link:
    /// there was none under it when the path was checked.
    pub fn open(&self, flags: i32, mode: u32) -> io::Result<File> {
        let name = self.pin.is_some() && self.links == Links::NoFollow;
        open(&self.path, if name { flags | libc::O_NOFOLLOW } else { flags }, mode)
    }
}

impl Deref for Anchored {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.path
    }
}

impl AsRef<Path> for Anchored {
    fn as_ref(&self) -> &Path {
        &self.path
    }
}

/// [`FsRoots::anchor`] for the path `below` the host directory of `root`.
fn anchor_below(root: &Root, below: &Path, links: Links) -> io::Result<Anchored> {
    // The root has no directory inside the roots to hold it: it holds itself, as `.`.
    let (directory, name) = match links {
        Links::Follow => (below, None),
        Links::NoFollow => (below.parent().unwrap_or(below), Some(below.file_name().unwrap_or(OsStr::new(".")))),
    };
    let pin = pin(&root.host, directory).map_err(|error| match error.raw_os_error() {
        // A link, or a way out, where the check saw none.
        Some(libc::ELOOP | libc::EXDEV) => denied(),
        _ => error,
    })?;
    let mut path = PathBuf::from(format!("/proc/self/fd/{}", pin.as_raw_fd()));
    path.extend(name);
    Ok(Anchored { path, pin: Some(pin), links })
}

/// Set once the kernel has said it has no `openat2` (it came with Linux 5.6), so it is asked once.
static NO_OPENAT2: AtomicBool = AtomicBool::new(false);

/// Hold open, as a path-only descriptor, what lies at `below` under the directory `root`.
/// `root` is a root's canonical host path and `below` a resolved path under it, so neither has
/// a link or a `..` in it, and none is followed: either step fails on one that has since appeared.
fn pin(root: &Path, below: &Path) -> io::Result<OwnedFd> {
    let root = descend(None, root)?;
    if below.as_os_str().is_empty() { Ok(root) } else { descend(Some(root.as_fd()), below) }
}

/// Open `path` below `from` (an absolute one from `/`) without following a link anywhere in it:
/// in one `openat2` where the kernel has it, name by name where it does not.
fn descend(from: Option<BorrowedFd<'_>>, path: &Path) -> io::Result<OwnedFd> {
    if !NO_OPENAT2.load(Ordering::Relaxed) {
        let links = ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_MAGICLINKS;
        let (directory, resolve) = from.map_or((CWD, links), |from| (from, links | ResolveFlags::BENEATH));
        match rustix::fs::openat2(directory, path, OFlags::PATH | OFlags::CLOEXEC, Mode::empty(), resolve) {
            Err(rustix::io::Errno::NOSYS) => NO_OPENAT2.store(true, Ordering::Relaxed),
            // A sandbox that filters system calls may answer this way for one it does not know.
            Err(rustix::io::Errno::PERM) => {}
            opened => return Ok(opened?),
        }
    }
    walk(from, path)
}

/// [`descend`] without `openat2`: each name is opened in the directory before it, as itself and
/// not as what it may link to, and a link is refused the way `openat2` refuses it.
fn walk(from: Option<BorrowedFd<'_>>, path: &Path) -> io::Result<OwnedFd> {
    let flags = OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut reached = match from {
        Some(from) => from.try_clone_to_owned()?,
        None => rustix::fs::open("/", flags | OFlags::DIRECTORY, Mode::empty())?,
    };
    for component in path.components() {
        match component {
            Component::RootDir if from.is_none() => {}
            Component::Normal(name) => {
                let next = rustix::fs::openat(&reached, name, flags, Mode::empty())?;
                if FileType::from_raw_mode(rustix::fs::fstat(&next)?.st_mode) == FileType::Symlink {
                    return Err(io::Error::from_raw_os_error(libc::ELOOP));
                }
                reached = next;
            }
            // `..` and the like: what `RESOLVE_BENEATH` answers for a path that would leave.
            _ => return Err(io::Error::from_raw_os_error(libc::EXDEV)),
        }
    }
    Ok(reached)
}

/// `open(2)` with numeric flags, which `std::fs::OpenOptions` cannot express.
fn open(path: &Path, flags: i32, mode: u32) -> io::Result<File> {
    let path = CString::new(path.as_os_str().as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `path` is a valid NUL-terminated string; `open` reads nothing else.
    let descriptor = unsafe { libc::open(path.as_ptr(), flags | libc::O_CLOEXEC, mode as libc::c_uint) };
    if descriptor < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `open` just returned this descriptor and nothing else owns it.
    Ok(unsafe { File::from_raw_fd(descriptor) })
}

/// `path` made absolute against `/` with `.`, `..` and repeated separators removed, without
/// looking at the filesystem. `..` at the root stays at the root.
pub fn normalize(path: &Path) -> PathBuf {
    let mut normal = PathBuf::from("/");
    for component in path.components() {
        match component {
            Component::Normal(name) => normal.push(name),
            Component::ParentDir => {
                normal.pop();
            }
            Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
        }
    }
    normal
}

/// The root the link-free guest path `guest` lies in, and the host path behind it. The most
/// specific mount wins, as nested mounts shadow their parents.
fn locate<'a>(roots: &'a [Root], guest: &Path) -> Option<(&'a Root, PathBuf)> {
    roots
        .iter()
        .filter_map(|root| Some((root, guest.strip_prefix(&root.guest).ok()?)))
        .max_by_key(|(root, _)| root.guest.components().count())
        .map(|(root, below)| {
            (root, if below.as_os_str().is_empty() { root.host.clone() } else { root.host.join(below) })
        })
}

/// Walk the guest path `guest` from `/`, replacing every symbolic link met on the way by its
/// target, and return the resulting link-free guest path. A target is a guest path too: an
/// absolute one starts again from the guest's `/`, not the host's. Components that do not exist
/// yet are kept as written (nothing can be a link there), as are those above every root, which
/// exist only as the way to the mounts. With [`Links::NoFollow`] the final component is not
/// expanded.
fn expand_links(roots: &[Root], guest: &Path, links: Links) -> io::Result<PathBuf> {
    let mut resolved = PathBuf::from("/");
    // Components still to walk, next one last.
    let mut pending: Vec<OsString> = guest.components().rev().map(|part| part.as_os_str().to_owned()).collect();
    let mut followed = 0;

    while let Some(part) = pending.pop() {
        match Path::new(&part).components().next() {
            Some(Component::RootDir) => resolved = PathBuf::from("/"),
            Some(Component::ParentDir) => {
                resolved.pop();
            }
            Some(Component::Normal(name)) => {
                let candidate = resolved.join(name);
                let keep_link = links == Links::NoFollow && pending.is_empty();
                let behind = if keep_link { None } else { locate(roots, &candidate) };
                // Everything before the name has been walked and is link-free, so the name is
                // read where the walk stands, not wherever a path swapped since would lead.
                let target = behind.and_then(|(root, host)| {
                    let name = anchor_below(root, host.strip_prefix(&root.host).ok()?, Links::NoFollow).ok()?;
                    std::fs::read_link(name).ok()
                });
                match target {
                    None => resolved = candidate,
                    Some(target) => {
                        followed += 1;
                        if followed > MAX_LINKS {
                            return Err(io::Error::from_raw_os_error(libc::ELOOP));
                        }
                        pending.extend(target.components().rev().map(|part| part.as_os_str().to_owned()));
                    }
                }
            }
            Some(Component::CurDir | Component::Prefix(_)) | None => {}
        }
    }
    Ok(resolved)
}

/// The path a `file:` URL names: the host part dropped, percent escapes decoded. `None` when the
/// text is not a `file:` URL, or names another machine (Node's `ERR_INVALID_FILE_URL_HOST`).
pub fn from_file_url(url: &str) -> Option<OsString> {
    let rest = url.strip_prefix("file://")?;
    let (host, path) = rest.split_at(rest.find('/')?);
    if !host.is_empty() && host != "localhost" {
        return None;
    }
    Some(OsString::from_vec(percent_decode(path)))
}

/// Decode `%XX` escapes; anything that is not one is kept as written.
pub fn percent_decode(text: &str) -> Vec<u8> {
    let hex = |byte: u8| char::from(byte).to_digit(16).map(|digit| digit as u8);
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let escape = bytes.get(index + 1).zip(bytes.get(index + 2));
        match (bytes[index], escape.and_then(|(high, low)| hex(*high).zip(hex(*low)))) {
            (b'%', Some((high, low))) => {
                out.push(high << 4 | low);
                index += 3;
            }
            (byte, _) => {
                out.push(byte);
                index += 1;
            }
        }
    }
    out
}

/// The host path an open descriptor refers to, as the kernel names it.
pub(crate) fn of_descriptor(descriptor: std::os::fd::RawFd) -> io::Result<PathBuf> {
    std::fs::read_link(format!("/proc/self/fd/{descriptor}"))
}

/// A path as text for an error message.
pub fn shown(path: &OsStr) -> String {
    String::from_utf8_lossy(path.as_bytes()).into_owned()
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    /// A scratch directory holding `root/` (the mount) and `outside/` (the rest of the host).
    struct Scratch {
        base: PathBuf,
    }

    impl Scratch {
        fn new(name: &str) -> Self {
            let base = std::env::temp_dir().join(format!("jco-node-paths-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&base);
            std::fs::create_dir_all(base.join("root/sub")).unwrap();
            std::fs::create_dir_all(base.join("outside")).unwrap();
            std::fs::write(base.join("root/file"), b"in").unwrap();
            std::fs::write(base.join("outside/secret"), b"out").unwrap();
            Self { base: base.canonicalize().unwrap() }
        }

        fn roots(&self, read_only: bool) -> FsRoots {
            FsRoots::Confined(vec![Root::new("/data", self.base.join("root"), read_only).unwrap()])
        }

        /// `root/` at `/data` and, read-only, `outside/` at `/other`.
        fn two_roots(&self) -> FsRoots {
            let data = Root::new("/data", self.base.join("root"), false).unwrap();
            let other = Root::new("/other", self.base.join("outside"), true).unwrap();
            FsRoots::Confined(vec![data, other])
        }

        fn resolve(&self, path: &str, links: Links) -> io::Result<PathBuf> {
            self.roots(false).resolve(Path::new("/data"), Path::new(path), Access::Read, links)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    fn errno(result: io::Result<PathBuf>) -> Option<i32> {
        result.err().and_then(|error| error.raw_os_error())
    }

    #[test]
    fn normalizes_without_the_filesystem() {
        assert_eq!(normalize(Path::new("/a/./b//../c")), Path::new("/a/c"));
        assert_eq!(normalize(Path::new("/../../etc")), Path::new("/etc"));
        assert_eq!(normalize(Path::new("relative/x")), Path::new("/relative/x"));
    }

    #[test]
    fn maps_guest_paths_into_the_root() {
        let scratch = Scratch::new("maps");
        let root = scratch.base.join("root");
        assert_eq!(scratch.resolve("/data/file", Links::Follow).unwrap(), root.join("file"));
        // Relative paths start at the virtual working directory, and need not exist yet.
        assert_eq!(scratch.resolve("sub/new.txt", Links::Follow).unwrap(), root.join("sub/new.txt"));
        assert_eq!(scratch.resolve("sub/../file", Links::Follow).unwrap(), root.join("file"));
    }

    #[test]
    fn refuses_paths_outside_every_root() {
        let scratch = Scratch::new("outside");
        assert_eq!(errno(scratch.resolve("/etc/passwd", Links::Follow)), Some(libc::EACCES));
        assert_eq!(errno(scratch.resolve("/proc/self/environ", Links::Follow)), Some(libc::EACCES));
        // `..` cannot climb out of the mount, however it is spelled.
        assert_eq!(errno(scratch.resolve("../outside/secret", Links::Follow)), Some(libc::EACCES));
        assert_eq!(errno(scratch.resolve("/data/sub/../../outside/secret", Links::Follow)), Some(libc::EACCES));
        // The host's own name for the mount means nothing to the guest.
        let host = scratch.base.join("root/file");
        assert_eq!(errno(scratch.resolve(host.to_str().unwrap(), Links::Follow)), Some(libc::EACCES));
    }

    #[test]
    fn refuses_symlinks_that_leave_the_root() {
        let scratch = Scratch::new("links");
        let root = scratch.base.join("root");
        symlink(scratch.base.join("outside"), root.join("abs")).unwrap();
        symlink("../outside/secret", root.join("rel")).unwrap();
        symlink("../../outside", root.join("sub/up")).unwrap();
        symlink(scratch.base.join("outside/not-there-yet"), root.join("dangling")).unwrap();
        symlink("file", root.join("inside")).unwrap();

        assert_eq!(errno(scratch.resolve("abs/secret", Links::Follow)), Some(libc::EACCES));
        assert_eq!(errno(scratch.resolve("rel", Links::Follow)), Some(libc::EACCES));
        assert_eq!(errno(scratch.resolve("sub/up/secret", Links::Follow)), Some(libc::EACCES));
        // Creating through a dangling link would write outside the root.
        assert_eq!(errno(scratch.resolve("dangling", Links::Follow)), Some(libc::EACCES));
        // A link that stays inside resolves to what it names.
        assert_eq!(scratch.resolve("inside", Links::Follow).unwrap(), root.join("file"));
    }

    #[test]
    fn absolute_link_targets_are_guest_paths() {
        let scratch = Scratch::new("guest-links");
        let root = scratch.base.join("root");
        symlink("/data/file", root.join("to-file")).unwrap();
        symlink("/data/sub", root.join("to-dir")).unwrap();
        symlink("/data/sub/../to-file", root.join("chained")).unwrap();
        symlink("/", root.join("slash")).unwrap();
        symlink("/etc/passwd", root.join("to-etc")).unwrap();
        symlink(root.join("file"), root.join("host-name")).unwrap();

        // What the guest's own `fs.symlink('/data/file', ..)` made leads where the guest meant.
        assert_eq!(scratch.resolve("to-file", Links::Follow).unwrap(), root.join("file"));
        assert_eq!(scratch.resolve("to-dir/new.txt", Links::Follow).unwrap(), root.join("sub/new.txt"));
        assert_eq!(scratch.resolve("chained", Links::Follow).unwrap(), root.join("file"));
        assert_eq!(scratch.resolve("slash/data/file", Links::Follow).unwrap(), root.join("file"));

        // A target outside every root is refused, and it is never read as a host path: the
        // host's `/etc`, and the host's own name for a file inside the mount, are both nowhere.
        assert_eq!(errno(scratch.resolve("to-etc", Links::Follow)), Some(libc::EACCES));
        assert_eq!(errno(scratch.resolve("slash", Links::Follow)), Some(libc::EACCES));
        assert_eq!(errno(scratch.resolve("slash/etc/passwd", Links::Follow)), Some(libc::EACCES));
        assert_eq!(errno(scratch.resolve("host-name", Links::Follow)), Some(libc::EACCES));
    }

    #[test]
    fn a_link_into_another_root_takes_that_roots_rules() {
        let scratch = Scratch::new("two-roots");
        let (root, roots) = (scratch.base.join("root"), scratch.two_roots());
        symlink("/other/secret", root.join("absolute")).unwrap();
        symlink("../other/secret", root.join("relative")).unwrap();
        let resolve = |path, access| roots.resolve(Path::new("/data"), Path::new(path), access, Links::Follow);

        for link in ["absolute", "relative"] {
            assert_eq!(resolve(link, Access::Read).unwrap(), scratch.base.join("outside/secret"), "{link}");
            assert_eq!(errno(resolve(link, Access::Write)), Some(libc::EROFS), "{link}");
        }
        // The same relative link with nothing mounted where it leads is refused.
        assert_eq!(errno(scratch.resolve("relative", Links::Follow)), Some(libc::EACCES));
    }

    #[test]
    fn no_follow_keeps_the_final_link_but_not_the_ones_before_it() {
        let scratch = Scratch::new("nofollow");
        let root = scratch.base.join("root");
        symlink(scratch.base.join("outside"), root.join("abs")).unwrap();

        // The link itself lives in the root, so it may be inspected or removed.
        assert_eq!(scratch.resolve("abs", Links::NoFollow).unwrap(), root.join("abs"));
        assert_eq!(errno(scratch.resolve("abs/secret", Links::NoFollow)), Some(libc::EACCES));
    }

    #[test]
    fn an_anchor_follows_no_link_that_the_check_did_not_see() {
        let scratch = Scratch::new("anchor");
        let (root, roots) = (scratch.base.join("root"), scratch.roots(false));
        symlink(scratch.base.join("outside"), root.join("swapped")).unwrap();
        symlink("file", root.join("inside")).unwrap();
        let errno =
            |below: &str, links| roots.anchor(&root.join(below), links).err().and_then(|error| error.raw_os_error());

        // What is there is reached through its descriptor, and a name through its directory's.
        assert_eq!(std::fs::read(roots.anchor(&root.join("file"), Links::Follow).unwrap()).unwrap(), b"in");
        let name = roots.anchor(&root.join("sub/new"), Links::NoFollow).unwrap();
        assert!(name.starts_with("/proc/self/fd") && name.ends_with("new"), "{name:?}");
        std::fs::write(&name, b"made").unwrap();
        assert_eq!(std::fs::read(root.join("sub/new")).unwrap(), b"made");
        // The root is a name in itself, and a link is a name like any other.
        assert!(std::fs::symlink_metadata(roots.anchor(&root, Links::NoFollow).unwrap()).unwrap().is_dir());
        assert!(roots.anchor(&root.join("swapped"), Links::NoFollow).is_ok());

        // A resolved path has no link in it, so one met now (even one that stays inside) was
        // put there after the check; and no spelling leaves the root.
        for links in [Links::Follow, Links::NoFollow] {
            assert_eq!(errno("swapped/secret", links), Some(libc::EACCES));
            assert_eq!(errno("inside/x", links), Some(libc::EACCES));
            assert_eq!(errno("../outside/secret", links), Some(libc::EACCES));
            assert_eq!(errno("missing/x", links), Some(libc::ENOENT));
        }
        assert_eq!(errno("swapped", Links::Follow), Some(libc::EACCES));
        assert_eq!(errno("missing", Links::Follow), Some(libc::ENOENT));
        let outside = roots.anchor(&scratch.base.join("outside/secret"), Links::Follow);
        assert_eq!(outside.unwrap_err().raw_os_error(), Some(libc::EACCES));

        // Unconfined, a path is what it was.
        let plain = FsRoots::Unconfined.anchor(Path::new("/etc/../x"), Links::Follow).unwrap();
        assert_eq!(&*plain, Path::new("/etc/../x"));
    }

    #[test]
    fn the_walk_for_kernels_without_openat2_refuses_the_same() {
        let scratch = Scratch::new("walk");
        let root = scratch.base.join("root");
        symlink(scratch.base.join("outside"), root.join("swapped")).unwrap();
        let errno = |opened: io::Result<OwnedFd>| opened.err().and_then(|error| error.raw_os_error());

        let directory = walk(None, &root).unwrap();
        let cases = [
            ("file", None),
            ("sub", None),
            ("swapped", Some(libc::ELOOP)),
            ("swapped/secret", Some(libc::ELOOP)),
            ("../outside", Some(libc::EXDEV)),
            ("/etc", Some(libc::EXDEV)),
            ("missing", Some(libc::ENOENT)),
            ("file/x", Some(libc::ENOTDIR)),
        ];
        for (below, expected) in cases {
            assert_eq!(errno(walk(Some(directory.as_fd()), Path::new(below))), expected, "{below}");
            assert_eq!(errno(descend(Some(directory.as_fd()), Path::new(below))), expected, "{below}");
        }
        // The way to the root is walked from `/`, and may not pass through a link either.
        assert_eq!(errno(walk(None, &root.join("swapped/secret"))), Some(libc::ELOOP));
    }

    #[test]
    fn link_loops_end() {
        let scratch = Scratch::new("loop");
        let root = scratch.base.join("root");
        symlink("b", root.join("a")).unwrap();
        symlink("a", root.join("b")).unwrap();
        assert_eq!(errno(scratch.resolve("a", Links::Follow)), Some(libc::ELOOP));
    }

    #[test]
    fn read_only_roots_refuse_writes() {
        let scratch = Scratch::new("readonly");
        let roots = scratch.roots(true);
        let resolve = |access| roots.resolve(Path::new("/"), Path::new("/data/file"), access, Links::Follow);
        assert!(resolve(Access::Read).is_ok());
        assert_eq!(errno(resolve(Access::Write)), Some(libc::EROFS));
    }

    #[test]
    fn nothing_resolves_without_roots_and_everything_unconfined() {
        let none = FsRoots::default();
        assert!(none.is_empty());
        assert_eq!(
            errno(none.resolve(Path::new("/"), Path::new("/tmp"), Access::Read, Links::Follow)),
            Some(libc::EACCES)
        );

        let all = FsRoots::Unconfined;
        let resolve = |path| all.resolve(Path::new("/work"), Path::new(path), Access::Write, Links::Follow).unwrap();
        assert_eq!(resolve("/etc/../x"), Path::new("/etc/../x"));
        assert_eq!(resolve("x"), Path::new("/work/x"));
    }

    #[test]
    fn file_urls_decode_to_paths() {
        assert_eq!(from_file_url("file:///tmp/a%20b").unwrap(), "/tmp/a b");
        assert_eq!(from_file_url("file://localhost/tmp/x").unwrap(), "/tmp/x");
        assert_eq!(from_file_url("file://elsewhere/tmp/x"), None);
        assert_eq!(from_file_url("/tmp/x"), None);
        // A sign is not a hex digit, and a truncated escape is literal text.
        assert_eq!(percent_decode("%+f%4"), b"%+f%4");
    }
}
