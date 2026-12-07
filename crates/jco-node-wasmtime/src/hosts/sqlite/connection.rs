//! One SQLite connection: opening and closing it, what the host lets it reach, and the registry
//! of statements, sessions and tag stores that live on it.
//!
//! Guest resources never hold a raw SQLite handle. They hold the shared connection and an id
//! that is never reused, so closing the database (which finalizes everything) leaves them
//! pointing at nothing rather than at freed memory.

use std::{
    collections::HashMap,
    ffi::{CStr, c_char, c_int, c_void},
    ptr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use libsqlite3_sys as ffi;

use super::{
    error::{c_length, coded, finalized, invalid_state, not_open, sqlite_error, text},
    path,
    tag_store::Cache,
    vfs::Vfs,
};
use crate::{
    bindings::jco::node::sqlite::{DatabaseOptions, Error, LimitName, StatementOptions},
    state::{Capability, NodeInstance},
};

pub(super) type Shared = Arc<Mutex<Connection>>;

#[derive(Clone, Copy, Debug)]
pub(super) struct Options {
    pub(super) read_big_ints: bool,
    pub(super) return_arrays: bool,
    pub(super) allow_bare_named_parameters: bool,
    pub(super) allow_unknown_named_parameters: bool,
}

impl Options {
    /// Node's defaults for a new database.
    const NODE: Self = Self {
        read_big_ints: false,
        return_arrays: false,
        allow_bare_named_parameters: true,
        allow_unknown_named_parameters: false,
    };

    pub(super) fn merged(self, overrides: &StatementOptions) -> Self {
        Self {
            read_big_ints: overrides.read_big_ints.unwrap_or(self.read_big_ints),
            return_arrays: overrides.return_arrays.unwrap_or(self.return_arrays),
            allow_bare_named_parameters: overrides
                .allow_bare_named_parameters
                .unwrap_or(self.allow_bare_named_parameters),
            allow_unknown_named_parameters: overrides
                .allow_unknown_named_parameters
                .unwrap_or(self.allow_unknown_named_parameters),
        }
    }
}

/// A prepared statement and how many times it has been started. A cursor remembers the count
/// it was created at, which is how it learns that the statement has since been run again.
struct Prepared {
    raw: *mut ffi::sqlite3_stmt,
    generation: u64,
}

/// What the authorizer decides with. Boxed, so SQLite can keep its address.
struct Authority {
    node: Arc<NodeInstance>,
    /// Set while SQLite runs SQL of its own for the host (`sqlite3_deserialize` attaches the new
    /// image with an `ATTACH`), so the rules for the guest's SQL do not refuse it.
    host_at_work: AtomicBool,
}

pub(super) struct Connection {
    db: *mut ffi::sqlite3,
    /// The database as the guest named it; the VFS resolves it each time it is opened.
    name: String,
    /// The instance's VFS while the connection is open: every file SQLite opens for it, by its
    /// name or by one in its SQL, goes through there.
    vfs: Option<Arc<Vfs>>,
    open_options: DatabaseOptions,
    pub(super) defaults: Options,
    load_extension_enabled: bool,
    authority: Box<Authority>,
    statements: HashMap<u64, Prepared>,
    pub(super) sessions: HashMap<u64, *mut ffi::sqlite3_session>,
    pub(super) tag_stores: HashMap<u64, Cache>,
    next: u64,
}

// SAFETY: the raw handles are only touched with the connection's mutex held, and SQLite is built
// in its default serialized threading mode. The authorizer may run on any thread that steps or
// prepares, which the instance state it reads allows (checked below).
unsafe impl Send for Connection {}

const _: fn() = || {
    fn shared_between_threads<T: Send + Sync>() {}
    shared_between_threads::<NodeInstance>();
};

/// Open `name` (a filename or `file:` URI, as the guest spelled it) through the instance's `vfs`,
/// which is where the name becomes a host path.
pub(super) fn open_handle(vfs: &Vfs, name: &str, flags: c_int) -> Result<*mut ffi::sqlite3, Error> {
    let name = path::database(name)?;
    let mut db = ptr::null_mut();
    // SAFETY: NUL-terminated names and a valid out-pointer; the VFS is registered.
    let status =
        unsafe { ffi::sqlite3_open_v2(name.as_ptr(), &mut db, flags | ffi::SQLITE_OPEN_URI, vfs.name().as_ptr()) };
    if status != ffi::SQLITE_OK {
        let error = sqlite_error(db, status);
        // SAFETY: open hands back a handle to close even on failure.
        unsafe { ffi::sqlite3_close(db) };
        return Err(error);
    }
    Ok(db)
}

pub(super) fn config(db: *mut ffi::sqlite3, option: c_int, on: bool) {
    // SAFETY: a live connection and a boolean option with an ignored out-pointer.
    unsafe { ffi::sqlite3_db_config(db, option, c_int::from(on), ptr::null_mut::<c_int>()) };
}

/// The authorizer every connection runs under. Which files SQL reaches is the VFS's to decide;
/// what is refused here is what would get around it: a database name that picks another VFS, one
/// that cannot be read when the statement is compiled, loading native code, and redirecting the
/// whole process's files.
unsafe extern "C" fn authorize(
    context: *mut c_void,
    action: c_int,
    first: *const c_char,
    second: *const c_char,
    _database: *const c_char,
    _trigger: *const c_char,
) -> c_int {
    // SAFETY: `open` registered the connection's boxed authority, which outlives the handle.
    let authority = unsafe { &*context.cast::<Authority>() };
    if authority.host_at_work.load(Ordering::Relaxed) {
        return ffi::SQLITE_OK;
    }
    // SAFETY: SQLite passes NUL-terminated strings or null.
    let argument = |pointer: *const c_char| (!pointer.is_null()).then(|| unsafe { CStr::from_ptr(pointer) });
    let allowed = match action {
        // The file is absent when it is not a literal, and then nothing can vouch for it.
        // `VACUUM INTO` arrives here too: it attaches its target.
        ffi::SQLITE_ATTACH => argument(first).and_then(|name| name.to_str().ok()).is_some_and(path::attachable),
        // Extensions load through `load-extension`, where the host's policy applies.
        ffi::SQLITE_FUNCTION => {
            !argument(second).is_some_and(|name| name.to_bytes().eq_ignore_ascii_case(b"load_extension"))
        }
        // These pragmas set process-wide directories, for every connection in the host.
        ffi::SQLITE_PRAGMA => !argument(first).is_some_and(|name| {
            let name = name.to_bytes();
            name.eq_ignore_ascii_case(b"temp_store_directory") || name.eq_ignore_ascii_case(b"data_store_directory")
        }),
        _ => true,
    };
    if allowed { ffi::SQLITE_OK } else { ffi::SQLITE_DENY }
}

impl Connection {
    /// A connection to `name`, not yet open.
    pub(super) fn new(node: Arc<NodeInstance>, name: String, options: DatabaseOptions) -> Self {
        Self {
            db: ptr::null_mut(),
            name,
            vfs: None,
            defaults: Options::NODE.merged(&options.statement),
            open_options: options,
            load_extension_enabled: false,
            authority: Box::new(Authority { node, host_at_work: AtomicBool::new(false) }),
            statements: HashMap::new(),
            sessions: HashMap::new(),
            tag_stores: HashMap::new(),
            next: 0,
        }
    }

    pub(super) fn node(&self) -> &NodeInstance {
        &self.authority.node
    }

    /// The VFS this connection is open on, for opening another database beside it.
    pub(super) fn vfs(&self) -> Result<&Vfs, Error> {
        self.vfs.as_deref().ok_or_else(not_open)
    }

    /// Run SQLite work the host itself asked for, which the authorizer does not second-guess.
    pub(super) fn as_host<T>(&self, work: impl FnOnce() -> T) -> T {
        self.authority.host_at_work.store(true, Ordering::Relaxed);
        let outcome = work();
        self.authority.host_at_work.store(false, Ordering::Relaxed);
        outcome
    }

    /// An id for something living on this connection; never handed out twice.
    pub(super) fn id(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    pub(super) fn is_open(&self) -> bool {
        !self.db.is_null()
    }

    pub(super) fn db(&self) -> Result<*mut ffi::sqlite3, Error> {
        if self.db.is_null() { Err(not_open()) } else { Ok(self.db) }
    }

    pub(super) fn open(&mut self) -> Result<(), Error> {
        if self.is_open() {
            return Err(invalid_state("database is already open"));
        }
        let options = &self.open_options;
        let node = &self.authority.node;

        // Checked before opening, so a refused option leaves nothing to close.
        let limits = options
            .limits
            .iter()
            .map(|(name, value)| Ok((limit_id(*name), limit_value(*value)?)))
            .collect::<Result<Vec<_>, Error>>()?;
        let flags = if options.read_only == Some(true) {
            ffi::SQLITE_OPEN_READONLY
        } else {
            ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE
        };
        let vfs = Vfs::of(node)?;
        let db = open_handle(&vfs, &self.name, flags)?;

        // SAFETY: a live connection. The authority is boxed, so its address holds until `close`
        // has closed the handle, which also happens before the box is dropped.
        unsafe {
            let authority = ptr::from_ref::<Authority>(&self.authority).cast_mut();
            ffi::sqlite3_set_authorizer(db, Some(authorize), authority.cast());
        }
        config(db, ffi::SQLITE_DBCONFIG_ENABLE_FKEY, options.enable_foreign_key_constraints.unwrap_or(true));
        let dqs = options.enable_double_quoted_string_literals.unwrap_or(false);
        config(db, ffi::SQLITE_DBCONFIG_DQS_DML, dqs);
        config(db, ffi::SQLITE_DBCONFIG_DQS_DDL, dqs);
        config(db, ffi::SQLITE_DBCONFIG_DEFENSIVE, options.defensive.unwrap_or(true));
        // This switch covers the C API only; SQL's `load_extension()` stays off throughout.
        let extensions = options.allow_extension == Some(true) && node.allows(Capability::Ffi);
        config(db, ffi::SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION, extensions);
        if let Some(timeout) = options.timeout {
            // The longest SQLite can be asked for is an `int` of milliseconds.
            let longest = c_int::try_from(node.limits.sqlite.max_busy_timeout_ms).unwrap_or(c_int::MAX);
            // SAFETY: a live connection.
            unsafe { ffi::sqlite3_busy_timeout(db, (timeout as c_int).clamp(0, longest)) };
        }
        for (limit, value) in limits {
            // SAFETY: a live connection and a valid limit id.
            unsafe { ffi::sqlite3_limit(db, limit, value) };
        }

        self.load_extension_enabled = extensions;
        self.db = db;
        self.vfs = Some(vfs);
        Ok(())
    }

    pub(super) fn close(&mut self) -> Result<(), Error> {
        let db = self.db()?;
        self.finalize_statements();
        for (_, session) in self.sessions.drain() {
            // SAFETY: each session was created on this connection and is deleted once.
            unsafe { ffi::sqlite3session_delete(session) };
        }
        // SAFETY: nothing else refers to the handle now.
        let status = unsafe { ffi::sqlite3_close(db) };
        if status != ffi::SQLITE_OK {
            // A refused close leaves the connection open, so the handle is kept.
            return Err(sqlite_error(db, status));
        }
        self.db = ptr::null_mut();
        // The handle is gone, so nothing of this connection's refers to the VFS any more.
        self.vfs = None;
        Ok(())
    }

    // ---- Statements ---------------------------------------------------------------------------

    pub(super) fn prepare(&mut self, sql: &str) -> Result<u64, Error> {
        let db = self.db()?;
        let length = c_length(sql.len())?;
        let mut raw = ptr::null_mut();
        // SAFETY: a live connection; the SQL is passed with its length.
        let status = unsafe { ffi::sqlite3_prepare_v2(db, sql.as_ptr().cast(), length, &mut raw, ptr::null_mut()) };
        if status != ffi::SQLITE_OK {
            return Err(sqlite_error(db, status));
        }
        let id = self.id();
        self.statements.insert(id, Prepared { raw, generation: 0 });
        Ok(id)
    }

    pub(super) fn statement(&self, id: u64) -> Result<*mut ffi::sqlite3_stmt, Error> {
        self.db()?;
        self.statements.get(&id).map(|prepared| prepared.raw).ok_or_else(finalized)
    }

    /// Reset statement `id` for a new execution, which invalidates every cursor still open on
    /// the last one. Returns the statement and the generation the new execution runs at.
    pub(super) fn restart(&mut self, id: u64) -> Result<(*mut ffi::sqlite3_stmt, u64), Error> {
        let db = self.db()?;
        let prepared = self.statements.get_mut(&id).ok_or_else(finalized)?;
        prepared.generation += 1;
        // SAFETY: a live statement.
        let status = unsafe { ffi::sqlite3_reset(prepared.raw) };
        if status != ffi::SQLITE_OK {
            return Err(sqlite_error(db, status));
        }
        Ok((prepared.raw, prepared.generation))
    }

    /// Statement `id` for a cursor created at `generation`, unless it has been run again since.
    pub(super) fn cursor_statement(&self, id: u64, generation: u64) -> Result<*mut ffi::sqlite3_stmt, Error> {
        self.db()?;
        let prepared = self.statements.get(&id).ok_or_else(finalized)?;
        if prepared.generation != generation {
            return Err(invalid_state("iterator was invalidated"));
        }
        Ok(prepared.raw)
    }

    pub(super) fn finalize(&mut self, id: u64) {
        if let Some(prepared) = self.statements.remove(&id) {
            // SAFETY: prepared on this connection and removed from the registry first.
            unsafe { ffi::sqlite3_finalize(prepared.raw) };
        }
    }

    /// Finalize everything prepared here, as Node does when a database is closed or replaced.
    pub(super) fn finalize_statements(&mut self) {
        for (_, prepared) in self.statements.drain() {
            // SAFETY: each statement was prepared on this connection and is finalized once.
            unsafe { ffi::sqlite3_finalize(prepared.raw) };
        }
        // Their cached statements are among those just finalized.
        for cache in self.tag_stores.values_mut() {
            cache.forget();
        }
    }

    // ---- Extensions ---------------------------------------------------------------------------

    /// Loading an extension runs native code in the host process. That is what the `ffi` grant
    /// stands for, so the guest's own `allowExtension` is not enough without it.
    fn native_code_allowed(&self) -> Result<(), Error> {
        Ok(self.node().require(Capability::Ffi)?)
    }

    pub(super) fn enable_load_extension(&mut self, allow: bool) -> Result<(), Error> {
        let db = self.db()?;
        if allow {
            if self.open_options.allow_extension != Some(true) {
                return Err(invalid_state(
                    "Cannot enable extension loading because it was disabled at database construction.",
                ));
            }
            self.native_code_allowed()?;
        }
        config(db, ffi::SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION, allow);
        self.load_extension_enabled = allow;
        Ok(())
    }

    pub(super) fn load_extension(&self, path: &str, entry_point: Option<&str>) -> Result<(), Error> {
        let db = self.db()?;
        if self.open_options.allow_extension == Some(true) {
            self.native_code_allowed()?;
        }
        if !self.load_extension_enabled {
            return Err(invalid_state("extension loading is not allowed"));
        }
        // Held until SQLite has loaded it: the library is the file the guest's path led to.
        let (held, library) = path::library(self.node(), path)?;
        // With no entry point named, SQLite tries its default and then one it reads out of the
        // file's name, which the held file's name no longer spells.
        let entries = match entry_point {
            Some(entry) => vec![Some(super::error::c_string(entry)?)],
            None => vec![None, Some(path::entry_point(path))],
        };
        let mut failed = None;
        for entry in entries {
            let mut message = ptr::null_mut();
            // SAFETY: a live connection and NUL-terminated strings; the message is freed below.
            let status = unsafe {
                ffi::sqlite3_load_extension(
                    db,
                    library.as_ptr(),
                    entry.as_ref().map_or(ptr::null(), |entry| entry.as_ptr()),
                    &mut message,
                )
            };
            if status == ffi::SQLITE_OK {
                return Ok(());
            }
            let mut error = sqlite_error(db, status);
            if let Some(text) = text(message) {
                // The guest knows the library by the name it gave.
                error.message = text.replace(&*held.to_string_lossy(), path);
            }
            // SAFETY: allocated by SQLite (or null).
            unsafe { ffi::sqlite3_free(message.cast()) };
            // The first failure says why the library, or its usual entry point, was not there.
            failed.get_or_insert(error);
        }
        Err(failed.unwrap_or_else(|| invalid_state("extension loading failed")))
    }

    // ---- Limits -------------------------------------------------------------------------------

    pub(super) fn limit(&self, name: LimitName) -> Result<f64, Error> {
        let db = self.db()?;
        // SAFETY: a live connection; -1 only reads the limit.
        Ok(f64::from(unsafe { ffi::sqlite3_limit(db, limit_id(name), -1) }))
    }

    pub(super) fn set_limit(&self, name: LimitName, value: f64) -> Result<(), Error> {
        let db = self.db()?;
        let value = limit_value(value)?;
        // SAFETY: a live connection and a valid limit id.
        unsafe { ffi::sqlite3_limit(db, limit_id(name), value) };
        Ok(())
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        if self.is_open() && self.close().is_err() {
            // A handle SQLite would not close still points at the VFS, which must then stay.
            std::mem::forget(self.vfs.take());
        }
    }
}

fn limit_id(name: LimitName) -> c_int {
    match name {
        LimitName::Length => ffi::SQLITE_LIMIT_LENGTH,
        LimitName::SqlLength => ffi::SQLITE_LIMIT_SQL_LENGTH,
        LimitName::Column => ffi::SQLITE_LIMIT_COLUMN,
        LimitName::ExprDepth => ffi::SQLITE_LIMIT_EXPR_DEPTH,
        LimitName::CompoundSelect => ffi::SQLITE_LIMIT_COMPOUND_SELECT,
        LimitName::VdbeOp => ffi::SQLITE_LIMIT_VDBE_OP,
        LimitName::FunctionArg => ffi::SQLITE_LIMIT_FUNCTION_ARG,
        LimitName::Attach => ffi::SQLITE_LIMIT_ATTACHED,
        LimitName::LikePatternLength => ffi::SQLITE_LIMIT_LIKE_PATTERN_LENGTH,
        LimitName::VariableNumber => ffi::SQLITE_LIMIT_VARIABLE_NUMBER,
        LimitName::TriggerDepth => ffi::SQLITE_LIMIT_TRIGGER_DEPTH,
    }
}

fn limit_value(value: f64) -> Result<c_int, Error> {
    if value.is_nan() || value < 0.0 || (value.is_finite() && value.fract() != 0.0) {
        return Err(coded(
            "RangeError",
            "ERR_OUT_OF_RANGE",
            format!("The value of \"value\" is out of range. It must be a non-negative integer. Received {value}"),
        ));
    }
    // SQLite clamps to its compiled-in maximum, which is how Infinity resets a limit.
    Ok(value.min(f64::from(c_int::MAX)) as c_int)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::{
        super::testing::{connect, node, options, scratch},
        *,
    };
    use crate::state::{Grants, InstanceTemplate};

    const SQLITE_AUTH: Option<i32> = Some(ffi::SQLITE_AUTH);

    fn grants(capabilities: &[Capability]) -> Grants {
        capabilities.iter().copied().collect()
    }

    fn allowing_extensions() -> DatabaseOptions {
        DatabaseOptions { allow_extension: Some(true), ..options() }
    }

    #[test]
    fn loading_an_extension_needs_the_ffi_grant_too() {
        // The guest asks for extensions, but holds only `sqlite`.
        let mut connection = connect(":memory:", allowing_extensions(), grants(&[Capability::Sqlite]));
        let refused = connection.load_extension("/nonexistent/extension.so", None).unwrap_err();
        assert_eq!(refused.code.as_deref(), Some("ERR_JCO_FFI_ADAPTER_REQUIRED"));
        let refused = connection.enable_load_extension(true).unwrap_err();
        assert_eq!(refused.code.as_deref(), Some("ERR_JCO_FFI_ADAPTER_REQUIRED"));

        // And SQLite itself was never told to allow it.
        let path = c"/nonexistent/extension.so";
        // SAFETY: a live connection and a NUL-terminated path; no message is asked for.
        let status = unsafe {
            ffi::sqlite3_load_extension(connection.db().unwrap(), path.as_ptr(), ptr::null(), ptr::null_mut())
        };
        assert_eq!(status, ffi::SQLITE_ERROR);
    }

    #[test]
    fn the_ffi_grant_lets_an_allowed_extension_reach_the_loader() {
        let both = grants(&[Capability::Sqlite, Capability::Ffi]);
        let mut connection = connect(":memory:", allowing_extensions(), both.clone());
        let missing = connection.load_extension("/nonexistent/extension.so", None).unwrap_err();
        assert_eq!(missing.code.as_deref(), Some("ERR_SQLITE_ERROR"));
        assert!(missing.message.contains("/nonexistent/extension.so"), "{}", missing.message);

        // On a host that allows no library, the grant is refused as if it had not been given.
        let template = InstanceTemplate { grants: both.clone(), ..InstanceTemplate::default() };
        let node = NodeInstance::new(&template, crate::paths::FsRoots::Unconfined);
        let mut refused = Connection::new(node, ":memory:".into(), allowing_extensions());
        refused.open().unwrap();
        let error = refused.load_extension("/nonexistent/extension.so", None).unwrap_err();
        assert_eq!(error.code.as_deref(), Some("ERR_JCO_FFI_ADAPTER_REQUIRED"));

        // Node's own switches still apply.
        connection.enable_load_extension(false).unwrap();
        let disabled = connection.load_extension("/nonexistent/extension.so", None).unwrap_err();
        assert_eq!(disabled.message, "extension loading is not allowed");
        let mut connection = connect(":memory:", options(), both);
        assert_eq!(connection.enable_load_extension(true).unwrap_err().code.as_deref(), Some("ERR_INVALID_STATE"));
        assert_eq!(connection.load_extension("x.so", None).unwrap_err().code.as_deref(), Some("ERR_INVALID_STATE"));
    }

    #[test]
    fn sql_cannot_load_an_extension_whatever_is_granted() {
        let connection = connect(":memory:", allowing_extensions(), Grants::all());
        let error = connection.exec("SELECT load_extension('/nonexistent/extension.so')").unwrap_err();
        assert_eq!(error.message, "not authorized to use function: load_extension");
    }

    #[test]
    fn a_relative_database_is_opened_in_the_virtual_cwd() {
        let directory = scratch("cwd");
        let node = node(Grants::none());
        node.process().cwd = directory.join("");
        let mut connection = Connection::new(node, "app.db".into(), options());
        connection.open().unwrap();
        connection.exec("CREATE TABLE t(n)").unwrap();
        assert!(directory.join("app.db").is_file());
        assert!(!std::path::Path::new("app.db").exists());
    }

    #[test]
    fn sql_names_files_as_the_guest_does() {
        let directory = scratch("attach");
        let node = node(Grants::none());
        node.process().cwd = directory.join("");
        let mut connection = Connection::new(Arc::clone(&node), ":memory:".into(), options());
        connection.open().unwrap();
        connection.exec("CREATE TABLE t(n); INSERT INTO t VALUES (1)").unwrap();
        let absolute = |name: &str| directory.join(name).to_str().unwrap().to_owned();

        // Absolute names, names that are not files, and relative ones: against the guest's
        // working directory, not the host's.
        connection.exec(&format!("ATTACH '{}' AS resolved", absolute("attached.db"))).unwrap();
        connection.exec("ATTACH ':memory:' AS scratch").unwrap();
        connection.exec(&format!("VACUUM INTO '{}'", absolute("vacuumed.db"))).unwrap();
        connection.exec("VACUUM INTO 'relative.db'").unwrap();
        connection.exec("ATTACH 'file:uri.db?mode=rwc' AS uri; CREATE TABLE uri.t(n)").unwrap();
        for created in ["vacuumed.db", "relative.db", "uri.db"] {
            assert!(directory.join(created).is_file(), "{created}");
            assert!(!std::path::Path::new(created).exists(), "{created}");
        }

        // A name that would be opened past the instance's VFS is no name SQL may use.
        assert_eq!(connection.exec("ATTACH 'file:other.db?vfs=unix' AS other").unwrap_err().errcode, SQLITE_AUTH);
        assert_eq!(connection.exec("VACUUM INTO 'file:/shared?vfs=memdb'").unwrap_err().errcode, SQLITE_AUTH);
        assert!(!directory.join("other.db").exists());

        // A name computed at run time cannot be checked when the statement is compiled.
        assert_eq!(connection.prepare("ATTACH ? AS computed").unwrap_err().errcode, SQLITE_AUTH);
        assert_eq!(connection.exec("ATTACH ('/tmp/' || 'x.db') AS computed").unwrap_err().errcode, SQLITE_AUTH);
    }

    #[test]
    fn the_vfs_lasts_as_long_as_the_connections_on_it() {
        let node = node(Grants::none());
        let mut first = Connection::new(Arc::clone(&node), ":memory:".into(), options());
        let mut second = Connection::new(Arc::clone(&node), ":memory:".into(), options());
        assert!(first.vfs().is_err());
        first.open().unwrap();
        second.open().unwrap();
        // One per instance, whichever connection asks.
        let name = first.vfs().unwrap().name().to_owned();
        assert_eq!(second.vfs().unwrap().name(), name.as_c_str());
        // SAFETY: looking a VFS up by its NUL-terminated name.
        let registered = |name: &CStr| !unsafe { ffi::sqlite3_vfs_find(name.as_ptr()) }.is_null();
        first.close().unwrap();
        assert!(registered(&name));
        drop(second);
        assert!(!registered(&name));

        // Opened again, the instance gets a new one.
        first.open().unwrap();
        assert_ne!(first.vfs().unwrap().name(), name.as_c_str());
    }

    #[test]
    fn sql_cannot_redirect_the_process_wide_directories() {
        let connection = connect(":memory:", options(), Grants::none());
        let error = connection.exec("PRAGMA temp_store_directory = '/tmp'").unwrap_err();
        assert_eq!(error.errcode, SQLITE_AUTH);
        connection.exec("PRAGMA temp_store = MEMORY").unwrap();
    }

    #[test]
    fn options_are_checked_before_anything_is_opened() {
        let limits = DatabaseOptions { limits: vec![(LimitName::Attach, f64::NAN)], ..options() };
        let mut connection = Connection::new(node(Grants::none()), ":memory:".into(), limits);
        assert_eq!(connection.open().unwrap_err().code.as_deref(), Some("ERR_OUT_OF_RANGE"));
        assert!(!connection.is_open());
    }

    #[test]
    fn closing_finalizes_what_was_prepared() {
        let mut connection = connect(":memory:", options(), Grants::none());
        let statement = connection.prepare("SELECT 1").unwrap();
        connection.close().unwrap();
        assert_eq!(connection.close().unwrap_err().message, "database is not open");
        connection.open().unwrap();
        assert_eq!(connection.statement(statement).unwrap_err().message, "statement has been finalized");
    }
}
