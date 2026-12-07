//! The SQLite VFS an instance's connections open their files through.
//!
//! SQLite opens files by name on its own: the database, its journal and write-ahead log, and
//! whatever SQL attaches (`ATTACH`, `VACUUM INTO`). An authorizer can refuse such a name but not
//! change it, so the mapping from the guest's names to host files is done where SQLite asks for
//! it, in a VFS. Each instance with an open connection has one registered, a shim over the
//! platform's default VFS:
//!
//! - `xFullPathname` is where SQLite turns a name it was given into the path it then opens. The
//!   shim resolves the guest's name there through [`NodeInstance::host_path`]: against the guest's
//!   working directory, inside its roots, with every symbolic link expanded.
//! - `xOpen`, `xDelete` and `xAccess` get paths SQLite derived from that one (`-journal`, `-wal`),
//!   or read out of a journal file, which a guest with `fs` can write as it likes. Each is
//!   checked to be a host path the guest's own name for it resolves to, so a journal that is a
//!   link, or that names a file outside the roots, reaches nothing. Below a read-only root the
//!   database opens read-only, as SQLite opens one on a read-only filesystem, and nothing is
//!   created or deleted.
//! - A path that passed is then anchored ([`FsRoots::anchor`]) and the default VFS is given the
//!   anchored path, not the one that was checked: a directory swapped for a link in between
//!   leads SQLite nowhere. A file is opened and deleted as a name in its directory, held open
//!   (the default VFS opens no link under that name: it passes `O_NOFOLLOW`), and looked for
//!   (`xAccess`) as the file itself, held. An open file keeps its directory held until it is
//!   closed, which is what makes the `-shm` file of a write-ahead log land beside its database
//!   although the default VFS opens it by itself: see [`file`].
//! - Everything else (loading, randomness, the clock) is the default VFS's.
//!
//! The paths SQLite itself sees, keeps and reports stay the host paths `xFullPathname` made:
//! they are names (the key of a shared cache, what `location` maps back to the guest's), and
//! no file is reached by one.
//!
//! What stays outside the roots: temporary files (a statement journal, a transient index,
//! `temp` tables that outgrow memory). They have no name; the default VFS creates each in the
//! host's temporary directory under a random one, exclusively and through no link, and unlinks
//! it at once, so a guest can neither name one nor find one. They are bounded by nothing but
//! that directory's free space. And each open database, journal and log costs the host one
//! more descriptor than the file itself, for the directory it is held in.
//!
//! An embedder's unconfined instance has none of this: its names are the host's, and go to the
//! default VFS as they are.
//!
//! A VFS per instance is also what keeps SQLite's process-wide shared cache per instance: SQLite
//! shares a cache between connections naming the same database through the same VFS, so
//! `file::memory:?cache=shared` is one database for an instance's connections and another for
//! every other instance.

mod file;

use std::{
    cell::UnsafeCell,
    collections::HashMap,
    ffi::{CStr, CString, OsStr, c_char, c_int, c_void},
    io,
    os::unix::ffi::OsStrExt as _,
    path::Path,
    ptr,
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicU64, Ordering},
    },
};

use libsqlite3_sys as ffi;

use self::file::Held;
use super::error::{c_string, failure};
use crate::{
    bindings::jco::node::sqlite::Error,
    paths::{Access, Anchored, FsRoots, Links},
    state::{NodeInstance, lock},
};

/// One instance's registered VFS. Connections share it, and the last one to close unregisters it.
#[repr(C)]
pub(super) struct Vfs {
    /// What SQLite is handed. It comes first, so SQLite's pointer to it is a pointer to the
    /// whole, and sits in a cell because SQLite links registered VFSes through `pNext`.
    raw: UnsafeCell<ffi::sqlite3_vfs>,
    /// The platform's VFS, which does the work. Registered for the life of the process.
    base: *mut ffi::sqlite3_vfs,
    /// `raw.zName` points into this.
    name: CString,
    /// Where, in a file, the shim's pointer follows the default VFS's own file.
    slot: usize,
    node: Arc<NodeInstance>,
}

