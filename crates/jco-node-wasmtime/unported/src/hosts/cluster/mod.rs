//! `jco:node/cluster`: workers that are fresh instances of the same component in processes of
//! their own, as Node's `cluster.fork()` re-executes its entry.
//!
//! Starting a process is the embedder's decision, so the plugin forks only through a
//! [`WorkerLauncher`] it is given; without one `fork` is unsupported. The primary and each worker
//! talk over a Unix socket pair, one JSON object per line:
//!
//! - worker to primary: `{"online":true}`, `{"message":<json>}`
//! - primary to worker: `{"message":<json>}`, `{"disconnect":true}`
//!
//! Closing the channel is a disconnect. Events are queued for the guest's `drain-events`, in the
//! order Node emits them: fork, online, messages, disconnect, exit.
//!
//! Each worker has three tasks: one writes the lines queued for it, one reads its lines into
//! events, and one owns the child process, so that signalling and reaping it never race. All
//! three hold the cluster weakly: when the instance that forked a worker goes, so does the worker.

use std::{
    collections::{BTreeMap, VecDeque},
    os::{
        fd::{AsRawFd as _, FromRawFd as _, OwnedFd},
        unix::{
            net::UnixStream,
            process::{CommandExt as _, ExitStatusExt as _},
        },
    },
    path::PathBuf,
    process::Stdio,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Duration,
};

use anyhow::Context as _;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt as _, AsyncReadExt as _, AsyncWriteExt as _, BufReader},
    net::unix::{OwnedReadHalf, OwnedWriteHalf},
    sync::{Notify, mpsc},
};
use wash_runtime::wasmtime;

use crate::{
    bindings::jco::node::cluster::{Error, Event, ExitInfo, Host, MessageInfo, Settings, WorkerInfo, WorkerState},
    errno,
    limits::ClusterLimits,
    paths::{Access, Anchored, Links},
    plugin::NodeView,
    state::{Capability, NodeInstance, lock},
};

/// In a worker's environment: its id.
pub const WORKER_ID_ENV: &str = "JCO_NODE_CLUSTER_WORKER";
/// In a worker's environment: the descriptor of its channel to the primary.
pub const CHANNEL_ENV: &str = "JCO_NODE_CLUSTER_CHANNEL";

/// How often a reader looks again at a full event queue.
const EVENTS_RETRY: Duration = Duration::from_millis(10);

/// Signals waiting for the task that owns a worker's process; more than that add nothing.
const SIGNALS: usize = 8;

/// After a worker exits, how long its last lines are waited for. The channel normally closes
/// with the process; a descendant that inherited it could hold it open for ever.
const LAST_WORDS: Duration = Duration::from_secs(1);

/// What `cluster.setupPrimary` asked of the workers forked after it. Of Node's settings, these
/// are the ones that reach a host: Jco's guest refuses `exec`, `execArgv`, `stdio`, `uid`,
/// `gid`, `inspectPort` and `serialization` itself (the worker is this host running the same
/// component, not a program of the guest's choosing), `silent` is applied by the plugin, and
/// `schedulingPolicy` is kept and read back but has nothing to schedule: workers do not share
/// a listening socket.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct WorkerSettings {
    /// `settings.args`: what the worker's `process.argv` holds after the executable and the
    /// script. `None` until the guest sets its settings: the worker's are then the launcher's.
    pub args: Option<Vec<String>>,
    /// `settings.cwd`: where the worker starts. `None` when the guest named none.
    pub cwd: Option<WorkerDirectory>,
}

/// A worker's starting directory, which the forking instance may reach.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerDirectory {
    /// As the guest sees it: absolute, in its own tree. What the worker's `process.cwd()` is.
    pub guest: PathBuf,
    /// The host directory behind it, inside the instance's roots. A command whose working
    /// directory is this one is started from the directory the plugin holds open, whatever the
    /// path has come to name since; a launcher that enters it another way has only the name.
    pub host: PathBuf,
}

/// How an embedder starts a cluster worker: a command that runs the same component afresh, with
/// `env` added to the guest's environment. The plugin adds the worker's id and channel.
pub trait WorkerLauncher: Send + Sync {
    fn command(&self, id: u32, env: &[(String, String)]) -> std::process::Command;

