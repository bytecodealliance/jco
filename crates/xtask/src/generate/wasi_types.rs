use anyhow::{Context as _, Result, anyhow};
use std::fs;
use std::path::Path;

use js_component_bindgen::wit_parser_262::{generate_types_with_config, wit_parser::Resolve};
use js_component_bindgen::{BindingsMode, TranspileConfig, TranspileOpts, TypeGenerationConfig};

use crate::WasiVersion;

/// Generate the types of a WASI shim from the WIT vendored in its package,
/// which `cargo xtask update-wasi` maintains.
pub(crate) fn run(version: WasiVersion) -> Result<()> {
    let shim = version.shim_dir();
    let wit_path = shim.join("wit");
    let target_path = shim.join("types");

    for world in version.worlds() {
        let name = world.replace([':', '/'], "-");

        let mut resolve = Resolve::default();
        resolve
            .push_dir(&wit_path)
            .with_context(|| format!("failed to load WIT from [{}]", wit_path.display()))?;

        let (package_name, world_name) = world
            .split_once('/')
            .ok_or_else(|| anyhow!("invalid world: {world}"))?;

        let (_, package) = resolve
            .package_names
            .iter()
            .find(|(name, _)| format!("{}:{}", name.namespace, name.name) == package_name)
            .ok_or_else(|| anyhow!("package not found for {world}"))?;

        let world = resolve.select_world(&[*package], Some(world_name))?;

        let opts = TranspileOpts::builder()
            .name("component".into())
            .import_bindings(BindingsMode::Js)
            .no_namespaced_exports(true)
            .build();
        // The shims publish one declaration file per interface, as the CLI does by default.
        let config = TranspileConfig::builder()
            .opts(opts)
            .type_generation(
                TypeGenerationConfig::builder()
                    .nominal_resources(false)
                    .async_imports_may_return_sync(false)
                    .typed_error_classes(false)
                    .separate_interface_types(false)
                    .build(),
            )
            .build();

        for (filename, contents) in generate_types_with_config(&name, resolve, world, config)? {
            write(&target_path.join(filename), &contents)?;
        }
    }

    Ok(())
}

fn write(path: &Path, contents: &[u8]) -> Result<()> {
    let parent = path.parent().expect("invalid target path");
    fs::create_dir_all(parent)?;
    fs::write(path, contents).with_context(|| format!("failed to write [{}]", path.display()))
}
