//! `jco:node/process`: a process of the guest's own.
//!
//! Jco's JavaScript provider hands the guest the embedding Node process itself, so a guest's
//! `process.env.X = 1`, `process.chdir` or `process.exit` act on the host. A host plugin serves
//! many workloads from one process, so here those act on a per-instance virtual process instead:
//! the environment starts as the workload's, the working directory is tracked per instance, and
//! `exit` ends the instance. The pid and the user's ids are the host's, read-only. Figures that
//! would describe the host process (its memory, its CPU time) are not the guest's to know and
//! are synthetic instead; see [`MEMORY_USED`].
//!
//! The environment and its `.env` files, `process.kill` and `process.report` have a file each.

mod environment;
mod report;
mod signals;

use std::{
    io::{self, Write as _},
    path::{Path, PathBuf},
};

use serde_json::json;
use wash_runtime::wasmtime;

use self::{
    environment::{environment_size, parse_env_file, read_text, set_variable},
    signals::{Signalled, kill},
};

use crate::{
    bindings::jco::node::{
        console::OutputDestination,
        process::{
            ClockTime, CpuUsageRecord, Errno, Error, ExitCode, Flag, Host, Id, Identity, Mask, MemoryUsageRecord,
            Path as ProcessPath, ProcessMetadata, ReportOption, ReportOptions, ReportValue, ResourceUsageRecord,
            Signal, State, Warning,
        },
    },
    errno::{self, NodeError},
    hosts::{os, require},
    paths::{self, Access, Links},
    plugin::NodeView,
    state::{self, Capability, NodeInstance},
};

type ProcessResult<T> = wasmtime::Result<Result<T, Error>>;

/// Flags Node accepts in `NODE_OPTIONS`, as `process.allowedNodeEnvironmentFlags` lists them.
const ALLOWED_FLAGS: &str = include_str!("../../data/allowed-node-flags.txt");

crate::node_error_from!(Error { errno: Errno, syscall, path });

/// One WebAssembly page, standing in for every amount of memory in use. The host has no memory
/// of the guest's to measure, and the host process's own (which holds every workload) is not the
/// guest's to know. The same figure `node:v8` reports.
const MEMORY_USED: f64 = 65536.0;

/// The address space of a 32-bit WebAssembly memory: the most a guest can ever use.
const MEMORY_LIMIT: f64 = 4294967296.0;

fn syscall_error(errno: i32, syscall: &str) -> Error {
    NodeError::uv(errno::from_errno(errno), syscall, None, None).into()
}

/// CPU time the guest is charged: the time its instance has existed. The host process's own
/// figures cover every workload, so this upper bound, which also only ever grows, stands in.
fn cpu_usage(node: &NodeInstance, previous: Option<CpuUsageRecord>) -> CpuUsageRecord {
    let mut record = CpuUsageRecord { user: node.started.elapsed().as_micros() as f64, system: 0.0 };
    if let Some(previous) = previous {
        record.user -= previous.user;
        record.system -= previous.system;
    }
    record
}

/// Write a file the guest's process creates on its own account (a report, a trace log): confined
/// to the instance's roots like any path, created under the guest's umask, off the async workers.
pub(crate) async fn create_file(
    node: &NodeInstance,
    path: PathBuf,
    contents: Vec<u8>,
) -> wasmtime::Result<io::Result<()>> {
    let host = match node.host_path(&path, Access::Write, Links::Follow) {
        Ok(host) => host,
        Err(error) => return Ok(Err(error)),
    };
    let (roots, mode) = (node.fs_roots.clone(), node.creation_mode(0o666));
    let write = move || {
        // Opened as `fs` opens a file, so a link swapped in after the check is not written through.
        let mut file = roots.open(&host, libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC, mode)?;
        file.write_all(&contents)
    };
    Ok(tokio::task::spawn_blocking(write).await?)
}

