//! The guest's live TLS sockets and servers, by id.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use super::{
    info::SocketInfo,
    server::ServerShared,
    socket::{Control, Link, SocketHandle},
};

/// The ids the guest allocates for the sockets and servers it creates stay below this, as Jco's
/// `tls` module numbers them; accepted sockets are numbered above it, by the host.
const GUEST_IDS: u32 = 0x4000_0000;

/// An instance's sockets and servers. Dropping it, as the instance going away does, closes them
/// all: their tasks hold it weakly, so nothing they own keeps a listener bound or a connection
/// open behind a guest that no longer exists.
#[derive(Default)]
pub(crate) struct Registry {
    sockets: HashMap<u32, SocketHandle>,
    servers: HashMap<u32, Arc<ServerShared>>,
    accepted: u32,
}

impl Registry {
    /// Whether the guest may create a socket or server as `id`: one of its own, not in use.
    pub(crate) fn available(&self, id: u32) -> bool {
        id < GUEST_IDS && !self.sockets.contains_key(&id) && !self.servers.contains_key(&id)
    }

    pub(crate) fn socket(&self, id: u32) -> Option<Control> {
        self.sockets.get(&id).map(|socket| socket.control.clone())
    }

    pub(crate) fn server(&self, id: u32) -> Option<Arc<ServerShared>> {
        self.servers.get(&id).cloned()
    }

    pub(crate) fn add_server(&mut self, id: u32, server: Arc<ServerShared>) {
        self.servers.insert(id, server);
    }

    /// Forget socket or server `id`. Dropping a socket's handle ends its task and closes the
    /// connection; a server stops accepting.
    pub(crate) fn release(&mut self, id: u32) -> Option<Arc<ServerShared>> {
        self.sockets.remove(&id);
        self.servers.remove(&id)
    }

    /// The next id for an accepted socket: down from `0x7fffffff`, as Jco's provider numbers
    /// them, coming round again past any still in use.
    pub(super) fn next_accepted(&mut self) -> u32 {
        loop {
            self.accepted = self.accepted % GUEST_IDS + 1;
            let id = 0x8000_0000 - self.accepted;
            if !self.sockets.contains_key(&id) {
                return id;
            }
        }
    }

    /// Make socket `id` known, returning its task's side. The socket may have `write_backlog`
    /// bytes of writes waiting.
    pub(super) fn register(&mut self, id: u32, info: Arc<Mutex<SocketInfo>>, write_backlog: usize) -> Link {
        let (handle, link) = SocketHandle::new(info, write_backlog);
        self.sockets.insert(id, handle);
        link
    }
}

impl Drop for Registry {
    fn drop(&mut self) {
        // Sockets end as their handles drop; a server's accept loop has to be told.
        for server in self.servers.values() {
            server.stop();
        }
    }
}
