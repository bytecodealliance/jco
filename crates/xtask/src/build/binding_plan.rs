//! Build the no-WASI decoder independently of the full transpiler.
use std::{
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};
use js_component_bindgen::{TranspileConfig, TranspileOpts, transpile_with_config};
use wit_component::ComponentEncoder;
use xshell::{Shell, cmd};

pub(crate) fn build(release: bool, output: &Path) -> Result<()> {
    let shell = Shell::new()?;
    let target = PathBuf::from(
        std::env::var_os("CARGO_TARGET_DIR")
            .unwrap_or_else(|| super::WORKSPACE_DIR.join("target").into_os_string()),
    );
    let profile = if release { "release" } else { "dev" };
    cmd!(shell, "cargo build --locked -p binding-plan-decoder --target wasm32-unknown-unknown --target-dir {target} --profile {profile}").run()?;
    let directory = if release { "release" } else { "debug" };
    let module = fs::read(
        target
            .join("wasm32-unknown-unknown")
            .join(directory)
            .join("binding_plan_decoder.wasm"),
    )?;
    let mut encoder = ComponentEncoder::default();
    encoder.validate(true).module(&module)?;
    let binary = encoder.encode()?;
    let config = TranspileConfig::builder()
        .opts(TranspileOpts {
            name: "binding-plan-decoder".into(),
            base64_cutoff: 5000,
            multi_memory: true,
            ..Default::default()
        })
        .cm_runtime_es_module("@bytecodealliance/jco-cm-runtime".into())
        .perf_sync_fast_path(true)
        .build();
    let result =
        transpile_with_config(&binary, config).context("generating streaming decoder bindings")?;
    for (file, bytes) in result.files {
        let path = output.join(file);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, bytes)?;
    }
    Ok(())
}