    /// The same, for a primary that configured its workers. A launcher that can hand the guest
    /// its arguments and working directory overrides this. The default knows only how to start
    /// the command in the directory: `settings.args` are then not passed on.
    fn command_with(&self, id: u32, env: &[(String, String)], settings: &WorkerSettings) -> std::process::Command {
        let mut command = self.command(id, env);
        if let Some(directory) = &settings.cwd {
            command.current_dir(&directory.host);
        }
        command
    }
}

struct Worker {
    state: WorkerState,
    connected: bool,
    dead: bool,
    exited_after_disconnect: bool,
    /// Lines for the worker. Dropping it closes the channel once they are written.
    outbox: Option<mpsc::Sender<String>>,
    /// Signals for the task that owns the process, which alone knows whether it still exists.
    signals: mpsc::Sender<i32>,
    /// The process, until it has exited: only for telling whose pid `process.kill` names.
    pid: Option<u32>,
}

impl Worker {
    fn info(&self, id: u32) -> WorkerInfo {
        WorkerInfo {
            id,
            state: self.state,
            exited_after_disconnect: self.exited_after_disconnect,
            connected: self.connected,
            dead: self.dead,
        }
    }
}

enum Role {
    Primary { launcher: Option<Arc<dyn WorkerLauncher>> },
    Worker { id: u32, outbox: Mutex<Option<mpsc::Sender<String>>> },
}

/// One instance's side of a cluster: its workers, their events and its settings.
///
/// A primary's state belongs to the instance that forked the workers, so workloads sharing a
/// host cannot read each other's messages or signal each other's workers. A worker's state is
/// the process's: the channel to its primary is inherited once.
///
/// Its limits are fixed with the state they bound, so a primary's are its instance's and a
/// worker's are the ones its process took the channel with.
pub struct Cluster {
    role: Role,
    limits: ClusterLimits,
    settings: Mutex<Option<Settings>>,
    workers: Mutex<BTreeMap<u32, Worker>>,
    events: Mutex<VecDeque<Event>>,
    next: AtomicU32,
    disconnected: AtomicBool,
    closed: Notify,
}

impl Default for Cluster {
    fn default() -> Self {
        Self::with_role(Role::Primary { launcher: None }, ClusterLimits::default())
    }
}

impl std::fmt::Debug for Cluster {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("Cluster").field("primary", &self.is_primary()).finish_non_exhaustive()
    }
}

fn failed(error: impl std::fmt::Display) -> Error {
    Error::Failed(error.to_string())
}

/// The signal `worker.kill` names; none given is Node's default, `SIGTERM`.
fn signal_number(name: &str) -> Option<i32> {
    if name.is_empty() { Some(libc::SIGTERM) } else { errno::signal_number(name) }
}

fn signal_name(number: i32) -> String {
    errno::signal_name(number).map_or_else(|| format!("SIG{number}"), str::to_owned)
}

/// Both halves of a channel, on the runtime.
fn split(channel: UnixStream) -> std::io::Result<(BufReader<OwnedReadHalf>, OwnedWriteHalf)> {
    channel.set_nonblocking(true)?;
    let (reader, writer) = tokio::net::UnixStream::from_std(channel)?.into_split();
    Ok((BufReader::new(reader), writer))
}

/// Write the lines queued in `outbox` until its sender is dropped, then close our side: the
/// peer reads that as a disconnect. Waiting here, not in the sender, is what lets a line larger
/// than the socket's buffer through whole.
async fn write_lines(mut channel: OwnedWriteHalf, mut outbox: mpsc::Receiver<String>) {
    while let Some(line) = outbox.recv().await {
        if channel.write_all(line.as_bytes()).await.is_err() {
            break;
        }
    }
    let _ = channel.shutdown().await;
}

/// The next JSON line from a channel; `None` once it has closed, failed, or sent a line longer
/// than `max` bytes: a peer that sends more without a newline has broken the protocol. Lines
/// that are not JSON are skipped.
async fn read_line(channel: &mut BufReader<OwnedReadHalf>, max: usize) -> Option<Value> {
    loop {
        let mut line = Vec::new();
        let read = channel.take((max as u64).saturating_add(1)).read_until(b'\n', &mut line).await.ok()?;
        if read == 0 || line.len() > max {
            return None;
        }
        if let Ok(value) = serde_json::from_slice(&line) {
            return Some(value);
        }
    }
}

