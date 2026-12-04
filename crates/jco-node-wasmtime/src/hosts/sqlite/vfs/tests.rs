//! Tests of the instance VFS: where names lead, and what no name reaches.

use std::{os::unix::fs::symlink, path::PathBuf};

use super::{
    super::{
        backup::backup,
        connection::Connection,
        testing::{Scratch, options, scratch},
    },
    *,
};
use crate::{
    bindings::jco::node::sqlite::{BackupOptions, DatabaseOptions},
    limits::SqliteLimits,
    paths::Root,
    state::InstanceTemplate,
};

const CANNOT_OPEN: Option<i32> = Some(ffi::SQLITE_CANTOPEN);

/// `data/` shown read-write at `/mnt` and `frozen/` read-only at `/ro`, beside a `secret/` no
/// root shows. The guest starts in `/mnt/sub`.
struct Mounted {
    scratch: Scratch,
    node: Arc<NodeInstance>,
}

impl Mounted {
    fn new(name: &str) -> Self {
        let scratch = scratch(name);
        for directory in ["data/sub", "frozen", "secret"] {
            std::fs::create_dir_all(scratch.join(directory)).unwrap();
        }
        std::fs::write(scratch.join("secret/victim"), b"").unwrap();
        let host = |name: &str| scratch.join(name).canonicalize().unwrap();
        let roots = FsRoots::Confined(vec![
            Root::new("/mnt", host("data"), false).unwrap(),
            Root::new("/ro", host("frozen"), true).unwrap(),
        ]);
        let node = NodeInstance::new(&InstanceTemplate::default(), roots);
        node.process().cwd = "/mnt/sub".into();
        Self { scratch, node }
    }

    /// A host path below the scratch directory, with its links resolved.
    fn host(&self, path: &str) -> PathBuf {
        self.scratch.join("").canonicalize().unwrap().join(path)
    }

    fn connection(&self, name: &str, options: DatabaseOptions) -> Connection {
        Connection::new(Arc::clone(&self.node), name.into(), options)
    }

    fn open(&self, name: &str) -> Connection {
        let mut connection = self.connection(name, options());
        connection.open().unwrap();
        connection
    }
}

fn primary(error: Error) -> Option<i32> {
    error.errcode.map(|code| code & 0xff)
}

fn whole() -> BackupOptions {
    BackupOptions { source: None, target: None, rate: None }
}

#[test]
fn a_shared_cache_is_shared_within_one_instance_only() {
    let instance = || NodeInstance::new(&InstanceTemplate::default(), FsRoots::Unconfined);
    let (ours, theirs) = (instance(), instance());
    let open = |node: &Arc<NodeInstance>, name: &str| {
        let mut connection = Connection::new(Arc::clone(node), name.into(), options());
        connection.open().unwrap();
        connection
    };

    for name in ["file::memory:?cache=shared", "file:scratchpad?mode=memory&cache=shared"] {
        let writer = open(&ours, name);
        writer.exec("CREATE TABLE secrets(n); INSERT INTO secrets VALUES (42)").unwrap();
        // Another connection of the same instance is on the same database, as in Node.
        open(&ours, name).exec("SELECT n FROM secrets").unwrap();
        // Another instance naming it gets a database of its own.
        let other = open(&theirs, name);
        assert_eq!(other.exec("SELECT n FROM secrets").unwrap_err().message, "no such table: secrets", "{name}");
        other.exec("CREATE TABLE secrets(theirs)").unwrap();
        writer.exec("SELECT n FROM secrets").unwrap();
    }

    // `memdb` keeps its named databases for the whole process, so it is not on offer.
    let mut shared = Connection::new(Arc::clone(&ours), "file:/shared?vfs=memdb".into(), options());
    assert_eq!(shared.open().unwrap_err().message, "URI parameter is not available on this host: vfs");
}

