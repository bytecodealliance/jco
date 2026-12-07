//! A confined instance's open files: the default VFS's own, each opened by a name that starts at
//! a directory the shim holds open.
//!
//! The default VFS keeps the name a file was opened with and goes back to it: for the `-shm`
//! file of a write-ahead log, which it opens by itself as `NAME-shm`; to sync the file's
//! directory; to notice a database moved while it was open. So the name it is given is the
//! anchored one (`/proc/self/fd/N/app.db`, see [`FsRoots::anchor`](crate::paths::FsRoots::anchor)),
//! and the descriptor and the text both live exactly as long as the file. [`Held`] is the two
//! together: a pointer to it sits behind the default VFS's file, in the allocation SQLite makes
//! for both, and the file's `xClose` is replaced by one that frees it.
//!
//! One name outlives the file it came from. The default VFS shares a `-shm` mapping between the
//! process's connections to a database and remembers its name from the first of them, to delete
//! the file when the last one closes. By then that name may start at a descriptor long closed
//! and given out again, so it is never used for that: `xShmUnmap` is passed on without the
//! request to delete, and the file is deleted here, by the closing file's own name.

use std::{
    collections::HashMap,
    ffi::{CStr, CString, c_char, c_int},
    mem,
    os::unix::ffi::OsStrExt as _,
    sync::{Mutex, OnceLock},
};

use libsqlite3_sys as ffi;

use crate::{paths::Anchored, state::lock};

/// Where a name starts in [`Held::name`]: SQLite finds the start of a filename by the four zero
/// bytes before it.
const NAME_AT: usize = 4;

/// What the shim keeps for one open file.
pub(super) struct Held {
    /// The directory the file was opened in. The name below starts at its descriptor.
    _directory: Anchored,
    /// The name the default VFS was given, which it points to until the file closes. Laid out as
    /// SQLite lays out every filename, because the default VFS reads URI parameters out of the
    /// names it is given: four zero bytes, the name, each parameter as `key\0value\0`, and an
    /// empty key.
    name: Box<[u8]>,
}

impl Held {
    /// The name for a file SQLite called `original`, to be opened as the name `directory` anchors.
    ///
    /// # Safety
    /// `original` must be a filename from SQLite: NUL-terminated and, when `uri` (SQLite opened
    /// it with `SQLITE_OPEN_URI`), followed by its parameters in the layout above.
    pub(super) unsafe fn new(directory: Anchored, original: *const c_char, uri: bool) -> Self {
        let mut name = vec![0; NAME_AT];
        name.extend_from_slice(directory.as_os_str().as_bytes());
        name.push(0);
        if uri {
            // SAFETY: the caller's layout: strings follow one another until an empty key.
            unsafe {
                let mut at = original.add(CStr::from_ptr(original).to_bytes_with_nul().len());
                while *at != 0 {
                    let key = CStr::from_ptr(at).to_bytes_with_nul();
                    let value = CStr::from_ptr(at.add(key.len())).to_bytes_with_nul();
                    name.extend_from_slice(key);
                    name.extend_from_slice(value);
                    at = at.add(key.len() + value.len());
                }
            }
        }
        name.extend_from_slice(&[0, 0]);
        Self { _directory: directory, name: name.into_boxed_slice() }
    }

    /// The name to open the file with: valid, and meaning the same file, while this is alive.
    pub(super) fn name(&self) -> &CStr {
        // The name was built with a terminator and from a path without one inside.
        CStr::from_bytes_until_nul(&self.name[NAME_AT..]).unwrap_or_default()
    }

    /// The `-shm` file the default VFS makes beside a database opened by this name.
    fn shared_memory(&self) -> CString {
        let name = [self.name().to_bytes(), b"-shm"].concat();
        CString::new(name).unwrap_or_default()
    }
}

/// The default VFS's methods for a kind of file, with the two the shim answers itself. SQLite is
/// handed `raw`, which comes first, so a file's method pointer is a pointer to the whole.
#[repr(C)]
struct Methods {
    raw: ffi::sqlite3_io_methods,
    base: *const ffi::sqlite3_io_methods,
    /// Where the pointer to a file's [`Held`] sits in the file.
    slot: usize,
}

// SAFETY: never written once made, and `base` is a static of SQLite's.
unsafe impl Send for Methods {}
// SAFETY: as above.
unsafe impl Sync for Methods {}

/// Where the shim's pointer goes in a file, after the default VFS's `base_size` bytes.
pub(super) fn slot(base_size: c_int) -> usize {
    (base_size.max(0) as usize).next_multiple_of(mem::align_of::<*mut Held>())
}

/// The size of a file with the shim's pointer at `slot`.
pub(super) fn size(slot: usize) -> c_int {
    (slot + mem::size_of::<*mut Held>()) as c_int
}

/// The shim's methods standing in front of `base`. The default VFS has a handful of method
/// tables, all static, so each is wrapped once and the wrapper never freed.
fn methods(base: *const ffi::sqlite3_io_methods, slot: usize) -> Option<&'static Methods> {
    static WRAPPED: OnceLock<Mutex<HashMap<(usize, usize), &'static Methods>>> = OnceLock::new();

    // SAFETY: a file's methods are valid for as long as any file uses them, and start with their
    // version. Only a version 3 table is as long as the one copied below.
    if unsafe { (*base).iVersion } < 3 {
        return None;
    }
    let mut wrapped = lock(WRAPPED.get_or_init(Mutex::default));
    Some(wrapped.entry((base as usize, slot)).or_insert_with(|| {
        // SAFETY: as above, and whole.
        let mut raw = unsafe { *base };
        raw.xClose = Some(close);
        if raw.xShmUnmap.is_some() {
            raw.xShmUnmap = Some(shm_unmap);
        }
        Box::leak(Box::new(Methods { raw, base, slot }))
    }))
}

