//! Run a component against the `jco:node` host plugin and call its exports.
//!
//! This is the smallest embedder of the plugin: a one-component workload on `wash-runtime`, with
//! the plugin bound to it the way a wasmCloud host binds it. It exists so components built with
//! Jco's Node.js builtin support can be exercised without a JavaScript host.
//!
//! One call:
//!
//! ```console
//! jco-node-run component.wasm --grant os --invoke run --args '[false]'
//! ```
//!
//! Or a session, for components that keep state between calls (a server started by one export
//! and stopped by another). Each line on stdin is a request and gets one line of JSON back on
//! the reply descriptor; between requests the guest's callbacks are delivered:
//!
//! ```console
//! jco-node-run component.wasm --grant http --reply-fd 3
//! {"call": "start", "args": []}      ->  {"ok": 8080}
//! {"call": "stop", "args": []}       ->  {"ok": null}
//! ```

mod json;
mod options;
mod session;
mod worker;

use std::{io::Write as _, os::fd::FromRawFd as _, process::ExitCode, sync::Arc};

use anyhow::{Context as _, anyhow};
use jco_node_wasmtime::hosts::cluster::Cluster;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, BufReader};

use crate::{
    options::{Command, Options, USAGE},
    session::{Session, Stop},
    worker::RerunLauncher,
};

/// The exit status for a command line or a host that could not be used.
const UNUSABLE: u8 = 2;

/// The call a request line asks for: `{"call": "name", "args": [...]}`.
fn request(line: &str) -> anyhow::Result<(String, Vec<Value>)> {
    let request: Value = serde_json::from_str(line).context("a request is not JSON")?;
    let name = request.get("call").and_then(Value::as_str).ok_or_else(|| anyhow!("a request needs a call"))?;
    let args = request.get("args").and_then(Value::as_array).cloned().unwrap_or_default();
    Ok((name.to_owned(), args))
}

/// Session mode: one reply per request line on `fd`, with the guest's callbacks delivered in
/// between, until stdin closes or the guest stops.
async fn serve(mut session: Session, fd: i32) -> anyhow::Result<ExitCode> {
    // SAFETY: the caller passed this descriptor for the replies and nothing else here uses it.
    let mut replies = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut reply = move |value: Value| -> anyhow::Result<()> {
        writeln!(replies, "{value}").context("writing a reply")?;
        replies.flush().context("writing a reply")
    };
    let mut requests = BufReader::new(tokio::io::stdin()).lines();
    loop {
        tokio::select! {
            biased;
            line = requests.next_line() => {
                let Some(line) = line.context("reading a request")? else {
                    return Ok(ExitCode::SUCCESS);
                };
                if line.trim().is_empty() {
                    continue;
                }
                let (name, args) = request(&line)?;
                match session.call(&name, &args).await {
                    Ok(value) => reply(json!({ "ok": value }))?,
                    // The caller is told how the guest stopped; that is the last reply.
                    Err(stop) => {
                        reply(match &stop {
                            Stop::Exit(code) => json!({ "exit": code }),
                            Stop::Trap(error) => json!({ "trap": format!("{error:?}") }),
                        })?;
                        return Ok(stop.status());
                    }
                }
            }
            job = session.next_job() => {
                let Some(job) = job else { continue };
                if let Err(stop) = session.deliver(job).await {
                    return Ok(stop.report());
                }
            }
        }
    }
}

async fn run(options: &Options) -> anyhow::Result<ExitCode> {
    // A worker's channel is read before it has an instance, so it is told its bounds here.
    if let Some(cluster) = Cluster::from_environment_with(&options.limits.cluster)? {
        return worker::run(options, cluster).await;
    }
    let launcher = Arc::new(RerunLauncher::new(options)?);
    let mut session = Session::start(options, Cluster::primary(launcher)).await?;

    // One call, or a session.
    if let Some(export) = &options.invoke {
        return Ok(match session.call(export, &options.args).await {
            Ok(value) => {
                println!("{value}");
                ExitCode::SUCCESS
            }
            Err(stop) => stop.report(),
        });
    }
    let fd = options.reply_fd.context("give --invoke for one call or --reply-fd for a session")?;
    serve(session, fd).await
}

fn main() -> ExitCode {
    let fail = |error: anyhow::Error| {
        eprintln!("jco-node-run: {error:?}");
        ExitCode::from(UNUSABLE)
    };
    let options = match options::parse(std::env::args_os().skip(1).collect()) {
        Ok(Command::Run(options)) => options,
        Ok(Command::Help) => {
            print!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(error) => return fail(error),
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => return fail(error.into()),
    };
    let code = runtime.block_on(run(&options)).unwrap_or_else(fail);
    // A guest that exits mid-session leaves the stdin reader parked in a blocking read, and
    // waiting for that thread would hold the process open until the caller closed stdin.
    runtime.shutdown_background();
    code
}
