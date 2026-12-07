//! Calling back into the guest.
//!
//! Several `jco:node` interfaces are two-way: the guest registers a listener and the host calls
//! one of the guest's `*-callbacks` exports when something happens (a timer fires, a request
//! arrives). The contract forbids doing that while the guest is inside one of its own imports,
//! so the host functions only queue a [`Job`], and the embedder runs a [`Pump`] between its own
//! calls into the instance to deliver them:
//!
//! ```no_run
//! use std::future::Future;
//!
//! use jco_node_wasmtime::callbacks::Pump;
//! use wash_runtime::{
//!     engine::ctx::SharedCtx,
//!     wasmtime::{Store, component::Instance},
//! };
//!
//! /// Run a component's `run` export, then serve its callbacks until `shutdown` resolves or
//! /// the guest stops. `store` is the one `instance` was made in, from a workload resolved
//! /// with the plugin (`jco-node-run`'s `Session::start` shows that part).
//! async fn serve(
//!     mut store: Store<SharedCtx>,
//!     instance: Instance,
//!     shutdown: impl Future<Output = ()>,
//! ) -> anyhow::Result<()> {
//!     // One pump per instance: it takes the instance's job queue.
//!     let mut pump = Pump::attach(&mut store, &instance)?;
//!
//!     // The guest's own call comes first. It sets its timers and starts its servers, and
//!     // what they report is queued meanwhile, never delivered inside the call.
//!     let run = instance.get_typed_func::<(), ()>(&mut store, "run")?;
//!     run.call_async(&mut store, ()).await?;
//!
//!     // Then the queue is delivered, one job at a time, on the same store. `next` waits
//!     // while nothing is queued: an idle instance costs nothing, and only the embedder
//!     // knows when it is no longer wanted.
//!     tokio::pin!(shutdown);
//!     loop {
//!         tokio::select! {
//!             () = &mut shutdown => return Ok(()),
//!             job = pump.next() => {
//!                 let Some(job) = job else { return Ok(()) };
//!                 // An error is a trap or the guest's `process.exit` (an `I32Exit`): either
//!                 // way the instance must not be entered again.
//!                 pump.deliver(&mut store, job).await?;
//!             }
//!         }
//!     }
//! }
//! ```
//!
//! To make another call of its own between jobs, an embedder first delivers what is already
//! due ([`Pump::try_next`]), so that the call sees its effects.
//!
//! A guest answer that is not ready yet (an HTTP response still being computed, a body chunk not
//! yet written) is asked for again later rather than waited for, so one slow handler never holds
//! up the instance's other callbacks. The contract gives the host no signal for "ready": the
//! guest's `poll` is the only way to find out, and also what gives the guest's own event loop a
//! turn. So the pump asks again right after anything else ran in the guest (the usual cause of
//! progress) and otherwise at a pause that grows while nothing changes, from one timer of its
//! own rather than a task per question.
//!
//! The queue is bounded where a peer could otherwise grow it: jobs caused by the network or by
//! time are queued with [`JobSender::deliver`], which waits while the instance's backlog of
//! them (`callbacks.backlog` of its limits) is undelivered, so a flood backs up into the socket
//! (or the timer) that produces it instead of into host memory.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot},
    time::Instant,
};
use wash_runtime::{
    engine::ctx::SharedCtx,
    wasmtime::{
        Store,
        component::{Instance, ResourceAny},
    },
};
use wasmtime_wasi::WasiView;

use crate::{
    hosts::{
        dgram,
        http::{HttpConnection, IncomingRequest, IncomingUpgrade, OutgoingResponse, Reply, SocketEvent},
    },
    plugin::{JcoNode, PLUGIN_ID},
    state::{NodeInstance, lock},
};

mod timers_guest {
    wash_runtime::wasmtime::component::bindgen!({
        path: "wit",
        world: "timers-guest",
        wasmtime_crate: wash_runtime::wasmtime,
        exports: { default: async },
    });
}

mod http_guest {
    wash_runtime::wasmtime::component::bindgen!({
        path: "wit",
        world: "http-guest",
        wasmtime_crate: wash_runtime::wasmtime,
        exports: { default: async },
        with: { "jco:node/http": crate::bindings::jco::node::http },
    });
}

use http_guest::exports::jco::node::http_callbacks;

