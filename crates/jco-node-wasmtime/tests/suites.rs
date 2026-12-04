//! Run Jco conformance fixtures with the runner built by Cargo.

#![cfg(unix)]

use std::{path::Path, process::Command};

/// The runner under test, built by Cargo alongside this test.
const RUNNER: &str = env!("CARGO_BIN_EXE_jco-node-run");

/// Run `command` in the crate directory, and fail the test with `hint` unless it succeeds.
fn run(command: &mut Command, hint: &str) {
    let status = command
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .status()
        .unwrap_or_else(|error| panic!("could not start {command:?} ({error}): {hint}"));
    assert!(status.success(), "{command:?} ended with {status}: {hint}");
}

/// Run the Vitest suite in `directory` against [`RUNNER`].
fn vitest(directory: &str) {
    let vitest = Path::new(env!("CARGO_MANIFEST_DIR")).join("node_modules/.bin/vitest");
    if !vitest.exists() {
        run(Command::new("npm").args(["ci", "--no-audit", "--no-fund"]), "the suites need Node.js and npm");
    }
    run(
        Command::new(vitest).args(["run", directory]).env("JCO_NODE_RUN", RUNNER),
        "see Vitest's report above; the suites need JCO_DIR to name a built Jco checkout",
    );
}

#[test]
fn conformance() {
    vitest("tests/conformance");
}
