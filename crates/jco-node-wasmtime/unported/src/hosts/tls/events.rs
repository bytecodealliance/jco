//! `jco:node/tls-callbacks` events, queued for the guest as [`Job::Tls`] in the order they happen.

use super::wire::{Value, error_with};
use crate::{
    callbacks::{Closed, Job, JobSender, TlsEvent},
    errno::NodeError,
};

/// Queues events for one socket or server.
#[derive(Clone)]
pub(crate) struct Events {
    target: u32,
    jobs: JobSender,
}

impl Events {
    pub(crate) fn new(target: u32, jobs: JobSender) -> Self {
        Self { target, jobs }
    }

    /// Queue an event the guest's own call caused, or a socket's last words. Never waits.
    pub(crate) fn send(&self, name: &str, value: Value) {
        let _ = self.jobs.send(self.event(name, value, Vec::new()));
    }

    /// Queue an event a peer or a clock caused, waiting for room in the instance's backlog: a
    /// peer that sends or connects faster than the guest keeps up with is slowed down rather
    /// than buffered without limit.
    pub(crate) async fn deliver(&self, name: &str, value: Value, data: Vec<u8>) -> Result<(), Closed> {
        self.jobs.deliver(self.event(name, value, data)).await
    }

    /// A socket's end by failure: `error`, then `close` saying so.
    pub(crate) fn fail(&self, failure: NodeError) {
        self.send("error", error_value(failure));
        self.send("close", Value::Bool(true));
    }

    fn event(&self, name: &str, value: Value, data: Vec<u8>) -> Job {
        Job::Tls(TlsEvent { target: self.target, name: name.into(), value: value.encode(), data })
    }
}

/// A Node error as the wire carries it to the guest.
pub(crate) fn error_value(failure: NodeError) -> Value {
    let errno = failure.errno.map_or(Value::Undefined, |number| Value::Number(number as f64));
    let mut value = error_with(
        failure.code.as_deref(),
        failure.message,
        [
            ("errno", errno),
            ("syscall", failure.syscall.into()),
            ("hostname", failure.hostname.into()),
            ("address", failure.address.into()),
            ("port", failure.port.into()),
        ],
    );
    if let Value::Error(name, _) = &mut value {
        *name = failure.name;
    }
    value
}