#[test]
fn names_lead_into_the_roots_wherever_they_are_mounted() {
    let mounted = Mounted::new("vfs-mounted");
    let connection = mounted.open("app.db");
    connection.exec("CREATE TABLE t(n); INSERT INTO t VALUES (1)").unwrap();
    assert!(mounted.host("data/sub/app.db").is_file());
    assert_eq!(connection.location(None).unwrap().as_deref(), Some("/mnt/sub/app.db"));

    // SQL names files as the guest does: absolute, relative, or by URI.
    connection.exec("ATTACH '/mnt/other.db' AS other; CREATE TABLE other.t(n)").unwrap();
    connection.exec("ATTACH '../sibling.db' AS sibling; CREATE TABLE sibling.t(n)").unwrap();
    connection.exec("ATTACH 'file:uri.db?mode=rwc' AS uri; CREATE TABLE uri.t(n)").unwrap();
    connection.exec("VACUUM INTO '/mnt/vacuumed.db'").unwrap();
    connection.exec("VACUUM INTO 'vacuumed.db'").unwrap();
    assert_eq!(connection.location(Some("other")).unwrap().as_deref(), Some("/mnt/other.db"));
    assert_eq!(connection.location(Some("sibling")).unwrap().as_deref(), Some("/mnt/sibling.db"));
    assert!(backup(&connection, "copy.db", &whole(), SqliteLimits::default().backup_patience()).unwrap() > 0.0);
    for created in ["other.db", "sibling.db", "sub/uri.db", "vacuumed.db", "sub/vacuumed.db", "sub/copy.db"] {
        assert!(mounted.host("data").join(created).is_file(), "{created}");
    }
    mounted.open("/mnt/vacuumed.db").exec("SELECT n FROM t").unwrap();
    mounted.open("copy.db").exec("SELECT n FROM t").unwrap();

    // The write-ahead log and its index land beside the database.
    let logged = mounted.open("wal.db");
    logged.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(n); INSERT INTO t VALUES (1)").unwrap();
    assert!(mounted.host("data/sub/wal.db-wal").is_file());
    assert!(mounted.host("data/sub/wal.db-shm").is_file());
    // As does a rollback journal, while a transaction is open.
    connection.exec("BEGIN; INSERT INTO t VALUES (2)").unwrap();
    assert!(mounted.host("data/sub/app.db-journal").is_file());
    connection.exec("COMMIT").unwrap();
}

#[test]
fn nothing_outside_the_roots_is_opened_by_any_name() {
    let mounted = Mounted::new("vfs-escapes");
    symlink(mounted.host("secret"), mounted.host("data/out")).unwrap();
    symlink(mounted.host("secret/linked.db"), mounted.host("data/link.db")).unwrap();
    let connection = mounted.open("app.db");
    connection.exec("CREATE TABLE t(n); INSERT INTO t VALUES (1)").unwrap();

    let host_name = mounted.host("data/sub/app.db");
    let secret = mounted.host("secret/x.db");
    let escapes = [
        "/etc/passwd",
        "../../etc/x.db",
        "/mnt/../x.db",
        "/mnt/out/x.db",
        "/mnt/link.db",
        "file:///mnt/out/x.db?mode=rwc",
        "file:/mnt/sub/%2E%2E/%2E%2E/%2E%2E/x.db",
        // The host's own names mean nothing to the guest, inside a root or not.
        host_name.to_str().unwrap(),
        secret.to_str().unwrap(),
    ];
    for target in escapes {
        assert_eq!(mounted.connection(target, options()).open().unwrap_err().errcode, CANNOT_OPEN, "{target}");
        let attached = connection.exec(&format!("ATTACH '{target}' AS escaped; CREATE TABLE escaped.t(n)"));
        assert_eq!(primary(attached.unwrap_err()), CANNOT_OPEN, "{target}");
        let vacuumed = connection.exec(&format!("VACUUM INTO '{target}'"));
        assert_eq!(primary(vacuumed.unwrap_err()), CANNOT_OPEN, "{target}");
        let copied = backup(&connection, target, &whole(), SqliteLimits::default().backup_patience());
        assert_eq!(primary(copied.unwrap_err()), CANNOT_OPEN, "{target}");
    }
    let left: Vec<_> =
        std::fs::read_dir(mounted.host("secret")).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    assert_eq!(left, ["victim"]);
}

