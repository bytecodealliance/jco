//! The guest's handle on the socket under a request: `request.socket` in Node.
//!
//! The socket itself stays with the task that speaks HTTP on it, and a handle reaches that task
//! two ways: an ordered queue of what the guest wrote, and the latest of what it asked of the
//! socket ([`Settings`]), which is state rather than a queue so that asking again and again
//! holds nothing. While a request waits for its response a handle can write raw bytes, tune the
//! socket and destroy it. Once the guest has taken the connection over in an `upgrade`
//! ([`super::upgrade`]) the handle is the socket: its reading can be paused and resumed, its
//! idle timeout is reported, and dropping it closes the connection.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
    },
    time::Duration,
};

use socket2::{Socket, TcpKeepalive};
use tokio::sync::{Notify, mpsc, watch};
use wash_runtime::wasmtime::{self, component::Resource};

use crate::{bindings::jco::node::http::HostConnection, errno::NodeError, limits::HttpLimits, plugin::NodeView};

use super::HttpResult;

static NEXT_CONNECTION: AtomicU32 = AtomicU32::new(1);

/// What a guest `connection` handle can reach of the socket behind it.
pub(crate) struct ConnectionShared {
    pub id: u32,
    /// Bytes the guest wrote, for the task that owns the socket.
    writes: mpsc::UnboundedSender<Write>,
    /// How many of those bytes the socket has yet to take,
    queued: AtomicUsize,
    /// how many it may have yet to take before a write fails,
    max_queued_writes: usize,
    /// and past how many a write to an upgraded connection answers `false`; `drain` follows
    /// once the socket has taken it all.
    high_water_mark: usize,
    /// What the guest last asked of the socket.
    settings: watch::Sender<Settings>,
    destroyed: Notify,
    /// The guest took the connection over in an `upgrade`.
    upgraded: AtomicBool,
    /// A write was answered `false`: the guest is owed a `drain`.
    congested: AtomicBool,
}

/// Something a guest did to the write side of its connection.
pub(super) enum Write {
    Data(Vec<u8>),
    End,
}

/// What a guest has asked of its socket, each as it last asked.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Settings {
    /// `resume()` against `pause()`: whether an upgraded connection's data is wanted. A
    /// connection is handed over paused, as Jco's provider hands it over.
    pub flowing: bool,
    /// `setTimeout`: how long an upgraded connection may sit idle before `timeout` is emitted.
    pub timeout: Option<Duration>,
    /// `setNoDelay`.
    pub no_delay: Option<bool>,
    /// `setKeepAlive`, and the idle time before the first probe (zero for the system's).
    pub keep_alive: Option<(bool, Duration)>,
}

impl Settings {
    /// Set the socket options the guest asked for on `socket`, a handle on the connection's
    /// descriptor; a connection without one (a test's pipe) has no options to set.
    pub(super) fn tune(&self, socket: Option<&Socket>) {
        let Some(socket) = socket else { return };
        if let Some(no_delay) = self.no_delay {
            let _ = socket.set_tcp_nodelay(no_delay);
        }
        if let Some((probing, delay)) = self.keep_alive {
            let _ = socket.set_keepalive(probing);
            if probing && !delay.is_zero() {
                let _ = socket.set_tcp_keepalive(&TcpKeepalive::new().with_time(delay));
            }
        }
    }
}

/// The receiving ends of a connection handle, for the task that owns the socket.
pub(super) struct Asked {
    pub writes: mpsc::UnboundedReceiver<Write>,
    pub settings: watch::Receiver<Settings>,
}

impl ConnectionShared {
    pub(super) fn new(limits: &HttpLimits) -> (Arc<Self>, Asked) {
        let (writes, written) = mpsc::unbounded_channel();
        let (settings, asked) = watch::channel(Settings::default());
        let shared = Arc::new(Self {
            id: NEXT_CONNECTION.fetch_add(1, Ordering::Relaxed),
            writes,
            queued: AtomicUsize::new(0),
            max_queued_writes: limits.max_queued_writes,
            high_water_mark: limits.high_water_mark,
            settings,
            destroyed: Notify::new(),
            upgraded: AtomicBool::new(false),
            congested: AtomicBool::new(false),
        });
        (shared, Asked { writes: written, settings: asked })
    }

    /// The guest accepted the connection in an `upgrade`: from here its handle is the socket.
    pub(super) fn upgrade(&self) {
        self.upgraded.store(true, Ordering::SeqCst);
    }

    pub(super) fn destroy(&self) {
        // `notify_one` keeps the permit for a task not yet waiting.
        self.destroyed.notify_one();
        self.destroyed.notify_waiters();
    }

