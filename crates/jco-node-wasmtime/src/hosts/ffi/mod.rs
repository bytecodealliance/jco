//! `jco:node/ffi`: native libraries, as Node's `node:ffi` (`--experimental-ffi`) exposes them.
//!
//! This interface lets the guest run arbitrary native code in the host process, exactly as
//! Jco's Node provider does. So a workload's grant is not enough: the interface is refused, as
//! an ungranted one is, until the embedder turns it on, for the libraries it lists or for any
//! ([`NativeCode::libraries`]).
//!
//! Libraries are loaded with `libloading` and functions are called through libffi, which lays
//! each call out for the platform's C calling convention from the declared signature. The
//! signature is the guest's word: nothing can check it against the function, and a variadic
//! function cannot be declared at all (its fixed and variable arguments are passed differently
//! on some platforms, and a signature here does not say which are which).

mod call;

use std::{
    collections::HashMap,
    ffi::{CStr, OsStr, c_void},
    path::{Path, PathBuf},
    sync::Arc,
};

use wash_runtime::wasmtime;

use self::call::{Function, Kind, float, integer, invoke};
use crate::{
    bindings::jco::node::ffi::{Error, Failure, Host, Signature, Value},
    hosts::require,
    paths::{Access, Anchored, Links},
    plugin::NodeView,
    state::{Capability, Denied, Native, NativeCode, NodeInstance, lock},
};

type FfiResult<T> = wasmtime::Result<Result<T, Error>>;

/// The longest buffer `read-bytes` copies out: a guest's 32-bit memory cannot hold more.
const MAX_READ: u64 = u32::MAX as u64;

#[derive(Default)]
pub(crate) struct Libraries {
    next: u32,
    open: HashMap<u32, Library>,
}

struct Library {
    /// Shared with the functions defined on it, so a call in flight keeps its code loaded.
    handle: Arc<libloading::Library>,
    functions: HashMap<String, Arc<Function>>,
}

impl From<Denied> for Error {
    fn from(denied: Denied) -> Self {
        Error::Denied(denied.variant())
    }
}

fn failed(code: &str, message: impl Into<String>) -> Error {
    Error::Failed(Failure { code: code.into(), message: message.into() })
}

/// Load the library at `path`, or the process image itself.
fn load(path: Option<&OsStr>) -> Result<libloading::Library, libloading::Error> {
    #[cfg(unix)]
    {
        use libloading::os::unix::{Library, RTLD_LOCAL, RTLD_NOW};
        // SAFETY: loading runs the library's initializers, which is native code like any the
        // guest goes on to call: granting this interface is the embedder's acceptance of that.
        unsafe { Library::open(path, RTLD_NOW | RTLD_LOCAL) }.map(Into::into)
    }
    #[cfg(windows)]
    match path {
        // SAFETY: as above.
        Some(path) => unsafe { libloading::Library::new(path) },
        None => libloading::os::windows::Library::this().map(Into::into),
    }
}

/// Why the host's own image is not opened when the embedder listed libraries.
const NOT_LISTED: &str = "not a library this host allows";

/// What to hand the loader for the guest's `path`, or why not. This decides which file is
/// loaded, not what its code then does: that is not confined at all.
///
/// When the embedder listed the libraries it allows ([`NativeCode::libraries`]), only those
/// load: a bare name is the listed library of that file name, and a path is a listed library's
/// host path, or the guest's own path for one inside its roots. No search path is consulted.
///
/// With any library allowed ([`Native::Any`]), a name with a directory is a path like any the
/// guest gives `node:fs` (against its
/// working directory, inside its roots), and a bare name is the loader's to find on its search
/// path, as `dlopen` treats it: any library installed on the host.
///
/// A path of the guest's comes back anchored, to be loaded while it is held: the file that was
/// found inside the roots is the one the loader opens, whatever its path names by then. The
/// loader knows a confined library by its descriptor, not its directory, so one that finds its
/// own dependencies through `$ORIGIN` does not find them.
pub(crate) fn library_path(node: &NodeInstance, path: &str) -> Result<Anchored, String> {
    let inside = || node.host_path(path, Access::Read, Links::Follow);
    let held = |host: PathBuf| node.fs_roots.anchor(&host, Links::Follow).map_err(|error| error.to_string());
    let allowed = match &node.native.libraries {
        Native::Listed(allowed) => allowed,
        Native::Any if path.contains('/') => return inside().map_err(|error| error.to_string()).and_then(held),
        Native::Any => return Ok(Anchored::unpinned(path.into())),
        // Not reached through the interface, which is refused before it gets here.
        Native::Disabled => return Err(NOT_LISTED.to_owned()),
    };
    let listed = |candidate: &Path| NativeCode::allowed(allowed, candidate, Path::new("/")).map(Path::to_path_buf);
    // A listed library named as the embedder names it is the embedder's path, used as it wrote it.
    if let Some(library) = listed(Path::new(path)) {
        return Ok(Anchored::unpinned(library));
    }
    held(inside().ok().and_then(|host| listed(&host)).ok_or_else(|| NOT_LISTED.to_owned())?)
}

