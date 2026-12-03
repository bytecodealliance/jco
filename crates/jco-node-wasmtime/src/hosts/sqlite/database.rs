//! `DatabaseSync`: the operations on a whole database, and the `database` resource's methods.

use std::{ffi::CString, ptr};

use libsqlite3_sys as ffi;
use wash_runtime::wasmtime::{self, component::Resource};

use super::{
    SqliteDatabase, SqliteResult, SqliteSession, SqliteStatement, SqliteTagStore, blocking,
    connection::{Connection, config},
    error::{c_string, failure, sqlite_error, text},
    path, session, tag_store,
};
use crate::{
    bindings::jco::node::sqlite::{Error, HostDatabase, LimitName, SessionOptions, StatementOptions},
    plugin::NodeView,
    state::lock,
};

/// The schema a `dbName` argument names; `main` when it is left out.
pub(super) fn schema(name: Option<&str>) -> Result<CString, Error> {
    c_string(name.unwrap_or("main"))
}

impl Connection {
    fn is_transaction(&self) -> Result<bool, Error> {
        // SAFETY: a live connection.
        self.db().map(|db| unsafe { ffi::sqlite3_get_autocommit(db) } == 0)
    }

    pub(super) fn exec(&self, sql: &str) -> Result<(), Error> {
        let db = self.db()?;
        let sql = c_string(sql)?;
        let mut message = ptr::null_mut();
        // SAFETY: a live connection and NUL-terminated SQL; the error message is freed below.
        let status = unsafe { ffi::sqlite3_exec(db, sql.as_ptr(), None, ptr::null_mut(), &mut message) };
        // SAFETY: allocated by SQLite (or null).
        unsafe { ffi::sqlite3_free(message.cast()) };
        if status == ffi::SQLITE_OK { Ok(()) } else { Err(sqlite_error(db, status)) }
    }

    pub(super) fn location(&self, db_name: Option<&str>) -> Result<Option<String>, Error> {
        let db = self.db()?;
        let name = schema(db_name)?;
        // SAFETY: a live connection and a NUL-terminated schema name.
        let file = text(unsafe { ffi::sqlite3_db_filename(db, name.as_ptr()) });
        // SQLite knows the host's name for the file; the guest is told its own.
        Ok(file.filter(|file| !file.is_empty()).and_then(|file| path::shown(self.node(), &file)))
    }

    fn serialize(&self, db_name: Option<&str>) -> Result<Vec<u8>, Error> {
        let db = self.db()?;
        let name = schema(db_name)?;
        let mut size: ffi::sqlite3_int64 = 0;
        // SAFETY: a live connection; the image is copied, then freed.
        let image = unsafe { ffi::sqlite3_serialize(db, name.as_ptr(), &mut size, 0) };
        if image.is_null() {
            // No image and no size is an empty database; a negative size, an unknown schema.
            return match size {
                0 => Ok(Vec::new()),
                size if size < 0 => {
                    Err(failure(ffi::SQLITE_ERROR, format!("unknown database {}", db_name.unwrap_or("main"))))
                }
                _ => Err(sqlite_error(ptr::null_mut(), ffi::SQLITE_NOMEM)),
            };
        }
        // SAFETY: SQLite reports the image's length in `size`.
        let bytes = unsafe { std::slice::from_raw_parts(image, size as usize) }.to_vec();
        // SAFETY: allocated by SQLite.
        unsafe { ffi::sqlite3_free(image.cast()) };
        Ok(bytes)
    }

