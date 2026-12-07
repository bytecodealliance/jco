//! Node TLS sockets (`tls.connect`, and those a `tls.Server` accepts) on rustls.
//!
//! Each socket is a task that owns its connection. The guest drives it with [`Command`]s and
//! hears back through `jco:node/tls-callbacks` events, queued in the order they happen. What the
//! guest reads synchronously (addresses, certificates, the negotiated cipher) is kept in a
//! [`SocketInfo`] the task updates.
//!
//! As in Jco's Node provider, a socket delivers one `data` event and then waits for the guest to
//! `resume` it, so the guest's stream backpressure reaches the connection.

use std::{
    collections::VecDeque,
    future::poll_fn,
    io,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Context, Poll, ready},
    time::Duration,
};

use rustls::pki_types::{CertificateDer, ServerName};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    sync::{mpsc, oneshot},
    time::Instant,
};
use tokio_rustls::TlsStream;

use super::{
    events::{Events, error_value},
    info::SocketInfo,
    registry::Registry,
    wire::{Value, object},
};
use crate::{
    callbacks::JobSender,
    errno::{self, NodeError},
    hosts::{
        net::{self, NetworkPolicy},
        tls_config::{self, ClientSetup},
    },
    limits::TlsLimits,
    state::lock,
};

/// How much of the peer's data one `data` event carries.
const READ_CHUNK: usize = 16 * 1024;

// ---- The guest's side ---------------------------------------------------------------------------

/// What the guest asks of a socket.
pub(crate) enum Command {
    Write {
        token: u32,
        data: Vec<u8>,
    },
    End {
        token: u32,
    },
    Resume,
    Pause,
    Timeout(u32),
    NoDelay(bool),
    KeepAlive(bool, u32),
    MaxFragment(usize),
    ExportKeyingMaterial {
        length: usize,
        label: Vec<u8>,
        context: Option<Vec<u8>>,
        reply: oneshot::Sender<Result<Vec<u8>, String>>,
    },
}

/// How host functions reach a socket's task.
#[derive(Clone)]
pub(crate) struct Control {
    pub(crate) info: Arc<Mutex<SocketInfo>>,
    commands: mpsc::UnboundedSender<Command>,
    /// Bytes of writes sent to the task and not yet written out,
    queued: Arc<AtomicUsize>,
    /// and how many may be before the guest's next `write` is refused.
    write_backlog: usize,
}

impl Control {
    pub(crate) fn send(&self, command: Command) -> Result<(), NodeError> {
        if let Command::Write { data, .. } = &command {
            if self.queued.load(Ordering::Relaxed) > self.write_backlog {
                return Err(NodeError::socket(errno::from_errno(libc::ENOBUFS), "write", None));
            }
            self.queued.fetch_add(data.len(), Ordering::Relaxed);
        }
        self.commands.send(command).map_err(|_| destroyed())
    }
}

/// Node's error for writing to a socket that is gone.
pub(crate) fn destroyed() -> NodeError {
    NodeError::coded("Error", "ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed")
}

/// A socket in the [`Registry`].
pub(super) struct SocketHandle {
    pub(super) control: Control,
    /// Dropped on release, which ends the socket's task.
    _cancel: oneshot::Sender<()>,
}

/// A socket task's side of its [`SocketHandle`].
pub(super) struct Link {
    info: Arc<Mutex<SocketInfo>>,
    commands: mpsc::UnboundedReceiver<Command>,
    cancelled: oneshot::Receiver<()>,
    queued: Arc<AtomicUsize>,
}

impl SocketHandle {
    pub(super) fn new(info: Arc<Mutex<SocketInfo>>, write_backlog: usize) -> (Self, Link) {
        let (commands, receiver) = mpsc::unbounded_channel();
        let (cancel, cancelled) = oneshot::channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let control = Control { info: info.clone(), commands, queued: queued.clone(), write_backlog };
        (Self { control, _cancel: cancel }, Link { info, commands: receiver, cancelled, queued })
    }
}

// ---- The idle timer -----------------------------------------------------------------------------

