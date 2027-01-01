//! `process.report`: the diagnostic report, as far as a host with no V8 can fill it in, and its
//! options.

use serde_json::json;

use super::{Error, MEMORY_USED};
use crate::{
    bindings::jco::node::process::{ReportOption, ReportOptions, ReportValue, Warning},
    errno::NodeError,
    hosts::os,
    plugin::NodeView,
    state,
};

/// The options as the guest reads them back.
pub(super) fn options(report: &state::ReportOptions) -> ReportOptions {
    let report = report.clone();
    ReportOptions {
        compact: report.compact,
        directory: report.directory,
        filename: report.filename,
        signal: report.signal,
        report_on_fatal_error: report.report_on_fatal_error,
        report_on_signal: report.report_on_signal,
        report_on_uncaught_exception: report.report_on_uncaught_exception,
        exclude_env: report.exclude_env,
        exclude_network: report.exclude_network,
    }
}

/// Set one option, which must be given a value of its own type.
pub(super) fn set_option(
    report: &mut state::ReportOptions,
    name: ReportOption,
    value: ReportValue,
) -> Result<(), Error> {
    match (name, value) {
        (ReportOption::Compact, ReportValue::Boolean(value)) => report.compact = value,
        (ReportOption::Directory, ReportValue::Text(value)) => report.directory = value,
        (ReportOption::Filename, ReportValue::Text(value)) => report.filename = value,
        (ReportOption::Signal, ReportValue::Text(value)) => report.signal = value,
        (ReportOption::ReportOnFatalError, ReportValue::Boolean(value)) => report.report_on_fatal_error = value,
        (ReportOption::ReportOnSignal, ReportValue::Boolean(value)) => report.report_on_signal = value,
        (ReportOption::ReportOnUncaughtException, ReportValue::Boolean(value)) => {
            report.report_on_uncaught_exception = value;
        }
        (ReportOption::ExcludeEnv, ReportValue::Boolean(value)) => report.exclude_env = value,
        (ReportOption::ExcludeNetwork, ReportValue::Boolean(value)) => report.exclude_network = value,
        (name, _) => {
            return Err(NodeError::coded(
                "TypeError",
                "ERR_INVALID_ARG_TYPE",
                format!("The report option {name:?} was given a value of the wrong type"),
            )
            .into());
        }
    }
    Ok(())
}

impl NodeView<'_> {
    pub(super) fn report(&self, trigger: &str, error: Option<&Warning>) -> serde_json::Value {
        let process = self.node.process();
        let identity = &self.node.identity;
        let environment: serde_json::Map<String, serde_json::Value> = if process.report.exclude_env {
            Default::default()
        } else {
            process.environment.iter().map(|(k, v)| (k.clone(), json!(v))).collect()
        };
        json!({
            "header": {
                "reportVersion": 5,
                "event": error.map_or("JavaScript API", |error| error.message.as_str()),
                "trigger": trigger,
                "filename": serde_json::Value::Null,
                "processId": std::process::id(),
                "threadId": 0,
                "cwd": process.cwd.to_string_lossy(),
                "commandLine": identity.argv,
                "nodejsVersion": identity.node_version,
                "wordSize": usize::BITS,
                "arch": os::arch(),
                "platform": os::platform(),
                "componentVersions": { "node": identity.node_version.trim_start_matches('v') },
                "release": { "name": "node" },
                "host": "",
            },
            "javascriptStack": {
                "message": error.map_or("No stack.", |error| error.message.as_str()),
                "stack": error.and_then(|error| error.stack.clone()).map_or_else(
                    || vec!["Unavailable.".to_owned()],
                    |stack| stack.lines().skip(1).map(|line| line.trim().to_owned()).collect(),
                ),
            },
            "javascriptHeap": {},
            "nativeStack": [],
            "resourceUsage": {
                "userCpuSeconds": self.node.started.elapsed().as_secs_f64(),
                "kernelCpuSeconds": 0,
                "maxRss": MEMORY_USED,
            },
            "libuv": [],
            "workers": [],
            "environmentVariables": environment,
            "userLimits": {},
            "sharedObjects": [],
        })
    }
}
