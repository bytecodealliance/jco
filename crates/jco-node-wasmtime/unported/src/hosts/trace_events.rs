//! `jco:node/trace-events`: category sets a guest enables, and the trace file they produce.
//!
//! Jco's Node provider turns on V8 and Node's own trace agent, so its events describe that
//! runtime. A Rust host has neither, so the events recorded here are the plugin's own: calls
//! other `jco:node` hosts report through [`Tracing::record`] while their category is enabled.
//! They are written, in the Trace Event Format Node uses, to `node_trace.1.log` in the guest's
//! working directory once the last session stops.
//!
//! Writing that file is file access, so it takes the `fs` grant as well; without it tracing
//! works as far as the guest can tell and leaves nothing behind.

use std::{
    collections::{BTreeSet, HashMap},
    time::Instant,
};

use serde_json::json;
use wash_runtime::wasmtime::{self, component::Resource};

use crate::{
    bindings::jco::node::trace_events::{Error, Host, HostTraceSession, TraceSession},
    errno::NodeError,
    hosts::{process, require},
    limits::TraceEventsLimits,
    plugin::NodeView,
    state::{Capability, lock},
};

type TraceResult<T> = wasmtime::Result<Result<T, Error>>;

struct Event {
    category: String,
    name: String,
    at_micros: u128,
}

/// One instance's enabled categories and the events captured under them.
#[derive(Default)]
pub(crate) struct Tracing {
    next: u32,
    /// Running sessions and the categories each owns.
    sessions: HashMap<u32, Vec<String>>,
    /// Everything recorded so far, kept across sessions because the log is rewritten whole.
    events: Vec<Event>,
}

impl Tracing {
    fn enabled(&self) -> BTreeSet<&str> {
        self.sessions.values().flatten().map(String::as_str).collect()
    }

    /// Note a host call under `category`, if a session has that category enabled and the log
    /// has room.
    pub(crate) fn record(&mut self, started: Instant, category: &str, name: &str, limits: &TraceEventsLimits) {
        let room = self.events.len() < limits.max_events;
        if room && self.sessions.values().flatten().any(|enabled| enabled == category) {
            self.events.push(Event {
                category: category.to_owned(),
                name: name.to_owned(),
                at_micros: started.elapsed().as_micros(),
            });
        }
    }

    /// Begin a session; `None` when the instance has its fill of them or the list is too long.
    fn start(&mut self, categories: Vec<String>, limits: &TraceEventsLimits) -> Option<u32> {
        let length: usize = categories.iter().map(String::len).sum();
        if self.sessions.len() >= limits.max_sessions || length > limits.max_categories {
            return None;
        }
        self.next += 1;
        self.sessions.insert(self.next, categories);
        Some(self.next)
    }

    /// End a session. When it was the last one running, the log to write.
    fn stop(&mut self, session: u32) -> Option<Vec<u8>> {
        if self.sessions.remove(&session).is_none() || !self.sessions.is_empty() {
            return None;
        }
        // Node's writer creates the file with the first flush and appends afterwards; one file
        // per instance is rewritten whole here, which reads the same.
        let pid = std::process::id();
        let mut events = vec![json!({
            "pid": pid, "tid": pid, "ts": 0, "tts": 0, "ph": "M", "cat": "__metadata",
            "name": "process_name", "dur": 0, "tdur": 0, "args": { "name": "node" },
        })];
        events.extend(self.events.iter().map(|event| {
            json!({
                "pid": pid, "tid": pid, "ts": event.at_micros as u64, "tts": 0, "ph": "X",
                "cat": event.category, "name": event.name, "dur": 0, "tdur": 0, "args": {},
            })
        }));
        Some(json!({ "traceEvents": events }).to_string().into_bytes())
    }
}

crate::node_error_from!(Error {});

