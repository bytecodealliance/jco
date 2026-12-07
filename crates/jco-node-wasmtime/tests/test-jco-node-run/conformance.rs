//! Componentize and run Jco's Node fixtures through Vitest.

use std::{path::Path, process::Command};

use anyhow::{Context as _, ensure};

/// Run a command from the crate directory and explain how to diagnose a failure.
fn checked(command: &mut Command, hint: &str) -> anyhow::Result<()> {
    let status = command
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .status()
        .with_context(|| format!("could not start {command:?}: {hint}"))?;
    ensure!(status.success(), "{command:?} ended with {status}: {hint}");
    Ok(())
}

/// Start Vitest with the path to this test executable for its guest subprocesses.
pub(crate) fn run() -> anyhow::Result<()> {
    let vitest = Path::new(env!("CARGO_MANIFEST_DIR")).join("node_modules/.bin/vitest");
    if !vitest.exists() {
        checked(Command::new("npm").args(["ci", "--no-audit", "--no-fund"]), "the suite needs Node.js and npm")?;
    }
    let runner = std::env::current_exe().context("locating the test runner executable")?;
    checked(
        Command::new(vitest).arg("run").env("JCO_NODE_TEST_RUNNER", runner),
        "see Vitest's report above; the suite needs JCO_DIR to name a built Jco checkout",
    )
}