/// Queue an event for the guest, waiting while the queue is full. `false` once the cluster is
/// gone. The cluster is not held while waiting, so a full queue never keeps a dead instance's
/// state, and with it its workers, alive.
async fn push(cluster: &Weak<Cluster>, event: Event) -> bool {
    loop {
        let Some(cluster) = cluster.upgrade() else { return false };
        {
            let mut events = lock(&cluster.events);
            if events.len() < cluster.limits.max_events {
                events.push_back(event);
                return true;
            }
        }
        drop(cluster);
        tokio::time::sleep(EVENTS_RETRY).await;
    }
}

/// Turn what a worker writes into the primary's events, until its channel closes.
async fn read_worker(cluster: Weak<Cluster>, id: u32, mut channel: BufReader<OwnedReadHalf>, max_line: usize) {
    while let Some(line) = read_line(&mut channel, max_line).await {
        let event = if line.get("online").is_some() {
            let Some(cluster) = cluster.upgrade() else { return };
            if let Some(worker) = lock(&cluster.workers).get_mut(&id) {
                worker.state = WorkerState::Online;
            }
            Event::Online(id)
        } else if let Some(message) = line.get("message") {
            Event::Message(MessageInfo { id, json: message.to_string() })
        } else {
            continue;
        };
        if !push(&cluster, event).await {
            return;
        }
    }
}

/// Record that a worker's channel has closed.
async fn worker_disconnected(cluster: &Weak<Cluster>, id: u32) {
    if let Some(cluster) = cluster.upgrade()
        && let Some(worker) = lock(&cluster.workers).get_mut(&id)
    {
        worker.connected = false;
        worker.outbox = None;
        worker.state = WorkerState::Disconnected;
    }
    push(cluster, Event::Disconnect(id)).await;
}

/// Own a worker's process from start to exit: deliver the signals asked for it, report its
/// disconnect and exit, and end it if the instance that forked it goes first.
///
/// Signals are sent only from here, between polls of `wait`, and only while tokio still reports
/// a pid, which it stops doing once the child is reaped. A signal can therefore never reach a
/// process that merely inherited the number.
async fn supervise(
    cluster: Weak<Cluster>,
    id: u32,
    mut child: tokio::process::Child,
    mut reading: tokio::task::JoinHandle<()>,
    mut signals: mpsc::Receiver<i32>,
) {
    let mut connected = true;
    let status = loop {
        tokio::select! {
            _ = &mut reading, if connected => {
                connected = false;
                worker_disconnected(&cluster, id).await;
            }
            status = child.wait() => break status,
            signal = signals.recv() => match (signal, child.id()) {
                // SAFETY: `kill` takes plain integers, and the pid is our unreaped child's.
                (Some(signal), Some(pid)) => drop(unsafe { libc::kill(pid as libc::pid_t, signal) }),
                (Some(_), None) => {}
                // The sender lived in the cluster's state: the instance is gone.
                (None, _) => {
                    reading.abort();
                    let _ = child.kill().await;
                    return;
                }
            },
        }
    };
    if connected {
        // Node emits `disconnect` before `exit`, after everything the worker managed to say.
        if tokio::time::timeout(LAST_WORDS, &mut reading).await.is_err() {
            reading.abort();
        }
        worker_disconnected(&cluster, id).await;
    }
    let (code, signal) = match status {
        Ok(status) => (status.code().unwrap_or(0), status.signal().map(signal_name).unwrap_or_default()),
        Err(_) => (1, String::new()),
    };
    if let Some(cluster) = cluster.upgrade()
        && let Some(worker) = lock(&cluster.workers).get_mut(&id)
    {
        worker.dead = true;
        worker.pid = None;
        worker.state = WorkerState::Dead;
    }
    push(&cluster, Event::Exit(ExitInfo { id, code, signal })).await;
}

