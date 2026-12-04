//! Sessions: recording a database's changes as changesets and patchsets, and applying them.

use std::{
    ffi::{c_int, c_void},
    ptr,
};

use libsqlite3_sys as ffi;
use wash_runtime::wasmtime::{self, component::Resource};

use super::{
    SqliteResult, blocking,
    connection::{Connection, Shared},
    database::schema,
    error::{c_length, c_string, invalid_state, sqlite_error},
};
use crate::{
    bindings::jco::node::sqlite::{Error, HostSession, SessionOptions},
    plugin::NodeView,
    state::lock,
};

pub struct SqliteSession {
    shared: Shared,
    id: u64,
}

impl SqliteSession {
    pub(super) fn new(shared: Shared, id: u64) -> Self {
        Self { shared, id }
    }
}

impl Drop for SqliteSession {
    fn drop(&mut self) {
        // Already gone if the session or its database was closed.
        let _ = close(&mut lock(&self.shared), self.id);
    }
}

fn closed() -> Error {
    invalid_state("session is not open")
}

/// Start recording changes, returning the session's id on the connection.
pub(super) fn create(connection: &mut Connection, options: &SessionOptions) -> Result<u64, Error> {
    let db = connection.db()?;
    let schema = schema(options.db.as_deref())?;
    let table = options.table.as_deref().map(c_string).transpose()?;
    let mut session = ptr::null_mut();
    // SAFETY: a live connection and NUL-terminated names.
    let status = unsafe { ffi::sqlite3session_create(db, schema.as_ptr(), &mut session) };
    if status != ffi::SQLITE_OK {
        return Err(sqlite_error(db, status));
    }
    let table = table.as_ref().map_or(ptr::null(), |table| table.as_ptr());
    // SAFETY: a live session; null attaches every table.
    let status = unsafe { ffi::sqlite3session_attach(session, table) };
    if status != ffi::SQLITE_OK {
        // SAFETY: deleted once.
        unsafe { ffi::sqlite3session_delete(session) };
        return Err(sqlite_error(db, status));
    }
    let id = connection.id();
    connection.sessions.insert(id, session);
    Ok(id)
}

fn close(connection: &mut Connection, id: u64) -> Result<(), Error> {
    connection.db()?;
    let session = connection.sessions.remove(&id).ok_or_else(closed)?;
    // SAFETY: removed from the registry first, so deleted once.
    unsafe { ffi::sqlite3session_delete(session) };
    Ok(())
}

/// What the session has recorded, as a changeset or (without the original values) a patchset.
fn recorded(connection: &Connection, id: u64, patchset: bool) -> Result<Vec<u8>, Error> {
    let db = connection.db()?;
    let session = *connection.sessions.get(&id).ok_or_else(closed)?;
    let mut size: c_int = 0;
    let mut data = ptr::null_mut();
    // SAFETY: a live session; the buffer is copied, then freed.
    let status = unsafe {
        if patchset {
            ffi::sqlite3session_patchset(session, &mut size, &mut data)
        } else {
            ffi::sqlite3session_changeset(session, &mut size, &mut data)
        }
    };
    if status != ffi::SQLITE_OK {
        return Err(sqlite_error(db, status));
    }
    let bytes = if data.is_null() {
        Vec::new()
    } else {
        // SAFETY: SQLite reports the buffer's length in `size`.
        unsafe { std::slice::from_raw_parts(data.cast::<u8>(), size as usize) }.to_vec()
    };
    // SAFETY: allocated by SQLite (or null).
    unsafe { ffi::sqlite3_free(data) };
    Ok(bytes)
}

/// Apply a changeset, stopping at the first conflict. `false` means it was abandoned there.
pub(super) fn apply_changeset(connection: &Connection, bytes: &[u8]) -> Result<bool, Error> {
    unsafe extern "C" fn abort(_: *mut c_void, _: c_int, _: *mut ffi::sqlite3_changeset_iter) -> c_int {
        ffi::SQLITE_CHANGESET_ABORT
    }
    let db = connection.db()?;
    let length = c_length(bytes.len())?;
    // SAFETY: a live connection and a changeset of the given length, which is only read;
    // nothing is retained.
    let status = unsafe {
        ffi::sqlite3changeset_apply(db, length, bytes.as_ptr().cast_mut().cast(), None, Some(abort), ptr::null_mut())
    };
    match status {
        ffi::SQLITE_OK => Ok(true),
        ffi::SQLITE_ABORT => Ok(false),
        status => Err(sqlite_error(db, status)),
    }
}

impl NodeView<'_> {
    async fn recorded(&mut self, session: &Resource<SqliteSession>, patchset: bool) -> SqliteResult<Vec<u8>> {
        let session = self.table.get(session)?;
        let (shared, id) = (session.shared.clone(), session.id);
        blocking(move || recorded(&lock(&shared), id, patchset)).await
    }
}

impl HostSession for NodeView<'_> {
    async fn changeset(&mut self, self_: Resource<SqliteSession>) -> SqliteResult<Vec<u8>> {
        self.recorded(&self_, false).await
    }

    async fn patchset(&mut self, self_: Resource<SqliteSession>) -> SqliteResult<Vec<u8>> {
        self.recorded(&self_, true).await
    }

    async fn close(&mut self, self_: Resource<SqliteSession>) -> SqliteResult<()> {
        let session = self.table.get(&self_)?;
        Ok(close(&mut lock(&session.shared), session.id))
    }

    async fn drop(&mut self, rep: Resource<SqliteSession>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}