fn lookup(library: &libloading::Library, name: &str) -> Result<usize, Error> {
    // SAFETY: the symbol is only taken as an address; nothing is read or called through it here.
    let symbol = unsafe { library.get::<*mut c_void>(name.as_bytes()) }
        .map_err(|error| failed("ERR_FFI_CALL_FAILED", format!("dlsym failed: {error}")))?;
    Ok(*symbol as usize)
}

fn non_null(pointer: u64) -> Result<*mut u8, Error> {
    if pointer == 0 {
        return Err(failed("ERR_FFI_INVALID_POINTER", "Cannot dereference a null pointer"));
    }
    Ok(pointer as usize as *mut u8)
}

fn address(pointer: u64, offset: u64) -> Result<*mut u8, Error> {
    let base = non_null(pointer)?;
    Ok(base.wrapping_add(offset as usize))
}

/// Refuse to write `needed` bytes where the guest says only `length` may be written.
fn fits(needed: usize, length: u64) -> Result<(), Error> {
    if needed as u64 > length {
        return Err(failed(
            "ERR_OUT_OF_RANGE",
            format!("The value of \"len\" is out of range. It must be >= {needed}. Received {length}"),
        ));
    }
    Ok(())
}

/// Read one primitive at `at`.
///
/// # Safety
/// `at` must be readable for the size of `kind`.
unsafe fn load_value(at: *const u8, kind: Kind) -> Value {
    // SAFETY: the caller's contract; reads tolerate any alignment.
    unsafe {
        match kind {
            Kind::I8 => Value::Int8(at.cast::<i8>().read_unaligned()),
            Kind::U8 => Value::Uint8(at.read_unaligned()),
            Kind::I16 => Value::Int16(at.cast::<i16>().read_unaligned()),
            Kind::U16 => Value::Uint16(at.cast::<u16>().read_unaligned()),
            Kind::I32 => Value::Int32(at.cast::<i32>().read_unaligned()),
            Kind::U32 => Value::Uint32(at.cast::<u32>().read_unaligned()),
            Kind::I64 => Value::Int64(at.cast::<i64>().read_unaligned()),
            Kind::U64 => Value::Uint64(at.cast::<u64>().read_unaligned()),
            Kind::F32 => Value::Float32(at.cast::<f32>().read_unaligned()),
            Kind::F64 => Value::Float64(at.cast::<f64>().read_unaligned()),
            _ => unreachable!("only primitives are read"),
        }
    }
}

/// Write one primitive at `at`.
///
/// # Safety
/// `at` must be writable for the size of `kind`.
unsafe fn store(at: *mut u8, kind: Kind, value: &Value) -> Result<(), Error> {
    let (bits, real) = if kind.is_float() { (0, float(kind, value)?) } else { (integer(kind, value)?, 0.0) };
    // SAFETY: the caller's contract; writes tolerate any alignment.
    unsafe {
        match kind {
            Kind::I8 | Kind::U8 => at.write_unaligned(bits as u8),
            Kind::I16 | Kind::U16 => at.cast::<u16>().write_unaligned(bits as u16),
            Kind::I32 | Kind::U32 => at.cast::<u32>().write_unaligned(bits as u32),
            Kind::I64 | Kind::U64 => at.cast::<u64>().write_unaligned(bits as u64),
            Kind::F32 => at.cast::<f32>().write_unaligned(real as f32),
            Kind::F64 => at.cast::<f64>().write_unaligned(real),
            _ => unreachable!("only primitives are written"),
        }
    }
    Ok(())
}