/// Whether `fd` is an open socket, which is all a worker's channel can be.
fn is_socket(fd: i32) -> bool {
    // SAFETY: `stat` is plain data, valid when zeroed, and `fstat` only fills it in; a
    // descriptor that is not open fails with `EBADF`.
    let mut status: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `status` is a valid, writable `stat`.
    unsafe { libc::fstat(fd, &mut status) == 0 && status.st_mode & libc::S_IFMT == libc::S_IFSOCK }
}

impl Cluster {
    fn with_role(role: Role, limits: ClusterLimits) -> Self {
        Self {
            role,
            limits,
            settings: Mutex::new(None),
            workers: Mutex::default(),
            events: Mutex::default(),
            next: AtomicU32::new(0),
            disconnected: AtomicBool::new(false),
            closed: Notify::new(),
        }
    }

    /// What a new instance takes part in the cluster as: a primary gets state of its own (with
    /// the same launcher), bounded by the instance's `limits`, so nothing it forks is visible
    /// to another instance; a worker shares the one channel its process was started with, which
    /// is already being read under the limits it was taken with.
    pub fn for_instance(self: &Arc<Self>, limits: &ClusterLimits) -> Arc<Self> {
        match &self.role {
            Role::Primary { launcher } => {
                Arc::new(Self::with_role(Role::Primary { launcher: launcher.clone() }, limits.clone()))
            }
            Role::Worker { .. } => self.clone(),
        }
    }

    /// The primary process, forking workers through `launcher`. What bounds it is each
    /// instance's own limits, taken in [`Cluster::for_instance`].
    pub fn primary(launcher: Arc<dyn WorkerLauncher>) -> Arc<Self> {
        Arc::new(Self::with_role(Role::Primary { launcher: Some(launcher) }, ClusterLimits::default()))
    }

    /// A worker, from what its primary put in its environment, under the default limits:
    /// `None` in a primary. See [`Cluster::from_environment_with`].
    pub fn from_environment() -> anyhow::Result<Option<Arc<Self>>> {
        Self::from_environment_with(&ClusterLimits::default())
    }

    /// A worker, from what its primary put in its environment: `None` in a primary. Its channel
    /// is read from here on, before there is an instance to ask, so the embedder says what
    /// bounds it: the `cluster` group of the limits it gives its plugin.
    ///
    /// Call it once, inside a tokio runtime (the channel is served by tasks on it). A second
    /// call fails rather than take the same descriptor twice.
    pub fn from_environment_with(limits: &ClusterLimits) -> anyhow::Result<Option<Arc<Self>>> {
        static TAKEN: AtomicBool = AtomicBool::new(false);

        let Some(id) = std::env::var_os(WORKER_ID_ENV) else { return Ok(None) };
        let id: u32 = id.to_string_lossy().parse().context(WORKER_ID_ENV)?;
        let fd: i32 = std::env::var(CHANNEL_ENV)?.parse().context(CHANNEL_ENV)?;
        let runtime = tokio::runtime::Handle::try_current().context("a cluster worker needs a tokio runtime")?;
        anyhow::ensure!(fd > 2 && is_socket(fd), "{CHANNEL_ENV}={fd} is not a cluster channel");
        anyhow::ensure!(!TAKEN.swap(true, Ordering::SeqCst), "the cluster channel was already taken");
        // SAFETY: the descriptor is an open socket that the primary left in this process for
        // the channel, and the flag above makes this the only place that ever takes it.
        let channel = UnixStream::from(unsafe { OwnedFd::from_raw_fd(fd) });
        let (mut reader, writer) = split(channel)?;
        let (outbox, lines) = mpsc::channel(limits.outbox.max(1));
        let role = Role::Worker { id, outbox: Mutex::new(Some(outbox)) };
        let cluster = Arc::new(Self::with_role(role, limits.clone()));
        runtime.spawn(write_lines(writer, lines));
        let (events, max_line) = (Arc::downgrade(&cluster), limits.max_message_size);
        runtime.spawn(async move {
            while let Some(line) = read_line(&mut reader, max_line).await {
                if let Some(message) = line.get("message")
                    && !push(&events, Event::Message(MessageInfo { id, json: message.to_string() })).await
                {
                    return;
                }
            }
            if let Some(cluster) = events.upgrade() {
                cluster.close_worker_channel();
            }
        });
        Ok(Some(cluster))
    }