/// `process.umask(mask)`'s argument: a number, or a string of octal digits and nothing else.
fn parse_mask(mask: Mask) -> Result<u32, Error> {
    match mask {
        Mask::Number(number) => Ok(number),
        Mask::Text(text) => {
            // `from_str_radix` alone would also take a sign.
            let octal = !text.is_empty() && text.bytes().all(|digit| (b'0'..=b'7').contains(&digit));
            octal.then(|| u32::from_str_radix(&text, 8).ok()).flatten().ok_or_else(|| {
                NodeError::coded(
                    "TypeError",
                    "ERR_INVALID_ARG_VALUE",
                    format!(
                        "The argument 'mask' must be a 32-bit unsigned integer or an octal string. Received '{text}'"
                    ),
                )
                .into()
            })
        }
    }
}

fn exit_status(code: &Option<state::ExitCode>) -> i32 {
    match code {
        None => 0,
        Some(state::ExitCode::Number(number)) => *number as i32,
        Some(state::ExitCode::Text(text)) => text.trim().parse::<f64>().map_or(0, |number| number as i32),
    }
}

fn from_wit_exit(code: ExitCode) -> state::ExitCode {
    match code {
        ExitCode::Number(number) => state::ExitCode::Number(number),
        ExitCode::Text(text) => state::ExitCode::Text(text),
    }
}

fn to_wit_exit(code: state::ExitCode) -> ExitCode {
    match code {
        state::ExitCode::Number(number) => ExitCode::Number(number),
        state::ExitCode::Text(text) => ExitCode::Text(text),
    }
}