// SAFETY: `raw` is written only by SQLite, under its own mutex; `base` is SQLite's static default
// VFS, whose methods are thread-safe; the rest is `Send + Sync` already.
unsafe impl Send for Vfs {}
// SAFETY: as above.
unsafe impl Sync for Vfs {}

/// The live VFS of each instance, by the address of its state (which the VFS keeps alive).
fn registry() -> &'static Mutex<HashMap<usize, Weak<Vfs>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<usize, Weak<Vfs>>>> = OnceLock::new();
    REGISTRY.get_or_init(Mutex::default)
}

impl Vfs {
    /// The VFS of `node`'s connections, registered on first use.
    pub(super) fn of(node: &Arc<NodeInstance>) -> Result<Arc<Self>, Error> {
        static NEXT: AtomicU64 = AtomicU64::new(0);

        let key = Arc::as_ptr(node) as usize;
        let mut registered = lock(registry());
        if let Some(vfs) = registered.get(&key).and_then(Weak::upgrade) {
            return Ok(vfs);
        }
        // SAFETY: a null name asks for the default VFS; SQLite initializes itself first.
        let base = unsafe { ffi::sqlite3_vfs_find(ptr::null()) };
        if base.is_null() {
            return Err(failure(ffi::SQLITE_ERROR, "SQLite has no default VFS"));
        }
        // SAFETY: a registered VFS is valid, and SQLite changes only its `pNext`, not read here.
        let (version, file_size, max_pathname) = unsafe { ((*base).iVersion, (*base).szOsFile, (*base).mxPathname) };
        let name = c_string(&format!("jco-node-{}", NEXT.fetch_add(1, Ordering::Relaxed)))?;
        let slot = file::slot(file_size);
        let raw = ffi::sqlite3_vfs {
            // Version 3 adds system-call overrides, which are the process's and not a guest's.
            iVersion: version.min(2),
            // Files are the default VFS's own, with room after each for what the shim holds.
            szOsFile: file::size(slot),
            mxPathname: max_pathname,
            pNext: ptr::null_mut(),
            zName: name.as_ptr(),
            pAppData: ptr::null_mut(),
            xOpen: Some(open),
            xDelete: Some(delete),
            xAccess: Some(access),
            xFullPathname: Some(full_pathname),
            xDlOpen: Some(dl_open),
            xDlError: Some(dl_error),
            xDlSym: Some(dl_sym),
            xDlClose: Some(dl_close),
            xRandomness: Some(randomness),
            xSleep: Some(sleep),
            xCurrentTime: Some(current_time),
            xGetLastError: Some(get_last_error),
            xCurrentTimeInt64: (version >= 2).then_some(current_time_int64),
            xSetSystemCall: None,
            xGetSystemCall: None,
            xNextSystemCall: None,
        };
        let vfs = Arc::new(Self { raw: UnsafeCell::new(raw), base, name, slot, node: Arc::clone(node) });
        // SAFETY: the VFS is complete, and stays at this address until `drop` unregisters it.
        let status = unsafe { ffi::sqlite3_vfs_register(vfs.raw.get(), 0) };
        if status != ffi::SQLITE_OK {
            return Err(failure(status, "SQLite refused the instance's VFS"));
        }
        registered.insert(key, Arc::downgrade(&vfs));
        Ok(vfs)
    }

    /// The name to open a connection with.
    pub(super) fn name(&self) -> &CStr {
        &self.name
    }

    fn confined(&self) -> bool {
        self.node.fs_roots != FsRoots::Unconfined
    }

    /// Whether SQLite may touch the host path `host` for `access`: only if it is where the
    /// guest's own name for it leads. That holds for everything derived from a path
    /// `full_pathname` produced, and fails for a link (which resolves elsewhere or nowhere), for
    /// a path outside the roots, and for writing below a read-only root (`EROFS`).
    fn check(&self, host: &CStr, access: Access) -> io::Result<()> {
        if !self.confined() {
            return Ok(());
        }
        let denied = || io::Error::from_raw_os_error(libc::EACCES);
        let host = Path::new(OsStr::from_bytes(host.to_bytes()));
        let guest = self.node.fs_roots.guest_path(host).ok_or_else(denied)?;
        let resolved = self.node.fs_roots.resolve(Path::new("/"), &guest, access, Links::Follow)?;
        if resolved == host { Ok(()) } else { Err(denied()) }
    }