/// The timer `setTimeout` sets: `timeout` once the socket has seen no traffic for that long,
/// from the moment it starts connecting.
#[derive(Default)]
pub(super) struct Idle {
    after: Option<Duration>,
    deadline: Option<Instant>,
}

impl Idle {
    fn set(&mut self, milliseconds: u32) {
        self.after = (milliseconds > 0).then(|| Duration::from_millis(milliseconds.into()));
        self.touch();
    }

    /// Traffic: the socket is idle from now.
    fn touch(&mut self) {
        self.deadline = self.after.map(|after| Instant::now() + after);
    }

    /// Completes when the socket has been idle long enough; once, until it sees traffic again.
    async fn expired(&mut self) {
        match self.deadline {
            Some(deadline) => tokio::time::sleep_until(deadline).await,
            None => std::future::pending().await,
        }
        self.deadline = None;
    }
}

/// Queue an event a peer or the clock caused. `false` if the socket was released, or the
/// instance went away, before the guest's backlog had room for it.
async fn deliver(events: &Events, cancelled: &mut oneshot::Receiver<()>, name: &str, data: Vec<u8>) -> bool {
    tokio::select! {
        _ = cancelled => false,
        delivered = events.deliver(name, Value::Undefined, data) => delivered.is_ok(),
    }
}

// ---- Clients ------------------------------------------------------------------------------------

/// A `tls.connect` ready to run.
pub(crate) struct Connect {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) setup: ClientSetup,
    /// The `timeout` option: the socket's idle timeout, as `setTimeout` sets.
    pub(crate) timeout: Option<u32>,
    /// What the connection may reach.
    pub(crate) policy: NetworkPolicy,
    /// The host's bounds on the handshake and on the socket's waiting writes.
    pub(crate) limits: TlsLimits,
}

/// Start a `tls.connect` as socket `id`.
pub(crate) fn start_client(
    registry: &Mutex<Registry>,
    id: u32,
    plan: Connect,
    own_certificate: Option<CertificateDer<'static>>,
    jobs: JobSender,
) {
    let info = Arc::new(Mutex::new(SocketInfo { connecting: true, own_certificate, ..SocketInfo::default() }));
    let link = lock(registry).register(id, info, plan.limits.write_backlog);
    tokio::spawn(run_client(plan, link, Events::new(id, jobs)));
}

/// Connect and handshake. The handshake has a limit of its own: a server that accepts the
/// connection and then says nothing would otherwise keep the socket for good.
async fn connect(
    plan: &Connect,
    info: &Mutex<SocketInfo>,
    events: &Events,
) -> Result<tokio_rustls::client::TlsStream<net::Stream>, NodeError> {
    let addresses = net::resolve(&plan.policy, &plan.host, plan.port).await?;
    let tcp = net::connect(&plan.policy, &addresses, None).await?;
    {
        let mut info = lock(info);
        info.local = tcp.local_addr().ok();
        info.remote = tcp.peer_addr().ok();
    }
    events.send("connect", Value::Undefined);
    plan.setup.connect(tcp, plan.limits.handshake_timeout()).await
}

/// Connect, handshake, then serve the socket until it closes or is released.
async fn run_client(plan: Connect, mut link: Link, events: Events) {
    // Until it is connected the socket only keeps time: the guest's other commands wait.
    let mut idle = Idle::default();
    idle.set(plan.timeout.unwrap_or(0));
    let mut early = VecDeque::new();
    let stream = {
        let connecting = connect(&plan, &link.info, &events);
        tokio::pin!(connecting);
        loop {
            tokio::select! {
                _ = &mut link.cancelled => return,
                connected = &mut connecting => match connected {
                    Ok(stream) => break stream,
                    Err(failure) => return events.fail(failure),
                },
                command = link.commands.recv() => match command {
                    Some(Command::Timeout(milliseconds)) => idle.set(milliseconds),
                    Some(command) => early.push_back(command),
                    None => return,
                },
                () = idle.expired() => {
                    if !deliver(&events, &mut link.cancelled, "timeout", Vec::new()).await {
                        return;
                    }
                }
            }
        }
    };

    // What the handshake settled, and the verdict on the server: with `rejectUnauthorized:
    // false` the connection stands either way.
    let state = {
        let mut info = lock(&link.info);
        info.record(stream.get_ref().1);
        if let ServerName::DnsName(name) = &plan.setup.name {
            info.servername = Some(name.as_ref().to_owned());
        }
        let refusal = plan.setup.authorization_error(&info.peer_chain);
        info.authorized = refusal.is_none();
        info.authorization_error = refusal.map(str::to_owned);
        info.state()
    };
    events.send("secureConnect", state);
    idle.touch();
    serve(TlsStream::Client(stream), link, events, plan.setup.servername(), idle, early).await;
}