    /// Resolves once the guest destroys the connection.
    pub(super) async fn destroyed(&self) {
        self.destroyed.notified().await;
    }

    /// The socket took `length` queued bytes. `true` when that was the last of them and the
    /// guest is owed a `drain` for a write that was answered `false`.
    pub(super) fn taken(&self, length: usize) -> bool {
        let left = self.queued.fetch_sub(length, Ordering::SeqCst) - length;
        left == 0 && self.congested.swap(false, Ordering::SeqCst)
    }

    /// Queue `data` for the socket, if its task is still there and the queue has room. `false`
    /// asks the guest of an upgraded connection to wait for `drain`, as Node's `write` does;
    /// before an upgrade there is no such event to wait for, so the answer is always `true`.
    pub(super) fn write(&self, data: Vec<u8>) -> Result<bool, NodeError> {
        let length = data.len();
        let queued = self.queued.fetch_add(length, Ordering::SeqCst) + length;
        if queued > self.max_queued_writes {
            self.queued.fetch_sub(length, Ordering::SeqCst);
            return Err(NodeError::coded(
                "Error",
                "ENOBUFS",
                "write ENOBUFS: the socket is not taking what was written",
            ));
        }
        // Marked before the bytes are queued, so the task that takes them sees the mark.
        let congested = queued > self.high_water_mark && self.upgraded.load(Ordering::SeqCst);
        if congested {
            self.congested.store(true, Ordering::SeqCst);
        }
        match self.writes.send(Write::Data(data)) {
            Ok(()) => Ok(!congested),
            Err(_) => {
                self.queued.fetch_sub(length, Ordering::SeqCst);
                let message = "Cannot call write after a stream was destroyed";
                Err(NodeError::coded("Error", "ERR_STREAM_DESTROYED", message))
            }
        }
    }

    /// The guest is done writing: the socket's write side closes after what is queued.
    pub(super) fn end(&self) {
        let _ = self.writes.send(Write::End);
    }

    /// Change what the guest asks of the socket; the task that owns it is told.
    pub(super) fn ask(&self, change: impl FnOnce(&mut Settings)) {
        self.settings.send_modify(change);
    }
}

/// The guest's handle on a socket.
pub struct HttpConnection {
    pub(crate) shared: Arc<ConnectionShared>,
}

