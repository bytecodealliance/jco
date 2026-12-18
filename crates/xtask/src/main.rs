use std::path::{Path, PathBuf};

use semver::Version;
use structopt::StructOpt;

mod build;
mod embedded_runtime;
mod generate;
mod preview1_adapters;
mod sync_wast_fixtures;
mod test;
mod update_wasi;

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
    /// Update the embedded Component Model runtime and CLI import preset in js-component-bindgen
    UpdateEmbeddedRuntime {
        /// Check for stale generated files without updating them
        #[structopt(long)]
        check: bool,
    },
    /// Narrow the worlds embedded in the vendored Preview 1 adapters to the interfaces they import
    UpdatePreview1Adapters {
        /// Check that the adapters are already narrowed without updating them
        #[structopt(long)]
        check: bool,
    },
    /// Update a WASI shim to the WIT of a WASI release and regenerate its types
    UpdateWasi {
        #[structopt(subcommand)]
        preview: UpdateWasi,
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

#[derive(StructOpt)]
enum UpdateWasi {
    /// Update preview2-shim
    Preview2 {
        /// WASI release, such as 0.2.12
        version: Version,
    },
    /// Update preview3-shim
    Preview3 {
        /// WASI release, such as 0.3.0
        version: Version,
    },
}

impl WasiVersion {
    /// Directory of the shim package that implements this version.
    fn shim_dir(&self) -> PathBuf {
        let name = match self {
            Self::Preview2 => "preview2-shim",
            Self::Preview3 => "preview3-shim",
        };
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages")
            .join(name)
    }

    /// Worlds whose interfaces the shim implements.
    fn worlds(&self) -> &'static [&'static str] {
        match self {
            Self::Preview2 => &["wasi:http/proxy", "wasi:cli/command"],
            Self::Preview3 => &["wasi:http/service", "wasi:cli/command"],
        }
    }

    /// Minor version of the matching `0.x` WASI releases.
    fn minor(&self) -> u64 {
        match self {
            Self::Preview2 => 2,
            Self::Preview3 => 3,
        }
    }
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
        Cmd::BuildTestComponents => {
            build::test_components::run()?;
            Ok(())
        }
        Cmd::BuildWastFixture { path } => {
            build::wast_fixtures::run(&path)?;
            Ok(())
        }
        Cmd::UpdateEmbeddedRuntime { check } => embedded_runtime::run(check),
        Cmd::UpdatePreview1Adapters { check } => preview1_adapters::run(check),
        Cmd::UpdateWasi { preview } => match preview {
            UpdateWasi::Preview2 { version } => update_wasi::run(WasiVersion::Preview2, &version),
            UpdateWasi::Preview3 { version } => update_wasi::run(WasiVersion::Preview3, &version),
        },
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
