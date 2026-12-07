//! `SQLTagStore`: tagged template SQL, with the statements it prepares kept in a
//! least-recently-used cache.

use wash_runtime::wasmtime::{self, component::Resource};

use super::{
    SqliteCursor, SqliteResult, blocking,
    connection::{Connection, Options, Shared},
    error::finalized,
    statement::{self, Run},
};
use crate::{
    bindings::jco::node::sqlite::{Bindings, Changes, Error, HostTagStore, Row, Value},
    plugin::NodeView,
    state::lock,
};

/// One tag store's prepared statements. It lives on the connection, next to the statements
/// themselves, so whatever finalizes those empties it in the same breath.
pub(super) struct Cache {
    capacity: usize,
    /// Statement ids by SQL, least recently used first.
    entries: Vec<(String, u64)>,
}

impl Cache {
    /// Drop every entry without finalizing: for when the statements are already gone.
    pub(super) fn forget(&mut self) {
        self.entries.clear();
    }
}

pub struct SqliteTagStore {
    shared: Shared,
    id: u64,
}

impl SqliteTagStore {
    pub(super) fn new(shared: Shared, id: u64) -> Self {
        Self { shared, id }
    }
}

impl Drop for SqliteTagStore {
    fn drop(&mut self) {
        let mut connection = lock(&self.shared);
        if let Some(cache) = connection.tag_stores.remove(&self.id) {
            finalize(&mut connection, cache.entries);
        }
    }
}

fn finalize(connection: &mut Connection, entries: impl IntoIterator<Item = (String, u64)>) {
    for (_, statement) in entries {
        connection.finalize(statement);
    }
}

/// Add a tag store to the connection, returning its id there.
pub(super) fn create(connection: &mut Connection, capacity: f64) -> Result<u64, Error> {
    connection.db()?;
    let id = connection.id();
    connection.tag_stores.insert(id, Cache { capacity: capacity.max(0.0) as usize, entries: Vec::new() });
    Ok(id)
}

fn cache(connection: &mut Connection, store: u64) -> Result<&mut Cache, Error> {
    connection.tag_stores.get_mut(&store).ok_or_else(finalized)
}

/// The statement for a template's SQL, prepared on first use.
fn statement(connection: &mut Connection, store: u64, parts: &[String]) -> Result<u64, Error> {
    let sql = parts.join("?");
    let cached = cache(connection, store)?;
    if let Some(position) = cached.entries.iter().position(|(cached, _)| *cached == sql) {
        let entry = cached.entries.remove(position);
        let id = entry.1;
        cached.entries.push(entry);
        return Ok(id);
    }
    let id = connection.prepare(&sql)?;

    // Room is made before the new statement goes in, so it is never the one evicted: a store of
    // capacity zero still keeps the statement it is about to run.
    let cached = cache(connection, store)?;
    let excess = (cached.entries.len() + 1).saturating_sub(cached.capacity.max(1));
    let evicted: Vec<_> = cached.entries.drain(..excess).collect();
    cached.entries.push((sql, id));
    finalize(connection, evicted);
    Ok(id)
}

/// Run a template one of the ways a statement runs, with the connection's default options.
/// Also returns the statement and options used, which a cursor needs to carry on.
fn tagged<T>(
    connection: &mut Connection,
    store: u64,
    parts: &[String],
    parameters: Vec<Value>,
    run: Run<T>,
) -> Result<(u64, Options, T), Error> {
    let id = statement(connection, store, parts)?;
    let options = connection.defaults;
    let outcome = run(connection, id, options, &Bindings { named: None, positional: parameters })?;
    Ok((id, options, outcome))
}

impl NodeView<'_> {
    async fn tagged<T: Send + 'static>(
        &mut self,
        store: &Resource<SqliteTagStore>,
        parts: Vec<String>,
        parameters: Vec<Value>,
        run: Run<T>,
    ) -> SqliteResult<(u64, Options, T)> {
        let store = self.table.get(store)?;
        let (shared, store) = (store.shared.clone(), store.id);
        blocking(move || tagged(&mut lock(&shared), store, &parts, parameters, run)).await
    }

    fn cache<T>(&mut self, store: &Resource<SqliteTagStore>, read: impl FnOnce(&mut Cache) -> T) -> SqliteResult<T> {
        let store = self.table.get(store)?;
        Ok(cache(&mut lock(&store.shared), store.id).map(read))
    }
}