impl HostConnection for NodeView<'_> {
    async fn id(&mut self, self_: Resource<HttpConnection>) -> wasmtime::Result<u32> {
        Ok(self.table.get(&self_)?.shared.id)
    }

    async fn write(&mut self, self_: Resource<HttpConnection>, data: Vec<u8>) -> HttpResult<bool> {
        let connection = self.table.get(&self_)?;
        Ok(connection.shared.write(data).map_err(Into::into))
    }

    async fn end(&mut self, self_: Resource<HttpConnection>) -> wasmtime::Result<()> {
        self.table.get(&self_)?.shared.end();
        Ok(())
    }

    async fn destroy(&mut self, self_: Resource<HttpConnection>) -> wasmtime::Result<()> {
        self.table.get(&self_)?.shared.destroy();
        Ok(())
    }

    // `pause`, `resume` and `set_timeout` act on an upgraded connection. Under a request they
    // are recorded and change nothing, as in Jco's provider: the body was read whole before the
    // guest saw the request, no `data` or `timeout` event is delivered for such a socket, and
    // the server's own `headersTimeout`, `requestTimeout` and `keepAliveTimeout` bound it.
    async fn pause(&mut self, self_: Resource<HttpConnection>) -> wasmtime::Result<()> {
        self.table.get(&self_)?.shared.ask(|settings| settings.flowing = false);
        Ok(())
    }

    async fn resume(&mut self, self_: Resource<HttpConnection>) -> wasmtime::Result<()> {
        self.table.get(&self_)?.shared.ask(|settings| settings.flowing = true);
        Ok(())
    }

    async fn set_timeout(&mut self, self_: Resource<HttpConnection>, milliseconds: u32) -> wasmtime::Result<()> {
        // 0 turns the timeout off, as in Node.
        let timeout = (milliseconds > 0).then(|| Duration::from_millis(u64::from(milliseconds)));
        self.table.get(&self_)?.shared.ask(|settings| settings.timeout = timeout);
        Ok(())
    }

    // The socket's options are set by the task that owns it, while it serves the request the
    // handle came with or the upgraded connection. A client request's handle sets nothing: its
    // socket does not exist until the request is sent, and then lasts one exchange.
    async fn set_no_delay(&mut self, self_: Resource<HttpConnection>, value: bool) -> wasmtime::Result<()> {
        self.table.get(&self_)?.shared.ask(|settings| settings.no_delay = Some(value));
        Ok(())
    }

    async fn set_keep_alive(
        &mut self,
        self_: Resource<HttpConnection>,
        value: bool,
        delay: u32,
    ) -> wasmtime::Result<()> {
        let keep_alive = Some((value, Duration::from_millis(u64::from(delay))));
        self.table.get(&self_)?.shared.ask(|settings| settings.keep_alive = keep_alive);
        Ok(())
    }

    // Inert: the host has no event loop for a socket to keep alive or let go.
    async fn ref_(&mut self, _self_: Resource<HttpConnection>) -> wasmtime::Result<()> {
        Ok(())
    }

    async fn unref(&mut self, _self_: Resource<HttpConnection>) -> wasmtime::Result<()> {
        Ok(())
    }

    // A request's handle is borrowed from it: dropping it leaves the socket to its task. An
    // upgraded connection's handle owns the socket, which goes with it.
    async fn drop(&mut self, rep: Resource<HttpConnection>) -> wasmtime::Result<()> {
        let connection = self.table.delete(rep)?;
        if connection.shared.upgraded.load(Ordering::SeqCst) {
            connection.shared.destroy();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_nobody_takes_are_refused_once_the_queue_is_full() {
        let limits = HttpLimits { max_queued_writes: 4096, ..HttpLimits::default() };
        let (connection, mut asked) = ConnectionShared::new(&limits);
        assert!(connection.write(vec![0; 4096]).unwrap(), "no `drain` to wait for under a request");
        let refused = connection.write(vec![0]).unwrap_err();
        assert_eq!(refused.code.as_deref(), Some("ENOBUFS"));

        // Room comes back as the socket's task takes what was queued.
        let Some(Write::Data(data)) = asked.writes.try_recv().ok() else { panic!("the write was queued") };
        assert!(!connection.taken(data.len()));
        connection.write(vec![0]).unwrap();

        // With the task gone, the connection is destroyed as far as a writer can tell.
        drop(asked);
        assert_eq!(connection.write(vec![0]).unwrap_err().code.as_deref(), Some("ERR_STREAM_DESTROYED"));
    }

    #[test]
    fn an_upgraded_connection_asks_its_writer_to_wait_and_says_when_it_drained() {
        let limits = HttpLimits::default();
        let (connection, _asked) = ConnectionShared::new(&limits);
        connection.upgrade();
        assert!(connection.write(vec![0; limits.high_water_mark]).unwrap());
        assert!(!connection.write(vec![0]).unwrap(), "past the high-water mark");

        // `drain` is owed once, when the last byte is taken.
        assert!(!connection.taken(limits.high_water_mark));
        assert!(connection.taken(1));
        connection.write(vec![0]).unwrap();
        assert!(!connection.taken(1), "nothing was held back since");
    }

    #[test]
    fn what_a_guest_asks_of_its_socket_reaches_the_task_as_the_latest_of_each() {
        let (connection, mut asked) = ConnectionShared::new(&HttpLimits::default());
        assert!(!asked.settings.borrow_and_update().flowing, "handed over paused");
        for _ in 0..3 {
            connection.ask(|settings| settings.flowing = true);
            connection.ask(|settings| settings.no_delay = Some(false));
        }
        assert!(asked.settings.has_changed().unwrap());
        let settings = *asked.settings.borrow_and_update();
        assert_eq!(settings, Settings { flowing: true, no_delay: Some(false), ..Settings::default() });
        assert!(!asked.settings.has_changed().unwrap());
    }

    #[tokio::test]
    async fn socket_options_are_set_on_the_connections_descriptor() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = tokio::net::TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let handle = socket2::SockRef::from(&stream).try_clone().unwrap();

        let keep_alive = Some((true, Duration::from_secs(30)));
        Settings { no_delay: Some(true), keep_alive, ..Settings::default() }.tune(Some(&handle));
        assert!(stream.nodelay().unwrap());
        let socket = socket2::SockRef::from(&stream);
        assert!(socket.keepalive().unwrap());
        assert_eq!(socket.tcp_keepalive_time().unwrap(), Duration::from_secs(30));

        Settings { no_delay: Some(false), ..Settings::default() }.tune(Some(&handle));
        assert!(!stream.nodelay().unwrap());
        // Without a descriptor there is nothing to set, and nothing fails.
        Settings { no_delay: Some(true), ..Settings::default() }.tune(None);
    }
}