    /// The host path `host`, which passed [`check`](Self::check) for `access`, anchored: what
    /// the default VFS is then given in its place.
    fn anchored(&self, host: &CStr, access: Access, links: Links) -> io::Result<(Anchored, CString)> {
        self.check(host, access)?;
        let anchored = self.node.fs_roots.anchor(Path::new(OsStr::from_bytes(host.to_bytes())), links)?;
        let name = CString::new(anchored.as_os_str().as_bytes())?;
        Ok((anchored, name))
    }
}

impl Drop for Vfs {
    fn drop(&mut self) {
        // No connection is left to use it: each holds the VFS it was opened with.
        // SAFETY: registered in `of`, unregistered once.
        unsafe { ffi::sqlite3_vfs_unregister(self.raw.get()) };
        // The instance may have a new VFS by now, which stays.
        let key = Arc::as_ptr(&self.node) as usize;
        let mut registered = lock(registry());
        if registered.get(&key).is_some_and(|vfs| vfs.strong_count() == 0) {
            registered.remove(&key);
        }
    }
}

/// The shim SQLite is calling into.
///
/// # Safety
/// `vfs` must be the pointer SQLite was given by [`Vfs::of`], which every callback's is, and the
/// shim must still be registered or in use by an open connection.
unsafe fn shim<'a>(vfs: *mut ffi::sqlite3_vfs) -> &'a Vfs {
    // SAFETY: `raw` is the first field of a `repr(C)` struct (and a cell is laid out as what it
    // holds), so the pointers coincide; the `Arc` behind it outlives every use by SQLite.
    unsafe { &*vfs.cast::<Vfs>() }
}

/// SQLite asks for the path it will open for `name`, a database as the guest named it: this is
/// where a guest path becomes a host path.
unsafe extern "C" fn full_pathname(
    vfs: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    size: c_int,
    out: *mut c_char,
) -> c_int {
    // SAFETY: SQLite calls this with the registered shim and a NUL-terminated name.
    let (shim, name) = unsafe { (shim(vfs), CStr::from_ptr(name)) };
    // Whether the file may be written is decided when it is opened, with the open's flags.
    let host = shim.node.host_path(OsStr::from_bytes(name.to_bytes()), Access::Read, Links::Follow);
    let Some(host) = host.ok().and_then(|host| CString::new(host.into_os_string().into_encoded_bytes()).ok()) else {
        return ffi::SQLITE_CANTOPEN;
    };
    // SAFETY: the default VFS's method, given its own VFS, a NUL-terminated path and SQLite's
    // buffer of `size` bytes. It makes the path canonical, as SQLite reports it.
    match unsafe { (*shim.base).xFullPathname } {
        Some(base) => unsafe { base(shim.base, host.as_ptr(), size, out) },
        None => ffi::SQLITE_CANTOPEN,
    }
}

