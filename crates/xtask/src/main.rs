use std::path::PathBuf;

use structopt::StructOpt;

mod build;
mod embedded_runtime;
mod generate;
mod sync_wast_fixtures;
mod test;

#[derive(StructOpt)]
enum Cmd {
    /// Build the project
    Build(Build),
    /// Run cargo tests
    Test(Platform),
    /// Generate code
    Generate(Generate),
    /// Build test components (i.e. `test-components` crate)
    BuildTestComponents,
    /// Build a single WAST fixture into a Wasm component and executable JS
    BuildWastFixture {
        /// Path to the given .wast file
        path: PathBuf,
    },
    /// Update the Component Model runtime embedded in js-component-bindgen
    /// from the jco-cm-runtime package
    UpdateEmbeddedRuntime {
        /// Check whether the embedded runtime differs without updating it
        #[structopt(long)]
        check: bool,
    },
    /// Synchronize vendored WAST fixtures with their pinned upstream revisions
    SyncWastFixtures {
        /// Check for drift without updating local fixture files
        #[structopt(long)]
        check: bool,
    },
}

#[derive(StructOpt)]
enum Platform {
    /// Test on Node.js
    Node,
    /// Test on Deno
    Deno,
}

#[derive(StructOpt)]
enum Build {
    /// Build the standalone streaming decoder and its browser bindings.
    BindingPlanDecoder { output: PathBuf },
    /// Build the project and copy the components
    Debug,
    /// Build the project for release and copy the components
    Release,
}

#[derive(StructOpt)]
enum Generate {
    /// Generate WASI conformance tests from Wasmtime
    Tests(WasiVersion),
    /// Generate the WASI types
    WasiTypes(WasiVersion),
    /// Generate WebIDL tests
    WebidlTests,
}

#[derive(StructOpt)]
pub(crate) enum WasiVersion {
    /// Wasi Preview 2 version
    Preview2,
    /// Wasi Preview 3 version
    Preview3,
}

fn main() -> anyhow::Result<()> {
    match Cmd::from_args() {
        Cmd::Build(Build::Debug) => {
            build::workspace::run(false)?;
            build::jco::run(false)?;
            Ok(())
        }
        Cmd::Build(Build::Release) => {
            build::workspace::run(true)?;
            build::jco::run(true)?;
            Ok(())
        }
        Cmd::Build(Build::BindingPlanDecoder { output }) => {
            build::binding_plan::build(true, &output)
        }
        Cmd::BuildTestComponents => {
            build::test_components::run()?;
            Ok(())
        }
        Cmd::BuildWastFixture { path } => {
            build::wast_fixtures::run(&path)?;
            Ok(())
        }
        Cmd::UpdateEmbeddedRuntime { check } => embedded_runtime::run(check),
        Cmd::SyncWastFixtures { check } => sync_wast_fixtures::run(check),
        Cmd::Test(Platform::Node) => test::run(false),
        Cmd::Test(Platform::Deno) => test::run(true),
        Cmd::Generate(Generate::WebidlTests) => generate::webidl_tests::run(),
        Cmd::Generate(Generate::WasiTypes(ver)) => generate::wasi_types::run(ver),
        Cmd::Generate(Generate::Tests(WasiVersion::Preview2)) => generate::preview2_tests::run(),
        Cmd::Generate(Generate::Tests(WasiVersion::Preview3)) => {
            unimplemented!("Wasi Preview 3 tests are not implemented yet")
        }
    }
}
