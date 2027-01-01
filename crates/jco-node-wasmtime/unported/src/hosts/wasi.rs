//! `jco:node/wasi`: the checks `new WASI(options)` makes when it initialises uvwasi.
//!
//! Nothing is kept: the contract hands the host initialisation alone, since a component cannot
//! link a nested module to the context. What matters is failing the way `uvwasi_init` fails.
//!
//! Checking a preopen means looking at the host's files, which is `jco:node/fs`'s to allow:
//! without that grant every preopen fails as one the process may not open, whatever is there.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use wash_runtime::wasmtime;

use crate::{
    bindings::jco::node::wasi::{Errno, Error, Host, Options},
    hosts::require,
    paths::{Access, Links},
    plugin::NodeView,
    state::Capability,
};

crate::node_error_from!(Error { errno: Errno, syscall });

/// A `uvwasi_init` failure: uvwasi's own errno names and numbers, not the host's.
fn uvwasi(name: &str, number: i64) -> Error {
    Error {
        name: "Error".into(),
        message: format!("UVWASI_{name}, uvwasi_init"),
        code: Some(format!("UVWASI_{name}")),
        errno: Some(Errno::Number(number)),
        syscall: Some("uvwasi_init".into()),
    }
}

fn from_io(error: &io::Error) -> Error {
    match error.raw_os_error() {
        Some(libc::ENOENT) => uvwasi("ENOENT", 44),
        Some(libc::ENOTDIR) => uvwasi("ENOTDIR", 54),
        Some(libc::EACCES) => uvwasi("EACCES", 2),
        Some(libc::ELOOP) => uvwasi("ELOOP", 32),
        Some(libc::ENAMETOOLONG) => uvwasi("ENAMETOOLONG", 37),
        Some(libc::EMFILE) => uvwasi("EMFILE", 33),
        Some(libc::ENFILE) => uvwasi("ENFILE", 41),
        Some(libc::EPERM) => uvwasi("EPERM", 63),
        _ => uvwasi("EIO", 29),
    }
}

/// What `uvwasi_init` does with a preopen: it must be a directory the process may read.
fn check_preopen(path: &Path) -> io::Result<()> {
    if !fs::metadata(path)?.is_dir() {
        return Err(io::Error::from_raw_os_error(libc::ENOTDIR));
    }
    fs::read_dir(path).map(drop)
}

impl Host for NodeView<'_> {
    async fn init(&mut self, options: Options) -> wasmtime::Result<Result<(), Error>> {
        require!(self, Capability::Wasi);
        // uvwasi takes over the three standard descriptors first: each must be open.
        for descriptor in [options.stdin, options.stdout, options.stderr] {
            if descriptor > 2 && self.node.descriptors().get(descriptor).is_none() {
                return Ok(Err(uvwasi("EBADF", 8)));
            }
        }
        // Then it opens every preopen. That tells the guest whether each path exists, what it is
        // and whether it is readable, so it is only done for a guest that may look at files.
        if !options.preopens.is_empty() && !self.node.allows(Capability::Fs) {
            return Ok(Err(uvwasi("EACCES", 2)));
        }
        let mut hosts = Vec::new();
        for (_, host) in &options.preopens {
            match self.node.host_path(host, Access::Read, Links::Follow) {
                Ok(path) => hosts.push(path),
                Err(error) => return Ok(Err(from_io(&error))),
            }
        }
        // A preopen may sit on a slow or stuck mount, so the looking is done off the async workers.
        // Each is held open while it is looked at, so a directory swapped for a link after the
        // check tells the guest nothing about where the link leads.
        let roots = self.node.fs_roots.clone();
        let check = move |path: &PathBuf| check_preopen(&roots.anchor(path, Links::Follow)?);
        let checked = tokio::task::spawn_blocking(move || hosts.iter().try_for_each(check)).await?;
        Ok(checked.map_err(|error| from_io(&error)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_preopen_must_be_a_readable_directory() {
        let directory = std::env::temp_dir().join(format!("jco-node-wasi-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("file"), "").unwrap();
        check_preopen(&directory).unwrap();
        let code = |path: &Path| from_io(&check_preopen(path).unwrap_err()).code;
        assert_eq!(code(&directory.join("file")).as_deref(), Some("UVWASI_ENOTDIR"));
        assert_eq!(code(&directory.join("missing")).as_deref(), Some("UVWASI_ENOENT"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn failures_use_uvwasi_names_and_numbers() {
        let error = from_io(&io::Error::from_raw_os_error(libc::ENOENT));
        assert_eq!(error.message, "UVWASI_ENOENT, uvwasi_init");
        assert_eq!(error.code.as_deref(), Some("UVWASI_ENOENT"));
        assert!(matches!(error.errno, Some(Errno::Number(44))));
    }
}