mod dgram_guest {
    wash_runtime::wasmtime::component::bindgen!({
        path: "wit",
        world: "dgram-guest",
        wasmtime_crate: wash_runtime::wasmtime,
        exports: { default: async },
        with: { "jco:node/dgram": crate::bindings::jco::node::dgram },
    });
}

use dgram_guest::exports::jco::node::dgram_callbacks;

mod http2_guest {
    wash_runtime::wasmtime::component::bindgen!({
        path: "wit",
        world: "http2-guest",
        wasmtime_crate: wash_runtime::wasmtime,
        exports: { default: async },
    });
}

use http2_guest::exports::jco::node::http2_callbacks;

mod tls_guest {
    wash_runtime::wasmtime::component::bindgen!({
        path: "wit",
        world: "tls-guest",
        wasmtime_crate: wash_runtime::wasmtime,
        exports: { default: async },
    });
}

use tls_guest::exports::jco::node::tls_callbacks;

type DgramError = crate::bindings::jco::node::dgram::Error;

/// What a UDP socket reports to its guest listener.
pub enum DgramEvent {
    Message { data: Vec<u8>, remote: std::net::SocketAddr },
    Error(DgramError),
    Resolved { id: u32, result: Result<String, DgramError> },
    Sent { id: u32, result: Result<u32, DgramError> },
}

/// The shortest and longest wait before asking the guest again about an answer it has not
/// finished. Jco's own host asks every millisecond; this one eases off while nothing else runs.
const REPOLL: (Duration, Duration) = (Duration::from_millis(1), Duration::from_millis(8));

/// The instance a job was for is gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Closed;

/// A queued [`Job`], holding its place in the backlog until the pump takes it.
pub struct Queued {
    job: Job,
    _room: Option<OwnedSemaphorePermit>,
}

impl Queued {
    /// The job, for a test that stands in for the pump.
    #[cfg(test)]
    pub(crate) fn into_job(self) -> Job {
        self.job
    }
}

/// The sending half of an instance's job queue.
#[derive(Clone)]
pub struct JobSender {
    queue: mpsc::UnboundedSender<Queued>,
    room: Arc<Semaphore>,
}

impl JobSender {
    /// A queue that holds `backlog` jobs caused by the network or by timers.
    pub(crate) fn channel(backlog: usize) -> (Self, mpsc::UnboundedReceiver<Queued>) {
        let (queue, receiver) = mpsc::unbounded_channel();
        (Self { queue, room: Arc::new(Semaphore::new(backlog.min(Semaphore::MAX_PERMITS))) }, receiver)
    }

    /// Queue a job the guest's own call caused (a server closing, a listener to release), from
    /// a host function or a destructor. Never waits: the guest cannot drain its queue while it
    /// is inside an import, and it produces these no faster than it makes calls.
    pub fn send(&self, job: Job) -> Result<(), Closed> {
        self.queue.send(Queued { job, _room: None }).map_err(|_| Closed)
    }

    /// Queue a job that a peer or a clock caused (a request, a datagram, a timer), from a
    /// background task. Waits while the backlog is full, which is what bounds the queue.
    pub async fn deliver(&self, job: Job) -> Result<(), Closed> {
        tokio::select! {
            () = self.queue.closed() => Err(Closed),
            room = self.room.clone().acquire_owned() => {
                self.queue.send(Queued { job, _room: room.ok() }).map_err(|_| Closed)
            }
        }
    }
}

/// Something the host owes the guest a callback for.
pub enum Job {
    /// A timer scheduled through `jco:node/timers` came due.
    Timer { callback: u32 },
    /// A request for the listener a server was created with.
    HttpRequest(Box<IncomingRequest>),
    /// A request to switch protocols, for the same listener to take the connection or leave it.
    HttpUpgrade(Box<IncomingUpgrade>),
    /// Something happened on a connection the guest took in an upgrade.
    HttpSocket { listener: u32, connection: u32, event: SocketEvent },
    /// Ask again about every answer the guest had not finished: made by the pump itself.
    HttpRepoll,
    /// Ask for the next piece of a streamed response body that just produced one.
    HttpBody { token: u64 },
    /// A server closed: release the listener it redeemed.
    HttpRetire { listener: u32 },
    /// Something happened on a UDP socket.
    Dgram { listener: u32, event: DgramEvent },
    /// A UDP socket closed: release its listener once its earlier events are delivered.
    DgramRetire { listener: u32 },
    /// A request stream for an HTTP/2 server's listener.
    Http2Stream(Box<crate::hosts::http2::IncomingStream>),
    /// An HTTP/2 server's session failed.
    Http2ServerError { listener: u32, error: crate::bindings::jco::node::http2::Error },
    /// An HTTP/2 server closed: release both its listeners.
    Http2Retire { listener: u32, error_listener: u32 },
    /// Something happened on a `node:tls` socket or server.
    Tls(TlsEvent),
}