impl NodeView<'_> {
    async fn stop_session(&mut self, session: u32) -> wasmtime::Result<()> {
        // The lock is let go before the file is written.
        let log = lock(&self.node.tracing).stop(session);
        if let Some(log) = log
            && self.node.allows(Capability::Fs)
        {
            // Tracing must never fail the guest's work, so a file that cannot be written is
            // skipped, as is one whose directory the instance may not write to.
            let path = self.node.guest_path("node_trace.1.log");
            let _ = process::create_file(&self.node, path, log).await?;
        }
        Ok(())
    }
}

impl HostTraceSession for NodeView<'_> {
    async fn start(&mut self, categories: Vec<String>) -> TraceResult<Resource<TraceSession>> {
        require!(self, Capability::TraceEvents);
        let limits = &self.node.limits.trace_events;
        let Some(session) = lock(&self.node.tracing).start(categories, limits) else {
            let message = format!(
                "At most {} tracing sessions may be enabled at once, each with up to {} bytes of category names",
                limits.max_sessions, limits.max_categories
            );
            return Ok(Err(NodeError::coded("RangeError", "ERR_OUT_OF_RANGE", message).into()));
        };
        Ok(Ok(Resource::new_own(session)))
    }

    async fn stop(&mut self, self_: Resource<TraceSession>) -> TraceResult<()> {
        require!(self, Capability::TraceEvents);
        self.stop_session(self_.rep()).await?;
        Ok(Ok(()))
    }

    async fn drop(&mut self, rep: Resource<TraceSession>) -> wasmtime::Result<()> {
        self.stop_session(rep.rep()).await
    }
}

impl Host for NodeView<'_> {
    async fn release(&mut self, session: Resource<TraceSession>) -> wasmtime::Result<()> {
        self.stop_session(session.rep()).await
    }

    async fn get_enabled_categories(&mut self) -> TraceResult<Option<String>> {
        require!(self, Capability::TraceEvents);
        let tracing = lock(&self.node.tracing);
        let categories: Vec<&str> = tracing.enabled().into_iter().collect();
        Ok(Ok((!categories.is_empty()).then(|| categories.join(","))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn categories_are_a_sorted_union_released_per_owner() {
        let limits = TraceEventsLimits::default();
        let mut tracing = Tracing::default();
        let first = tracing.start(vec!["b".into(), "a".into(), "a".into()], &limits).unwrap();
        let second = tracing.start(vec!["a".into()], &limits).unwrap();
        assert_eq!(tracing.enabled().into_iter().collect::<Vec<_>>(), ["a", "b"]);

        // Only the last session to stop produces the log, and stopping twice produces nothing.
        assert_eq!(tracing.stop(first), None);
        assert_eq!(tracing.enabled().into_iter().collect::<Vec<_>>(), ["a"]);
        tracing.record(Instant::now(), "a", "open", &limits);
        tracing.record(Instant::now(), "b", "not enabled any more", &limits);
        let written: serde_json::Value = serde_json::from_slice(&tracing.stop(second).unwrap()).unwrap();
        assert_eq!(written["traceEvents"].as_array().unwrap().len(), 2);
        assert_eq!(written["traceEvents"][1]["cat"], "a");
        assert_eq!(tracing.stop(second), None);
    }

    #[test]
    fn the_log_and_the_sessions_are_bounded() {
        let limits = TraceEventsLimits { max_events: 20, max_sessions: 4, max_categories: 16 };
        let mut tracing = Tracing::default();
        let sessions: Vec<u32> = (0..4).map(|_| tracing.start(vec!["a".into()], &limits).unwrap()).collect();
        assert_eq!(tracing.start(vec!["a".into()], &limits), None);
        assert_eq!(Tracing::default().start(vec!["x".repeat(17)], &limits), None);
        for _ in 0..30 {
            tracing.record(Instant::now(), "a", "existsSync", &limits);
        }
        assert_eq!(tracing.events.len(), 20);

        // Stopping one makes room for another.
        tracing.stop(sessions[0]);
        assert!(tracing.start(Vec::new(), &limits).is_some());
    }
}