impl HostTagStore for NodeView<'_> {
    async fn all(
        &mut self,
        self_: Resource<SqliteTagStore>,
        parts: Vec<String>,
        parameters: Vec<Value>,
    ) -> SqliteResult<Vec<Row>> {
        Ok(self.tagged(&self_, parts, parameters, statement::all).await?.map(|(_, _, rows)| rows))
    }

    async fn get(
        &mut self,
        self_: Resource<SqliteTagStore>,
        parts: Vec<String>,
        parameters: Vec<Value>,
    ) -> SqliteResult<Option<Row>> {
        Ok(self.tagged(&self_, parts, parameters, statement::get).await?.map(|(_, _, row)| row))
    }

    async fn run(
        &mut self,
        self_: Resource<SqliteTagStore>,
        parts: Vec<String>,
        parameters: Vec<Value>,
    ) -> SqliteResult<Changes> {
        Ok(self.tagged(&self_, parts, parameters, statement::run).await?.map(|(_, _, changes)| changes))
    }

    async fn iterate(
        &mut self,
        self_: Resource<SqliteTagStore>,
        parts: Vec<String>,
        parameters: Vec<Value>,
    ) -> SqliteResult<Resource<SqliteCursor>> {
        let (id, options, generation) = match self.tagged(&self_, parts, parameters, statement::iterate).await? {
            Ok(started) => started,
            Err(error) => return Ok(Err(error)),
        };
        let shared = self.table.get(&self_)?.shared.clone();
        Ok(Ok(self.table.push(SqliteCursor::new(shared, id, generation, options))?))
    }

    async fn size(&mut self, self_: Resource<SqliteTagStore>) -> SqliteResult<f64> {
        self.cache(&self_, |cache| cache.entries.len() as f64)
    }

    async fn capacity(&mut self, self_: Resource<SqliteTagStore>) -> SqliteResult<f64> {
        self.cache(&self_, |cache| cache.capacity as f64)
    }

    async fn clear(&mut self, self_: Resource<SqliteTagStore>) -> SqliteResult<()> {
        let store = self.table.get(&self_)?;
        let mut connection = lock(&store.shared);
        Ok(cache(&mut connection, store.id).map(|cache| std::mem::take(&mut cache.entries)).map(|entries| {
            finalize(&mut connection, entries);
        }))
    }

    async fn drop(&mut self, rep: Resource<SqliteTagStore>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        super::testing::{memory, parts},
        *,
    };

    fn size(connection: &mut Connection, store: u64) -> usize {
        cache(connection, store).unwrap().entries.len()
    }

    #[test]
    fn a_cached_statement_survives_closing_and_reopening_the_database() {
        let mut connection = memory();
        let store = create(&mut connection, 10.0).unwrap();
        let template = parts(&["SELECT ", " AS n"]);
        tagged(&mut connection, store, &template, vec![Value::Number(1.0)], statement::get).unwrap();
        assert_eq!(size(&mut connection, store), 1);

        // Closing finalizes the cached statement; the cache must not go on handing it out.
        connection.close().unwrap();
        assert_eq!(size(&mut connection, store), 0);
        let closed = tagged(&mut connection, store, &template, vec![Value::Number(1.0)], statement::get).unwrap_err();
        assert_eq!(closed.message, "database is not open");
        connection.open().unwrap();
        let (_, _, row) = tagged(&mut connection, store, &template, vec![Value::Number(2.0)], statement::get).unwrap();
        assert!(row.is_some());
    }

    #[test]
    fn the_cache_evicts_the_least_recently_used_statement() {
        let mut connection = memory();
        let store = create(&mut connection, 2.0).unwrap();
        let run = |connection: &mut Connection, sql: &str| {
            tagged(connection, store, &parts(&[sql]), Vec::new(), statement::get).map(|(id, _, _)| id)
        };
        let one = run(&mut connection, "SELECT 1").unwrap();
        let two = run(&mut connection, "SELECT 2").unwrap();
        assert_eq!(run(&mut connection, "SELECT 1").unwrap(), one);
        run(&mut connection, "SELECT 3").unwrap();
        assert_eq!(size(&mut connection, store), 2);
        // `SELECT 2` was the one evicted, and finalized.
        assert!(connection.statement(one).is_ok());
        assert!(connection.statement(two).is_err());
    }

    #[test]
    fn a_store_without_capacity_still_runs_its_statement() {
        for capacity in [0.0, f64::NAN, -1.0] {
            let mut connection = memory();
            let store = create(&mut connection, capacity).unwrap();
            let (_, _, row) =
                tagged(&mut connection, store, &parts(&["SELECT 1"]), Vec::new(), statement::get).unwrap();
            assert!(row.is_some());
            tagged(&mut connection, store, &parts(&["SELECT 2"]), Vec::new(), statement::get).unwrap();
            assert_eq!(size(&mut connection, store), 1);
        }
    }
}