/// A `jco:node/tls-callbacks` event: `value` is Jco's wire graph, `data` a socket's bytes.
pub struct TlsEvent {
    pub target: u32,
    pub name: String,
    pub value: String,
    pub data: Vec<u8>,
}

struct PendingResponse {
    pending: ResourceAny,
    reply: oneshot::Sender<Reply>,
}

struct PendingBody {
    body: ResourceAny,
    sink: mpsc::Sender<Option<Vec<u8>>>,
}

/// Delivers queued [`Job`]s to one instance's callback exports.
pub struct Pump {
    node: Arc<NodeInstance>,
    queue: mpsc::UnboundedReceiver<Queued>,
    instance: Instance,
    /// The guest's callback exports, each looked up when its first job arrives.
    timers: Option<Arc<timers_guest::TimersGuest>>,
    http: Option<Arc<http_guest::HttpGuest>>,
    dgram: Option<Arc<dgram_guest::DgramGuest>>,
    http2: Option<Arc<http2_guest::Http2Guest>>,
    tls: Option<Arc<tls_guest::TlsGuest>>,
    /// Redeemed listeners, by registration id.
    http_listeners: HashMap<u32, ResourceAny>,
    http2_listeners: HashMap<u32, ResourceAny>,
    http2_error_listeners: HashMap<u32, ResourceAny>,
    socket_listeners: HashMap<u32, ResourceAny>,
    /// Sockets whose listener the guest no longer has: their events are dropped.
    retired_sockets: HashSet<u32>,
    /// Responses the guest has not finished, all waiting to be asked about again.
    responses: BTreeMap<u64, PendingResponse>,
    /// Streamed bodies still open, and those among them waiting to be asked again.
    bodies: HashMap<u64, PendingBody>,
    stalled_bodies: Vec<u64>,
    /// When to ask again, while anything is waiting, and the pause that led there.
    repoll_at: Option<Instant>,
    repoll_pause: Duration,
    next_token: u64,
}

/// The guest binding in `slot`, made on first use.
fn bound<G>(
    slot: &mut Option<Arc<G>>,
    make: impl FnOnce() -> wash_runtime::wasmtime::Result<G>,
) -> anyhow::Result<Arc<G>> {
    if slot.is_none() {
        *slot = Some(Arc::new(make()?));
    }
    Ok(slot.clone().expect("set above"))
}

/// The listener registered under `$id`: the one in `$cache`, or else redeemed from the guest
/// with `$take` (which the guest honours once) and kept. `None` when the guest has none.
macro_rules! listener {
    ($cache:expr, $id:expr, $take:expr) => {
        match $cache.get(&$id) {
            Some(listener) => Some(*listener),
            None => {
                let taken = $take.await?;
                if let Some(listener) = taken {
                    $cache.insert($id, listener);
                }
                taken
            }
        }
    };
}

/// Release the listener registered under `$id`, if it was ever redeemed.
macro_rules! retire {
    ($cache:expr, $id:expr, $store:expr) => {
        if let Some(listener) = $cache.remove(&$id) {
            listener.resource_drop_async(&mut *$store).await?;
        }
    };
}

impl Pump {
    /// Take the job queue of the instance running in `store`. An instance has one queue, so a
    /// second pump for the same store is an error.
    pub fn attach(store: &mut Store<SharedCtx>, instance: &Instance) -> anyhow::Result<Self> {
        Self::attach_if_bound(store, instance)?
            .ok_or_else(|| anyhow::anyhow!("plugin {PLUGIN_ID} is not bound to this component"))
    }

    /// As [`attach`](Self::attach), or `None` when the component imports no `jco:node`
    /// interface: a host binds the plugin only to components that use it, and such a component
    /// has no callbacks to deliver.
    pub fn attach_if_bound(store: &mut Store<SharedCtx>, instance: &Instance) -> anyhow::Result<Option<Self>> {
        let Some(plugin) = store.data().active_ctx.try_get_plugin::<JcoNode>(PLUGIN_ID).ok() else {
            return Ok(None);
        };
        let node = plugin.attach(store.data_mut());
        Self::for_instance(instance, node).map(Some)
    }