    pub fn is_primary(&self) -> bool {
        matches!(self.role, Role::Primary { .. })
    }

    /// Tell the primary this worker is up. A worker's embedder calls this once its instance is.
    pub fn announce_online(&self) {
        if let Role::Worker { outbox, .. } = &self.role
            && let Some(outbox) = lock(outbox).as_ref()
        {
            // Nothing else has been queued this early, so there is room.
            let _ = outbox.try_send(format!("{}\n", json!({ "online": true })));
        }
    }

    /// Resolves once a worker's channel to its primary has closed: the worker should exit.
    pub async fn disconnected(&self) {
        loop {
            let notified = self.closed.notified();
            if self.disconnected.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }

    fn close_worker_channel(&self) {
        if let Role::Worker { id, outbox } = &self.role
            && (lock(outbox).take().is_some() || !self.disconnected.load(Ordering::SeqCst))
        {
            lock(&self.events).push_back(Event::Disconnect(*id));
        }
        self.disconnected.store(true, Ordering::SeqCst);
        self.closed.notify_waiters();
    }

    /// What the guest's settings ask of the next worker. Its directory is a path of the forking
    /// instance's like any other: inside its roots, and there.
    ///
    /// The directory comes back held open as well: the worker is started in what is held, so a
    /// directory swapped for a link once it was checked does not start it somewhere else.
    fn worker_settings(&self, node: &NodeInstance) -> Result<(WorkerSettings, Option<Anchored>), Error> {
        let Some(settings) = lock(&self.settings).clone() else { return Ok((WorkerSettings::default(), None)) };
        if settings.cwd.is_empty() {
            return Ok((WorkerSettings { args: Some(settings.args), cwd: None }, None));
        }
        let unusable = |reason: String| Error::Failed(format!("settings.cwd {}: {reason}", settings.cwd));
        let located = node.host_path(&settings.cwd, Access::Read, Links::Follow);
        let host = located.map_err(|error| unusable(error.to_string()))?;
        let held = node.fs_roots.anchor(&host, Links::Follow).map_err(|error| unusable(error.to_string()))?;
        if !std::fs::metadata(&held).is_ok_and(|found| found.is_dir()) {
            return Err(unusable("not a directory".into()));
        }
        let cwd = WorkerDirectory { guest: crate::paths::normalize(&node.guest_path(&settings.cwd)), host };
        Ok((WorkerSettings { args: Some(settings.args), cwd: Some(cwd) }, Some(held)))
    }

    fn fork(self: &Arc<Self>, node: &NodeInstance, env: Vec<(String, String)>) -> Result<WorkerInfo, Error> {
        let Role::Primary { launcher } = &self.role else {
            return Err(Error::Unsupported("cluster.fork() is only available in the primary".into()));
        };
        let Some(launcher) = launcher else {
            return Err(Error::Unsupported("this host does not start cluster workers".into()));
        };
        let max_workers = self.limits.max_workers;
        if lock(&self.workers).values().filter(|worker| !worker.dead).count() >= max_workers {
            return Err(Error::Failed(format!("this host runs at most {max_workers} workers for one instance")));
        }

        // Everything that can fail without a process is done before there is one to orphan.
        let (settings, directory) = self.worker_settings(node)?;
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let (ours, theirs) = UnixStream::pair().map_err(failed)?;
        let (reader, writer) = split(ours).map_err(failed)?;
        let fd = theirs.as_raw_fd();
        let mut command = launcher.command_with(id, &env, &settings);
        // A launcher that starts the worker in the directory starts it in the one that is held.
        let named = settings.cwd.as_ref().map(|directory| directory.host.as_path());
        if let Some(held) = directory.as_ref().filter(|_| command.get_current_dir() == named) {
            command.current_dir(held);
        }
        command.env(WORKER_ID_ENV, id.to_string()).env(CHANNEL_ENV, fd.to_string()).stdin(Stdio::null());
        if lock(&self.settings).as_ref().is_some_and(|settings| settings.silent) {
            // Node pipes a silent worker's output to the primary, which has no way to read it
            // through this contract; discarding it is what remains of "not the parent's".
            command.stdout(Stdio::null()).stderr(Stdio::null());
        }
        // SAFETY: only async-signal-safe calls run between fork and exec.
        unsafe {
            command.pre_exec(move || {
                let flags = libc::fcntl(fd, libc::F_GETFD);
                if flags < 0 || libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = tokio::process::Command::from(command)
            // The task that owns the child may be dropped with the runtime; the worker goes too.
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| Error::Failed(format!("starting worker {id}: {error}")))?;
        drop((theirs, directory));

        let (outbox, lines) = mpsc::channel(self.limits.outbox.max(1));
        let (signals, signalled) = mpsc::channel(SIGNALS);
        let worker = Worker {
            state: WorkerState::None,
            connected: true,
            dead: false,
            exited_after_disconnect: false,
            outbox: Some(outbox),
            signals,
            pid: child.id(),
        };
        let info = worker.info(id);
        lock(&self.workers).insert(id, worker);
        lock(&self.events).push_back(Event::Fork(id));
        tokio::spawn(write_lines(writer, lines));
        let reading = tokio::spawn(read_worker(Arc::downgrade(self), id, reader, self.limits.max_message_size));
        tokio::spawn(supervise(Arc::downgrade(self), id, child, reading, signalled));
        Ok(info)
    }

    /// Where lines for `id` go: the worker's outbox in a primary, the primary's in a worker.
    fn outbox(&self, id: u32) -> Result<mpsc::Sender<String>, Error> {
        match &self.role {
            Role::Worker { outbox, .. } => {
                lock(outbox).clone().ok_or_else(|| Error::Failed("the IPC channel is closed".into()))
            }
            Role::Primary { .. } => {
                let workers = lock(&self.workers);
                let worker = workers.get(&id).ok_or(Error::NoSuchWorker(id))?;
                worker.outbox.clone().ok_or_else(|| Error::Failed(format!("worker {id} is disconnected")))
            }
        }
    }

    async fn send(&self, id: u32, json: &str) -> Result<(), Error> {
        let message: Value = serde_json::from_str(json).map_err(failed)?;
        let line = format!("{}\n", json!({ "message": message }));
        let max_line = self.limits.max_message_size;
        if line.len() > max_line {
            return Err(Error::Failed(format!("a message may be at most {max_line} bytes of JSON")));
        }
        let outbox = self.outbox(id)?;
        // A peer that is slow to read makes the sender wait, as a pipe would, but not for ever.
        match outbox.send_timeout(line, self.limits.send_timeout()).await {
            Ok(()) => Ok(()),
            Err(mpsc::error::SendTimeoutError::Timeout(_)) => Err(Error::Failed("the IPC channel is full".into())),
            Err(mpsc::error::SendTimeoutError::Closed(_)) => Err(Error::Failed("the IPC channel is closed".into())),
        }
    }

    fn disconnect(&self, id: u32) -> Result<(), Error> {
        match &self.role {
            Role::Worker { id: own, .. } if *own == id => {
                self.close_worker_channel();
                Ok(())
            }
            Role::Worker { .. } => Err(Error::NoSuchWorker(id)),
            Role::Primary { .. } => {
                let mut workers = lock(&self.workers);
                let worker = workers.get_mut(&id).ok_or(Error::NoSuchWorker(id))?;
                worker.exited_after_disconnect = true;
                if let Some(outbox) = worker.outbox.take() {
                    // Dropping the outbox closes the channel after what is queued, which is the
                    // disconnect itself; the line is a courtesy that may not fit.
                    let _ = outbox.try_send(format!("{}\n", json!({ "disconnect": true })));
                }
                Ok(())
            }
        }
    }

    /// `worker.kill`: hand the signal to the task that owns the worker's process.
    fn kill(&self, id: u32, signal: i32) -> Result<(), Error> {
        let workers = lock(&self.workers);
        let worker = workers.get(&id).ok_or(Error::NoSuchWorker(id))?;
        // A full queue already holds signals the process has yet to get; a closed one means
        // the process is gone. Neither is the guest's error.
        let _ = worker.signals.try_send(signal);
        Ok(())
    }

    /// `process.kill(pid)` for a pid that may be one of this instance's running workers:
    /// whether it was, and so whether the signal is on its way.
    pub(crate) fn signal_process(&self, pid: u32, signal: i32) -> bool {
        let workers = lock(&self.workers);
        let Some(worker) = workers.values().find(|worker| worker.pid == Some(pid)) else { return false };
        // Signal 0 only asks, and the worker was just found.
        if signal != 0 {
            let _ = worker.signals.try_send(signal);
        }
        true
    }
}

impl NodeView<'_> {
    fn cluster_allowed(&self) -> wasmtime::Result<&Arc<Cluster>> {
        self.node.require(Capability::Cluster)?;
        Ok(&self.node.cluster)
    }
}

impl Host for NodeView<'_> {
    async fn is_primary(&mut self) -> wasmtime::Result<bool> {
        Ok(self.cluster_allowed()?.is_primary())
    }

    async fn current_worker(&mut self) -> wasmtime::Result<Option<WorkerInfo>> {
        let cluster = self.cluster_allowed()?;
        Ok(match &cluster.role {
            Role::Primary { .. } => None,
            Role::Worker { id, .. } => {
                let connected = !cluster.disconnected.load(Ordering::SeqCst);
                Some(WorkerInfo {
                    id: *id,
                    state: if connected { WorkerState::Online } else { WorkerState::Disconnected },
                    exited_after_disconnect: false,
                    connected,
                    dead: false,
                })
            }
        })
    }

    async fn fork(&mut self, env: Vec<(String, String)>) -> wasmtime::Result<Result<WorkerInfo, Error>> {
        Ok(self.cluster_allowed()?.clone().fork(&self.node, env))
    }

    async fn list_workers(&mut self) -> wasmtime::Result<Vec<WorkerInfo>> {
        let cluster = self.cluster_allowed()?;
        Ok(lock(&cluster.workers).iter().map(|(id, worker)| worker.info(*id)).collect())
    }

    async fn get_worker(&mut self, id: u32) -> wasmtime::Result<Result<WorkerInfo, Error>> {
        let cluster = self.cluster_allowed()?;
        Ok(lock(&cluster.workers).get(&id).map(|worker| worker.info(id)).ok_or(Error::NoSuchWorker(id)))
    }

    async fn send(&mut self, id: u32, json: String) -> wasmtime::Result<Result<(), Error>> {
        let cluster = self.cluster_allowed()?.clone();
        Ok(cluster.send(id, &json).await)
    }

    async fn disconnect_worker(&mut self, id: u32) -> wasmtime::Result<Result<(), Error>> {
        Ok(self.cluster_allowed()?.disconnect(id))
    }

    async fn disconnect_all(&mut self) -> wasmtime::Result<Result<(), Error>> {
        let cluster = self.cluster_allowed()?;
        let ids: Vec<u32> = lock(&cluster.workers).keys().copied().collect();
        for id in ids {
            cluster.disconnect(id).ok();
        }
        Ok(Ok(()))
    }

    async fn kill(&mut self, id: u32, signal: String) -> wasmtime::Result<Result<(), Error>> {
        let cluster = self.cluster_allowed()?;
        let Some(number) = signal_number(&signal) else {
            return Ok(Err(Error::Failed(format!("Unknown signal: {signal}"))));
        };
        Ok(cluster.kill(id, number))
    }

    async fn get_settings(&mut self) -> wasmtime::Result<Settings> {
        let cluster = self.cluster_allowed()?.clone();
        let argv = &self.node.identity.argv;
        Ok(lock(&cluster.settings).clone().unwrap_or_else(|| Settings {
            silent: false,
            args: argv.iter().skip(2).cloned().collect(),
            cwd: String::new(),
            // Node's default everywhere but Windows.
            scheduling_policy: 2,
        }))
    }

    async fn set_settings(&mut self, value: Settings) -> wasmtime::Result<Result<(), Error>> {
        *lock(&self.cluster_allowed()?.settings) = Some(value);
        Ok(Ok(()))
    }

    async fn drain_events(&mut self) -> wasmtime::Result<Vec<Event>> {
        Ok(lock(&self.cluster_allowed()?.events).drain(..).collect())
    }
}

#[cfg(test)]
mod tests;
