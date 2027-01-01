//! `sqlite.backup()`: copying a database, a batch of pages at a time, into another file.

use std::{ffi::c_int, time::Duration};

use libsqlite3_sys as ffi;

use super::{
    connection::{Connection, open_handle},
    database::schema,
    error::{coded, sqlite_error},
};
use crate::bindings::jco::node::sqlite::{BackupOptions, Error};

/// The pause between retries of a locked step.
const RETRY_EVERY: Duration = Duration::from_millis(25);

/// The destination connection, closed when the backup ends however it ends.
struct Destination(*mut ffi::sqlite3);

impl Drop for Destination {
    fn drop(&mut self) {
        // SAFETY: opened by `backup` and closed once, after the backup object using it.
        unsafe { ffi::sqlite3_close(self.0) };
    }
}

/// Pages per step. A negative rate copies everything in one step, as SQLite defines it; zero
/// would copy nothing and never finish, so it is refused.
fn pages_per_step(rate: Option<f64>) -> Result<c_int, Error> {
    let rate = rate.unwrap_or(100.0);
    if !rate.is_finite() || rate.fract() != 0.0 {
        return Err(coded("TypeError", "ERR_INVALID_ARG_TYPE", "The \"options.rate\" argument must be an integer."));
    }
    if rate == 0.0 {
        return Err(coded(
            "RangeError",
            "ERR_OUT_OF_RANGE",
            "The value of \"options.rate\" is out of range. It must be != 0. Received 0",
        ));
    }
    Ok(rate.clamp(-1.0, f64::from(c_int::MAX)) as c_int)
}

/// Copy `source` into the database named `destination`, returning the number of pages copied.
///
/// The caller holds the source's lock throughout, so the source cannot be closed under the
/// backup. A step that finds either side locked is retried until `patience` has been spent
/// waiting, and the backup then fails with SQLite's busy error.
pub(super) fn backup(
    source: &Connection,
    destination: &str,
    options: &BackupOptions,
    patience: Duration,
) -> Result<f64, Error> {
    let source_db = source.db()?;
    let source_name = schema(options.source.as_deref())?;
    let target_name = schema(options.target.as_deref())?;
    let rate = pages_per_step(options.rate)?;
    let flags = ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE;
    let destination = Destination(open_handle(source.vfs()?, destination, flags)?);

    // SAFETY: both connections are live.
    let backup =
        unsafe { ffi::sqlite3_backup_init(destination.0, target_name.as_ptr(), source_db, source_name.as_ptr()) };
    if backup.is_null() {
        return Err(sqlite_error(destination.0, ffi::SQLITE_ERROR));
    }
    let mut waited = Duration::ZERO;
    let status = loop {
        // SAFETY: a live backup.
        match unsafe { ffi::sqlite3_backup_step(backup, rate) } {
            // Pages were copied and more remain.
            ffi::SQLITE_OK => {}
            ffi::SQLITE_BUSY | ffi::SQLITE_LOCKED if waited < patience => {
                std::thread::sleep(RETRY_EVERY);
                waited += RETRY_EVERY;
            }
            status => break status,
        }
    };
    // SAFETY: a live backup.
    let pages = unsafe { ffi::sqlite3_backup_pagecount(backup) };
    // SAFETY: finished once; this also leaves the step's error on the destination connection.
    unsafe { ffi::sqlite3_backup_finish(backup) };
    if status == ffi::SQLITE_DONE { Ok(f64::from(pages)) } else { Err(sqlite_error(destination.0, status)) }
}

#[cfg(test)]
mod tests {
    use super::{
        super::{
            statement::get,
            testing::{memory, memory_named, none, scratch},
        },
        *,
    };
    use crate::limits::SqliteLimits;

    /// The host's default wait on a locked database.
    fn patience() -> Duration {
        SqliteLimits::default().backup_patience()
    }

    fn options(rate: Option<f64>) -> BackupOptions {
        BackupOptions { source: None, target: None, rate }
    }

    fn populated() -> Connection {
        let connection = memory();
        connection.exec("CREATE TABLE t(n); INSERT INTO t VALUES (42)").unwrap();
        connection
    }

    #[test]
    fn copies_every_page_at_any_usable_rate() {
        let directory = scratch("backup-rates");
        for (index, rate) in [None, Some(1.0), Some(-1.0), Some(-5e9), Some(1e12)].into_iter().enumerate() {
            let source = populated();
            let destination = directory.join(&format!("copy-{index}.db"));
            let pages = backup(&source, destination.to_str().unwrap(), &options(rate), patience()).unwrap();
            assert!(pages > 0.0);
            let mut copy = memory_named(destination.to_str().unwrap());
            let defaults = copy.defaults;
            let select = copy.prepare("SELECT n FROM t").unwrap();
            assert!(get(&mut copy, select, defaults, &none()).unwrap().is_some());
        }
    }

    #[test]
    fn a_rate_that_copies_nothing_is_refused() {
        let directory = scratch("backup-zero");
        let destination = directory.join("copy.db");
        let source = populated();
        let run = |rate| backup(&source, destination.to_str().unwrap(), &options(Some(rate)), patience()).unwrap_err();
        assert_eq!(run(0.0).code.as_deref(), Some("ERR_OUT_OF_RANGE"));
        assert_eq!(run(f64::NAN).code.as_deref(), Some("ERR_INVALID_ARG_TYPE"));
        assert_eq!(run(f64::INFINITY).code.as_deref(), Some("ERR_INVALID_ARG_TYPE"));
        assert_eq!(run(1.5).code.as_deref(), Some("ERR_INVALID_ARG_TYPE"));
    }

    #[test]
    fn a_locked_destination_fails_once_patience_runs_out() {
        let directory = scratch("backup-busy");
        let destination = directory.join("copy.db");
        let holder = memory_named(destination.to_str().unwrap());
        holder.exec("CREATE TABLE held(n); BEGIN EXCLUSIVE").unwrap();
        let source = populated();
        let patience = Duration::from_millis(100);
        let started = std::time::Instant::now();
        let error = backup(&source, destination.to_str().unwrap(), &options(None), patience).unwrap_err();
        assert_eq!((error.code.as_deref(), error.errcode), (Some("ERR_SQLITE_ERROR"), Some(ffi::SQLITE_BUSY)));
        assert!(started.elapsed() >= patience);
        assert!(started.elapsed() < Duration::from_secs(10));

        // Once the lock is gone the same backup goes through.
        holder.exec("COMMIT").unwrap();
        assert!(backup(&source, destination.to_str().unwrap(), &options(None), patience).unwrap() > 0.0);
    }
}
