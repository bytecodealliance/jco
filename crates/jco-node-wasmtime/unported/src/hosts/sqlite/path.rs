//! Guest-supplied names: the database a connection opens, a backup's destination, an `ATTACH`
//! target, an extension. A database name is checked here and handed to SQLite as the guest wrote
//! it: the instance's VFS (see `vfs`) is what turns it into a host path. An extension is not
//! opened as a database, so its path is resolved here.

use std::ffi::CString;

use libsqlite3_sys as ffi;

use super::error::{coded, failure};
use crate::{
    bindings::jco::node::sqlite::{Error, Path},
    paths::Anchored,
    state::NodeInstance,
};

fn invalid_path() -> Error {
    coded(
        "TypeError",
        "ERR_INVALID_ARG_TYPE",
        "The \"path\" argument must be a string, Uint8Array, or URL without null bytes.",
    )
}

/// The database name a guest's `path` argument spells.
pub(super) fn name(path: Path) -> Result<String, Error> {
    match path {
        Path::Text(text) => Ok(text),
        // A name has to be text; Node would hand SQLite the raw bytes.
        Path::Bytes(bytes) => String::from_utf8(bytes).map_err(|_| invalid_path()),
        Path::Url(url) if url.starts_with("file:") => Ok(url),
        Path::Url(_) => Err(coded("TypeError", "ERR_INVALID_URL_SCHEME", "The URL must be of scheme file:")),
    }
}

/// The `file:` URI parameters a guest may use. Each acts on the one database being opened, a
/// file the VFS has already confined:
///
/// - `mode` and `cache`: SQLite's own. A read-only root wins over `mode=rwc`, and a shared cache
///   is shared within the instance only, because each instance has a VFS of its own.
/// - `immutable`, `nolock`, `psow`, `readonly_shm`: how the file is locked and synced.
///
/// Left out on purpose: `vfs` picks another VFS, past the instance's (and `memdb`'s databases
/// are shared by the whole process), and `modeof` has the default VFS `stat` a host path of the
/// guest's choosing. Anything else is refused too rather than guessed safe.
const PARAMETERS: [&str; 6] = ["mode", "cache", "immutable", "nolock", "psow", "readonly_shm"];

/// Check `name` the way SQLite's `sqlite3ParseUri` will read it. URIs are recognised on every
/// connection, as in Node (and the bundled SQLite is built with `SQLITE_USE_URI`). A plain
/// filename has nothing to check: all of it is a path.
fn check(name: &str) -> Result<(), Error> {
    let Some(rest) = name.strip_prefix("file:") else { return Ok(()) };
    let rest = match rest.strip_prefix("//") {
        Some(after) => {
            let (authority, path) = after.split_at(after.find('/').unwrap_or(after.len()));
            if !(authority.is_empty() || authority == "localhost") {
                return Err(failure(ffi::SQLITE_ERROR, format!("invalid uri authority: {authority}")));
            }
            path
        }
        None => rest,
    };
    let rest = rest.split('#').next().unwrap_or_default();
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    percent_decode(path)?;
    for parameter in query.split('&').filter(|parameter| !parameter.is_empty()) {
        let key = percent_decode(parameter.split_once('=').map_or(parameter, |(key, _)| key))?;
        if !PARAMETERS.contains(&key.as_str()) {
            return Err(failure(ffi::SQLITE_ERROR, format!("URI parameter is not available on this host: {key}")));
        }
    }
    Ok(())
}

/// Decode `%HH` escapes; anything else stands for itself, as SQLite reads it.
fn percent_decode(text: &str) -> Result<String, Error> {
    let decoded = crate::paths::percent_decode(text);
    // SQLite cuts a name short at an escaped NUL, so such a name is not the one it spells.
    if decoded.contains(&0) {
        return Err(invalid_path());
    }
    String::from_utf8(decoded).map_err(|_| invalid_path())
}

/// The name to open for the guest's `name`: the same text, once nothing in it reaches past the
/// instance's VFS.
pub(super) fn database(name: &str) -> Result<CString, Error> {
    check(name)?;
    CString::new(name).map_err(|_| invalid_path())
}

/// Whether SQL may name `name` as a database (`ATTACH`, `VACUUM INTO`). SQLite opens it through
/// the connection's VFS, which confines the file; this is the same check of the rest of the name
/// that a connection's own gets.
pub(super) fn attachable(name: &str) -> bool {
    check(name).is_ok()
}

/// The shared library to load for an extension named `path`: found as `node:ffi` finds a
/// library, since that is what loading one is.
///
/// The file is found before SQLite is asked to load it and held meanwhile, so the name SQLite
/// gets is the held file's and not the guest's. Two things SQLite does with a name are therefore
/// done here: trying it with the platform's suffix (below), and deriving an entry point from it
/// ([`entry_point`]).
pub(super) fn library(node: &NodeInstance, path: &str) -> Result<(Anchored, CString), Error> {
    let find = |path: &str| crate::hosts::ffi::library_path(node, path);
    let held = find(path)
        .or_else(|reason| find(&format!("{path}.{}", std::env::consts::DLL_EXTENSION)).map_err(|_| reason))
        .map_err(|reason| failure(ffi::SQLITE_ERROR, format!("{path}: cannot open shared object file: {reason}")))?;
    let name = CString::new(held.as_os_str().as_encoded_bytes()).map_err(|_| invalid_path())?;
    Ok((held, name))
}