// ---- Connected sockets --------------------------------------------------------------------------

/// A write, or the end of writing, on its way out.
struct Outgoing {
    token: u32,
    data: Vec<u8>,
    sent: usize,
    end: bool,
}

/// What a connection did next.
enum Step {
    Read(usize),
    /// The peer finished sending.
    Ended,
    ReadFailed(io::Error),
    Sent(Outgoing, io::Result<()>),
}

/// A connection and the traffic the guest has asked of it.
struct Connection {
    stream: TlsStream<net::Stream>,
    buffer: Box<[u8]>,
    outgoing: VecDeque<Outgoing>,
    /// `setMaxSendFragment`.
    fragment: Option<usize>,
    reading: bool,
    read_done: bool,
    write_done: bool,
}

impl Connection {
    /// Push the first queued write on.
    fn poll_send(&mut self, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        let Some(outgoing) = self.outgoing.front_mut() else { return Poll::Pending };
        if self.write_done {
            return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
        }
        let mut stream = Pin::new(&mut self.stream);
        while outgoing.sent < outgoing.data.len() {
            // rustls seals each write into records of at most its size, so a `setMaxSendFragment`
            // limit holds by writing in pieces no larger.
            let rest = &outgoing.data[outgoing.sent..];
            let piece = &rest[..self.fragment.map_or(rest.len(), |fragment| fragment.min(rest.len()))];
            let written = ready!(stream.as_mut().poll_write(context, piece))?;
            if written == 0 {
                return Poll::Ready(Err(io::ErrorKind::WriteZero.into()));
            }
            outgoing.sent += written;
        }
        if outgoing.end { stream.poll_shutdown(context) } else { stream.poll_flush(context) }
    }

    /// Make progress in whichever direction can: the queued writes, and reading while the guest
    /// wants data. Both are polled from one future, so a peer that stops reading stalls the
    /// writes without stalling anything else the socket's task waits on.
    fn poll_step(&mut self, context: &mut Context<'_>) -> Poll<Step> {
        if let Poll::Ready(result) = self.poll_send(context)
            && let Some(sent) = self.outgoing.pop_front()
        {
            return Poll::Ready(Step::Sent(sent, result));
        }
        if !self.reading || self.read_done {
            return Poll::Pending;
        }
        let mut buffer = ReadBuf::new(&mut self.buffer);
        let read = ready!(Pin::new(&mut self.stream).poll_read(context, &mut buffer));
        Poll::Ready(match read {
            Ok(()) if !buffer.filled().is_empty() => Step::Read(buffer.filled().len()),
            // A peer that closes without a close_notify has still ended, as Node treats it.
            Ok(()) => Step::Ended,
            Err(failure) if failure.kind() == io::ErrorKind::UnexpectedEof => Step::Ended,
            Err(failure) => Step::ReadFailed(failure),
        })
    }