    pub(super) fn deserialize(&mut self, bytes: &[u8], db_name: Option<&str>) -> Result<(), Error> {
        let db = self.db()?;
        let name = schema(db_name)?;
        // Statements were compiled against the image being replaced; Node finalizes them all.
        self.finalize_statements();
        // SAFETY: SQLite takes ownership of the buffer (FREEONCLOSE), so it comes from its
        // allocator; it frees the buffer itself when it refuses the image.
        let buffer = unsafe { ffi::sqlite3_malloc64(bytes.len().max(1) as u64) }.cast::<u8>();
        if buffer.is_null() {
            return Err(sqlite_error(ptr::null_mut(), ffi::SQLITE_NOMEM));
        }
        let size = bytes.len() as i64;
        let flags = ffi::SQLITE_DESERIALIZE_FREEONCLOSE | ffi::SQLITE_DESERIALIZE_RESIZEABLE;
        // SQLite installs the image by running an `ATTACH` of its own on this connection.
        let status = self.as_host(|| {
            // SAFETY: a live connection, a NUL-terminated schema, and a buffer of `size` bytes.
            unsafe {
                ptr::copy_nonoverlapping(bytes.as_ptr(), buffer, bytes.len());
                ffi::sqlite3_deserialize(db, name.as_ptr(), buffer, size, size, flags)
            }
        });
        if status == ffi::SQLITE_OK { Ok(()) } else { Err(sqlite_error(db, status)) }
    }

    fn enable_defensive(&self, active: bool) -> Result<(), Error> {
        config(self.db()?, ffi::SQLITE_DBCONFIG_DEFENSIVE, active);
        Ok(())
    }
}