impl Host for NodeView<'_> {
    async fn metadata(&mut self) -> ProcessResult<ProcessMetadata> {
        require!(self, Capability::Process);
        let identity = &self.node.identity;
        let version = identity.node_version.trim_start_matches('v').to_owned();
        let features = json!({
            "inspector": false, "debug": false, "tls": true, "cached_builtins": true,
            "require_module": true, "typescript": false,
        });
        Ok(Ok(ProcessMetadata {
            arch: os::arch().into(),
            platform: os::platform().into(),
            pid: std::process::id(),
            ppid: std::os::unix::process::parent_id(),
            argv: identity.argv.clone(),
            argv0: identity.argv.first().cloned().unwrap_or_else(|| "node".into()),
            exec_argv: identity.exec_argv.clone(),
            exec_path: identity.exec_path.clone(),
            version: identity.node_version.clone(),
            versions: vec![("node".into(), version.clone()), ("wasmtime".into(), "48".into())],
            release_json: json!({
                "name": "node",
                "sourceUrl": format!("https://nodejs.org/download/release/v{version}/node-v{version}.tar.gz"),
                "headersUrl": format!("https://nodejs.org/download/release/v{version}/node-v{version}-headers.tar.gz"),
            })
            .to_string(),
            config_json: json!({ "target_defaults": {}, "variables": {} }).to_string(),
            features_json: features.to_string(),
            has_permission: false,
        }))
    }

    async fn get_state(&mut self) -> ProcessResult<State> {
        require!(self, Capability::Process);
        let process = self.node.process();
        let flag = |name: &str| process.flags.get(name).copied();
        Ok(Ok(State {
            title: process.title.clone(),
            debug_port: process.debug_port,
            exit_code: process.exit_code.clone().map(to_wit_exit),
            no_deprecation: flag("no-deprecation"),
            throw_deprecation: flag("throw-deprecation"),
            trace_deprecation: flag("trace-deprecation"),
            trace_process_warnings: flag("trace-process-warnings"),
            source_maps_enabled: process.source_maps_enabled,
            connected: None,
        }))
    }

    async fn set_title(&mut self, value: String) -> ProcessResult<()> {
        require!(self, Capability::Process);
        self.node.process().title = value;
        Ok(Ok(()))
    }

    async fn set_debug_port(&mut self, value: f64) -> ProcessResult<()> {
        require!(self, Capability::Process);
        self.node.process().debug_port = value;
        Ok(Ok(()))
    }

    async fn set_exit_code(&mut self, value: Option<ExitCode>) -> ProcessResult<()> {
        require!(self, Capability::Process);
        // Node keeps an integer, coercing a string that spells one, and rejects anything else.
        let number = match value {
            None => {
                self.node.process().exit_code = None;
                return Ok(Ok(()));
            }
            Some(ExitCode::Number(number)) => number,
            Some(ExitCode::Text(text)) => match text.trim().parse::<f64>() {
                Ok(number) if !text.is_empty() && number.fract() == 0.0 => number,
                _ => {
                    return Ok(Err(NodeError::coded(
                        "TypeError",
                        "ERR_INVALID_ARG_TYPE",
                        format!("The \"code\" argument must be of type number. Received type string ('{text}')"),
                    )
                    .into()));
                }
            },
        };
        if number.fract() != 0.0 || !number.is_finite() {
            return Ok(Err(NodeError::coded(
                "RangeError",
                "ERR_OUT_OF_RANGE",
                format!("The value of \"code\" is out of range. It must be an integer. Received {number}"),
            )
            .into()));
        }
        self.node.process().exit_code = Some(state::ExitCode::Number(number));
        Ok(Ok(()))
    }

    async fn set_flag(&mut self, name: Flag, value: bool) -> ProcessResult<()> {
        require!(self, Capability::Process);
        let name = match name {
            Flag::NoDeprecation => "no-deprecation",
            Flag::ThrowDeprecation => "throw-deprecation",
            Flag::TraceDeprecation => "trace-deprecation",
            Flag::TraceProcessWarnings => "trace-process-warnings",
        };
        self.node.process().flags.insert(name, value);
        Ok(Ok(()))
    }

    async fn env_entries(&mut self) -> ProcessResult<Vec<(String, String)>> {
        require!(self, Capability::Process);
        Ok(Ok(self.node.process().environment.iter().map(|(k, v)| (k.clone(), v.clone())).collect()))
    }

    async fn env_get(&mut self, name: String) -> ProcessResult<Option<String>> {
        require!(self, Capability::Process);
        Ok(Ok(self.node.process().environment.get(&name).cloned()))
    }

    async fn env_set(&mut self, name: String, value: Option<String>) -> ProcessResult<()> {
        require!(self, Capability::Process);
        let mut process = self.node.process();
        let Some(value) = value else {
            process.environment.remove(&name);
            return Ok(Ok(()));
        };
        let mut size = environment_size(&process.environment);
        let limit = self.node.limits.process.max_environment;
        Ok(set_variable(&mut process.environment, &mut size, name, value, limit))
    }

    async fn cwd(&mut self) -> ProcessResult<String> {
        require!(self, Capability::Process);
        Ok(Ok(self.node.process().cwd.to_string_lossy().into_owned()))
    }

    async fn chdir(&mut self, directory: String) -> ProcessResult<()> {
        require!(self, Capability::Process);
        let from = self.node.process().cwd.to_string_lossy().into_owned();
        let failure =
            |error: &io::Error| -> Error { NodeError::io(error, "chdir", Some(&from), Some(&directory)).into() };
        let target = match self.node.host_path(&directory, Access::Read, Links::Follow) {
            Ok(target) => target,
            Err(error) => return Ok(Err(failure(&error))),
        };
        // The directory may be on a slow or stuck mount, so it is examined off the async workers:
        // held open while it is, so that what is examined and named is one directory, the one
        // the path led to without a link.
        let roots = self.node.fs_roots.clone();
        let examined = tokio::task::spawn_blocking(move || {
            let held = roots.anchor(&target, Links::Follow)?;
            if !std::fs::metadata(&held)?.is_dir() {
                return Err(io::Error::from_raw_os_error(libc::ENOTDIR));
            }
            std::fs::canonicalize(&held)
        })
        .await?;
        // The working directory is the guest's name for the place, not the host's.
        let cwd = examined.and_then(|resolved| {
            self.node.fs_roots.guest_path(&resolved).ok_or_else(|| io::Error::from_raw_os_error(libc::EACCES))
        });
        match cwd {
            Ok(cwd) => self.node.process().cwd = cwd,
            Err(error) => return Ok(Err(failure(&error))),
        }
        Ok(Ok(()))
    }

    async fn cpu_usage(&mut self, previous: Option<CpuUsageRecord>) -> ProcessResult<CpuUsageRecord> {
        require!(self, Capability::Process);
        Ok(Ok(cpu_usage(&self.node, previous)))
    }

    async fn thread_cpu_usage(&mut self, previous: Option<CpuUsageRecord>) -> ProcessResult<CpuUsageRecord> {
        require!(self, Capability::Process);
        Ok(Ok(cpu_usage(&self.node, previous)))
    }

    async fn memory_usage(&mut self) -> ProcessResult<MemoryUsageRecord> {
        require!(self, Capability::Process);
        Ok(Ok(MemoryUsageRecord {
            rss: MEMORY_USED,
            heap_total: MEMORY_USED,
            heap_used: MEMORY_USED,
            external: 0.0,
            array_buffers: 0.0,
        }))
    }

    async fn rss(&mut self) -> ProcessResult<f64> {
        require!(self, Capability::Process);
        Ok(Ok(MEMORY_USED))
    }

    async fn resource_usage(&mut self) -> ProcessResult<ResourceUsageRecord> {
        require!(self, Capability::Process);
        // Nothing the host process has used is the guest's: see `MEMORY_USED` and `cpu_usage`.
        Ok(Ok(ResourceUsageRecord {
            user_cpu_time: cpu_usage(&self.node, None).user,
            system_cpu_time: 0.0,
            // `maxRSS` is in kilobytes.
            max_rss: MEMORY_USED / 1024.0,
            shared_memory_size: 0.0,
            unshared_data_size: 0.0,
            unshared_stack_size: 0.0,
            minor_page_fault: 0.0,
            major_page_fault: 0.0,
            swapped_out: 0.0,
            fs_read: 0.0,
            fs_write: 0.0,
            ipc_sent: 0.0,
            ipc_received: 0.0,
            signals_count: 0.0,
            voluntary_context_switches: 0.0,
            involuntary_context_switches: 0.0,
        }))
    }

    async fn hrtime(&mut self) -> ProcessResult<ClockTime> {
        require!(self, Capability::Process);
        // Node's clock starts at an arbitrary point; this one starts with the instance, so it
        // does not double as the host's uptime.
        let elapsed = self.node.started.elapsed();
        Ok(Ok(ClockTime { seconds: elapsed.as_secs() as f64, nanoseconds: elapsed.subsec_nanos() }))
    }

    async fn uptime(&mut self) -> ProcessResult<f64> {
        require!(self, Capability::Process);
        Ok(Ok(self.node.started.elapsed().as_secs_f64()))
    }

    async fn available_memory(&mut self) -> ProcessResult<f64> {
        require!(self, Capability::Process);
        Ok(Ok(MEMORY_LIMIT - MEMORY_USED))
    }

    async fn constrained_memory(&mut self) -> ProcessResult<f64> {
        require!(self, Capability::Process);
        // The one limit that is the guest's own, whatever cgroup the host runs in.
        Ok(Ok(MEMORY_LIMIT))
    }

    async fn get_active_resources_info(&mut self) -> ProcessResult<Vec<String>> {
        require!(self, Capability::Process);
        Ok(Ok(Vec::new()))
    }

    async fn get_id(&mut self, kind: Identity) -> ProcessResult<u32> {
        require!(self, Capability::Process);
        // SAFETY: the id getters have no preconditions and cannot fail.
        Ok(Ok(unsafe {
            match kind {
                Identity::Uid => libc::getuid(),
                Identity::Euid => libc::geteuid(),
                Identity::Gid => libc::getgid(),
                Identity::Egid => libc::getegid(),
            }
        }))
    }

    async fn set_id(&mut self, kind: Identity, _value: Id) -> ProcessResult<()> {
        require!(self, Capability::Process);
        // The ids belong to the host process and every workload in it.
        let syscall = match kind {
            Identity::Uid => "setuid",
            Identity::Euid => "seteuid",
            Identity::Gid => "setgid",
            Identity::Egid => "setegid",
        };
        Ok(Err(syscall_error(libc::EPERM, syscall)))
    }

    async fn getgroups(&mut self) -> ProcessResult<Vec<u32>> {
        require!(self, Capability::Process);
        // SAFETY: a zero-length query only returns the count.
        let count = unsafe { libc::getgroups(0, std::ptr::null_mut()) };
        if count < 0 {
            return Ok(Err(NodeError::io(&io::Error::last_os_error(), "getgroups", None, None).into()));
        }
        let mut groups = vec![0 as libc::gid_t; count as usize];
        // SAFETY: `groups` has room for `count` entries.
        let written = unsafe { libc::getgroups(count, groups.as_mut_ptr()) };
        if written < 0 {
            return Ok(Err(NodeError::io(&io::Error::last_os_error(), "getgroups", None, None).into()));
        }
        groups.truncate(written as usize);
        // Node appends the effective gid when the kernel's list leaves it out.
        // SAFETY: `getegid` cannot fail.
        let effective = unsafe { libc::getegid() };
        if !groups.contains(&effective) {
            groups.push(effective);
        }
        Ok(Ok(groups))
    }

    async fn setgroups(&mut self, _groups: Vec<Id>) -> ProcessResult<()> {
        require!(self, Capability::Process);
        Ok(Err(syscall_error(libc::EPERM, "setgroups")))
    }

    async fn initgroups(&mut self, _user: Id, _extra_group: Id) -> ProcessResult<()> {
        require!(self, Capability::Process);
        Ok(Err(syscall_error(libc::EPERM, "initgroups")))
    }

    async fn kill(&mut self, pid: i32, signal: Signal) -> ProcessResult<bool> {
        require!(self, Capability::Process);
        match kill(&self.node, pid, &signal) {
            Ok(Signalled::Done) => Ok(Ok(true)),
            Ok(Signalled::Ends(status)) => Err(wasmtime_wasi::I32Exit(status).into()),
            Err(error) => Ok(Err(error)),
        }
    }

    async fn umask(&mut self, mask: Mask) -> ProcessResult<u32> {
        require!(self, Capability::Process);
        let new = match parse_mask(mask) {
            Ok(new) => new,
            Err(error) => return Ok(Err(error)),
        };
        let mut process = self.node.process();
        let old = process.umask;
        process.umask = new & 0o777;
        Ok(Ok(old))
    }

    async fn exit(&mut self, code: Option<ExitCode>) -> ProcessResult<()> {
        require!(self, Capability::Process);
        let status = match code {
            Some(code) => exit_status(&Some(from_wit_exit(code))),
            None => exit_status(&self.node.process().exit_code),
        };
        Err(wasmtime_wasi::I32Exit(status).into())
    }

    async fn abort(&mut self) -> ProcessResult<()> {
        require!(self, Capability::Process);
        // SIGABRT's conventional status; the host itself must not abort.
        Err(wasmtime_wasi::I32Exit(128 + libc::SIGABRT).into())
    }

    async fn execve(
        &mut self,
        _file: String,
        _args: Vec<String>,
        _env: Option<Vec<(String, String)>>,
    ) -> ProcessResult<()> {
        require!(self, Capability::Process);
        let reason = "replacing the host process would end every workload on it";
        Ok(Err(NodeError::unsupported("process.execve", reason).into()))
    }

    async fn load_env_file(&mut self, path: Option<ProcessPath>) -> ProcessResult<()> {
        require!(self, Capability::Process);
        if !self.node.allows(Capability::Fs) {
            let reason = "reading the file needs jco:node/fs to be granted";
            return Ok(Err(NodeError::unsupported("process.loadEnvFile", reason).into()));
        }
        let given = match path {
            None => ".env".to_owned(),
            Some(ProcessPath::Text(text)) => text,
            Some(ProcessPath::Url(url)) => {
                paths::from_file_url(&url).map_or(url, |path| path.to_string_lossy().into_owned())
            }
            Some(ProcessPath::Bytes(bytes)) => String::from_utf8_lossy(&bytes).into_owned(),
        };
        // The file may be a FIFO or a device, so it is read off the async workers, and only as
        // far as an environment may grow. What is read is the file the path led to: it is held
        // from the check to the read.
        let limit = self.node.limits.process.max_environment;
        let read = match self.node.anchored_path(&given, Access::Read, Links::Follow) {
            Ok(file) => tokio::task::spawn_blocking(move || read_text(&file, limit)).await?,
            Err(error) => Err(error),
        };
        let text = match read {
            Ok(Some(text)) => text,
            Ok(None) => {
                return Ok(Err(NodeError::coded(
                    "RangeError",
                    "ERR_FS_FILE_TOO_LARGE",
                    format!("File size is greater than {} MiB", limit >> 20),
                )
                .into()));
            }
            Err(error) => return Ok(Err(NodeError::io(&error, "open", Some(&given), None).into())),
        };
        let mut process = self.node.process();
        let mut size = environment_size(&process.environment);
        for (key, value) in parse_env_file(&text) {
            // Variables already set win over the file, as in Node.
            if !process.environment.contains_key(&key)
                && let Err(error) = set_variable(&mut process.environment, &mut size, key, value, limit)
            {
                return Ok(Err(error));
            }
        }
        Ok(Ok(()))
    }

    async fn set_source_maps_enabled(&mut self, value: bool) -> ProcessResult<()> {
        require!(self, Capability::Process);
        self.node.process().source_maps_enabled = value;
        Ok(Ok(()))
    }

    async fn emit_warning(&mut self, warning: Warning) -> ProcessResult<()> {
        require!(self, Capability::Process);
        let (silenced, trace) = {
            let process = self.node.process();
            let flag = |name: &str| process.flags.get(name).copied().unwrap_or(false);
            (
                warning.name == "DeprecationWarning" && flag("no-deprecation"),
                flag("trace-process-warnings") || (warning.name == "DeprecationWarning" && flag("trace-deprecation")),
            )
        };
        if silenced {
            return Ok(Ok(()));
        }
        let pid = std::process::id();
        let mut text = match (&warning.stack, trace) {
            (Some(stack), true) => format!("(node:{pid}) {stack}\n"),
            _ => {
                let code = warning.code.as_ref().map(|code| format!("[{code}] ")).unwrap_or_default();
                format!("(node:{pid}) {code}{}: {}\n", warning.name, warning.message)
            }
        };
        if let Some(detail) = &warning.detail {
            text.push_str(detail);
            text.push('\n');
        }
        self.write_stdio(OutputDestination::Stderr, text.into_bytes()).await?;
        Ok(Ok(()))
    }

    async fn permission_has(&mut self, _scope: String, _reference: Option<ProcessPath>) -> ProcessResult<bool> {
        require!(self, Capability::Process);
        Ok(Err(NodeError::unsupported("process.permission.has", "the host was started without --permission").into()))
    }

    async fn get_report(&mut self, error: Option<Warning>) -> ProcessResult<String> {
        require!(self, Capability::Process);
        Ok(Ok(self.report("GetReport", error.as_ref()).to_string()))
    }

    async fn write_report(&mut self, filename: Option<String>, error: Option<Warning>) -> ProcessResult<String> {
        require!(self, Capability::Process);
        if !self.node.allows(Capability::Fs) {
            let reason = "writing the file needs jco:node/fs to be granted";
            return Ok(Err(NodeError::unsupported("process.report.writeReport", reason).into()));
        }
        let (directory, configured, compact) = {
            let process = self.node.process();
            (process.report.directory.clone(), process.report.filename.clone(), process.report.compact)
        };
        let name = filename.filter(|name| !name.is_empty()).or((!configured.is_empty()).then_some(configured));
        let name = name.unwrap_or_else(|| {
            let seconds = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_secs());
            format!("report.{seconds}.{}.0.001.json", std::process::id())
        });
        let path = if Path::new(&name).is_absolute() || directory.is_empty() {
            self.node.guest_path(&name)
        } else {
            self.node.guest_path(&directory).join(&name)
        };
        let mut report = self.report("API", error.as_ref());
        report["header"]["filename"] = json!(name);
        // `process.report.compact` asks for one line instead of indented JSON.
        let body = if compact { report.to_string() } else { serde_json::to_string_pretty(&report).unwrap_or_default() };
        if let Err(error) = create_file(&self.node, path.clone(), body.into_bytes()).await? {
            let shown = path.to_string_lossy();
            return Ok(Err(NodeError::io(&error, "open", Some(&shown), None).into()));
        }
        Ok(Ok(name))
    }

    async fn get_report_options(&mut self) -> ProcessResult<ReportOptions> {
        require!(self, Capability::Process);
        Ok(Ok(report::options(&self.node.process().report)))
    }

    async fn set_report_option(&mut self, name: ReportOption, value: ReportValue) -> ProcessResult<()> {
        require!(self, Capability::Process);
        Ok(report::set_option(&mut self.node.process().report, name, value))
    }

    async fn allowed_flags(&mut self) -> ProcessResult<Vec<String>> {
        require!(self, Capability::Process);
        Ok(Ok(ALLOWED_FLAGS.lines().map(str::to_owned).collect()))
    }

    async fn allowed_flag(&mut self, value: String) -> ProcessResult<bool> {
        require!(self, Capability::Process);
        // Node matches a flag given with a value (`--max-http-header-size=1`) by its name.
        let name = value.split('=').next().unwrap_or(&value);
        Ok(Ok(ALLOWED_FLAGS.lines().any(|flag| flag == name)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn instance() -> std::sync::Arc<NodeInstance> {
        let template = state::InstanceTemplate { fs_roots: Some(paths::FsRoots::Unconfined), ..Default::default() };
        NodeInstance::new(&template, paths::FsRoots::default())
    }

    #[test]
    fn a_umask_is_octal_digits_only() {
        assert_eq!(parse_mask(Mask::Text("027".into())).unwrap(), 0o027);
        assert_eq!(parse_mask(Mask::Number(0o22)).unwrap(), 0o22);
        for text in ["+755", "-1", "0o755", "", "8", "7 ", "777777777777"] {
            let error = parse_mask(Mask::Text(text.into())).unwrap_err();
            assert_eq!(error.code.as_deref(), Some("ERR_INVALID_ARG_VALUE"), "{text:?}");
        }
    }

    #[tokio::test]
    async fn files_the_process_creates_get_the_guests_umask() {
        use std::os::unix::fs::PermissionsExt as _;

        let node = instance();
        let directory = std::env::temp_dir().join(format!("jco-node-umask-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        node.process().umask = 0o077;
        assert_eq!(node.creation_mode(0o777), 0o700);
        create_file(&node, directory.join("report.json"), b"{}".to_vec()).await.unwrap().unwrap();
        let mode = std::fs::metadata(directory.join("report.json")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn usage_figures_are_the_instances_not_the_hosts() {
        let node = instance();
        let first = cpu_usage(&node, None);
        let since = cpu_usage(&node, Some(first));
        assert!(first.user >= 0.0 && since.user >= 0.0 && since.user < 1e6);
        assert_eq!(first.system, 0.0);
    }

    #[test]
    fn exit_codes_may_be_numeric_strings() {
        assert_eq!(exit_status(&Some(state::ExitCode::Text("7".into()))), 7);
        assert_eq!(exit_status(&Some(state::ExitCode::Number(23.0))), 23);
        assert_eq!(exit_status(&None), 0);
    }
}
