//! The command line of `jco-node-run`.

use std::{collections::HashMap, ffi::OsString, path::PathBuf, time::Duration};

use anyhow::{Context as _, bail};
use jco_node_wasmtime::{Capability, Limits, Native, ProcessIdentity};
use pico_args::Arguments;
use serde_json::Value;

pub(crate) const USAGE: &str = "\
Usage: jco-node-run <component.wasm> [options]

Options:
  --grant <list>        jco:node interfaces to grant, comma separated, or `all`
                        (default: none; ungranted interfaces refuse every call)
  --invoke <export>     call one export, print its result as JSON, and exit
  --args <json>         arguments for --invoke, as a JSON array (default: [])
  --reply-fd <fd>       session mode: read requests from stdin, reply on this descriptor
  --env <KEY=VALUE>     set a variable in the guest's environment (repeatable)
  --inherit-env         start the guest's environment from this process's
  --argv <json>         the guest's process.argv, as a JSON array
  --cwd <dir>           the guest's starting directory (default: this process's)
  --node-version <v>    the Node.js version the guest is told it runs on
  --dir <host[::guest]> mount a host directory for the guest's WASI filesystem (repeatable)
  --confine-fs          keep jco:node file access inside the --dir mounts, at their guest
                        paths, as a wasmCloud host does (default: the whole filesystem,
                        as this user sees it)
  --allow-net           allow outbound connections and name lookups through WASI
  --allow-host-loopback <ports>
                        let the guest reach these TCP ports on this machine's loopback
                        through wasi:sockets, as host.wasmcloud.internal (comma separated;
                        the guest's own 127.0.0.1 is its virtual network)
  --allow-exec <path>   let child-process start this program, by path or by file name,
                        searching no PATH (repeatable; default: child-process is refused
                        even when granted)
  --allow-any-exec      let child-process start any program this user may run, which is
                        granting this machine
  --allow-library <path>
                        let ffi and SQLite extensions load this library (repeatable;
                        default: ffi is refused even when granted)
  --allow-any-library   let ffi load any library the loader finds, and this process's own
                        image, which is granting this machine
  --limit <name>=<value>
                        set a host-side limit, by its name in jco_node_wasmtime::limits::Limits
                        (http.max_body_size, tls.handshake_timeout_ms, ...): bytes for a
                        size, milliseconds for a duration (repeatable; default: the
                        crate's defaults; an unknown name lists the names there are)
  --confine-net         hold jco:node sockets to what --allow-net and --allow-host-loopback
                        give wasi:sockets, as a wasmCloud host does (default: any address,
                        and listening, as this user may)
  --tls-ca <file>       trust the PEM certificates in <file> for wasi:tls client
                        connections instead of the public web roots (repeatable)
  --tls-handshake-timeout <ms>
                        give up on a wasi:tls handshake after this long (default: 10000)
  --cluster-worker-invoke <export>
                        what a node:cluster worker forked from this process calls once
                        it is up (a worker re-runs this command on the same component,
                        as Node re-runs its entry, then serves callbacks until it is
                        disconnected)
";

/// What the command line asked for.
pub(crate) struct Options {
    pub(crate) component: PathBuf,
    pub(crate) grants: Vec<Capability>,
    pub(crate) invoke: Option<String>,
    pub(crate) args: Vec<Value>,
    pub(crate) reply_fd: Option<i32>,
    pub(crate) environment: HashMap<String, String>,
    pub(crate) identity: ProcessIdentity,
    /// Host directory and the guest path it is mounted at.
    pub(crate) dirs: Vec<(String, String)>,
    pub(crate) confine_fs: bool,
    pub(crate) allow_net: bool,
    pub(crate) host_loopback: Vec<u16>,
    pub(crate) confine_net: bool,
    /// The programs `child-process` may start and the libraries `ffi` may load.
    pub(crate) allow_exec: Native,
    pub(crate) allow_library: Native,
    pub(crate) limits: Limits,
    pub(crate) tls_ca: Vec<PathBuf>,
    pub(crate) tls_handshake_timeout: Duration,
    pub(crate) cluster_invoke: Option<String>,
    /// The arguments that shape the guest (grants, environment, directories, the component)
    /// without the ones that drive it: what a forked `node:cluster` worker is started with,
    /// beside its `--argv` and `--cwd`.
    pub(crate) shaping: Vec<OsString>,
}

/// A command line: a request for the usage text, or a run.
pub(crate) enum Command {
    Help,
    Run(Box<Options>),
}

/// The values of a comma separated list option given any number of times.
fn list(arguments: &mut Arguments, name: &'static str) -> anyhow::Result<Vec<String>> {
    let given: Vec<String> = arguments.values_from_str(name)?;
    Ok(given
        .iter()
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_owned)
        .collect())
}

/// What one kind of native code is turned on for: the absolute paths given to the repeatable
/// option `listed`, anything with the flag `any`, and nothing with neither. Both together is a
/// mistake: the list would mean nothing.
fn native(arguments: &mut Arguments, listed: &'static str, any: &'static str) -> anyhow::Result<Native> {
    let given: Vec<PathBuf> = arguments.values_from_str(listed)?;
    if let Some(relative) = given.iter().find(|path| !path.is_absolute()) {
        bail!("{listed} {} is not an absolute path", relative.display());
    }
    match (arguments.contains(any), given.is_empty()) {
        (true, true) => Ok(Native::Any),
        (true, false) => bail!("{any} and {listed} cannot be given together"),
        (false, true) => Ok(Native::Disabled),
        (false, false) => Ok(Native::Listed(given)),
    }
}

/// The limits the repeatable `--limit name=value` options leave: the defaults, but for those.
fn limits(arguments: &mut Arguments) -> anyhow::Result<Limits> {
    let mut limits = Limits::default();
    for setting in arguments.values_from_str::<_, String>("--limit")? {
        let (name, value) = setting.split_once('=').with_context(|| format!("--limit {setting} is not name=value"))?;
        let value = value.parse().with_context(|| format!("--limit {setting}: {value} is not a whole number"))?;
        limits.set(name, value).map_err(|reason| anyhow::anyhow!("--limit {reason}"))?;
    }
    Ok(limits)
}

fn grants(names: &[String]) -> anyhow::Result<Vec<Capability>> {
    let mut grants = Vec::new();
    for name in names {
        if name == "all" {
            grants = Capability::ALL.to_vec();
        } else {
            grants.push(
                Capability::from_interface(name).with_context(|| format!("jco:node has no interface named {name}"))?,
            );
        }
    }
    Ok(grants)
}

/// Read a command line (without the program's name).
pub(crate) fn parse(arguments: Vec<OsString>) -> anyhow::Result<Command> {
    let mut arguments = Arguments::from_vec(arguments);
    if arguments.contains(["-h", "--help"]) {
        return Ok(Command::Help);
    }

    // What drives this process comes out first: the rest is what a worker shares.
    let invoke = arguments.opt_value_from_str("--invoke")?;
    let args: Option<String> = arguments.opt_value_from_str("--args")?;
    let args = args.map(|args| serde_json::from_str(&args).context("--args is not a JSON array")).transpose()?;
    let reply_fd = arguments.opt_value_from_str("--reply-fd").context("--reply-fd")?;
    let cluster_invoke = arguments.opt_value_from_str("--cluster-worker-invoke")?;
    // A worker's arguments and directory are the primary's unless `cluster.setupPrimary` named
    // others, so the launcher passes them itself.
    let argv: Option<String> = arguments.opt_value_from_str("--argv")?;
    let cwd: Option<PathBuf> = arguments.opt_value_from_str("--cwd")?;
    let shaping = arguments.clone().finish();

    // The guest's environment: what was given wins over what is inherited.
    let mut environment = HashMap::new();
    for pair in arguments.values_from_str::<_, String>("--env")? {
        let (key, value) = pair.split_once('=').with_context(|| format!("--env {pair} is not KEY=VALUE"))?;
        environment.insert(key.to_owned(), value.to_owned());
    }
    if arguments.contains("--inherit-env") {
        for (key, value) in std::env::vars() {
            environment.entry(key).or_insert(value);
        }
    }

    // Who the guest is told it is.
    // This program runs one guest as itself, so its terminal and standard streams are the guest's.
    let mut identity = ProcessIdentity { host_stdio: true, ..ProcessIdentity::default() };
    if let Some(argv) = argv {
        identity.argv = serde_json::from_str(&argv).context("--argv is not a JSON array of strings")?;
    }
    identity.cwd = match cwd {
        Some(cwd) => cwd,
        None => std::env::current_dir().context("this process has no working directory; give --cwd")?,
    };
    if let Some(version) = arguments.opt_value_from_str("--node-version")? {
        identity.node_version = version;
    }

    // What it may touch.
    let dirs = arguments
        .values_from_str::<_, String>("--dir")?
        .iter()
        .map(|spec| {
            let (host, guest) = spec.split_once("::").unwrap_or((spec, spec));
            (host.to_owned(), guest.to_owned())
        })
        .collect();
    let host_loopback = list(&mut arguments, "--allow-host-loopback")?
        .iter()
        .map(|port| port.parse().with_context(|| format!("--allow-host-loopback {port} is not a port")))
        .collect::<anyhow::Result<_>>()?;
    let allow_exec = native(&mut arguments, "--allow-exec", "--allow-any-exec")?;
    let allow_library = native(&mut arguments, "--allow-library", "--allow-any-library")?;
    let timeout: Option<u64> = arguments.opt_value_from_str("--tls-handshake-timeout")?;
    let mut options = Options {
        component: PathBuf::new(),
        grants: grants(&list(&mut arguments, "--grant")?)?,
        invoke,
        args: args.unwrap_or_default(),
        reply_fd,
        environment,
        identity,
        dirs,
        confine_fs: arguments.contains("--confine-fs"),
        allow_net: arguments.contains("--allow-net"),
        host_loopback,
        confine_net: arguments.contains("--confine-net"),
        allow_exec,
        allow_library,
        limits: limits(&mut arguments)?,
        tls_ca: arguments.values_from_str("--tls-ca")?,
        tls_handshake_timeout: Duration::from_millis(timeout.unwrap_or(10_000)),
        cluster_invoke,
        shaping,
    };

    // What is left is the component, and nothing else.
    let rest = arguments.finish();
    if let Some(unknown) = rest.iter().find(|argument| argument.to_string_lossy().starts_with('-')) {
        bail!("unknown option {}\n\n{USAGE}", unknown.to_string_lossy());
    }
    options.component = match rest.as_slice() {
        [component] => PathBuf::from(component),
        [] => bail!("no component given\n\n{USAGE}"),
        _ => bail!("only one component can be run\n\n{USAGE}"),
    };
    Ok(Command::Run(Box::new(options)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(arguments: &[&str]) -> anyhow::Result<Options> {
        match parse(arguments.iter().map(OsString::from).collect())? {
            Command::Run(options) => Ok(*options),
            Command::Help => bail!("asked for help"),
        }
    }

    #[test]
    fn options_are_read_in_any_order() {
        let options = run(&[
            "--grant",
            "os, fs",
            "a.wasm",
            "--env",
            "A=1",
            "--invoke",
            "run",
            "--args",
            "[1]",
            "--dir",
            "/srv::/data",
            "--grant",
            "dns",
            "--allow-host-loopback",
            "80,81",
        ])
        .unwrap();
        assert_eq!(options.component, PathBuf::from("a.wasm"));
        assert_eq!(options.grants, [Capability::Os, Capability::Fs, Capability::Dns]);
        assert_eq!(options.invoke.as_deref(), Some("run"));
        assert_eq!(options.args, [Value::from(1)]);
        assert_eq!(options.environment["A"], "1");
        assert_eq!(options.dirs, [("/srv".to_owned(), "/data".to_owned())]);
        assert_eq!(options.host_loopback, [80, 81]);
        assert!(!options.confine_fs && !options.confine_net);
        assert_eq!((options.allow_exec, options.allow_library), (Native::Disabled, Native::Disabled));
    }

    #[test]
    fn native_code_can_be_listed() {
        let options = run(&[
            "a.wasm",
            "--allow-exec",
            "/usr/bin/git",
            "--allow-library",
            "/lib/libm.so.6",
            "--allow-exec",
            "/bin/ls",
        ])
        .unwrap();
        assert_eq!(options.allow_exec, Native::Listed(vec![PathBuf::from("/usr/bin/git"), PathBuf::from("/bin/ls")]));
        assert_eq!(options.allow_library, Native::Listed(vec![PathBuf::from("/lib/libm.so.6")]));
        // A worker is held to the same lists.
        assert!(options.shaping.contains(&OsString::from("--allow-exec")));

        // Anything is asked for in so many words, for each kind, and a worker gets that too.
        let options = run(&["a.wasm", "--allow-any-exec", "--allow-any-library"]).unwrap();
        assert_eq!((options.allow_exec, options.allow_library), (Native::Any, Native::Any));
        assert!(options.shaping.contains(&OsString::from("--allow-any-library")));
        let options = run(&["a.wasm", "--allow-any-library"]).unwrap();
        assert_eq!((options.allow_exec, options.allow_library), (Native::Disabled, Native::Any));
        let error =
            run(&["a.wasm", "--allow-any-exec", "--allow-exec", "/bin/ls"]).err().map(|error| error.to_string());
        assert_eq!(error.as_deref(), Some("--allow-any-exec and --allow-exec cannot be given together"));
        let error = run(&["a.wasm", "--allow-exec", "git"]).err().map(|error| error.to_string());
        assert_eq!(error.as_deref(), Some("--allow-exec git is not an absolute path"));
    }

    #[test]
    fn limits_are_set_by_name() {
        let options = run(&["a.wasm", "--limit", "http.max_body_size=1024", "--limit", "tty.max_read=16"]).unwrap();
        assert_eq!((options.limits.http.max_body_size, options.limits.tty.max_read), (1024, 16));
        // A worker is held to the same limits.
        assert!(options.shaping.contains(&OsString::from("--limit")));
        assert_eq!(run(&["a.wasm"]).unwrap().limits, Limits::default());

        let message = |arguments: &[&str]| run(arguments).err().map(|error| format!("{error:#}")).unwrap();
        assert!(
            message(&["a.wasm", "--limit", "http.nope=1"])
                .starts_with("--limit http.nope is not a limit; the limits are: ")
        );
        assert!(message(&["a.wasm", "--limit", "http.max_body_size"]).contains("is not name=value"));
        assert!(message(&["a.wasm", "--limit", "http.max_body_size=big"]).contains("big is not a whole number"));
    }

    #[test]
    fn a_worker_gets_what_shapes_the_guest() {
        let options = run(&[
            "a.wasm",
            "--invoke",
            "run",
            "--grant",
            "all",
            "--reply-fd",
            "3",
            "--cwd",
            "/data",
            "--confine-fs",
            "--args",
            "[]",
            "--argv",
            "[\"node\"]",
        ])
        .unwrap();
        assert_eq!(options.shaping, ["a.wasm", "--grant", "all", "--confine-fs"]);
        assert_eq!(options.grants.len(), Capability::ALL.len());
    }

    #[test]
    fn mistakes_are_named() {
        let message = |arguments: &[&str]| run(arguments).err().map(|error| format!("{error:#}")).unwrap_or_default();
        assert!(message(&[]).starts_with("no component given"));
        assert!(message(&["a.wasm", "b.wasm"]).starts_with("only one component"));
        assert!(message(&["a.wasm", "--frobnicate"]).starts_with("unknown option --frobnicate"));
        assert!(message(&["a.wasm", "--grant", "nope"]).contains("no interface named nope"));
        assert!(message(&["a.wasm", "--env", "A"]).contains("not KEY=VALUE"));
        assert!(matches!(parse(vec!["--help".into()]), Ok(Command::Help)));
    }
}
