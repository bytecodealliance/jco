//! Prepared statements: Node's parameter binding rules, its value conversions, and the ways a
//! statement runs (`all`, `get`, `run`, and `iterate`, which starts a cursor).

use std::{collections::HashMap, ffi::c_int};

use libsqlite3_sys as ffi;
use wash_runtime::wasmtime::{self, component::Resource};

use super::{
    SqliteCursor, SqliteResult, blocking,
    connection::{Connection, Options, Shared},
    error::{c_string, coded, invalid_state, sqlite_error, text},
};
use crate::{
    bindings::jco::node::sqlite::{Bindings, Changes, Column, Error, HostStatement, Row, Value},
    plugin::NodeView,
    state::lock,
};

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

/// What every way of running a statement looks like: the connection, the statement's id, how to
/// read its rows, and what to bind.
pub(super) type Run<T> = fn(&mut Connection, u64, Options, &Bindings) -> Result<T, Error>;

pub struct SqliteStatement {
    shared: Shared,
    id: u64,
    options: Options,
}

impl SqliteStatement {
    pub(super) fn new(shared: Shared, id: u64, options: Options) -> Self {
        Self { shared, id, options }
    }
}

impl Drop for SqliteStatement {
    fn drop(&mut self) {
        lock(&self.shared).finalize(self.id);
    }
}
// ---- Binding ----------------------------------------------------------------------------------

fn bind_value(
    db: *mut ffi::sqlite3,
    statement: *mut ffi::sqlite3_stmt,
    index: c_int,
    value: &Value,
) -> Result<(), Error> {
    // SAFETY: a live statement; text and blobs are copied by SQLite (SQLITE_TRANSIENT).
    let status = unsafe {
        match value {
            Value::Null => ffi::sqlite3_bind_null(statement, index),
            Value::Number(number) => ffi::sqlite3_bind_double(statement, index, *number),
            Value::Bigint(number) => ffi::sqlite3_bind_int64(statement, index, *number),
            Value::Text(text) => ffi::sqlite3_bind_text64(
                statement,
                index,
                text.as_ptr().cast(),
                text.len() as u64,
                ffi::SQLITE_TRANSIENT(),
                ffi::SQLITE_UTF8 as u8,
            ),
            Value::Blob(bytes) => ffi::sqlite3_bind_blob64(
                statement,
                index,
                bytes.as_ptr().cast(),
                bytes.len() as u64,
                ffi::SQLITE_TRANSIENT(),
            ),
        }
    };
    if status != ffi::SQLITE_OK {
        return Err(sqlite_error(db, status));
    }
    Ok(())
}

/// Bind as Node's `StatementSync::BindParams` does.
fn bind(
    db: *mut ffi::sqlite3,
    statement: *mut ffi::sqlite3_stmt,
    options: Options,
    bindings: &Bindings,
) -> Result<(), Error> {
    // SAFETY: a live statement.
    unsafe { ffi::sqlite3_clear_bindings(statement) };
    // SAFETY: a live statement.
    let count = unsafe { ffi::sqlite3_bind_parameter_count(statement) };
    let name_of = |index: c_int| {
        // SAFETY: a live statement and an index within its parameter count.
        text(unsafe { ffi::sqlite3_bind_parameter_name(statement, index) })
    };
    if let Some(named) = &bindings.named {
        // Parameters by their name without the `$`, `:` or `@` prefix.
        let mut bare: HashMap<String, String> = HashMap::new();
        if options.allow_bare_named_parameters {
            for index in 1..=count {
                let Some(full) = name_of(index) else { continue };
                let stripped = full[1..].to_owned();
                if let Some(existing) = bare.get(&stripped)
                    && existing != &full
                {
                    return Err(invalid_state(&format!(
                        "Cannot create bare named parameter '{stripped}' because of conflicting names '{existing}' and '{full}'."
                    )));
                }
                bare.insert(stripped, full);
            }
        }
        for (key, value) in named {
            let c_key = c_string(key)?;
            // SAFETY: a live statement and a NUL-terminated name.
            let mut index = unsafe { ffi::sqlite3_bind_parameter_index(statement, c_key.as_ptr()) };
            if index == 0
                && options.allow_bare_named_parameters
                && let Some(full) = bare.get(key)
            {
                let c_full = c_string(full)?;
                // SAFETY: as above.
                index = unsafe { ffi::sqlite3_bind_parameter_index(statement, c_full.as_ptr()) };
            }
            if index == 0 {
                if options.allow_unknown_named_parameters {
                    continue;
                }
                return Err(invalid_state(&format!("Unknown named parameter '{key}'")));
            }
            bind_value(db, statement, index, value)?;
        }
    }
    let mut anonymous = 1;
    for value in &bindings.positional {
        while anonymous <= count && name_of(anonymous).is_some() {
            anonymous += 1;
        }
        bind_value(db, statement, anonymous, value)?;
        anonymous += 1;
    }
    Ok(())
}

