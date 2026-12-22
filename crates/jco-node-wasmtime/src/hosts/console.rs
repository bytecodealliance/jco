//! `jco:node/console`: the guest's `console` writes to the component's own WASI stdout and
//! stderr, so whatever the embedder did with those streams (inherit, capture, redirect) applies.

use bytes::Bytes;
use wasmtime_wasi::{
    cli::WasiCliCtxView,
    p2::{
        StreamError,
        bindings::cli::{environment, stderr, stdout, terminal_stderr, terminal_stdout},
    },
};

use crate::{
    NodeCtxView,
    bindings::jco::node::console::{Host, OutputDestination},
    hosts::color::{color_depth, forced},
    state::Capability,
};

impl NodeCtxView<'_> {
    pub(crate) fn cli(&mut self) -> WasiCliCtxView<'_> {
        WasiCliCtxView { ctx: self.wasi.cli(), table: self.table }
    }

    /// Write all of `data` to one of the component's standard streams.
    pub(crate) async fn write_stdio(&mut self, destination: OutputDestination, data: Vec<u8>) -> wasmtime::Result<()> {
        let stream = match destination {
            OutputDestination::Stdout => stdout::Host::get_stdout(&mut self.cli())?,
            OutputDestination::Stderr => stderr::Host::get_stderr(&mut self.cli())?,
        };
        let written = self.table.get_mut(&stream)?.blocking_write_and_flush(Bytes::from(data)).await;
        self.table.delete(stream)?;
        match written {
            Err(StreamError::Trap(error)) => Err(error),
            // A closed or failed stream is not a guest fault: Node's console ignores it too.
            Ok(()) | Err(StreamError::Closed | StreamError::LastOperationFailed(_)) => Ok(()),
        }
    }

    pub(crate) fn stdio_is_terminal(&mut self, destination: OutputDestination) -> wasmtime::Result<bool> {
        Ok(match destination {
            OutputDestination::Stdout => match terminal_stdout::Host::get_terminal_stdout(&mut self.cli())? {
                Some(terminal) => {
                    self.table.delete(terminal)?;
                    true
                }
                None => false,
            },
            OutputDestination::Stderr => match terminal_stderr::Host::get_terminal_stderr(&mut self.cli())? {
                Some(terminal) => {
                    self.table.delete(terminal)?;
                    true
                }
                None => false,
            },
        })
    }
}

impl Host for NodeCtxView<'_> {
    async fn write(&mut self, destination: OutputDestination, value: String) -> wasmtime::Result<()> {
        self.ctx.grants.require(Capability::Console)?;
        self.write_stdio(destination, value.into_bytes()).await
    }

    async fn is_terminal(&mut self, destination: OutputDestination) -> wasmtime::Result<bool> {
        self.ctx.grants.require(Capability::Console)?;
        self.stdio_is_terminal(destination)
    }

    async fn color_depth(&mut self, destination: OutputDestination) -> wasmtime::Result<u8> {
        self.ctx.grants.require(Capability::Console)?;
        let environment = environment::Host::get_environment(&mut self.cli())?.into_iter().collect();
        let is_terminal = self.stdio_is_terminal(destination)?;
        // Node has no `getColorDepth` on a stream that is not a terminal, but honors a forced depth.
        Ok(if is_terminal || forced(&environment) { color_depth(&environment) } else { 1 })
    }
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;
    use tokio::io::AsyncWrite;
    use wasmtime::component::ResourceTable;
    use wasmtime_wasi::{
        WasiCtx,
        cli::{IsTerminal, StdoutStream},
        p2::{OutputStream, Pollable, StreamError},
    };

    use super::*;
    use crate::NodeCtx;

    /// A terminal whose writes end in the error `failure` makes.
    #[derive(Clone)]
    struct Terminal {
        failure: fn() -> StreamError,
    }

    impl IsTerminal for Terminal {
        fn is_terminal(&self) -> bool {
            true
        }
    }

    impl StdoutStream for Terminal {
        fn async_stream(&self) -> Box<dyn AsyncWrite + Send + Sync> {
            Box::new(tokio::io::sink())
        }

        fn p2_stream(&self) -> Box<dyn OutputStream> {
            Box::new(self.clone())
        }
    }

    #[async_trait::async_trait]
    impl Pollable for Terminal {
        async fn ready(&mut self) {}
    }

    impl OutputStream for Terminal {
        fn write(&mut self, _bytes: Bytes) -> Result<(), StreamError> {
            Err((self.failure)())
        }

        fn flush(&mut self) -> Result<(), StreamError> {
            Ok(())
        }

        fn check_write(&mut self) -> Result<usize, StreamError> {
            Ok(1024)
        }
    }

    /// Write to the terminal and read its color depth, as a guest with `environment` would.
    async fn call(failure: fn() -> StreamError, environment: &[(&str, &str)]) -> (wasmtime::Result<()>, u8) {
        let mut wasi = WasiCtx::builder().stdout(Terminal { failure }).envs(environment).build();
        let mut ctx = NodeCtx::new([Capability::Console].into_iter().collect());
        let mut table = ResourceTable::new();
        let mut view = NodeCtxView { ctx: &mut ctx, wasi: &mut wasi, table: &mut table };
        let written = view.write(OutputDestination::Stdout, "text".into()).await;
        (written, view.color_depth(OutputDestination::Stdout).await.unwrap())
    }

    #[tokio::test]
    async fn only_a_trap_fails_a_write() {
        assert!(call(|| StreamError::Closed, &[]).await.0.is_ok());
        assert!(call(|| StreamError::LastOperationFailed(wasmtime::Error::msg("full")), &[]).await.0.is_ok());
        let error = call(|| StreamError::trap("broken stream"), &[]).await.0.unwrap_err();
        assert!(format!("{error:?}").contains("broken stream"), "{error:?}");
    }

    #[tokio::test]
    async fn color_depth_reads_the_guests_wasi_environment() {
        assert_eq!(call(|| StreamError::Closed, &[]).await.1, 1);
        assert_eq!(call(|| StreamError::Closed, &[("TERM", "xterm-256color")]).await.1, 8);
    }
}
