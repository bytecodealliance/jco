//! `jco:node/sqlite`: `node:sqlite` on the SQLite C API, following Node's `node_sqlite.cc`:
//! the same open flags and defaults, parameter binding rules (bare named parameters, anonymous
//! positions skipping named ones), value conversions (numbers unless `readBigInts`, with Node's
//! range check), and error shapes (`ERR_SQLITE_ERROR` with `errcode`/`errstr`,
//! `ERR_INVALID_STATE` for closed databases and finalized statements).
//!
//! What a guest reaches with this grant is decided here rather than by the guest:
//!
//! - Every file SQLite opens by name goes through the instance's own VFS (see `vfs`), which
//!   confines it to the instance's file roots as `node:fs` paths are: the database itself
//!   (`file:` URIs included), its journal and log, a backup's destination, and what SQL names
//!   (`ATTACH`, `VACUUM INTO`), absolute or relative to the guest's working directory. A
//!   database below a read-only root opens read-only. SQLite's own VFS then opens each through
//!   its directory, held open, so the file reached is the one that was checked. Temporary
//!   files are the exception: unnamed, and in the host's temporary directory.
//! - That VFS is per instance, so SQLite's process-wide shared cache is too: a shared in-memory
//!   database is shared by one instance's connections and no one else's.
//! - A `file:` URI may carry only the parameters in `path::PARAMETERS`; `vfs` and `modeof`,
//!   which reach past the VFS, are refused, in SQL by an authorizer (see `connection`), which
//!   also refuses a database name that is not a literal.
//! - Loading an extension is loading native code, so it needs the `ffi` grant as well, and the
//!   library is one `ffi` would load.
//!
//! SQLite reads disks and waits on locks, so anything that runs SQL happens on a blocking
//! thread, not on the async worker the guest was called from.

mod backup;
mod connection;
mod cursor;
mod database;
mod error;
mod path;
mod session;
mod statement;
mod tag_store;
mod vfs;

use std::sync::{Arc, Mutex};

use wash_runtime::wasmtime::{self, component::Resource};

use self::connection::{Connection, Shared};
pub use self::{cursor::SqliteCursor, session::SqliteSession, statement::SqliteStatement, tag_store::SqliteTagStore};
use crate::{
    bindings::jco::node::sqlite::{BackupOptions, DatabaseOptions, Error, Host, Path},
    hosts::require,
    plugin::NodeView,
    state::{Capability, lock},
};

type SqliteResult<T> = wasmtime::Result<Result<T, Error>>;

pub struct SqliteDatabase {
    shared: Shared,
}

/// Run SQLite work on a blocking thread. The guest waits for it either way; the async worker
/// it called from does not.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> wasmtime::Result<T> {
    Ok(tokio::task::spawn_blocking(work).await?)
}

impl Host for NodeView<'_> {
    async fn open_database(&mut self, path: Path, options: DatabaseOptions) -> SqliteResult<Resource<SqliteDatabase>> {
        require!(self, Capability::Sqlite);
        let name = match path::name(path) {
            Ok(name) => name,
            Err(error) => return Ok(Err(error)),
        };
        let open = options.open.unwrap_or(true);
        let node = self.node.clone();
        let opened = blocking(move || {
            let mut connection = Connection::new(node, name, options);
            if open {
                connection.open()?;
            }
            Ok(connection)
        });
        Ok(match opened.await? {
            Ok(connection) => Ok(self.table.push(SqliteDatabase { shared: Arc::new(Mutex::new(connection)) })?),
            Err(error) => Err(error),
        })
    }

    async fn backup(
        &mut self,
        source: Resource<SqliteDatabase>,
        path: Path,
        options: BackupOptions,
    ) -> SqliteResult<f64> {
        let shared = self.table.get(&source)?.shared.clone();
        let destination = match path::name(path) {
            Ok(destination) => destination,
            Err(error) => return Ok(Err(error)),
        };
        let patience = self.node.limits.sqlite.backup_patience();
        blocking(move || backup::backup(&lock(&shared), &destination, &options, patience)).await
    }
}

/// What the unit tests of this module's parts share.
#[cfg(test)]
mod testing {
    use std::{path::PathBuf, sync::Arc};

    use super::connection::Connection;
    use crate::{
        bindings::jco::node::sqlite::{Bindings, DatabaseOptions, StatementOptions},
        state::{Grants, InstanceTemplate, NodeInstance},
    };

    pub(super) fn options() -> DatabaseOptions {
        DatabaseOptions {
            open: None,
            read_only: None,
            enable_foreign_key_constraints: None,
            enable_double_quoted_string_literals: None,
            allow_extension: None,
            timeout: None,
            defensive: None,
            statement: StatementOptions {
                read_big_ints: None,
                return_arrays: None,
                allow_bare_named_parameters: None,
                allow_unknown_named_parameters: None,
            },
            limits: Vec::new(),
        }
    }

    /// An instance of a host that allows any native code, so that `grants` alone decide.
    pub(super) fn node(grants: Grants) -> Arc<NodeInstance> {
        NodeInstance::new(
            &InstanceTemplate { grants, native: crate::state::NativeCode::ANY, ..InstanceTemplate::default() },
            crate::paths::FsRoots::Unconfined,
        )
    }

    /// An open connection to `name`, for an instance holding `grants`.
    pub(super) fn connect(name: &str, options: DatabaseOptions, grants: Grants) -> Connection {
        let mut connection = Connection::new(node(grants), name.into(), options);
        connection.open().unwrap();
        connection
    }

    pub(super) fn memory_named(name: &str) -> Connection {
        connect(name, options(), Grants::none())
    }

    pub(super) fn memory() -> Connection {
        memory_named(":memory:")
    }

    pub(super) fn none() -> Bindings {
        Bindings { named: None, positional: Vec::new() }
    }

    pub(super) fn parts(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| (*part).to_owned()).collect()
    }

    /// A directory of a test's own, removed when the test is done with it.
    pub(super) struct Scratch(PathBuf);

    impl Scratch {
        pub(super) fn join(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    pub(super) fn scratch(name: &str) -> Scratch {
        let directory = std::env::temp_dir().join(format!("jco-node-sqlite-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        Scratch(directory)
    }
}