unsafe extern "C" fn open(
    vfs: *mut ffi::sqlite3_vfs,
    name: ffi::sqlite3_filename,
    file: *mut ffi::sqlite3_file,
    flags: c_int,
    out_flags: *mut c_int,
) -> c_int {
    // SAFETY: SQLite calls this with the registered shim.
    let shim = unsafe { shim(vfs) };
    let refuse = || {
        // SAFETY: SQLite allocated `file`; a file without methods is one it must not close.
        unsafe { (*file).pMethods = ptr::null() };
        ffi::SQLITE_CANTOPEN
    };
    // SAFETY: the default VFS always has an `xOpen`.
    let Some(base) = (unsafe { (*shim.base).xOpen }) else { return refuse() };
    // A temporary file has no name: the default VFS makes one up in the host's own directory.
    // And an unconfined instance's names are the host's.
    if name.is_null() || !shim.confined() {
        // SAFETY: the default VFS's method with its own VFS and SQLite's arguments; `file` is
        // at least the size the default VFS asks for.
        return unsafe { base(shim.base, name, file, flags, out_flags) };
    }

    // SAFETY: SQLite passes a NUL-terminated name.
    let host = unsafe { CStr::from_ptr(name) };
    let writes = flags & (ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE | ffi::SQLITE_OPEN_DELETEONCLOSE);
    let access = if writes == 0 { Access::Read } else { Access::Write };
    let mut flags = flags;
    // The file may not exist yet, so it is its directory that is held, and the file a name in it.
    let directory = match shim.anchored(host, access, Links::NoFollow) {
        Ok((directory, _)) => directory,
        // A file below a read-only root that exists opens read-only whatever was asked for,
        // the way the default VFS itself falls back on a read-only filesystem, and SQLite
        // then treats the database as read-only. Nothing is created there.
        Err(error)
            if error.raw_os_error() == Some(libc::EROFS)
                && flags & (ffi::SQLITE_OPEN_DELETEONCLOSE | ffi::SQLITE_OPEN_EXCLUSIVE) == 0 =>
        {
            flags = (flags & !writes) | ffi::SQLITE_OPEN_READONLY;
            match shim.anchored(host, Access::Read, Links::NoFollow) {
                Ok((directory, _)) => directory,
                Err(_) => return refuse(),
            }
        }
        Err(_) => return refuse(),
    };
    // SAFETY: `name` is SQLite's, with its parameters after it when it was opened as a URI.
    let held = unsafe { Held::new(directory, name, flags & ffi::SQLITE_OPEN_URI != 0) };
    // SAFETY: the default VFS's method with its own VFS, a name that `held` keeps valid for as
    // long as the file is open (`keep`), and `file`, which has the size this shim declares.
    let opened = unsafe {
        let status = base(shim.base, held.name().as_ptr(), file, flags, out_flags);
        file::keep(file, shim.slot, held).then_some(status)
    };
    opened.unwrap_or_else(refuse)
}

unsafe extern "C" fn delete(vfs: *mut ffi::sqlite3_vfs, name: *const c_char, sync_directory: c_int) -> c_int {
    // SAFETY: SQLite calls this with the registered shim and a NUL-terminated name.
    let (shim, host) = unsafe { (shim(vfs), CStr::from_ptr(name)) };
    // SAFETY: reading a method of the default VFS.
    let Some(base) = (unsafe { (*shim.base).xDelete }) else { return ffi::SQLITE_IOERR_DELETE };
    if !shim.confined() {
        // SAFETY: the default VFS's method with its own VFS and SQLite's arguments.
        return unsafe { base(shim.base, name, sync_directory) };
    }
    // The name is removed from the directory it was checked in, held meanwhile.
    match shim.anchored(host, Access::Write, Links::NoFollow) {
        // SAFETY: as above, with the anchored name, which outlives the call.
        Ok((_held, name)) => unsafe { base(shim.base, name.as_ptr(), sync_directory) },
        Err(error) if error.kind() == io::ErrorKind::NotFound => ffi::SQLITE_IOERR_DELETE_NOENT,
        Err(_) => ffi::SQLITE_IOERR_DELETE,
    }
}

unsafe extern "C" fn access(
    vfs: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    flags: c_int,
    result: *mut c_int,
) -> c_int {
    // SAFETY: SQLite calls this with the registered shim and a NUL-terminated name.
    let (shim, host) = unsafe { (shim(vfs), CStr::from_ptr(name)) };
    let wanted = if flags == ffi::SQLITE_ACCESS_READWRITE { Access::Write } else { Access::Read };
    // SAFETY: reading a method of the default VFS.
    let base = unsafe { (*shim.base).xAccess };
    if !shim.confined()
        && let Some(base) = base
    {
        // SAFETY: the default VFS's method with its own VFS and SQLite's arguments.
        return unsafe { base(shim.base, name, flags, result) };
    }
    // The default VFS follows a link under the name it is asked about. It is asked about the
    // file itself, held, which is there and no link or is not held at all.
    match (base, shim.anchored(host, wanted, Links::Follow)) {
        // SAFETY: as above, with the anchored name, which outlives the call.
        (Some(base), Ok((_held, name))) => unsafe { base(shim.base, name.as_ptr(), flags, result) },
        // What the guest may not reach is, to SQLite, not there.
        _ => {
            // SAFETY: SQLite passes a valid out-pointer.
            unsafe { *result = 0 };
            ffi::SQLITE_OK
        }
    }
}