    /// Take the callback queue for the node state used to instantiate `instance`.
    /// Deliver its jobs on the same store between guest calls.
    pub fn for_instance(instance: &Instance, node: Arc<NodeInstance>) -> anyhow::Result<Self> {
        let queue = lock(&node.job_queue)
            .take()
            .ok_or_else(|| anyhow::anyhow!("this instance's callbacks are already being delivered"))?;
        Ok(Self {
            node,
            queue,
            instance: *instance,
            timers: None,
            http: None,
            dgram: None,
            http2: None,
            tls: None,
            http_listeners: HashMap::new(),
            http2_listeners: HashMap::new(),
            http2_error_listeners: HashMap::new(),
            socket_listeners: HashMap::new(),
            retired_sockets: HashSet::new(),
            responses: BTreeMap::new(),
            bodies: HashMap::new(),
            stalled_bodies: Vec::new(),
            repoll_at: None,
            repoll_pause: REPOLL.0,
            next_token: 0,
        })
    }

    /// The instance state this pump serves.
    pub fn node(&self) -> &Arc<NodeInstance> {
        &self.node
    }

    /// Wait for the next job. Pending forever while nothing is queued; `None` only once the
    /// instance's state is gone.
    pub async fn next(&mut self) -> Option<Job> {
        let Some(due) = self.repoll_at else {
            return self.queue.recv().await.map(|queued| queued.job);
        };
        tokio::select! {
            // A due question goes first, so a busy queue cannot starve the answers.
            biased;
            () = tokio::time::sleep_until(due) => Some(Job::HttpRepoll),
            queued = self.queue.recv() => queued.map(|queued| queued.job),
        }
    }

    /// A job that is already waiting, without blocking.
    pub fn try_next(&mut self) -> Option<Job> {
        if self.repoll_at.is_some_and(|due| due <= Instant::now()) {
            return Some(Job::HttpRepoll);
        }
        self.queue.try_recv().ok().map(|queued| queued.job)
    }

    /// Whether the guest owes an answer it must be asked for again.
    fn is_waiting(&self) -> bool {
        !self.responses.is_empty() || !self.stalled_bodies.is_empty()
    }

    /// Settle when to ask again, after delivering a job. Whatever just ran in the guest may
    /// have finished an answer, so anything but a fruitless repoll restarts the pause.
    fn schedule_repoll(&mut self, after_repoll: bool) {
        if !self.is_waiting() {
            self.repoll_at = None;
            self.repoll_pause = REPOLL.0;
            return;
        }
        self.repoll_pause = if after_repoll { (self.repoll_pause * 2).min(REPOLL.1) } else { REPOLL.0 };
        self.repoll_at = Some(Instant::now() + self.repoll_pause);
    }

    fn token(&mut self) -> u64 {
        self.next_token += 1;
        self.next_token
    }

    fn http_guest(&mut self, store: &mut Store<impl WasiView + 'static>) -> anyhow::Result<Arc<http_guest::HttpGuest>> {
        bound(&mut self.http, || http_guest::HttpGuest::new(&mut *store, &self.instance))
    }

    fn http2_guest(
        &mut self,
        store: &mut Store<impl WasiView + 'static>,
    ) -> anyhow::Result<Arc<http2_guest::Http2Guest>> {
        bound(&mut self.http2, || http2_guest::Http2Guest::new(&mut *store, &self.instance))
    }