/// The entry point SQLite looks for in an extension named `path` that has no
/// `sqlite3_extension_init`: `sqlite3_NAME_init`, where NAME is the file's name without a `lib`
/// prefix, cut at the first `.`, its letters only and in lower case.
pub(super) fn entry_point(path: &str) -> CString {
    let file = path.rsplit('/').next().unwrap_or(path);
    let file = file.strip_prefix("lib").unwrap_or(file).split('.').next().unwrap_or_default();
    let letters: String =
        file.chars().filter(char::is_ascii_alphabetic).map(|letter| letter.to_ascii_lowercase()).collect();
    // Letters hold no NUL.
    CString::new(format!("sqlite3_{letters}_init")).unwrap_or_default()
}

/// A file SQLite reports (a database's `location`) under the name the guest has for it; `None`
/// when it has none.
pub(super) fn shown(node: &NodeInstance, host: &str) -> Option<String> {
    node.fs_roots.guest_path(std::path::Path::new(host))?.into_os_string().into_string().ok()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::{super::testing::scratch, *};
    use crate::{
        paths::{FsRoots, Root},
        state::InstanceTemplate,
    };

    fn node_with(roots: FsRoots, cwd: &str) -> Arc<NodeInstance> {
        let node = NodeInstance::new(
            &InstanceTemplate { native: crate::state::NativeCode::ANY, ..InstanceTemplate::default() },
            roots,
        );
        node.process().cwd = cwd.into();
        node
    }

    fn message(name: &str) -> String {
        database(name).unwrap_err().message
    }

    #[test]
    fn names_go_to_sqlite_as_written() {
        for name in ["app.db", "/abs/app.db", ":memory:", "", "file:app.db?mode=ro#frag", "file:///abs/a%20b.db"] {
            assert_eq!(database(name).unwrap().to_str().unwrap(), name);
        }
        // A plain filename is all path, whatever it looks like.
        assert_eq!(database("odd?vfs=unix").unwrap().to_str().unwrap(), "odd?vfs=unix");
        let error = database("file://elsewhere/abs/x.db").unwrap_err();
        assert_eq!((error.errcode, error.message.as_str()), (Some(1), "invalid uri authority: elsewhere"));
        assert!(database("nul\0byte").is_err());
        assert!(database("file:nul%00byte").is_err());
        assert!(database("file:x.db?mo%00de=ro").is_err());
    }

    #[test]
    fn only_parameters_that_stay_inside_the_instance_pass() {
        for name in [
            "file:x.db?mode=rwc&cache=private",
            "file::memory:?cache=shared",
            "file:shared?mode=memory&cache=shared",
            "file:x.db?immutable=1&nolock=1&psow=0&readonly_shm=1&",
            "file://localhost/x.db?m%6Fde=ro",
        ] {
            assert!(attachable(name), "{name}");
        }
        // Another VFS would open the file past the instance's, and `memdb` names are process-wide.
        assert_eq!(message("file:/x.db?vfs=unix"), "URI parameter is not available on this host: vfs");
        assert_eq!(message("file:/shared?vfs=memdb"), "URI parameter is not available on this host: vfs");
        assert_eq!(message("file:x.db?mode=ro&%76fs=unix-none"), "URI parameter is not available on this host: vfs");
        // The default VFS would `stat` this path itself.
        assert_eq!(message("file:x.db?modeof=/etc/shadow"), "URI parameter is not available on this host: modeof");
        assert_eq!(message("file:x.db?frobnicate"), "URI parameter is not available on this host: frobnicate");
        assert!(!attachable("file:x.db?vfs=unix"));
    }

    #[test]
    fn extensions_are_found_as_ffi_libraries_are() {
        let directory = scratch("path-extension");
        std::fs::create_dir_all(directory.join("data/sub")).unwrap();
        let host = directory.join("data").canonicalize().unwrap();
        let host = host.to_str().unwrap();
        let node = node_with(FsRoots::Confined(vec![Root::new("/data", host, false).unwrap()]), "/data/sub");
        std::fs::write(directory.join("data/sub/ext.so"), b"").unwrap();
        // The file is held, and SQLite is given what is held: with the suffix or without.
        for name in ["./ext.so", "./ext", "/data/sub/ext"] {
            let (held, given) = library(&node, name).unwrap();
            assert_eq!(held.canonicalize().unwrap().to_str().unwrap(), format!("{host}/sub/ext.so"), "{name}");
            assert_eq!(given.to_bytes(), held.as_os_str().as_encoded_bytes());
        }
        for unreachable in ["/usr/lib/ext.so", "./missing"] {
            assert_eq!(library(&node, unreachable).unwrap_err().errcode, Some(ffi::SQLITE_ERROR), "{unreachable}");
        }
        // A bare name is the loader's to find.
        assert_eq!(library(&node, "mod_spatialite").unwrap().1.to_str().unwrap(), "mod_spatialite");
        // The entry point SQLite would have read out of the name it no longer gets.
        assert_eq!(entry_point("./lib/libSpatial-Lite2.so.8").to_str().unwrap(), "sqlite3_spatiallite_init");
        assert_eq!(entry_point("ext").to_str().unwrap(), "sqlite3_ext_init");

        // What SQLite reports is handed back under the guest's name.
        assert_eq!(shown(&node, &format!("{host}/app.db")).as_deref(), Some("/data/app.db"));
        assert_eq!(shown(&node, "/etc/passwd"), None);
    }
}
