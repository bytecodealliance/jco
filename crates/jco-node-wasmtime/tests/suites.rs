//! Runs the Vitest suites as part of `cargo test`: Jco's fixtures (`tests/conformance`) and
//! Jco's examples (`tests/examples`), each driving the `jco-node-run` binary Cargo built for
//! this test run.
//!
//! They need Node.js with npm, and a Jco checkout with `packages/jco` built, named by `JCO_DIR`
//! (default: a `jco` directory beside this repository). Without those the tests fail and say
//! what is missing, so a green `cargo test` always means the conformance suite ran.
//!
//! The example suite is ignored by default (`cargo test -- --include-ignored` runs it): at the
//! Jco commit this crate's WIT is vendored from, the examples keep an older snapshot of
//! `jco:node@0.1.0` in their `wit/deps` than Jco itself implements, so their components do not
//! link against this host.
//!
//! Vitest's own output is not captured, so progress shows as it happens. To run part of a suite,
//! call Vitest directly after a `cargo build`: `npx vitest run tests/conformance/http.test.mjs`.
#![cfg(unix)]

use std::{
    path::Path,
    process::Command,
    sync::{Mutex, PoisonError},
};

/// The runner under test, built by Cargo alongside this test.
const RUNNER: &str = env!("CARGO_BIN_EXE_jco-node-run");

/// One suite at a time: each already runs its tests concurrently and fills the machine.
static ONE_SUITE: Mutex<()> = Mutex::new(());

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
    let _one = ONE_SUITE.lock().unwrap_or_else(PoisonError::into_inner);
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

#[test]
#[ignore = "Jco's examples carry an older jco:node@0.1.0 than the Jco commit this crate vendors"]
fn examples() {
    vitest("tests/examples");
}