impl HostDatabase for NodeView<'_> {
    async fn open(&mut self, self_: Resource<SqliteDatabase>) -> SqliteResult<()> {
        let shared = self.table.get(&self_)?.shared.clone();
        blocking(move || lock(&shared).open()).await
    }

    async fn close(&mut self, self_: Resource<SqliteDatabase>) -> SqliteResult<()> {
        let shared = self.table.get(&self_)?.shared.clone();
        blocking(move || lock(&shared).close()).await
    }

    async fn is_open(&mut self, self_: Resource<SqliteDatabase>) -> SqliteResult<bool> {
        Ok(Ok(lock(&self.table.get(&self_)?.shared).is_open()))
    }

    async fn is_transaction(&mut self, self_: Resource<SqliteDatabase>) -> SqliteResult<bool> {
        Ok(lock(&self.table.get(&self_)?.shared).is_transaction())
    }

    async fn exec(&mut self, self_: Resource<SqliteDatabase>, sql: String) -> SqliteResult<()> {
        let shared = self.table.get(&self_)?.shared.clone();
        blocking(move || lock(&shared).exec(&sql)).await
    }

    async fn prepare(
        &mut self,
        self_: Resource<SqliteDatabase>,
        sql: String,
        options: StatementOptions,
    ) -> SqliteResult<Resource<SqliteStatement>> {
        let shared = self.table.get(&self_)?.shared.clone();
        let connection = shared.clone();
        let prepared = blocking(move || {
            let mut connection = lock(&connection);
            let options = connection.defaults.merged(&options);
            connection.prepare(&sql).map(|id| (id, options))
        });
        Ok(match prepared.await? {
            Ok((id, options)) => Ok(self.table.push(SqliteStatement::new(shared, id, options))?),
            Err(error) => Err(error),
        })
    }

    async fn location(
        &mut self,
        self_: Resource<SqliteDatabase>,
        db_name: Option<String>,
    ) -> SqliteResult<Option<String>> {
        Ok(lock(&self.table.get(&self_)?.shared).location(db_name.as_deref()))
    }

    async fn get_limit(&mut self, self_: Resource<SqliteDatabase>, name: LimitName) -> SqliteResult<f64> {
        Ok(lock(&self.table.get(&self_)?.shared).limit(name))
    }

    async fn set_limit(&mut self, self_: Resource<SqliteDatabase>, name: LimitName, value: f64) -> SqliteResult<()> {
        Ok(lock(&self.table.get(&self_)?.shared).set_limit(name, value))
    }

    async fn serialize(&mut self, self_: Resource<SqliteDatabase>, db_name: Option<String>) -> SqliteResult<Vec<u8>> {
        let shared = self.table.get(&self_)?.shared.clone();
        blocking(move || lock(&shared).serialize(db_name.as_deref())).await
    }

    async fn deserialize(
        &mut self,
        self_: Resource<SqliteDatabase>,
        bytes: Vec<u8>,
        db_name: Option<String>,
    ) -> SqliteResult<()> {
        let shared = self.table.get(&self_)?.shared.clone();
        blocking(move || lock(&shared).deserialize(&bytes, db_name.as_deref())).await
    }

    async fn create_session(
        &mut self,
        self_: Resource<SqliteDatabase>,
        options: SessionOptions,
    ) -> SqliteResult<Resource<SqliteSession>> {
        let shared = self.table.get(&self_)?.shared.clone();
        let created = session::create(&mut lock(&shared), &options);
        Ok(match created {
            Ok(id) => Ok(self.table.push(SqliteSession::new(shared, id))?),
            Err(error) => Err(error),
        })
    }

    async fn apply_changeset(&mut self, self_: Resource<SqliteDatabase>, bytes: Vec<u8>) -> SqliteResult<bool> {
        let shared = self.table.get(&self_)?.shared.clone();
        blocking(move || session::apply_changeset(&lock(&shared), &bytes)).await
    }

    async fn create_tag_store(
        &mut self,
        self_: Resource<SqliteDatabase>,
        capacity: f64,
    ) -> SqliteResult<Resource<SqliteTagStore>> {
        let shared = self.table.get(&self_)?.shared.clone();
        let created = tag_store::create(&mut lock(&shared), capacity);
        Ok(match created {
            Ok(id) => Ok(self.table.push(SqliteTagStore::new(shared, id))?),
            Err(error) => Err(error),
        })
    }

    async fn enable_load_extension(&mut self, self_: Resource<SqliteDatabase>, allow: bool) -> SqliteResult<()> {
        Ok(lock(&self.table.get(&self_)?.shared).enable_load_extension(allow))
    }

    async fn enable_defensive(&mut self, self_: Resource<SqliteDatabase>, active: bool) -> SqliteResult<()> {
        Ok(lock(&self.table.get(&self_)?.shared).enable_defensive(active))
    }

    async fn load_extension(
        &mut self,
        self_: Resource<SqliteDatabase>,
        path: String,
        entry_point: Option<String>,
    ) -> SqliteResult<()> {
        let shared = self.table.get(&self_)?.shared.clone();
        // Loading runs the library's initializers, which may do anything.
        blocking(move || lock(&shared).load_extension(&path, entry_point.as_deref())).await
    }

    async fn drop(&mut self, rep: Resource<SqliteDatabase>) -> wasmtime::Result<()> {
        let database = self.table.delete(rep)?;
        // Dropping closes the connection even while statements, cursors or sessions still refer
        // to it: they find it closed, as they would after an explicit `close`.
        blocking(move || drop(lock(&database.shared).close())).await
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        statement::{all, get},
        testing::{memory, none},
    };

    #[test]
    fn deserialize_finalizes_the_statements_of_the_old_image() {
        let mut connection = memory();
        let options = connection.defaults;
        connection.exec("CREATE TABLE t(n); INSERT INTO t VALUES (1)").unwrap();
        let image = connection.serialize(None).unwrap();
        let select = connection.prepare("SELECT n FROM t").unwrap();
        connection.deserialize(&image, None).unwrap();
        let error = all(&mut connection, select, options, &none()).unwrap_err();
        assert_eq!(
            (error.code.as_deref(), error.message.as_str()),
            (Some("ERR_INVALID_STATE"), "statement has been finalized")
        );
        // The new image is there for statements prepared after it.
        let select = connection.prepare("SELECT n FROM t").unwrap();
        assert!(get(&mut connection, select, options, &none()).unwrap().is_some());
        // And the leave given to SQLite's own `ATTACH` ended with it.
        assert!(connection.exec("ATTACH 'file:other.db?vfs=unix' AS other").is_err());
    }

    #[test]
    fn serializing_an_unknown_schema_says_so() {
        let connection = memory();
        let error = connection.serialize(Some("nope")).unwrap_err();
        assert_eq!((error.errcode, error.message.as_str()), (Some(1), "unknown database nope"));
        connection.serialize(None).unwrap();
    }

    #[test]
    fn oversized_sql_is_refused_rather_than_truncated() {
        assert_eq!(super::super::error::c_length(usize::MAX).unwrap_err().errcode, Some(18));
    }
}
