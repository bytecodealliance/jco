//! Command-line parsing for `test-jco-node-run`.

use std::{collections::HashMap, ffi::OsString, path::PathBuf};

use anyhow::{Context as _, bail};
use jco_node_wasmtime::{Capability, Limits};
use pico_args::Arguments;
use serde_json::Value;

pub(crate) const USAGE: &str = "\
Usage: test-jco-node-run --run-component <component.wasm> [options]

Options:
  --grant <list>        interfaces to grant (`crypto` is jco:wintertc/crypto), comma separated,
                        or `all`
                        (default: none; ungranted interfaces refuse every call)
  --invoke <export>     call one export, print its result as JSON, and exit
  --args <json>         arguments for --invoke, as a JSON array (default: [])
  --reply-fd <fd>       session mode: read requests from stdin, reply on this descriptor
  --env <KEY=VALUE>     set a variable in the guest's environment (repeatable)
  --inherit-env         start the guest's environment from this process's
  --limit <name>=<value>
                        override a limit, for example kdf.max_scrypt_memory=33554432
";

/// What the command line asked for.
pub(crate) struct Options {
    pub(crate) component: PathBuf,
    pub(crate) grants: Vec<Capability>,
    pub(crate) invoke: Option<String>,
    pub(crate) args: Vec<Value>,
    pub(crate) reply_fd: Option<i32>,
    pub(crate) environment: HashMap<String, String>,
    pub(crate) limits: Limits,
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
                Capability::from_interface(name).with_context(|| format!("this host has no interface named {name}"))?,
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

    let invoke = arguments.opt_value_from_str("--invoke")?;
    let args: Option<String> = arguments.opt_value_from_str("--args")?;
    let args = args.map(|args| serde_json::from_str(&args).context("--args is not a JSON array")).transpose()?;
    let reply_fd = arguments.opt_value_from_str("--reply-fd").context("--reply-fd")?;
    if reply_fd.is_some_and(|fd| fd < 3) {
        bail!("--reply-fd must be at least 3");
    }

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

    let mut options = Options {
        component: PathBuf::new(),
        grants: grants(&list(&mut arguments, "--grant")?)?,
        invoke,
        args: args.unwrap_or_default(),
        reply_fd,
        environment,
        limits: limits(&mut arguments)?,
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

pub(crate) mod tests {
    use super::*;

    fn run(arguments: &[&str]) -> anyhow::Result<Options> {
        match parse(arguments.iter().map(OsString::from).collect())? {
            Command::Run(options) => Ok(*options),
            Command::Help => bail!("asked for help"),
        }
    }

    pub(crate) fn parses_grants_and_limits() -> anyhow::Result<()> {
        let options = run(&[
            "--grant",
            "console",
            "a.wasm",
            "--grant",
            " crypto-kdf ",
            "--env",
            "A=1",
            "--invoke",
            "run",
            "--args",
            "[1]",
            "--limit",
            "kdf.max_scrypt_work=1024",
        ])?;
        assert_eq!(options.component, PathBuf::from("a.wasm"));
        assert_eq!(options.grants, [Capability::Console, Capability::CryptoKdf]);
        assert_eq!(options.invoke.as_deref(), Some("run"));
        assert_eq!(options.args, [Value::from(1)]);
        assert_eq!(options.environment["A"], "1");
        assert_eq!(options.limits.kdf.max_scrypt_work, 1024);
        Ok(())
    }

    pub(crate) fn mistakes_are_named() {
        let message = |arguments: &[&str]| run(arguments).err().map(|error| format!("{error:#}")).unwrap_or_default();
        assert!(message(&[]).starts_with("no component given"));
        assert!(message(&["a.wasm", "b.wasm"]).starts_with("only one component"));
        assert!(message(&["a.wasm", "--frobnicate"]).starts_with("unknown option --frobnicate"));
        assert!(message(&["a.wasm", "--grant", "nope"]).contains("no interface named nope"));
        assert!(message(&["a.wasm", "--env", "A"]).contains("not KEY=VALUE"));
        assert!(matches!(parse(vec!["--help".into()]), Ok(Command::Help)));
    }
}