    /// Call the guest export `job` is for. An error is a trap in the guest, after which the
    /// instance must not be entered again.
    pub async fn deliver(&mut self, store: &mut Store<impl WasiView + 'static>, job: Job) -> anyhow::Result<()> {
        let repoll = matches!(job, Job::HttpRepoll);
        match job {
            Job::Timer { callback } => {
                let guest = bound(&mut self.timers, || timers_guest::TimersGuest::new(&mut *store, &self.instance))?;
                guest.jco_node_timers_callbacks().call_dispatch(&mut *store, callback).await?;
            }
            Job::HttpRequest(request) => self.http_request(store, *request).await?,
            Job::HttpUpgrade(upgrade) => self.http_upgrade(store, *upgrade).await?,
            Job::HttpSocket { listener, connection, event } => {
                self.http_socket(store, listener, connection, event).await?;
            }
            Job::HttpRepoll => self.repoll(store).await?,
            Job::HttpBody { token } => self.poll_body(store, token).await?,
            Job::HttpRetire { listener } => retire!(self.http_listeners, listener, store),
            Job::Dgram { listener, event } => self.dgram_event(store, listener, event).await?,
            Job::DgramRetire { listener } => {
                self.retired_sockets.insert(listener);
                retire!(self.socket_listeners, listener, store);
            }
            Job::Http2Stream(stream) => self.http2_stream(store, *stream).await?,
            Job::Http2ServerError { listener, error } => self.http2_server_error(store, listener, error).await?,
            Job::Http2Retire { listener, error_listener } => {
                retire!(self.http2_listeners, listener, store);
                retire!(self.http2_error_listeners, error_listener, store);
            }
            Job::Tls(event) => {
                let guest = bound(&mut self.tls, || tls_guest::TlsGuest::new(&mut *store, &self.instance))?;
                let event = tls_callbacks::Event {
                    target: event.target,
                    name: event.name,
                    value: event.value,
                    data: event.data,
                };
                guest.jco_node_tls_callbacks().call_dispatch(&mut *store, &event).await?;
            }
        }
        self.schedule_repoll(repoll);
        Ok(())
    }

    /// Ask again about every unfinished response and stalled body.
    async fn repoll(&mut self, store: &mut Store<impl WasiView + 'static>) -> anyhow::Result<()> {
        for (_, PendingResponse { pending, reply }) in std::mem::take(&mut self.responses) {
            self.poll_response(store, pending, reply).await?;
        }
        for token in std::mem::take(&mut self.stalled_bodies) {
            self.poll_body(store, token).await?;
        }
        Ok(())
    }

    async fn http2_stream(
        &mut self,
        store: &mut Store<impl WasiView + 'static>,
        stream: crate::hosts::http2::IncomingStream,
    ) -> anyhow::Result<()> {
        let guest = self.http2_guest(store)?;
        let callbacks = guest.jco_node_http2_callbacks();
        let Some(listener) = listener!(
            self.http2_listeners,
            stream.listener,
            callbacks.call_take_stream_listener(&mut *store, stream.listener)
        ) else {
            let _ = stream.reply.send(Err("Callback registration is not active".into()));
            return Ok(());
        };
        let input = http2_callbacks::IncomingStream {
            session_id: stream.session_id,
            id: stream.id,
            headers: stream
                .headers
                .into_iter()
                .map(|header| http2_callbacks::Header { name: header.name, value: header.value })
                .collect(),
            body: stream.body,
            remote_address: stream.remote.map(|remote| remote.ip().to_string()),
            remote_port: stream.remote.map(|remote| remote.port()),
        };
        let answer = callbacks.stream_listener().call_handle(&mut *store, listener, &input).await?;
        let header = |header: http2_callbacks::Header| crate::bindings::jco::node::http2::Header {
            name: header.name,
            value: header.value,
        };
        let _ = stream.reply.send(match answer {
            Ok(response) => Ok((
                response.headers.into_iter().map(header).collect(),
                response.trailers.into_iter().map(header).collect(),
                response.body,
            )),
            Err(error) => Err(error.message),
        });
        Ok(())
    }

    async fn http2_server_error(
        &mut self,
        store: &mut Store<impl WasiView + 'static>,
        id: u32,
        error: crate::bindings::jco::node::http2::Error,
    ) -> anyhow::Result<()> {
        use crate::bindings::jco::node::http2::Errno;
        let guest = self.http2_guest(store)?;
        let callbacks = guest.jco_node_http2_callbacks();
        let Some(listener) =
            listener!(self.http2_error_listeners, id, callbacks.call_take_server_error_listener(&mut *store, id))
        else {
            return Ok(());
        };
        let reason = http2_callbacks::Error {
            name: error.name,
            message: error.message,
            code: error.code,
            errno: error.errno.map(|errno| match errno {
                Errno::Number(number) => http2_callbacks::Errno::Number(number),
                Errno::Symbolic(symbol) => http2_callbacks::Errno::Symbolic(symbol),
            }),
            syscall: error.syscall,
            hostname: error.hostname,
            address: error.address,
            port: error.port,
        };
        callbacks.server_error_listener().call_handle(&mut *store, listener, &reason).await?;
        Ok(())
    }