/// `data` encoded as Node's `exportString` writes it, terminator included.
fn encode_text(data: &str, encoding: &str) -> Result<Vec<u8>, Error> {
    Ok(match encoding.to_ascii_lowercase().as_str() {
        "" | "utf8" | "utf-8" => data.bytes().chain([0]).collect(),
        "latin1" | "binary" | "ascii" => data.chars().map(|c| c as u32 as u8).chain([0]).collect(),
        "utf16le" | "utf-16le" | "ucs2" | "ucs-2" => {
            data.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect()
        }
        _ => return Err(failed("ERR_UNKNOWN_ENCODING", format!("Unknown encoding: {encoding}"))),
    })
}

/// Something with an address, for `currentEventLoop`: the host's loop is not a libuv loop, but
/// the guest only needs a stable, non-null handle.
static EVENT_LOOP: u8 = 0;

impl NodeView<'_> {
    fn with_library<T>(&self, handle: u32, body: impl FnOnce(&mut Library) -> Result<T, Error>) -> Result<T, Error> {
        self.node.require(Capability::Ffi)?;
        let mut libraries = lock(&self.node.libraries);
        let library = libraries.open.get_mut(&handle).ok_or(Error::NoSuchLibrary(handle))?;
        body(library)
    }
}

impl Host for NodeView<'_> {
    async fn suffix(&mut self) -> wasmtime::Result<String> {
        self.node.require(Capability::Ffi)?;
        Ok(if cfg!(target_os = "macos") {
            "dylib"
        } else if cfg!(windows) {
            "dll"
        } else {
            "so"
        }
        .into())
    }

    async fn open(&mut self, path: Option<String>) -> FfiResult<u32> {
        require!(self, Capability::Ffi);
        let unopened = |path: &str, reason: &str| {
            failed("ERR_FFI_CALL_FAILED", format!("dlopen failed: {path}: cannot open shared object file: {reason}"))
        };
        let path = match &path {
            Some(path) => match library_path(&self.node, path) {
                Ok(host) => Some(host),
                Err(reason) => return Ok(Err(unopened(path, &reason))),
            },
            // The process's own image has every symbol the host links: more than any list allows.
            None if self.node.native.libraries != Native::Any => {
                return Ok(Err(unopened("the host process", NOT_LISTED)));
            }
            None => None,
        };
        // Loading reads the disk and runs the library's initializers.
        let loaded = tokio::task::spawn_blocking(move || load(path.as_deref().map(Path::as_os_str))).await?;
        let handle = match loaded {
            Ok(handle) => Arc::new(handle),
            Err(error) => return Ok(Err(failed("ERR_FFI_CALL_FAILED", format!("dlopen failed: {error}")))),
        };
        let mut libraries = lock(&self.node.libraries);
        let Some(id) = libraries.next.checked_add(1) else {
            return Ok(Err(failed("ERR_FFI_CALL_FAILED", "dlopen failed: out of library handles")));
        };
        libraries.next = id;
        libraries.open.insert(id, Library { handle, functions: HashMap::new() });
        Ok(Ok(id))
    }

    async fn close(&mut self, handle: u32) -> FfiResult<()> {
        require!(self, Capability::Ffi);
        Ok(match lock(&self.node.libraries).open.remove(&handle) {
            Some(_) => Ok(()),
            None => Err(Error::NoSuchLibrary(handle)),
        })
    }

    async fn symbol(&mut self, handle: u32, name: String) -> FfiResult<u64> {
        Ok(self.with_library(handle, |library| lookup(&library.handle, &name).map(|address| address as u64)))
    }

    async fn define(&mut self, handle: u32, name: String, sig: Signature) -> FfiResult<()> {
        Ok(self.with_library(handle, |library| {
            let address = lookup(&library.handle, &name)?;
            let function = Function::define(address, &sig, library.handle.clone())?;
            library.functions.insert(name, Arc::new(function));
            Ok(())
        }))
    }

    async fn call(&mut self, handle: u32, name: String, args: Vec<Value>) -> FfiResult<Value> {
        let function = self.with_library(handle, |library| {
            library.functions.get(&name).cloned().ok_or_else(|| Error::NoSuchSymbol(name.clone()))
        });
        match function {
            // Native code runs for as long as it likes: off the async workers, and without the
            // library table's lock.
            Ok(function) => Ok(tokio::task::spawn_blocking(move || invoke(&function, &args)).await?),
            Err(error) => Ok(Err(error)),
        }
    }

    async fn read(&mut self, pointer: u64, offset: u64, kind: String) -> FfiResult<Value> {
        require!(self, Capability::Ffi);
        Ok((|| {
            let kind = Kind::primitive(&kind)?;
            let at = address(pointer, offset)?;
            // SAFETY: the guest names host memory it obtained from native code; granting ffi is
            // the embedder's acceptance of that, as with Node's own accessors.
            Ok(unsafe { load_value(at, kind) })
        })())
    }

    async fn write(&mut self, pointer: u64, offset: u64, kind: String, data: Value) -> FfiResult<()> {
        require!(self, Capability::Ffi);
        Ok((|| {
            let kind = Kind::primitive(&kind)?;
            let at = address(pointer, offset)?;
            // SAFETY: as in `read`.
            unsafe { store(at, kind, &data) }
        })())
    }

    async fn read_text(&mut self, pointer: u64) -> FfiResult<Option<String>> {
        require!(self, Capability::Ffi);
        if pointer == 0 {
            return Ok(Ok(None));
        }
        // SAFETY: as in `read`; the guest names a NUL-terminated string.
        let text = unsafe { CStr::from_ptr(pointer as usize as *const libc::c_char) };
        Ok(Ok(Some(text.to_string_lossy().into_owned())))
    }

    async fn read_bytes(&mut self, pointer: u64, length: u64) -> FfiResult<Vec<u8>> {
        require!(self, Capability::Ffi);
        Ok((|| {
            let at = non_null(pointer)?;
            if length > MAX_READ {
                return Err(failed(
                    "ERR_BUFFER_TOO_LARGE",
                    format!("Cannot create a Buffer larger than {MAX_READ} bytes"),
                ));
            }
            let length = length as usize;
            let mut bytes = Vec::new();
            bytes
                .try_reserve_exact(length)
                .map_err(|_| failed("ERR_MEMORY_ALLOCATION_FAILED", "Array buffer allocation failed"))?;
            // SAFETY: as in `read`, for `length` bytes; a length that was just allocated is
            // within what a slice may span.
            bytes.extend_from_slice(unsafe { std::slice::from_raw_parts(at, length) });
            Ok(bytes)
        })())
    }

    async fn write_bytes(&mut self, pointer: u64, length: u64, data: Vec<u8>) -> FfiResult<()> {
        require!(self, Capability::Ffi);
        Ok((|| {
            let at = non_null(pointer)?;
            fits(data.len(), length)?;
            // SAFETY: as in `write`, for `data.len()` bytes, which is at most `length`.
            unsafe { std::ptr::copy_nonoverlapping(data.as_ptr(), at, data.len()) };
            Ok(())
        })())
    }

    async fn write_text(&mut self, pointer: u64, length: u64, data: String, encoding: String) -> FfiResult<()> {
        require!(self, Capability::Ffi);
        Ok((|| {
            let at = non_null(pointer)?;
            let bytes = encode_text(&data, &encoding)?;
            fits(bytes.len(), length)?;
            // SAFETY: as in `write_bytes`.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
            Ok(())
        })())
    }

    async fn current_event_loop(&mut self) -> FfiResult<u64> {
        require!(self, Capability::Ffi);
        Ok(Ok(std::ptr::addr_of!(EVENT_LOOP) as usize as u64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_library_or_symbol_is_an_error() {
        assert!(load(Some(OsStr::new("/nonexistent/libnothing.so"))).is_err());
        let image = load(None).unwrap();
        assert!(lookup(&image, "no_such_symbol_in_any_libc").is_err());
        assert!(lookup(&image, "nul\0inside").is_err());
    }

    #[test]
    fn library_paths_are_confined_and_bare_names_left_to_the_loader() {
        use crate::{
            paths::{FsRoots, Root},
            state::InstanceTemplate,
        };

        let directory = std::env::temp_dir().join(format!("jco-node-ffi-{}", std::process::id()));
        std::fs::create_dir_all(directory.join("lib")).unwrap();
        let host = directory.join("lib").canonicalize().unwrap();
        let confined = FsRoots::Confined(vec![Root::new("/lib", &host, true).unwrap()]);
        let any = InstanceTemplate { native: NativeCode::ANY, ..InstanceTemplate::default() };
        let node = NodeInstance::new(&any, confined);
        node.process().cwd = "/lib".into();

        // A path is held as the file it led to, which is what the loader is then given.
        std::fs::write(host.join("libx.so"), b"").unwrap();
        let held = library_path(&node, "./libx.so").unwrap();
        assert!(held.starts_with("/proc/self/fd"));
        assert_eq!(held.canonicalize().unwrap(), host.join("libx.so"));
        assert_eq!(&*library_path(&node, "libx.so").unwrap(), Path::new("libx.so"));
        for outside in ["/usr/lib/libc.so.6", "../etc/libx.so", "./missing.so"] {
            assert!(library_path(&node, outside).is_err(), "{outside} resolved");
        }
        // The file swapped for a link out of the roots once it was found is still the file.
        std::fs::rename(host.join("libx.so"), host.join("moved.so")).unwrap();
        std::os::unix::fs::symlink("/usr/lib", host.join("libx.so")).unwrap();
        assert_eq!(held.canonicalize().unwrap(), host.join("moved.so"));
        assert!(library_path(&node, "./libx.so").is_err());

        // Unconfined, a path is the host's own, against the guest's working directory.
        let node = NodeInstance::new(&any, FsRoots::Unconfined);
        node.process().cwd = "/opt/app".into();
        assert_eq!(&*library_path(&node, "./libx.so").unwrap(), Path::new("/opt/app/./libx.so"));
        assert_eq!(&*library_path(&node, "/usr/lib/libx.so").unwrap(), Path::new("/usr/lib/libx.so"));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn listed_libraries_are_the_only_ones_loaded() {
        use crate::{
            paths::{FsRoots, Root},
            state::InstanceTemplate,
        };

        let directory = std::env::temp_dir().join(format!("jco-node-ffi-listed-{}", std::process::id()));
        std::fs::create_dir_all(directory.join("lib")).unwrap();
        let host = directory.join("lib").canonicalize().unwrap();
        let listed = vec![PathBuf::from("/usr/lib/libmath.so.6"), host.join("libmine.so")];
        let native = NativeCode { libraries: Native::Listed(listed), ..NativeCode::default() };
        let template = InstanceTemplate { native, ..InstanceTemplate::default() };
        let node = NodeInstance::new(&template, FsRoots::Confined(vec![Root::new("/lib", &host, true).unwrap()]));
        node.process().cwd = "/lib".into();

        // A bare name is the listed file of that name, not whatever the loader would find.
        std::fs::write(host.join("libmine.so"), b"").unwrap();
        assert_eq!(&*library_path(&node, "libmath.so.6").unwrap(), Path::new("/usr/lib/libmath.so.6"));
        assert_eq!(&*library_path(&node, "libmine.so").unwrap(), host.join("libmine.so"));
        // A path is a listed library's own, or the guest's path for one inside its roots: that
        // one is held, like any path of the guest's.
        assert_eq!(&*library_path(&node, "/usr/lib/libmath.so.6").unwrap(), Path::new("/usr/lib/libmath.so.6"));
        for own in ["./libmine.so", "/lib/libmine.so"] {
            assert_eq!(library_path(&node, own).unwrap().canonicalize().unwrap(), host.join("libmine.so"));
        }
        // Nothing else loads: by name, by path inside the roots, or by path outside them.
        for unlisted in ["libc.so.6", "./libother.so", "/usr/lib/libc.so.6", "/usr/lib/../lib/libc.so.6"] {
            assert_eq!(library_path(&node, unlisted).unwrap_err(), NOT_LISTED, "{unlisted}");
        }

        // An empty list is no library at all.
        let native = NativeCode { libraries: Native::Listed(Vec::new()), ..NativeCode::default() };
        let template = InstanceTemplate { native, ..InstanceTemplate::default() };
        let node = NodeInstance::new(&template, FsRoots::Unconfined);
        assert_eq!(library_path(&node, "libc.so.6").unwrap_err(), NOT_LISTED);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn strings_encode_as_node_exports_them() {
        assert_eq!(encode_text("hello", "utf8").unwrap(), b"hello\0");
        assert_eq!(encode_text("hi", "utf16le").unwrap(), [104, 0, 105, 0, 0, 0]);
        assert_eq!(encode_text("é", "latin1").unwrap(), [233, 0]);
    }
}