/// Tie `held` to the file the default VFS just opened by its name, until the file is closed.
/// `false` when the file is of a kind the shim cannot stand in front of: it is closed again.
///
/// # Safety
/// `file` must be what the default VFS's `xOpen` was just given, in an allocation of at least
/// [`size`]`(slot)` bytes.
pub(super) unsafe fn keep(file: *mut ffi::sqlite3_file, slot: usize, held: Held) -> bool {
    // SAFETY: the caller's file. One without methods was not opened, and is never closed.
    unsafe {
        let base = (*file).pMethods;
        if base.is_null() {
            return true;
        }
        let Some(methods) = methods(base, slot) else {
            if let Some(close) = (*base).xClose {
                close(file);
            }
            return false;
        };
        file.byte_add(slot).cast::<*mut Held>().write(Box::into_raw(Box::new(held)));
        (*file).pMethods = &methods.raw;
    }
    true
}

/// The shim's methods and what it holds for `file`.
///
/// # Safety
/// `file` must be an open file that [`keep`] was called on.
unsafe fn kept<'a>(file: *mut ffi::sqlite3_file) -> (&'a Methods, *mut Held) {
    // SAFETY: `keep` pointed the file at the `raw` of a `Methods`, which is `repr(C)` and never
    // freed, and wrote the pointer read here.
    unsafe {
        let methods = &*(*file).pMethods.cast::<Methods>();
        (methods, file.byte_add(methods.slot).cast::<*mut Held>().read())
    }
}

unsafe extern "C" fn close(file: *mut ffi::sqlite3_file) -> c_int {
    // SAFETY: SQLite closes a file once, with the methods `keep` gave it. The default VFS closes
    // its own file as if the shim had never been there, and then nothing uses the name.
    unsafe {
        let (methods, held) = kept(file);
        (*file).pMethods = methods.base;
        let status = (*methods.base).xClose.map_or(ffi::SQLITE_OK, |close| close(file));
        drop(Box::from_raw(held));
        status
    }
}

unsafe extern "C" fn shm_unmap(file: *mut ffi::sqlite3_file, delete: c_int) -> c_int {
    // SAFETY: an open file of the shim's, whose default methods have an `xShmUnmap` (or this
    // would not stand in for it).
    unsafe {
        let (methods, held) = kept(file);
        let status = (*methods.base).xShmUnmap.map_or(ffi::SQLITE_OK, |unmap| unmap(file, 0));
        // SQLite asks for the file to go when this connection is the database's last (it holds
        // the exclusive lock), so nothing has it mapped. It is next to the database, under the
        // name this file was opened by.
        if delete != 0 {
            libc::unlink((*held).shared_memory().as_ptr());
        }
        status
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn a_held_name_is_laid_out_as_sqlite_reads_filenames() {
        let anchored = || Anchored::unpinned(PathBuf::from("/proc/self/fd/7/app.db"));
        // What SQLite hands a VFS for `file:app.db?psow=0&readonly_shm=1`.
        let original = b"\0\0\0\0/srv/data/app.db\0psow\x000\0readonly_shm\x001\0\0\0";
        let original = original[NAME_AT..].as_ptr().cast::<c_char>();

        // SAFETY: `original` is laid out as a filename with parameters.
        let held = unsafe { Held::new(anchored(), original, true) };
        assert_eq!(held.name().to_bytes(), b"/proc/self/fd/7/app.db");
        assert_eq!(&*held.name, b"\0\0\0\0/proc/self/fd/7/app.db\0psow\x000\0readonly_shm\x001\0\0\0");
        assert_eq!(held.shared_memory().to_bytes(), b"/proc/self/fd/7/app.db-shm");
        // SQLite's own reader finds the parameters in it.
        for (key, value) in [(c"psow", Some("0")), (c"readonly_shm", Some("1")), (c"modeof", None)] {
            // SAFETY: a filename in SQLite's layout and a NUL-terminated key.
            let found = unsafe { ffi::sqlite3_uri_parameter(held.name().as_ptr(), key.as_ptr()) };
            // SAFETY: SQLite returns a NUL-terminated value or null.
            let found = (!found.is_null()).then(|| unsafe { CStr::from_ptr(found) }.to_str().unwrap());
            assert_eq!(found, value, "{key:?}");
        }

        // Without `SQLITE_OPEN_URI` nothing follows the name, and nothing is read after it.
        // SAFETY: a NUL-terminated name.
        let plain = unsafe { Held::new(anchored(), c"/srv/data/app.db-journal".as_ptr(), false) };
        assert_eq!(&*plain.name, b"\0\0\0\0/proc/self/fd/7/app.db\0\0\0");
    }

    #[test]
    fn the_slot_follows_the_default_file_aligned() {
        assert_eq!(slot(120), 120);
        assert_eq!(slot(124), 128);
        assert_eq!(size(128), 136);
    }
}