    async fn dgram_event(
        &mut self,
        store: &mut Store<impl WasiView + 'static>,
        id: u32,
        event: DgramEvent,
    ) -> anyhow::Result<()> {
        if self.retired_sockets.contains(&id) {
            return Ok(());
        }
        let guest = bound(&mut self.dgram, || dgram_guest::DgramGuest::new(&mut *store, &self.instance))?;
        let callbacks = guest.jco_node_dgram_callbacks();
        // Without one there is nobody to tell: the guest dropped the socket's registration.
        let Some(listener) = listener!(self.socket_listeners, id, callbacks.call_take_socket_listener(&mut *store, id))
        else {
            return Ok(());
        };
        let event = match event {
            DgramEvent::Message { data, remote } => dgram_callbacks::SocketEvent::Message(dgram_callbacks::Message {
                data,
                remote: dgram::address_info(remote),
            }),
            DgramEvent::Error(error) => dgram_callbacks::SocketEvent::Error(error),
            DgramEvent::Resolved { id, result } => {
                dgram_callbacks::SocketEvent::Resolved(dgram_callbacks::Resolved { id, result })
            }
            DgramEvent::Sent { id, result } => dgram_callbacks::SocketEvent::Sent(dgram_callbacks::Sent { id, result }),
        };
        callbacks.socket_listener().call_event(&mut *store, listener, &event).await?;
        Ok(())
    }

    async fn http_request(
        &mut self,
        store: &mut Store<impl WasiView + 'static>,
        request: IncomingRequest,
    ) -> anyhow::Result<()> {
        let guest = self.http_guest(store)?;
        let callbacks = guest.jco_node_http_callbacks();
        let Some(listener) = listener!(
            self.http_listeners,
            request.listener,
            callbacks.call_take_request_listener(&mut *store, request.listener)
        ) else {
            let _ = request.reply.send(Err("Callback registration is not active".into()));
            return Ok(());
        };
        let connection = store.data_mut().ctx().table.push(HttpConnection { shared: request.connection.clone() })?;
        let incoming = http_callbacks::IncomingRequest {
            method: request.method,
            url: request.url,
            http_version: request.http_version,
            headers: request.headers.into_iter().map(|(name, value)| http_callbacks::Header { name, value }).collect(),
            body: request.body,
            remote_address: request.remote.map(|remote| remote.ip().to_string()),
            remote_port: request.remote.map(|remote| remote.port()),
            connection: Some(connection),
        };
        let pending = callbacks.request_listener().call_start(&mut *store, listener, &incoming).await?;
        self.poll_response(store, pending, request.reply).await
    }

    /// Offer a request to switch protocols to the guest's listener, and tell the connection's
    /// task whether the guest took it. The request goes back untouched when it did not.
    async fn http_upgrade(
        &mut self,
        store: &mut Store<impl WasiView + 'static>,
        upgrade: IncomingUpgrade,
    ) -> anyhow::Result<()> {
        let IncomingUpgrade { request, head, verdict } = upgrade;
        let guest = self.http_guest(store)?;
        let callbacks = guest.jco_node_http_callbacks();
        let Some(listener) = listener!(
            self.http_listeners,
            request.listener,
            callbacks.call_take_request_listener(&mut *store, request.listener)
        ) else {
            let _ = verdict.send(Err(request));
            return Ok(());
        };
        let connection = store.data_mut().ctx().table.push(HttpConnection { shared: request.connection.clone() })?;
        let incoming = http_callbacks::IncomingRequest {
            method: request.method.clone(),
            url: request.url.clone(),
            http_version: request.http_version.clone(),
            headers: request
                .headers
                .iter()
                .map(|(name, value)| http_callbacks::Header { name: name.clone(), value: value.clone() })
                .collect(),
            body: Vec::new(),
            remote_address: request.remote.map(|remote| remote.ip().to_string()),
            remote_port: request.remote.map(|remote| remote.port()),
            connection: Some(connection),
        };
        let taken = callbacks.request_listener().call_upgrade(&mut *store, listener, &incoming, &head).await?;
        let _ = verdict.send(if taken { Ok(()) } else { Err(request) });
        Ok(())
    }