// ---- Rows -------------------------------------------------------------------------------------

fn too_large(value: i64) -> Error {
    coded(
        "RangeError",
        "ERR_OUT_OF_RANGE",
        format!("Value is too large to be represented as a JavaScript number: {value}"),
    )
}

fn column_value(statement: *mut ffi::sqlite3_stmt, index: c_int, options: Options) -> Result<Value, Error> {
    // SAFETY: a statement positioned on a row and a column within its count.
    unsafe {
        Ok(match ffi::sqlite3_column_type(statement, index) {
            ffi::SQLITE_INTEGER => {
                let value = ffi::sqlite3_column_int64(statement, index);
                if options.read_big_ints {
                    Value::Bigint(value)
                } else if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value) {
                    return Err(too_large(value));
                } else {
                    Value::Number(value as f64)
                }
            }
            ffi::SQLITE_FLOAT => Value::Number(ffi::sqlite3_column_double(statement, index)),
            ffi::SQLITE_TEXT => {
                let data = ffi::sqlite3_column_text(statement, index);
                let length = ffi::sqlite3_column_bytes(statement, index) as usize;
                let bytes = if data.is_null() { &[][..] } else { std::slice::from_raw_parts(data, length) };
                Value::Text(String::from_utf8_lossy(bytes).into_owned())
            }
            ffi::SQLITE_BLOB => {
                let data = ffi::sqlite3_column_blob(statement, index);
                let length = ffi::sqlite3_column_bytes(statement, index) as usize;
                Value::Blob(if data.is_null() {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(data.cast::<u8>(), length).to_vec()
                })
            }
            _ => Value::Null,
        })
    }
}

pub(super) fn read_row(statement: *mut ffi::sqlite3_stmt, options: Options) -> Result<Row, Error> {
    // SAFETY: a live statement.
    let count = unsafe { ffi::sqlite3_column_count(statement) };
    if options.return_arrays {
        return (0..count)
            .map(|index| column_value(statement, index, options))
            .collect::<Result<_, _>>()
            .map(Row::Array);
    }
    (0..count)
        .map(|index| {
            // SAFETY: a column within the statement's count.
            let name = text(unsafe { ffi::sqlite3_column_name(statement, index) }).unwrap_or_default();
            Ok((name, column_value(statement, index, options)?))
        })
        .collect::<Result<_, _>>()
        .map(Row::Object)
}

// ---- Execution --------------------------------------------------------------------------------

/// A statement reset, bound and ready to step.
struct Execution {
    db: *mut ffi::sqlite3,
    raw: *mut ffi::sqlite3_stmt,
    generation: u64,
}

fn begin(connection: &mut Connection, id: u64, options: Options, bindings: &Bindings) -> Result<Execution, Error> {
    let (raw, generation) = connection.restart(id)?;
    let db = connection.db()?;
    bind(db, raw, options, bindings)?;
    Ok(Execution { db, raw, generation })
}

pub(super) fn step(statement: *mut ffi::sqlite3_stmt) -> c_int {
    // SAFETY: a live statement.
    unsafe { ffi::sqlite3_step(statement) }
}

pub(super) fn reset(statement: *mut ffi::sqlite3_stmt) -> c_int {
    // SAFETY: a live statement.
    unsafe { ffi::sqlite3_reset(statement) }
}

pub(super) fn all(
    connection: &mut Connection,
    id: u64,
    options: Options,
    bindings: &Bindings,
) -> Result<Vec<Row>, Error> {
    let Execution { db, raw, .. } = begin(connection, id, options, bindings)?;
    let mut rows = Vec::new();
    let outcome = loop {
        match step(raw) {
            ffi::SQLITE_ROW => match read_row(raw, options) {
                Ok(row) => rows.push(row),
                Err(error) => break Err(error),
            },
            ffi::SQLITE_DONE => break Ok(()),
            status => break Err(sqlite_error(db, status)),
        }
    };
    reset(raw);
    outcome.map(|()| rows)
}