// ---- The rest is the default VFS's, called with its own VFS pointer ----------------------------

unsafe extern "C" fn dl_open(vfs: *mut ffi::sqlite3_vfs, path: *const c_char) -> *mut c_void {
    // SAFETY: the registered shim; SQLite's arguments go to the default VFS unchanged. The path
    // is one `path::library` resolved, behind the `ffi` grant.
    unsafe {
        let base = shim(vfs).base;
        (*base).xDlOpen.map_or(ptr::null_mut(), |method| method(base, path))
    }
}

unsafe extern "C" fn dl_error(vfs: *mut ffi::sqlite3_vfs, size: c_int, message: *mut c_char) {
    // SAFETY: as in `dl_open`.
    unsafe {
        let base = shim(vfs).base;
        if let Some(method) = (*base).xDlError {
            method(base, size, message);
        }
    }
}

/// What `xDlSym` returns: SQLite's stand-in type for any function in a library.
type Symbol = Option<unsafe extern "C" fn(*mut ffi::sqlite3_vfs, *mut c_void, *const c_char)>;

unsafe extern "C" fn dl_sym(vfs: *mut ffi::sqlite3_vfs, library: *mut c_void, symbol: *const c_char) -> Symbol {
    // SAFETY: as in `dl_open`.
    unsafe {
        let base = shim(vfs).base;
        (*base).xDlSym.and_then(|method| method(base, library, symbol))
    }
}

unsafe extern "C" fn dl_close(vfs: *mut ffi::sqlite3_vfs, library: *mut c_void) {
    // SAFETY: as in `dl_open`.
    unsafe {
        let base = shim(vfs).base;
        if let Some(method) = (*base).xDlClose {
            method(base, library);
        }
    }
}

unsafe extern "C" fn randomness(vfs: *mut ffi::sqlite3_vfs, size: c_int, out: *mut c_char) -> c_int {
    // SAFETY: as in `dl_open`.
    unsafe {
        let base = shim(vfs).base;
        (*base).xRandomness.map_or(0, |method| method(base, size, out))
    }
}

unsafe extern "C" fn sleep(vfs: *mut ffi::sqlite3_vfs, microseconds: c_int) -> c_int {
    // SAFETY: as in `dl_open`.
    unsafe {
        let base = shim(vfs).base;
        (*base).xSleep.map_or(0, |method| method(base, microseconds))
    }
}

unsafe extern "C" fn current_time(vfs: *mut ffi::sqlite3_vfs, out: *mut f64) -> c_int {
    // SAFETY: as in `dl_open`.
    unsafe {
        let base = shim(vfs).base;
        (*base).xCurrentTime.map_or(ffi::SQLITE_ERROR, |method| method(base, out))
    }
}

unsafe extern "C" fn get_last_error(vfs: *mut ffi::sqlite3_vfs, size: c_int, message: *mut c_char) -> c_int {
    // SAFETY: as in `dl_open`.
    unsafe {
        let base = shim(vfs).base;
        (*base).xGetLastError.map_or(0, |method| method(base, size, message))
    }
}

unsafe extern "C" fn current_time_int64(vfs: *mut ffi::sqlite3_vfs, out: *mut ffi::sqlite3_int64) -> c_int {
    // SAFETY: as in `dl_open`.
    unsafe {
        let base = shim(vfs).base;
        (*base).xCurrentTimeInt64.map_or(ffi::SQLITE_ERROR, |method| method(base, out))
    }
}

#[cfg(test)]
mod tests;