    /// Tell the guest's listener what happened on a connection it took in an upgrade.
    async fn http_socket(
        &mut self,
        store: &mut Store<impl WasiView + 'static>,
        id: u32,
        connection: u32,
        event: SocketEvent,
    ) -> anyhow::Result<()> {
        let guest = self.http_guest(store)?;
        let callbacks = guest.jco_node_http_callbacks();
        // The listener that took the connection is held until its server's last connection is
        // gone; without it there is nobody to tell.
        let Some(listener) = listener!(self.http_listeners, id, callbacks.call_take_request_listener(&mut *store, id))
        else {
            return Ok(());
        };
        let event = match event {
            SocketEvent::Data(data) => http_callbacks::SocketEvent::Data(data),
            SocketEvent::End => http_callbacks::SocketEvent::End,
            SocketEvent::Close => http_callbacks::SocketEvent::Close,
            SocketEvent::Timeout => http_callbacks::SocketEvent::Timeout,
            SocketEvent::Drain => http_callbacks::SocketEvent::Drain,
            SocketEvent::Error(error) => http_callbacks::SocketEvent::Error(http_callbacks::Error {
                name: error.name,
                message: error.message,
                code: error.code,
                errno: error.errno.map(http_callbacks::Errno::Number),
                syscall: error.syscall,
                hostname: error.hostname,
                address: error.address,
                port: error.port,
            }),
        };
        callbacks.request_listener().call_socket_event(&mut *store, listener, connection, &event).await?;
        Ok(())
    }

    async fn poll_response(
        &mut self,
        store: &mut Store<impl WasiView + 'static>,
        pending: ResourceAny,
        reply: oneshot::Sender<Reply>,
    ) -> anyhow::Result<()> {
        if reply.is_closed() {
            // The client went away before the guest answered.
            pending.resource_drop_async(&mut *store).await?;
            return Ok(());
        }
        let guest = self.http_guest(store)?;
        let polled = guest.jco_node_http_callbacks().pending_response().call_poll(&mut *store, pending).await?;
        match polled {
            Ok(None) => {
                let token = self.token();
                self.responses.insert(token, PendingResponse { pending, reply });
            }
            Ok(Some(response)) => {
                pending.resource_drop_async(&mut *store).await?;
                let stream = match response.body_stream {
                    Some(body) => {
                        let (sink, chunks) = mpsc::channel(self.node.limits.http.stream_backlog.max(1));
                        let token = self.token();
                        self.bodies.insert(token, PendingBody { body, sink });
                        let _ = self.node.jobs.send(Job::HttpBody { token });
                        Some(chunks)
                    }
                    None => None,
                };
                let _ = reply.send(Ok(OutgoingResponse {
                    status: response.status_code,
                    message: response.status_message,
                    headers: response.headers.into_iter().map(|header| (header.name, header.value)).collect(),
                    body: response.body,
                    stream,
                }));
            }
            Err(error) => {
                pending.resource_drop_async(&mut *store).await?;
                let _ = reply.send(Err(error.message));
            }
        }
        Ok(())
    }

    async fn poll_body(&mut self, store: &mut Store<impl WasiView + 'static>, token: u64) -> anyhow::Result<()> {
        let Some(PendingBody { body, sink }) = self.bodies.remove(&token) else { return Ok(()) };
        if sink.is_closed() {
            body.resource_drop_async(&mut *store).await?;
            return Ok(());
        }
        // The guest is asked only when there is room for its answer: a connection that is
        // behind on writing is asked again later, like a body that has nothing yet. Nothing
        // else sends on the channel, so the room is still there once the guest has answered.
        if sink.capacity() == 0 {
            self.bodies.insert(token, PendingBody { body, sink });
            self.stalled_bodies.push(token);
            return Ok(());
        }
        let guest = self.http_guest(store)?;
        match guest.jco_node_http_callbacks().response_body().call_poll(&mut *store, body).await? {
            Ok(http_callbacks::BodyEvent::Pending) => {
                self.bodies.insert(token, PendingBody { body, sink });
                self.stalled_bodies.push(token);
            }
            Ok(http_callbacks::BodyEvent::Chunk(data)) => {
                let _ = sink.try_send(Some(data));
                self.bodies.insert(token, PendingBody { body, sink });
                // Through the queue rather than in a loop here, so other callbacks interleave.
                let _ = self.node.jobs.send(Job::HttpBody { token });
            }
            Ok(http_callbacks::BodyEvent::End) => {
                let _ = sink.try_send(None);
                body.resource_drop_async(&mut *store).await?;
            }
            Err(_) => {
                // Closing the stream without its end tells the connection the body failed.
                drop(sink);
                body.resource_drop_async(&mut *store).await?;
            }
        }
        Ok(())
    }
}
