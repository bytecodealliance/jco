//! `node:cluster` for `jco-node-run`: a primary forks workers by running this program again on
//! the same component, as Node re-runs its entry script.

use std::{ffi::OsString, path::PathBuf, process::ExitCode, sync::Arc};

use jco_node_wasmtime::hosts::cluster::{Cluster, WorkerLauncher, WorkerSettings};

use crate::{options::Options, session::Session};

/// In a forked worker's environment: the export it calls once it is up.
const CLUSTER_INVOKE_ENV: &str = "JCO_NODE_CLUSTER_INVOKE";

/// Forks workers with the options that shape the guest (grants, environment, directories) but
/// not the ones that drive it.
pub(crate) struct RerunLauncher {
    program: PathBuf,
    arguments: Vec<OsString>,
    invoke: Option<String>,
    /// The primary guest's `process.argv` and starting directory: a worker's too, unless
    /// `cluster.setupPrimary` named others.
    argv: Vec<String>,
    cwd: PathBuf,
    component: PathBuf,
}

impl RerunLauncher {
    pub(crate) fn new(options: &Options) -> anyhow::Result<Self> {
        Ok(Self {
            program: std::env::current_exe()?,
            arguments: options.shaping.clone(),
            invoke: options.cluster_invoke.clone(),
            argv: options.identity.argv.clone(),
            cwd: options.identity.cwd.clone(),
            component: options.component.clone(),
        })
    }
}

/// A worker's `process.argv` for `settings.args`: the primary's executable and script, as Node
/// keeps them, then the arguments. The component stands in for a script the primary was not
/// given, so the arguments always start at `process.argv[2]`.
fn worker_argv(argv: &[String], component: &std::path::Path, args: &[String]) -> Vec<String> {
    let executable = argv.first().cloned().unwrap_or_else(|| "node".into());
    let script = argv.get(1).cloned().unwrap_or_else(|| component.to_string_lossy().into_owned());
    [executable, script].into_iter().chain(args.iter().cloned()).collect()
}

impl WorkerLauncher for RerunLauncher {
    fn command(&self, id: u32, env: &[(String, String)]) -> std::process::Command {
        self.command_with(id, env, &WorkerSettings::default())
    }

    /// `settings.args` and `settings.cwd` are the worker guest's `process.argv` and starting
    /// directory, in place of the primary's. The worker process's own working directory stays
    /// the primary's, which the component's path and the `--dir` mounts may be relative to.
    fn command_with(&self, _id: u32, env: &[(String, String)], settings: &WorkerSettings) -> std::process::Command {
        let argv = match &settings.args {
            Some(args) => worker_argv(&self.argv, &self.component, args),
            None => self.argv.clone(),
        };
        let cwd = settings.cwd.as_ref().map_or(&self.cwd, |directory| &directory.guest);
        let mut command = std::process::Command::new(&self.program);
        command
            .args(&self.arguments)
            .arg("--argv")
            .arg(serde_json::Value::from(argv).to_string())
            .arg("--cwd")
            .arg(cwd);
        for (key, value) in env {
            command.arg("--env").arg(format!("{key}={value}"));
        }
        match &self.invoke {
            Some(invoke) => command.env(CLUSTER_INVOKE_ENV, invoke),
            None => command.env_remove(CLUSTER_INVOKE_ENV),
        };
        command
    }
}

/// A forked worker: up, the configured call, then callbacks until disconnected.
pub(crate) async fn run(options: &Options, cluster: Arc<Cluster>) -> anyhow::Result<ExitCode> {
    let mut session = Session::start(options, cluster.clone()).await?;
    cluster.announce_online();
    let invoke = std::env::var(CLUSTER_INVOKE_ENV).ok().filter(|invoke| !invoke.is_empty());
    if let Some(export) = invoke
        && let Err(stop) = session.call(&export, &[]).await
    {
        return Ok(stop.report());
    }
    loop {
        tokio::select! {
            () = cluster.disconnected() => return Ok(ExitCode::SUCCESS),
            job = session.next_job() => {
                let Some(job) = job else { continue };
                if let Err(stop) = session.deliver(job).await {
                    return Ok(stop.report());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use jco_node_wasmtime::hosts::cluster::WorkerDirectory;

    use super::*;
    use crate::options::{Command, parse};

    fn launcher() -> RerunLauncher {
        RerunLauncher {
            program: "jco-node-run".into(),
            arguments: ["a.wasm", "--grant", "cluster"].map(Into::into).into(),
            invoke: None,
            argv: vec!["node".into(), "main.js".into(), "old".into()],
            cwd: "/primary".into(),
            component: "a.wasm".into(),
        }
    }

    /// The options a worker started by `command` would read.
    fn worker_options(command: &std::process::Command) -> crate::options::Options {
        match parse(command.get_args().map(OsString::from).collect()).unwrap() {
            Command::Run(options) => *options,
            Command::Help => panic!("a worker was asked for help"),
        }
    }

    #[test]
    fn a_worker_is_the_primary_again_until_settings_say_otherwise() {
        let options = worker_options(&launcher().command(1, &[("A".into(), "1".into())]));
        assert_eq!(options.identity.argv, ["node", "main.js", "old"]);
        assert_eq!(options.identity.cwd, PathBuf::from("/primary"));
        assert_eq!(options.environment["A"], "1");
    }

    #[test]
    fn settings_give_a_worker_its_arguments_and_directory() {
        let mut settings = WorkerSettings::default();
        settings.args = Some(vec!["--port".into(), "0".into()]);
        settings.cwd = Some(WorkerDirectory { guest: "/data/work".into(), host: "/srv/data/work".into() });
        let command = launcher().command_with(1, &[], &settings);
        let options = worker_options(&command);
        assert_eq!(options.identity.argv, ["node", "main.js", "--port", "0"]);
        // The guest's directory, in the guest's terms; the process itself stays where it was.
        assert_eq!(options.identity.cwd, PathBuf::from("/data/work"));
        assert_eq!(command.get_current_dir(), None);
        assert_eq!(options.component, PathBuf::from("a.wasm"));

        // A primary started without a script still keeps the arguments at `argv[2]`.
        assert_eq!(worker_argv(&["node".into()], "dir/a.wasm".as_ref(), &["x".into()]), ["node", "dir/a.wasm", "x"]);
    }
}