    /// Carry out a command. None of them waits: writes are queued for [`poll_step`](Self::poll_step).
    fn apply(&mut self, command: Command, idle: &mut Idle) {
        let tcp = self.stream.get_ref().0;
        match command {
            Command::Write { token, data } => self.outgoing.push_back(Outgoing { token, data, sent: 0, end: false }),
            Command::End { token } => {
                self.outgoing.push_back(Outgoing { token, data: Vec::new(), sent: 0, end: true });
            }
            Command::Resume => self.reading = true,
            Command::Pause => self.reading = false,
            Command::Timeout(milliseconds) => idle.set(milliseconds),
            Command::NoDelay(enable) => {
                let _ = tcp.set_nodelay(enable);
            }
            Command::KeepAlive(enable, delay) => {
                let socket = socket2::SockRef::from(tcp);
                let _ = if enable && delay > 0 {
                    let idle = Duration::from_millis(delay.into());
                    socket.set_tcp_keepalive(&socket2::TcpKeepalive::new().with_time(idle))
                } else {
                    socket.set_keepalive(enable)
                };
            }
            Command::MaxFragment(size) => self.fragment = Some(size.max(1)),
            Command::ExportKeyingMaterial { length, label, context, reply } => {
                let output = vec![0u8; length];
                let context = context.as_deref();
                let exported = match &self.stream {
                    TlsStream::Client(client) => client.get_ref().1.export_keying_material(output, &label, context),
                    TlsStream::Server(server) => server.get_ref().1.export_keying_material(output, &label, context),
                };
                let _ = reply.send(exported.map_err(|failure| failure.to_string()));
            }
        }
    }
}

/// The `write` event answering write or end `token`.
fn written(token: u32, failure: Option<&NodeError>) -> Value {
    object([("token", token.into()), ("error", failure.cloned().map(error_value).into())])
}

/// Serve a connected socket until both directions are done, it fails, or it is released.
/// `early` are the commands the guest sent while it was connecting.
pub(super) async fn serve(
    stream: TlsStream<net::Stream>,
    link: Link,
    events: Events,
    servername: String,
    mut idle: Idle,
    early: VecDeque<Command>,
) {
    let Link { info, mut commands, mut cancelled, queued } = link;
    let mut connection = Connection {
        stream,
        buffer: vec![0u8; READ_CHUNK].into_boxed_slice(),
        outgoing: VecDeque::new(),
        fragment: None,
        reading: true,
        read_done: false,
        write_done: false,
    };
    for command in early {
        connection.apply(command, &mut idle);
    }
    loop {
        if connection.read_done && connection.write_done && connection.outgoing.is_empty() {
            events.send("close", Value::Bool(false));
            return;
        }

        // Wait for the guest, the peer or the clock. No arm waits on anything further before
        // the loop comes round, so a release is always seen.
        let step = tokio::select! {
            _ = &mut cancelled => return,
            command = commands.recv() => match command {
                Some(command) => {
                    connection.apply(command, &mut idle);
                    continue;
                }
                None => return,
            },
            step = poll_fn(|context| connection.poll_step(context)) => step,
            () = idle.expired() => {
                if !deliver(&events, &mut cancelled, "timeout", Vec::new()).await {
                    return;
                }
                continue;
            }
        };

        // Tell the guest what happened.
        match step {
            Step::Sent(sent, result) => {
                queued.fetch_sub(sent.data.len(), Ordering::Relaxed);
                let syscall = if sent.end { "shutdown" } else { "write" };
                let failure = result.err().map(|failure| tls_config::node_error(&failure, syscall, &servername));
                events.send("write", written(sent.token, failure.as_ref()));
                match failure {
                    // A failed shutdown still ends the writing side, as it did.
                    _ if sent.end => connection.write_done = true,
                    Some(failure) => return events.fail(failure),
                    None => {
                        lock(&info).bytes_written += sent.data.len() as u64;
                        idle.touch();
                    }
                }
            }
            Step::Read(count) => {
                connection.reading = false;
                lock(&info).bytes_read += count as u64;
                if !deliver(&events, &mut cancelled, "data", connection.buffer[..count].to_vec()).await {
                    return;
                }
                idle.touch();
            }
            Step::Ended => {
                connection.read_done = true;
                if !deliver(&events, &mut cancelled, "end", Vec::new()).await {
                    return;
                }
            }
            Step::ReadFailed(failure) => return events.fail(tls_config::node_error(&failure, "read", &servername)),
        }
    }
}