pub(super) fn get(
    connection: &mut Connection,
    id: u64,
    options: Options,
    bindings: &Bindings,
) -> Result<Option<Row>, Error> {
    let Execution { db, raw, .. } = begin(connection, id, options, bindings)?;
    let outcome = match step(raw) {
        ffi::SQLITE_ROW => read_row(raw, options).map(Some),
        ffi::SQLITE_DONE => Ok(None),
        status => Err(sqlite_error(db, status)),
    };
    reset(raw);
    outcome
}

pub(super) fn run(
    connection: &mut Connection,
    id: u64,
    options: Options,
    bindings: &Bindings,
) -> Result<Changes, Error> {
    let Execution { db, raw, .. } = begin(connection, id, options, bindings)?;
    step(raw);
    // A failed step reports its error again here.
    let status = reset(raw);
    if status != ffi::SQLITE_OK {
        return Err(sqlite_error(db, status));
    }
    // SAFETY: a live connection.
    let (changes, rowid) = unsafe { (ffi::sqlite3_changes64(db), ffi::sqlite3_last_insert_rowid(db)) };
    let number = |value: i64| if options.read_big_ints { Value::Bigint(value) } else { Value::Number(value as f64) };
    Ok(Changes { changes: number(changes), last_insert_rowid: number(rowid) })
}

/// Start an execution for a cursor to step, returning the generation it runs at. Nothing is
/// stepped yet: as in Node, the first row is fetched by the first `next`.
pub(super) fn iterate(
    connection: &mut Connection,
    id: u64,
    options: Options,
    bindings: &Bindings,
) -> Result<u64, Error> {
    begin(connection, id, options, bindings).map(|execution| execution.generation)
}

// ---- Host -------------------------------------------------------------------------------------

impl NodeView<'_> {
    /// Run a statement resource one of the ways above, off the async workers.
    async fn execute<T: Send + 'static>(
        &mut self,
        statement: &Resource<SqliteStatement>,
        parameters: Bindings,
        run: Run<T>,
    ) -> SqliteResult<T> {
        let statement = self.table.get(statement)?;
        let (shared, id, options) = (statement.shared.clone(), statement.id, statement.options);
        blocking(move || run(&mut lock(&shared), id, options, &parameters)).await
    }

    /// Change one of a live statement's options.
    fn configure(&mut self, statement: &Resource<SqliteStatement>, set: impl FnOnce(&mut Options)) -> SqliteResult<()> {
        let statement = self.table.get_mut(statement)?;
        if let Err(error) = lock(&statement.shared).statement(statement.id) {
            return Ok(Err(error));
        }
        set(&mut statement.options);
        Ok(Ok(()))
    }
}