#[test]
fn a_journal_cannot_lead_sqlite_out_of_the_roots() {
    let mounted = Mounted::new("vfs-journals");

    // A journal that is a link out: SQLite would write the pages it is about to change there.
    symlink(mounted.host("secret/journal"), mounted.host("data/sub/linked.db-journal")).unwrap();
    let linked = mounted.open("linked.db");
    assert_eq!(primary(linked.exec("CREATE TABLE t(n)").unwrap_err()), CANNOT_OPEN);
    assert!(!mounted.host("secret/journal").exists());

    // A hot journal can name a super-journal, which SQLite looks for, reads and deletes, and
    // a guest with `fs` writes journals as it likes. So every path SQLite brings back to the
    // VFS is checked, wherever it got it.
    let vfs = Vfs::of(&mounted.node).unwrap();
    let check = |path: &str, access| {
        let path = CString::new(mounted.host(path).into_os_string().into_encoded_bytes()).unwrap();
        vfs.check(&path, access).map_err(|error| error.raw_os_error())
    };
    assert_eq!(check("data/sub/linked.db", Access::Write), Ok(()));
    assert_eq!(check("data/sub/not-there-yet.db-wal", Access::Write), Ok(()));
    assert_eq!(check("secret/victim", Access::Read), Err(Some(libc::EACCES)));
    assert_eq!(check("data/../secret/victim", Access::Read), Err(Some(libc::EACCES)));
    assert_eq!(check("data/sub/linked.db-journal", Access::Read), Err(Some(libc::EACCES)));
    assert_eq!(check("frozen/app.db-journal", Access::Read), Ok(()));
    assert_eq!(check("frozen/app.db-journal", Access::Write), Err(Some(libc::EROFS)));

    // An embedder whose guest's paths are the host's has nothing to check them against.
    let unconfined = Vfs::of(&NodeInstance::new(&InstanceTemplate::default(), FsRoots::Unconfined)).unwrap();
    assert!(unconfined.check(c"/anywhere/at/all", Access::Write).is_ok());
}

#[test]
fn what_sqlite_is_given_to_open_stays_where_it_was_checked() {
    let mounted = Mounted::new("vfs-anchored");
    let vfs = Vfs::of(&mounted.node).unwrap();
    let host = |path: &str| CString::new(mounted.host(path).into_os_string().into_encoded_bytes()).unwrap();

    // A file is a name in its directory, held: not the path that was checked.
    let (held, name) = vfs.anchored(&host("data/sub/app.db-wal"), Access::Write, Links::NoFollow).unwrap();
    assert!(held.starts_with("/proc/self/fd") && held.ends_with("app.db-wal"));
    assert_eq!(name.to_bytes(), held.as_os_str().as_bytes());
    // The directory swapped for a link out of the roots: the name still leads into the directory.
    std::fs::rename(mounted.host("data/sub"), mounted.host("data/moved")).unwrap();
    symlink(mounted.host("secret"), mounted.host("data/sub")).unwrap();
    std::fs::write(&held, b"").unwrap();
    assert!(mounted.host("data/moved/app.db-wal").is_file());
    // And checked now, the path is refused.
    let refused = vfs.anchored(&host("data/sub/app.db-wal"), Access::Write, Links::NoFollow).unwrap_err();
    assert_eq!(refused.raw_os_error(), Some(libc::EACCES));

    // A file SQLite asks about is the file itself, so a link under its name is not followed.
    let (held, _) = vfs.anchored(&host("data/moved/app.db-wal"), Access::Read, Links::Follow).unwrap();
    assert_eq!(held.canonicalize().unwrap(), mounted.host("data/moved/app.db-wal"));
    symlink(mounted.host("secret/victim"), mounted.host("data/linked")).unwrap();
    assert!(vfs.anchored(&host("data/linked"), Access::Read, Links::Follow).is_err());
    assert!(vfs.anchored(&host("data/missing"), Access::Read, Links::Follow).is_err());
}

