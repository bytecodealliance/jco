//! `process.kill`: which signals a guest may send, to whom, and what they come to.

use super::{Error, syscall_error};
use crate::{
    bindings::jco::node::process::Signal,
    errno::{self, NodeError},
    state::NodeInstance,
};

/// The highest signal number the kernel knows; anything else is `EINVAL`.
const SIGNAL_MAX: i32 = 64;

/// Signal names and numbers, shared with `os.constants.signals`.
pub(crate) fn signal_number(signal: &Signal) -> Result<i32, Error> {
    match signal {
        Signal::Number(number) => Ok(*number),
        Signal::Name(name) => errno::signal_number(name).ok_or_else(|| {
            NodeError::coded("TypeError", "ERR_UNKNOWN_SIGNAL", format!("Unknown signal: {name}")).into()
        }),
    }
}

/// What a signal the guest sent comes to.
#[derive(Debug, PartialEq)]
pub(super) enum Signalled {
    /// Delivered, or nothing to deliver: `process.kill` returns `true`.
    Done,
    /// The guest signalled itself and ends with this status.
    Ends(i32),
}

/// `process.kill`: the guest may signal itself and the cluster workers it forked, nothing else.
/// Every other pid is refused alike, whether or not a process has it, so not even signal 0 tells
/// the guest what runs on the host.
pub(super) fn kill(node: &NodeInstance, pid: i32, signal: &Signal) -> Result<Signalled, Error> {
    let number = signal_number(signal)?;
    if !(0..=SIGNAL_MAX).contains(&number) {
        return Err(syscall_error(libc::EINVAL, "kill"));
    }
    // Pid 0 is the caller's process group, which for a guest is itself.
    let own = pid == 0 || u32::try_from(pid).is_ok_and(|pid| pid == std::process::id());
    if !own {
        return match u32::try_from(pid) {
            Ok(pid) if node.cluster.signal_process(pid, number) => Ok(Signalled::Done),
            _ => Err(syscall_error(libc::EPERM, "kill")),
        };
    }
    Ok(match number {
        // Signal 0 only asks whether the process exists and may be signalled.
        0 => Signalled::Done,
        // Ignored unless handled, in Node as anywhere. A stop is dropped too: nothing could
        // resume the instance afterwards.
        libc::SIGCHLD | libc::SIGCONT | libc::SIGURG | libc::SIGWINCH => Signalled::Done,
        libc::SIGSTOP | libc::SIGTSTP | libc::SIGTTIN | libc::SIGTTOU => Signalled::Done,
        // Anything else ends the guest the way an unhandled signal ends a process, with the
        // shell's 128+n status, and leaves the host standing.
        _ => Signalled::Ends(128 + number),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{paths::FsRoots, state::InstanceTemplate};

    #[test]
    fn a_guest_signals_itself_and_nothing_else() {
        let node = NodeInstance::new(&InstanceTemplate::default(), FsRoots::default());
        let own = std::process::id() as i32;
        let name = |name: &str| Signal::Name(name.into());
        assert_eq!(kill(&node, own, &name("SIGTERM")).unwrap(), Signalled::Ends(128 + libc::SIGTERM));
        assert_eq!(kill(&node, 0, &Signal::Number(9)).unwrap(), Signalled::Ends(137));
        assert_eq!(kill(&node, own, &Signal::Number(0)).unwrap(), Signalled::Done);

        // Signals a process ignores by default do not end the guest either.
        for ignored in ["SIGWINCH", "SIGCHLD", "SIGCONT", "SIGURG", "SIGSTOP"] {
            assert_eq!(kill(&node, own, &name(ignored)).unwrap(), Signalled::Done, "{ignored}");
        }

        // No such signal: refused, where `128 + number` used to overflow.
        for number in [i32::MAX, 65, -1, i32::MIN] {
            let error = kill(&node, own, &Signal::Number(number)).unwrap_err();
            assert_eq!(error.code.as_deref(), Some("EINVAL"), "{number}");
        }

        // Other processes are refused alike, existing (1, the parent) or not, probe or signal.
        let parent = std::os::unix::process::parent_id() as i32;
        for pid in [1, parent, -1, -own, i32::MAX] {
            for number in [0, libc::SIGTERM] {
                let error = kill(&node, pid, &Signal::Number(number)).unwrap_err();
                assert_eq!(error.code.as_deref(), Some("EPERM"), "{pid} {number}");
            }
        }
    }

    #[test]
    fn signals_resolve_by_name_and_reject_unknown_ones() {
        assert_eq!(signal_number(&Signal::Name("SIGTERM".into())).unwrap(), libc::SIGTERM);
        let error = signal_number(&Signal::Name("JCO_BAD_SIGNAL".into())).unwrap_err();
        assert_eq!(error.code.as_deref(), Some("ERR_UNKNOWN_SIGNAL"));
    }
}