impl HostStatement for NodeView<'_> {
    async fn all(&mut self, self_: Resource<SqliteStatement>, parameters: Bindings) -> SqliteResult<Vec<Row>> {
        self.execute(&self_, parameters, all).await
    }

    async fn get(&mut self, self_: Resource<SqliteStatement>, parameters: Bindings) -> SqliteResult<Option<Row>> {
        self.execute(&self_, parameters, get).await
    }

    async fn run(&mut self, self_: Resource<SqliteStatement>, parameters: Bindings) -> SqliteResult<Changes> {
        self.execute(&self_, parameters, run).await
    }

    async fn iterate(
        &mut self,
        self_: Resource<SqliteStatement>,
        parameters: Bindings,
    ) -> SqliteResult<Resource<SqliteCursor>> {
        let generation = match self.execute(&self_, parameters, iterate).await? {
            Ok(generation) => generation,
            Err(error) => return Ok(Err(error)),
        };
        let statement = self.table.get(&self_)?;
        let cursor = SqliteCursor::new(statement.shared.clone(), statement.id, generation, statement.options);
        Ok(Ok(self.table.push(cursor)?))
    }

    async fn columns(&mut self, self_: Resource<SqliteStatement>) -> SqliteResult<Vec<Column>> {
        let statement = self.table.get(&self_)?;
        let connection = lock(&statement.shared);
        Ok(connection.statement(statement.id).map(|raw| {
            // SAFETY: a live statement and columns within its count.
            unsafe {
                (0..ffi::sqlite3_column_count(raw))
                    .map(|index| Column {
                        column: text(ffi::sqlite3_column_origin_name(raw, index)),
                        database: text(ffi::sqlite3_column_database_name(raw, index)),
                        name: text(ffi::sqlite3_column_name(raw, index)).unwrap_or_default(),
                        table: text(ffi::sqlite3_column_table_name(raw, index)),
                        type_: text(ffi::sqlite3_column_decltype(raw, index)),
                    })
                    .collect()
            }
        }))
    }

    async fn source_sql(&mut self, self_: Resource<SqliteStatement>) -> SqliteResult<String> {
        let statement = self.table.get(&self_)?;
        let connection = lock(&statement.shared);
        // SAFETY: a live statement.
        Ok(connection.statement(statement.id).map(|raw| text(unsafe { ffi::sqlite3_sql(raw) }).unwrap_or_default()))
    }

    async fn expanded_sql(&mut self, self_: Resource<SqliteStatement>) -> SqliteResult<String> {
        let statement = self.table.get(&self_)?;
        let connection = lock(&statement.shared);
        Ok(connection.statement(statement.id).and_then(|raw| {
            // SAFETY: a live statement; the expansion is freed after copying.
            let expanded = unsafe { ffi::sqlite3_expanded_sql(raw) };
            let sql = text(expanded).ok_or_else(|| sqlite_error(std::ptr::null_mut(), ffi::SQLITE_NOMEM))?;
            // SAFETY: allocated by SQLite.
            unsafe { ffi::sqlite3_free(expanded.cast()) };
            Ok(sql)
        }))
    }

    async fn set_read_big_ints(&mut self, self_: Resource<SqliteStatement>, enabled: bool) -> SqliteResult<()> {
        self.configure(&self_, |options| options.read_big_ints = enabled)
    }

    async fn set_return_arrays(&mut self, self_: Resource<SqliteStatement>, enabled: bool) -> SqliteResult<()> {
        self.configure(&self_, |options| options.return_arrays = enabled)
    }

    async fn set_allow_bare_named_parameters(
        &mut self,
        self_: Resource<SqliteStatement>,
        enabled: bool,
    ) -> SqliteResult<()> {
        self.configure(&self_, |options| options.allow_bare_named_parameters = enabled)
    }

    async fn set_allow_unknown_named_parameters(
        &mut self,
        self_: Resource<SqliteStatement>,
        enabled: bool,
    ) -> SqliteResult<()> {
        self.configure(&self_, |options| options.allow_unknown_named_parameters = enabled)
    }

    async fn drop(&mut self, rep: Resource<SqliteStatement>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        super::testing::{memory, none},
        *,
    };

    #[test]
    fn binds_bare_named_and_anonymous_parameters_like_node() {
        let mut connection = memory();
        let options = connection.defaults;
        let create = connection.prepare("CREATE TABLE t(id INTEGER PRIMARY KEY, value TEXT)").unwrap();
        run(&mut connection, create, options, &none()).unwrap();
        let insert = connection.prepare("INSERT INTO t VALUES ($id, ?)").unwrap();
        let changes = run(
            &mut connection,
            insert,
            options,
            &Bindings {
                named: Some(vec![("id".into(), Value::Number(1.0))]),
                positional: vec![Value::Text("hello".into())],
            },
        )
        .unwrap();
        assert!(matches!(changes.last_insert_rowid, Value::Number(n) if n == 1.0));
        let error = run(
            &mut connection,
            insert,
            options,
            &Bindings { named: Some(vec![("nope".into(), Value::Null)]), positional: vec![] },
        )
        .unwrap_err();
        assert_eq!(error.message, "Unknown named parameter 'nope'");
        let duplicate = run(
            &mut connection,
            insert,
            options,
            &Bindings {
                named: Some(vec![("id".into(), Value::Number(1.0))]),
                positional: vec![Value::Text("again".into())],
            },
        )
        .unwrap_err();
        assert_eq!(
            (duplicate.code.as_deref(), duplicate.errcode, duplicate.errstr.as_deref()),
            (Some("ERR_SQLITE_ERROR"), Some(1555), Some("constraint failed"))
        );
        connection.close().unwrap();
        assert_eq!(all(&mut connection, insert, options, &none()).unwrap_err().message, "database is not open");
    }
}
