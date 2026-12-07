//! Run Jco conformance tests and host their guest components in subprocesses.

#[cfg(unix)]
mod conformance;
mod json;
mod options;
mod session;

use std::{ffi::OsString, fs::File, io::Write as _, process::ExitCode};

use anyhow::{Context as _, anyhow};
use libtest_mimic::{Arguments, Trial};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, BufReader};

use crate::{
    options::{Command, Options, USAGE},
    session::{Session, Stop},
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

/// Validate the inherited descriptor before opening any other files.
#[cfg(unix)]
fn reply_file(fd: i32) -> anyhow::Result<File> {
    use std::os::fd::FromRawFd as _;

    // SAFETY: F_GETFD queries the number without taking ownership or accessing memory.
    if unsafe { libc::fcntl(fd, libc::F_GETFD) } == -1 {
        return Err(std::io::Error::last_os_error()).context("opening the reply descriptor");
    }
    // SAFETY: the caller reserved this open descriptor for replies. No other code owns it.
    Ok(unsafe { File::from_raw_fd(fd) })
}

#[cfg(not(unix))]
fn reply_file(_fd: i32) -> anyhow::Result<File> {
    anyhow::bail!("session mode requires Unix file descriptors");
}

/// Read request lines from stdin and write replies on the reserved descriptor.
async fn serve(mut session: Session, mut replies: File) -> anyhow::Result<ExitCode> {
    let mut requests = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = requests.next_line().await.context("reading a request")? {
        if line.trim().is_empty() {
            continue;
        }
        let (name, args) = request(&line)?;
        let (reply, stop) = match session.call(&name, &args).await {
            Ok(value) => (json!({ "ok": value }), None),
            Err(Stop::Exit(code)) => (json!({ "exit": code }), Some(Stop::Exit(code).status())),
            Err(Stop::Trap(error)) => {
                let reply = json!({ "trap": format!("{error:?}") });
                (reply, Some(Stop::Trap(error).status()))
            }
        };
        writeln!(replies, "{reply}").context("writing a reply")?;
        replies.flush().context("writing a reply")?;
        if let Some(status) = stop {
            return Ok(status);
        }
    }
    Ok(ExitCode::SUCCESS)
}

async fn run(options: &Options, replies: Option<File>) -> anyhow::Result<ExitCode> {
    let mut session = Session::start(options).await?;
    if let Some(export) = &options.invoke {
        return Ok(match session.call(export, &options.args).await {
            Ok(value) => {
                println!("{value}");
                ExitCode::SUCCESS
            }
            Err(stop) => stop.report(),
        });
    }
    serve(session, replies.context("give --invoke for one call or --reply-fd for a session")?).await
}

fn run_component(arguments: Vec<OsString>) -> ExitCode {
    let fail = |error: anyhow::Error| {
        eprintln!("test-jco-node-run: {error:?}");
        ExitCode::from(UNUSABLE)
    };
    let options = match options::parse(arguments) {
        Ok(Command::Run(options)) => options,
        Ok(Command::Help) => {
            print!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(error) => return fail(error),
    };
    let replies = if options.invoke.is_none() {
        let Some(fd) = options.reply_fd else {
            return fail(anyhow!("give --invoke for one call or --reply-fd for a session"));
        };
        match reply_file(fd) {
            Ok(file) => Some(file),
            Err(error) => return fail(error),
        }
    } else {
        None
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => return fail(error.into()),
    };
    let code = runtime.block_on(run(&options, replies)).unwrap_or_else(fail);
    // A guest that exits mid-session leaves the stdin reader parked in a blocking read, and
    // waiting for that thread would hold the process open until the caller closed stdin.
    runtime.shutdown_background();
    code
}

fn unit_test(name: &str, run: fn()) -> Trial {
    Trial::test(name, move || {
        run();
        Ok(())
    })
}

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    // Vitest launches this executable for guest calls without starting the suite again.
    if args.next().is_some_and(|arg| arg == "--run-component") {
        return run_component(args.collect());
    }

    let tests = vec![
        unit_test(
            "json::tests::names_follow_the_javascript_bindings",
            json::tests::names_follow_the_javascript_bindings,
        ),
        unit_test("json::tests::records_options_and_results_flatten", json::tests::records_options_and_results_flatten),
        Trial::test("options::tests::parses_grants_and_limits", || {
            options::tests::parses_grants_and_limits().map_err(|error| format!("{error:#}").into())
        }),
        unit_test("options::tests::mistakes_are_named", options::tests::mistakes_are_named),
        #[cfg(unix)]
        Trial::test("conformance", || conformance::run().map_err(|error| format!("{error:#}").into())),
    ];
    libtest_mimic::run(&Arguments::from_args(), tests).exit()
}
