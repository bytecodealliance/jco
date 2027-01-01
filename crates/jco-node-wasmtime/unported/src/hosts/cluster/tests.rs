//! Tests of `node:cluster`: what a worker is started with, and how its events and end reach the primary.

use super::*;

fn node() -> Arc<NodeInstance> {
    NodeInstance::new(&crate::state::InstanceTemplate::default(), crate::paths::FsRoots::Unconfined)
}

/// Starts `sleep` where an embedder would start the component again.
struct Sleeper;

impl WorkerLauncher for Sleeper {
    fn command(&self, _id: u32, _env: &[(String, String)]) -> std::process::Command {
        let mut command = std::process::Command::new("sleep");
        command.arg("60");
        command
    }
}

/// A launcher that overrides nothing, and one that notes what it was asked for.
#[derive(Default)]
struct Noting(Mutex<Vec<WorkerSettings>>);

impl WorkerLauncher for Noting {
    fn command(&self, id: u32, env: &[(String, String)]) -> std::process::Command {
        Sleeper.command(id, env)
    }

    fn command_with(&self, id: u32, env: &[(String, String)], settings: &WorkerSettings) -> std::process::Command {
        lock(&self.0).push(settings.clone());
        Sleeper.command_with(id, env, settings)
    }
}

fn settings(args: &[&str], cwd: &str) -> Settings {
    Settings {
        silent: true,
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        cwd: cwd.into(),
        scheduling_policy: 2,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worker_gets_the_configured_arguments_and_directory() {
    use crate::{
        paths::{FsRoots, Root},
        state::InstanceTemplate,
    };

    let directory = std::env::temp_dir().join(format!("jco-node-cluster-{}", std::process::id()));
    std::fs::create_dir_all(directory.join("data/work")).unwrap();
    std::fs::write(directory.join("data/file"), b"").unwrap();
    let host = directory.join("data").canonicalize().unwrap();
    let roots = FsRoots::Confined(vec![Root::new("/mnt", &host, false).unwrap()]);
    let node = NodeInstance::new(&InstanceTemplate::default(), roots);
    node.process().cwd = "/mnt".into();
    let launcher = Arc::new(Noting::default());
    let cluster = Cluster::primary(launcher.clone());

    // Before `setupPrimary`, a worker is whatever the launcher starts.
    cluster.fork(&node, Vec::new()).unwrap();
    assert_eq!(lock(&launcher.0).pop(), Some(WorkerSettings::default()));

    // After it, the arguments are passed on and the directory is the guest's, found in its roots.
    *lock(&cluster.settings) = Some(settings(&["--port", "0"], "work/../work"));
    let worker = cluster.fork(&node, Vec::new()).unwrap();
    let asked = lock(&launcher.0).pop().unwrap();
    assert_eq!(asked.args.as_deref(), Some(&["--port".to_owned(), "0".to_owned()][..]));
    assert_eq!(asked.cwd, Some(WorkerDirectory { guest: "/mnt/work".into(), host: host.join("work") }));
    // A launcher that does nothing more still starts the worker there.
    let pid = lock(&cluster.workers)[&worker.id].pid.unwrap();
    assert_eq!(std::fs::read_link(format!("/proc/{pid}/cwd")).unwrap(), host.join("work"));

    // No directory named leaves the worker where the launcher puts it.
    *lock(&cluster.settings) = Some(settings(&[], ""));
    cluster.fork(&node, Vec::new()).unwrap();
    assert_eq!(lock(&launcher.0).pop(), Some(WorkerSettings { args: Some(Vec::new()), cwd: None }));

    // A directory the instance cannot reach, or that is none, starts nothing.
    let host_name = host.join("work");
    for unusable in ["/etc", "../outside", "/mnt/missing", "/mnt/file", host_name.to_str().unwrap()] {
        *lock(&cluster.settings) = Some(settings(&[], unusable));
        let Err(Error::Failed(message)) = cluster.fork(&node, Vec::new()) else { panic!("{unusable} forked") };
        assert!(message.starts_with(&format!("settings.cwd {unusable}: ")), "{message}");
    }
    assert!(lock(&launcher.0).is_empty());
    assert_eq!(lock(&cluster.workers).len(), 3);
    drop(cluster);
    std::fs::remove_dir_all(directory).unwrap();
}

async fn next_event(cluster: &Cluster) -> Event {
    for _ in 0..500 {
        if let Some(event) = lock(&cluster.events).pop_front() {
            return event;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no cluster event arrived");
}

fn alive(pid: u32) -> bool {
    // SAFETY: signal 0 delivers nothing.
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_killed_worker_disconnects_exits_and_is_never_signalled_again() {
    let cluster = Cluster::primary(Arc::new(Sleeper));
    let worker = cluster.fork(&node(), Vec::new()).unwrap();
    let pid = lock(&cluster.workers)[&worker.id].pid.unwrap();
    assert!(matches!(next_event(&cluster).await, Event::Fork(id) if id == worker.id));
    assert!(cluster.signal_process(pid, 0));
    assert!(!cluster.signal_process(std::process::id(), 0));

    cluster.kill(worker.id, libc::SIGTERM).unwrap();
    assert!(matches!(next_event(&cluster).await, Event::Disconnect(id) if id == worker.id));
    let Event::Exit(exit) = next_event(&cluster).await else { panic!("expected the exit") };
    assert_eq!((exit.id, exit.signal.as_str()), (worker.id, "SIGTERM"));

    // Reaped: the pid is forgotten, so nothing that reuses the number can be signalled.
    let info = lock(&cluster.workers)[&worker.id].info(worker.id);
    assert!(info.dead && !info.connected);
    assert_eq!(lock(&cluster.workers)[&worker.id].pid, None);
    assert!(!cluster.signal_process(pid, libc::SIGKILL));
    cluster.kill(worker.id, libc::SIGKILL).unwrap();
    assert!(matches!(cluster.kill(worker.id + 1, libc::SIGKILL), Err(Error::NoSuchWorker(_))));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worker_does_not_outlive_the_instance_that_forked_it() {
    let cluster = Cluster::primary(Arc::new(Sleeper));
    let worker = cluster.fork(&node(), Vec::new()).unwrap();
    let pid = lock(&cluster.workers)[&worker.id].pid.unwrap();
    assert!(alive(pid));
    drop(cluster);
    for _ in 0..500 {
        if !alive(pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the worker survived its cluster");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_line_larger_than_the_socket_buffer_arrives_whole() {
    let (ours, theirs) = UnixStream::pair().unwrap();
    let (_, writer) = split(ours).unwrap();
    let (mut reader, _keep_open) = split(theirs).unwrap();
    let limits = ClusterLimits::default();
    let (outbox, lines) = mpsc::channel(limits.outbox);
    tokio::spawn(write_lines(writer, lines));

    // Far more than a Unix socket buffers, so the write has to wait for the reader.
    let large = "x".repeat(4 << 20);
    outbox.send(format!("{}\n", json!({ "message": large }))).await.unwrap();
    outbox.send("not json\n".into()).await.unwrap();
    outbox.send(format!("{}\n", json!({ "online": true }))).await.unwrap();
    drop(outbox);
    let max = limits.max_message_size;
    assert_eq!(read_line(&mut reader, max).await.unwrap()["message"].as_str().unwrap().len(), large.len());
    assert_eq!(read_line(&mut reader, max).await.unwrap(), json!({ "online": true }));
    assert_eq!(read_line(&mut reader, max).await, None);
}

#[tokio::test]
async fn a_line_without_an_end_closes_the_channel() {
    let (ours, theirs) = UnixStream::pair().unwrap();
    let (_, mut writer) = split(ours).unwrap();
    let (mut reader, _keep_open) = split(theirs).unwrap();
    tokio::spawn(async move {
        let chunk = vec![b'x'; 1 << 20];
        while writer.write_all(&chunk).await.is_ok() {}
    });
    assert_eq!(read_line(&mut reader, 4 << 20).await, None);
}

#[tokio::test]
async fn a_full_event_queue_makes_readers_wait() {
    let max_events = 16;
    let limits = ClusterLimits { max_events, ..ClusterLimits::default() };
    let cluster = Arc::new(Cluster::default()).for_instance(&limits);
    let weak = Arc::downgrade(&cluster);
    for id in 0..max_events as u32 {
        assert!(push(&weak, Event::Online(id)).await);
    }
    let blocked = tokio::spawn({
        let weak = weak.clone();
        async move { push(&weak, Event::Online(u32::MAX)).await }
    });
    tokio::time::sleep(EVENTS_RETRY * 5).await;
    assert!(!blocked.is_finished());
    assert_eq!(lock(&cluster.events).len(), max_events);

    // Draining lets it through; a cluster that has gone ends the wait instead.
    lock(&cluster.events).clear();
    assert!(blocked.await.unwrap());
    lock(&cluster.events).extend((0..max_events as u32).map(Event::Online));
    let orphaned = tokio::spawn(async move { push(&weak, Event::Online(0)).await });
    drop(cluster);
    assert!(!orphaned.await.unwrap());
}
