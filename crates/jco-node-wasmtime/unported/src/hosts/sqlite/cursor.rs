//! Cursors: one execution of a statement, stepped a row at a time across host calls.

use libsqlite3_sys as ffi;
use wash_runtime::wasmtime::{self, component::Resource};

use super::{
    SqliteResult, blocking,
    connection::{Connection, Options, Shared},
    error::sqlite_error,
    statement::{read_row, reset, step},
};
use crate::{
    bindings::jco::node::sqlite::{Error, HostCursor, Row},
    plugin::NodeView,
    state::lock,
};

/// One execution of a statement, stepped a row at a time. It borrows the statement rather than
/// owning one: running the statement again restarts it under a new generation, and the cursor
/// then refuses to go on instead of reading rows from the wrong execution.
pub struct SqliteCursor {
    shared: Shared,
    id: u64,
    generation: u64,
    options: Options,
    done: bool,
}

impl SqliteCursor {
    pub(super) fn new(shared: Shared, id: u64, generation: u64, options: Options) -> Self {
        Self { shared, id, generation, options, done: false }
    }

    /// Node's `iterator.return()`: stop early, releasing the read transaction the statement
    /// holds mid-step. Nothing to release once the statement has moved on to another execution.
    fn release(&mut self) {
        if std::mem::replace(&mut self.done, true) {
            return;
        }
        if let Ok(raw) = lock(&self.shared).cursor_statement(self.id, self.generation) {
            // SAFETY: a live statement.
            unsafe { ffi::sqlite3_reset(raw) };
        }
    }
}

impl Drop for SqliteCursor {
    fn drop(&mut self) {
        self.release();
    }
}

/// Step a cursor's statement once. The statement is reset as soon as it has no more rows.
fn advance(connection: &Connection, id: u64, generation: u64, options: Options) -> Result<Option<Row>, Error> {
    let raw = connection.cursor_statement(id, generation)?;
    let outcome = match step(raw) {
        ffi::SQLITE_ROW => read_row(raw, options).map(Some),
        ffi::SQLITE_DONE => Ok(None),
        status => Err(sqlite_error(connection.db()?, status)),
    };
    if !matches!(outcome, Ok(Some(_))) {
        reset(raw);
    }
    outcome
}

impl HostCursor for NodeView<'_> {
    async fn next(&mut self, self_: Resource<SqliteCursor>) -> SqliteResult<Option<Row>> {
        let cursor = self.table.get(&self_)?;
        if cursor.done {
            return Ok(Ok(None));
        }
        let (shared, id, generation, options) = (cursor.shared.clone(), cursor.id, cursor.generation, cursor.options);
        let outcome = blocking(move || advance(&lock(&shared), id, generation, options)).await?;
        if !matches!(outcome, Ok(Some(_))) {
            // `advance` has reset the statement, or it was never this cursor's to reset.
            self.table.get_mut(&self_)?.done = true;
        }
        Ok(outcome)
    }

    async fn close(&mut self, self_: Resource<SqliteCursor>) -> SqliteResult<()> {
        self.table.get_mut(&self_)?.release();
        Ok(Ok(()))
    }

    async fn drop(&mut self, rep: Resource<SqliteCursor>) -> wasmtime::Result<()> {
        // Dropping releases the statement like `close`, through the cursor's `Drop`.
        self.table.delete(rep)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        super::{
            statement::{get, iterate, run},
            testing::{memory, none},
        },
        *,
    };
    use crate::bindings::jco::node::sqlite::{Bindings, Value};

    fn positional(values: Vec<Value>) -> Bindings {
        Bindings { named: None, positional: values }
    }

    fn first_number(row: Option<Row>) -> Option<f64> {
        match row? {
            Row::Object(columns) => match columns.first()?.1 {
                Value::Number(number) => Some(number),
                _ => None,
            },
            Row::Array(_) => None,
        }
    }

    #[test]
    fn a_cursor_is_invalidated_when_its_statement_runs_again() {
        let mut connection = memory();
        let options = connection.defaults;
        connection.exec("CREATE TABLE t(n); INSERT INTO t VALUES (1), (2), (3)").unwrap();
        let select = connection.prepare("SELECT n FROM t WHERE n >= ? ORDER BY n").unwrap();

        // An undisturbed cursor steps a row at a time.
        let cursor = iterate(&mut connection, select, options, &positional(vec![Value::Number(2.0)])).unwrap();
        assert_eq!(first_number(advance(&connection, select, cursor, options).unwrap()), Some(2.0));

        // Running the statement again must not hand the old cursor the new execution's rows.
        get(&mut connection, select, options, &positional(vec![Value::Number(1.0)])).unwrap();
        let error = advance(&connection, select, cursor, options).unwrap_err();
        assert_eq!(
            (error.code.as_deref(), error.message.as_str()),
            (Some("ERR_INVALID_STATE"), "iterator was invalidated")
        );

        // Nor does a second cursor on the same statement share the first one's position.
        let first = iterate(&mut connection, select, options, &positional(vec![Value::Number(1.0)])).unwrap();
        let second = iterate(&mut connection, select, options, &positional(vec![Value::Number(3.0)])).unwrap();
        assert!(advance(&connection, select, first, options).is_err());
        assert_eq!(first_number(advance(&connection, select, second, options).unwrap()), Some(3.0));
        assert!(advance(&connection, select, second, options).unwrap().is_none());
    }

    #[test]
    fn a_stale_cursor_does_not_repeat_a_write() {
        let mut connection = memory();
        let options = connection.defaults;
        connection.exec("CREATE TABLE t(n)").unwrap();
        let insert = connection.prepare("INSERT INTO t VALUES (?) RETURNING n").unwrap();
        let cursor = iterate(&mut connection, insert, options, &positional(vec![Value::Number(1.0)])).unwrap();
        run(&mut connection, insert, options, &positional(vec![Value::Number(2.0)])).unwrap();
        assert!(advance(&connection, insert, cursor, options).is_err());
        let count = connection.prepare("SELECT count(*) FROM t").unwrap();
        assert_eq!(first_number(get(&mut connection, count, options, &none()).unwrap()), Some(1.0));
    }

    #[test]
    fn dropping_a_cursor_releases_its_statement() {
        let shared: Shared = std::sync::Arc::new(std::sync::Mutex::new(memory()));
        let (select, generation, options) = {
            let mut connection = lock(&shared);
            let options = connection.defaults;
            connection.exec("CREATE TABLE t(n); INSERT INTO t VALUES (1), (2)").unwrap();
            let select = connection.prepare("SELECT n FROM t").unwrap();
            let generation = iterate(&mut connection, select, options, &none()).unwrap();
            advance(&connection, select, generation, options).unwrap();
            (select, generation, options)
        };
        let busy = |shared: &Shared| {
            let raw = lock(shared).statement(select).unwrap();
            // SAFETY: a live statement.
            unsafe { ffi::sqlite3_stmt_busy(raw) != 0 }
        };
        assert!(busy(&shared));
        drop(SqliteCursor::new(shared.clone(), select, generation, options));
        assert!(!busy(&shared));

        // A cursor the statement has moved on from leaves the newer execution alone.
        let stale = SqliteCursor::new(shared.clone(), select, generation, options);
        {
            let mut connection = lock(&shared);
            let current = iterate(&mut connection, select, options, &none()).unwrap();
            advance(&connection, select, current, options).unwrap();
        }
        drop(stale);
        assert!(busy(&shared));
    }
}