#[test]
fn an_open_database_keeps_its_directory_whatever_becomes_of_the_path() {
    let mounted = Mounted::new("vfs-held");
    let connection = mounted.open("file:app.db?psow=1");
    connection.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(n); INSERT INTO t VALUES (1)").unwrap();
    // A second connection shares the first one's `-shm` mapping, and outlives it.
    let second = mounted.open("app.db");
    second.exec("INSERT INTO t VALUES (2)").unwrap();
    drop(connection);

    // The directory is moved and a link out of the roots put in its place. The log's path is
    // refused from now on, and what SQLite holds open is still in the directory.
    std::fs::rename(mounted.host("data/sub"), mounted.host("data/moved")).unwrap();
    symlink(mounted.host("secret"), mounted.host("data/sub")).unwrap();
    second.exec("INSERT INTO t VALUES (3)").unwrap();
    assert!(mounted.connection("app.db", options()).open().is_err());
    // Closing the last connection removes the log and its index: by the names they were opened
    // with, in the directory they are in.
    drop(second);
    let mut left: Vec<_> =
        std::fs::read_dir(mounted.host("data/moved")).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    left.sort();
    assert!(left.iter().all(|name| name != "app.db-shm"), "{left:?}");
    assert!(left.iter().any(|name| name == "app.db"), "{left:?}");
    let secret: Vec<_> =
        std::fs::read_dir(mounted.host("secret")).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    assert_eq!(secret, ["victim"]);
}

#[test]
fn the_last_connection_to_close_takes_the_log_and_its_index_with_it() {
    let mounted = Mounted::new("vfs-wal-close");
    let first = mounted.open("wal.db");
    first.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(n); INSERT INTO t VALUES (1)").unwrap();
    let second = mounted.open("/mnt/sub/wal.db");
    second.exec("INSERT INTO t VALUES (2)").unwrap();
    // The index was mapped by the first connection, which goes first.
    drop(first);
    assert!(mounted.host("data/sub/wal.db-shm").is_file());
    second.exec("INSERT INTO t VALUES (3)").unwrap();
    drop(second);
    for gone in ["wal.db-shm", "wal.db-wal"] {
        assert!(!mounted.host("data/sub").join(gone).exists(), "{gone}");
    }
    mounted.open("wal.db").exec("SELECT n FROM t").unwrap();
}

#[test]
fn a_read_only_root_is_read_and_never_written() {
    let mounted = Mounted::new("vfs-read-only");
    mounted.open("/mnt/app.db").exec("CREATE TABLE t(n); INSERT INTO t VALUES (1)").unwrap();
    std::fs::copy(mounted.host("data/app.db"), mounted.host("frozen/app.db")).unwrap();
    let read_only = |error: Error| assert_eq!(primary(error), Some(ffi::SQLITE_READONLY));

    // Whatever the connection asks for, the database opens read-only.
    for name in ["/ro/app.db", "file:/ro/app.db?mode=rwc"] {
        let frozen = mounted.open(name);
        frozen.exec("SELECT n FROM t").unwrap();
        read_only(frozen.exec("INSERT INTO t VALUES (2)").unwrap_err());
    }
    assert_eq!(mounted.connection("/ro/new.db", options()).open().unwrap_err().errcode, CANNOT_OPEN);

    // And SQL on a writable connection reaches it no further.
    let connection = mounted.open("/mnt/app.db");
    connection.exec("ATTACH '/ro/app.db' AS frozen; SELECT n FROM frozen.t").unwrap();
    read_only(connection.exec("INSERT INTO frozen.t VALUES (2)").unwrap_err());
    assert_eq!(primary(connection.exec("VACUUM INTO '/ro/vacuumed.db'").unwrap_err()), CANNOT_OPEN);
    assert_eq!(
        primary(backup(&connection, "/ro/copy.db", &whole(), SqliteLimits::default().backup_patience()).unwrap_err()),
        CANNOT_OPEN
    );
    let left: Vec<_> =
        std::fs::read_dir(mounted.host("frozen")).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    assert_eq!(left, ["app.db"]);
}
