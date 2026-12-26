use std::{borrow::Cow, collections::BTreeMap, path::PathBuf};

use anyhow::{Context as _, Result};

use js_component_bindgen::wit_parser_262::wit_component::{self, DecodedWasm, WitPrinter};
use js_component_bindgen::wit_parser_262::wit_parser::{Resolve, UnresolvedPackageGroup};
use js_component_bindgen::{
    TranspileConfig, transpile_with_diagnostics, transpile_with_input_ranges,
};

/// Calls [`write!`] with the passed arguments and unwraps the result.
///
/// Useful for writing to things with infallible `Write` implementations like
/// `Source` and `String`.
///
/// [`write!`]: std::write
#[macro_export]
macro_rules! uwrite {
    ($dst:expr, $($arg:tt)*) => {
        write!($dst, $($arg)*).unwrap()
    };
}

/// Calls [`writeln!`] with the passed arguments and unwraps the result.
///
/// Useful for writing to things with infallible `Write` implementations like
/// `Source` and `String`.
///
/// [`writeln!`]: std::writeln
#[macro_export]
macro_rules! uwriteln {
    ($dst:expr, $($arg:tt)*) => {
        writeln!($dst, $($arg)*).unwrap()
    };
}

mod bindings {
    //! Generated WIT bindings that govern the accessible functionality
    //! of the js-component-bindgen Wasm component used by Jco

    use super::JsComponentBindgenComponent;
    wit_bindgen::generate!({
        world: "js-component-bindgen",
        // The parity test reads the options captured at the JavaScript/Wasm boundary.
        additional_type_attributes: {
            "js-component-bindgen/generate-options": [#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]],
            "js-component-bindgen/instantiation-mode": [#[cfg_attr(test, derive(serde::Deserialize), serde(tag = "tag", rename_all = "lowercase"))]],
            "js-component-bindgen/bindings-mode": [#[cfg_attr(test, derive(serde::Deserialize), serde(tag = "tag", rename_all = "kebab-case"))]],
            "js-component-bindgen/async-mode": [#[cfg_attr(test, derive(serde::Deserialize), serde(tag = "tag", content = "val", rename_all = "lowercase"))]],
            "js-component-bindgen/async-imports-exports": [#[cfg_attr(test, derive(serde::Deserialize))]],
            "js-component-bindgen/runtime-target": [#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "lowercase"))]],
            "js-component-bindgen/runtime-profile": [#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "lowercase"))]],
        }
    });
    export!(JsComponentBindgenComponent);
}
use bindings::exports::local::js_component_bindgen::scripts::{
    self, ScriptComponentOpts, ScriptEngineBackend, ScriptEngineWitInput, ScriptEngineWorld,
};
use bindings::{
    AsyncImportsExports, AsyncMode, BindingsMode, EnabledFeatureSet, ExportType, GenerateOptions,
    InputRange, InstantiationMode, PackageMismatch, RuntimeProfile, Transpiled,
    TypeGenerationOptions, UnpackError, Wit,
};

/// Implementation of the `js-component-bindgen` world
struct JsComponentBindgenComponent;

impl bindings::Guest for JsComponentBindgenComponent {
    fn generate(component: Vec<u8>, options: GenerateOptions) -> Result<Transpiled, String> {
        let parsed = wat::parse_bytes(&component).map_err(|e| format!("{e}"))?;
        // Files that are ranges of a binary input are returned as those ranges,
        // which the caller holds. WAT input is not the binary those ranges index.
        let (output, input_files, diagnostics) = match parsed {
            Cow::Borrowed(binary) => transpile_with_input_ranges(binary, options.into()),
            Cow::Owned(binary) => transpile_with_diagnostics(&binary, options.into())
                .map(|(output, diagnostics)| (output, Vec::new(), diagnostics)),
        }
        .map_err(|e| format!("{e:?}"))?;
        let input_files = input_files
            .into_iter()
            .map(|(name, range)| {
                let offset = u32::try_from(range.start).map_err(|e| format!("{e}"))?;
                let length = u32::try_from(range.len()).map_err(|e| format!("{e}"))?;
                Ok((name, InputRange { offset, length }))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let js_component_bindgen::Transpiled {
            files,
            imports,
            exports,
        } = output;

        Ok(Transpiled {
            files,
            imports,
            exports: exports
                .into_iter()
                .map(|(name, expt)| {
                    (
                        name,
                        match expt {
                            js_component_bindgen::ExportKind::LiftedFunction => {
                                ExportType::Function
                            }
                            js_component_bindgen::ExportKind::Instance => ExportType::Instance,
                            _ => panic!("Unexpected export type"),
                        },
                    )
                })
                .collect(),
            sync_fast_path_blocker: diagnostics.sync_fast_path_blocker,
            jspi_requirement: diagnostics.jspi_requirement,
            input_files,
        })
    }

    fn generate_types(
        name: String,
        opts: TypeGenerationOptions,
    ) -> Result<Vec<(String, Vec<u8>)>, String> {
        let mut resolve = Resolve::default();

        // Add features if specified
        match opts.features {
            Some(EnabledFeatureSet::List(ref features)) => {
                for f in features.iter() {
                    resolve.features.insert(f.to_string());
                }
            }
            Some(EnabledFeatureSet::All) => {
                resolve.all_features = true;
            }
            _ => {}
        }

        let ids = match opts.wit {
            Wit::Source(source) => resolve
                .push_str(format!("{name}.wit"), &source)
                .map_err(|e| e.to_string())?,
            Wit::Path(path) => {
                let path = PathBuf::from(path);
                if path.is_dir() {
                    resolve
                        .push_dir(&path)
                        .with_context(|| format!("reading WIT dir at [{}]", path.display()))
                        .map_err(|e| format!("{e:?}"))?
                        .0
                } else {
                    resolve
                        .push_file(&path)
                        .with_context(|| format!("reading WIT file at [{}]", path.display()))
                        .map_err(|e| format!("{e:?}"))?
                }
            }
            Wit::Binary(binary) => {
                let decoded = wit_component::decode(&binary)
                    .map_err(|e| format!("failed to decode binary WIT: {e:#}"))?;
                let (binary_resolve, package) = match decoded {
                    DecodedWasm::WitPackage(resolve, package) => (resolve, package),
                    DecodedWasm::Component(resolve, world) => {
                        let package = resolve.worlds[world]
                            .package
                            .ok_or_else(|| "component world has no package".to_string())?;
                        (resolve, package)
                    }
                };
                resolve = binary_resolve;
                package
            }
        };

        let world_string = opts.world.map(|world| world.to_string());
        let world = resolve
            .select_world(&[ids], world_string.as_deref())
            .map_err(|e| e.to_string())?;

        let type_generation = js_component_bindgen::TypeGenerationConfig::builder()
            .nominal_resources(opts.nominal_resources.unwrap_or(true))
            .async_imports_may_return_sync(opts.async_imports_may_return_sync.unwrap_or(true))
            .typed_error_classes(opts.typed_error_classes.unwrap_or(true))
            .separate_interface_types(opts.separate_interface_types.unwrap_or(true))
            .build();
        let call_tracking = opts.call_tracking.unwrap_or(false);
        let optional_result_payloads = opts.optional_result_payloads.unwrap_or(false);
        let opts = js_component_bindgen::TranspileOpts::builder()
            .name("component".into())
            .no_typescript(false)
            .nodejs_compat_disabled(false)
            .maybe_instantiation_mode(opts.instantiation.map(Into::into))
            .maybe_map(opts.map.map(|map| map.into_iter().collect()))
            .tla_compat(opts.tla_compat.unwrap_or(false))
            .valid_lifting_optimization(false)
            .base64_cutoff(0)
            .core_compression_cutoff(0)
            .tracing(false)
            .no_namespaced_exports(false)
            .multi_memory(false)
            .guest(opts.guest.unwrap_or(false))
            .maybe_async_mode(opts.async_mode.map(Into::into))
            .strict(opts.strict.unwrap_or(false))
            .flags_as_bigint(opts.flags_as_bigint.unwrap_or(false))
            .variants_inline_cases(opts.variants_inline_cases.unwrap_or(false))
            .use_namespace_objects(opts.use_namespace_objects.unwrap_or(false))
            .enum_values_screaming_snake_case(
                opts.enum_values_screaming_snake_case.unwrap_or(false),
            )
            .asmjs(false)
            .build();

        let files = js_component_bindgen::wit_parser_262::generate_types_with_config(
            &name,
            resolve,
            world,
            TranspileConfig::builder()
                .opts(opts)
                .call_tracking(call_tracking)
                .optional_result_payloads(optional_result_payloads)
                .type_generation(type_generation)
                .build(),
        )
        .with_context(|| format!("generating types for [{}]", name))
        .map_err(|e| format!("{e:?}"))?;

        Ok(files)
    }

    fn unpack_wit(
        expected: Option<String>,
        binary: Vec<u8>,
    ) -> Result<BTreeMap<String, String>, UnpackError> {
        let decoded =
            wit_component::decode(&binary).map_err(|e| UnpackError::InvalidWasm(e.to_string()))?;
        let (resolve, root) = match decoded {
            DecodedWasm::WitPackage(resolve, package) => (resolve, package),
            DecodedWasm::Component(_, _) => return Err(UnpackError::ComponentArtifact),
        };
        let root_name = &resolve.packages[root].name;
        if let Some(expected) = expected {
            let Some(parsed_expected) = parse_package_spec(&expected) else {
                return Err(UnpackError::InvalidPackageSpec(expected));
            };
            if root_name.to_string() != parsed_expected {
                return Err(UnpackError::PackageMismatch(PackageMismatch {
                    found: root_name.to_string(),
                    expected,
                }));
            }
        }

        resolve
            .packages
            .iter()
            .map(|(id, package)| {
                let mut printer = WitPrinter::default();
                printer
                    .print(&resolve, id, &[])
                    .map_err(|e| UnpackError::PrintError(e.to_string()))?;
                let path = if id == root {
                    "package.wit".to_string()
                } else {
                    format!(
                        "deps/{}/package.wit",
                        package.name.to_string().replace([':', '@'], "-")
                    )
                };
                Ok((path, printer.output.to_string()))
            })
            .collect()
    }
}

/// Implementation of the `local:js-component-bindgen/scripts` interface
impl scripts::Guest for JsComponentBindgenComponent {
    fn create_world(
        inputs: Vec<ScriptEngineWitInput>,
        backend: ScriptEngineBackend,
    ) -> Result<ScriptEngineWorld, String> {
        use js_component_bindgen::script;
        let inputs: Vec<script::WitInput> = inputs
            .into_iter()
            .map(|input| {
                script::WitInput::builder()
                    .path(input.path)
                    .maybe_world(input.world)
                    .build()
            })
            .collect();
        let backend = match backend {
            ScriptEngineBackend::Starlingmonkey => script::Backend::StarlingMonkey,
            ScriptEngineBackend::Quickjs => script::Backend::QuickJs,
        };
        let engine = script::engine_world(&inputs, backend).map_err(|e| format!("{e:#}"))?;
        Ok(ScriptEngineWorld {
            wit: engine.wit,
            world_name: engine.world_name,
            bootstrap: engine.bootstrap,
            imports: engine.imports,
            exports: engine.exports,
        })
    }

    fn create_component(opts: ScriptComponentOpts) -> Result<Vec<u8>, String> {
        use js_component_bindgen::script;
        script::script_component(
            &script::ScriptComponent::builder()
                .name(opts.name)
                .source(opts.source)
                .engine_world(opts.engine_world)
                .exports(opts.exports)
                .build(),
        )
        .map_err(|e| format!("{e:#}"))
    }
}

fn parse_package_spec(spec: &str) -> Option<String> {
    let source = format!("package {spec}; world validate {{}}");
    UnresolvedPackageGroup::parse("package-spec.wit", &source)
        .ok()
        .map(|group| group.main.name.to_string())
}

impl From<GenerateOptions> for TranspileConfig {
    fn from(options: GenerateOptions) -> Self {
        let opts = js_component_bindgen::TranspileOpts::builder()
            .name(options.name)
            .no_typescript(options.no_typescript.unwrap_or(false))
            .maybe_instantiation_mode(options.instantiation.map(Into::into))
            .maybe_map(options.map.map(|map| map.into_iter().collect()))
            .nodejs_compat_disabled(options.no_nodejs_compat.unwrap_or(false))
            .base64_cutoff(options.base64_cutoff.unwrap_or(5000) as usize)
            .core_compression_cutoff(options.core_compression_cutoff.unwrap_or(0) as usize)
            .tla_compat(
                options
                    .tla_compat
                    .unwrap_or(options.compat.unwrap_or(false)),
            )
            .valid_lifting_optimization(options.valid_lifting_optimization.unwrap_or(false))
            .tracing(options.tracing.unwrap_or(false))
            .no_component_error_wrapping(options.no_component_error_wrapping.unwrap_or(false))
            .no_namespaced_exports(options.no_namespaced_exports.unwrap_or(false))
            .multi_memory(options.multi_memory.unwrap_or(false))
            .supports_wasm_exnref(options.bindgen_enable_wasm_exnref.unwrap_or(false))
            .maybe_import_bindings(options.import_bindings.map(Into::into))
            .guest(options.guest.unwrap_or(false))
            .maybe_async_mode(options.async_mode.map(Into::into))
            .strict(options.strict.unwrap_or(false))
            .perf_strings_skip_copy_utf8_validation(
                options
                    .perf_strings_skip_copy_utf8_validation
                    .unwrap_or(false),
            )
            .perf_strings_skip_copy_utf16_validation(
                options
                    .perf_strings_skip_copy_utf16_validation
                    .unwrap_or(false),
            )
            .flags_as_bigint(options.flags_as_bigint.unwrap_or(false))
            .variants_inline_cases(options.variants_inline_cases.unwrap_or(false))
            .use_namespace_objects(options.use_namespace_objects.unwrap_or(false))
            .enum_values_screaming_snake_case(
                options.enum_values_screaming_snake_case.unwrap_or(false),
            )
            .asmjs(options.asmjs.unwrap_or(false))
            .emit_conditional_suspending_wasm(
                options.emit_conditional_suspending_wasm.unwrap_or(false),
            )
            .build();

        TranspileConfig::builder()
            .opts(opts)
            .call_tracking(options.call_tracking.unwrap_or(false))
            .optional_result_payloads(options.optional_result_payloads.unwrap_or(false))
            .type_generation(
                js_component_bindgen::TypeGenerationConfig::builder()
                    .nominal_resources(options.nominal_resources.unwrap_or(true))
                    .async_imports_may_return_sync(
                        options.async_imports_may_return_sync.unwrap_or(true),
                    )
                    .typed_error_classes(options.typed_error_classes.unwrap_or(true))
                    .separate_interface_types(options.separate_interface_types.unwrap_or(true))
                    .build(),
            )
            .maybe_cm_runtime_es_module(options.cm_runtime_es_module)
            .maybe_cm_runtime_sync_imports(options.cm_runtime_sync_imports)
            .maybe_cm_runtime_target(options.cm_runtime_target.map(|target| match target {
                bindings::RuntimeTarget::Current => js_component_bindgen::RuntimeTarget::Current,
                bindings::RuntimeTarget::Compatible => {
                    js_component_bindgen::RuntimeTarget::Compatible
                }
            }))
            .runtime_profile(options.runtime_profile.map(Into::into).unwrap_or_default())
            .perf_sync_fast_path(options.perf_sync_fast_path.unwrap_or(true))
            .build()
    }
}

impl From<RuntimeProfile> for js_component_bindgen::RuntimeProfile {
    fn from(value: RuntimeProfile) -> Self {
        match value {
            RuntimeProfile::Checked => js_component_bindgen::RuntimeProfile::Checked,
            RuntimeProfile::Debug => js_component_bindgen::RuntimeProfile::Debug,
        }
    }
}

impl From<InstantiationMode> for js_component_bindgen::InstantiationMode {
    fn from(value: InstantiationMode) -> Self {
        match value {
            InstantiationMode::Async => js_component_bindgen::InstantiationMode::Async,
            InstantiationMode::Sync => js_component_bindgen::InstantiationMode::Sync,
        }
    }
}

impl From<BindingsMode> for js_component_bindgen::BindingsMode {
    fn from(value: BindingsMode) -> Self {
        match value {
            BindingsMode::Js => js_component_bindgen::BindingsMode::Js,
            BindingsMode::DirectOptimized => js_component_bindgen::BindingsMode::DirectOptimized,
            BindingsMode::Optimized => js_component_bindgen::BindingsMode::Optimized,
            BindingsMode::Hybrid => js_component_bindgen::BindingsMode::Hybrid,
        }
    }
}

impl From<AsyncMode> for js_component_bindgen::AsyncMode {
    fn from(value: AsyncMode) -> Self {
        match value {
            AsyncMode::Sync => js_component_bindgen::AsyncMode::Sync,
            AsyncMode::Jspi(AsyncImportsExports { imports, exports }) => {
                js_component_bindgen::AsyncMode::JavaScriptPromiseIntegration { imports, exports }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{GenerateOptions, TranspileConfig, parse_package_spec};
    use js_component_bindgen::{
        InstantiationMode,
        config::presets::{jco_transpile, jco_transpile_with_instantiation},
    };
    use std::process::Command;

    #[test]
    #[ignore = "requires built workspace jco and jco-transpile packages"]
    fn rust_preset_matches_cli() {
        let name = "flavorful.component";
        let instantiation = |mode| jco_transpile_with_instantiation(name, mode).build();
        let mut custom = jco_transpile(name).call_tracking(true).build();
        custom
            .opts
            .map
            .as_mut()
            .unwrap()
            .insert("wasi:random/*".into(), "./random.js#*".into());
        custom.opts.base64_cutoff = 0;
        custom.opts.no_component_error_wrapping = true;

        for (flags, config) in [
            (&[][..], jco_transpile(name).build()),
            (
                &["--no-perf-sync-fast-path"],
                jco_transpile(name).perf_sync_fast_path(false).build(),
            ),
            (
                &["--instantiation"],
                instantiation(InstantiationMode::Async),
            ),
            (
                &["--instantiation", "async"],
                instantiation(InstantiationMode::Async),
            ),
            (
                &["--instantiation", "sync"],
                instantiation(InstantiationMode::Sync),
            ),
            (
                &[
                    "--call-tracking",
                    "--map",
                    "wasi:random/*=./random.js#*",
                    "--base64-cutoff",
                    "0",
                    "--no-component-error-wrapping",
                ],
                custom,
            ),
        ] {
            let output = Command::new("node")
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .args([
                    "--import",
                    "./tests/capture-cli-options.mjs",
                    "../../packages/jco/dist/jco.js",
                    "transpile",
                    "../../packages/jco/test/fixtures/components/flavorful.component.wasm",
                    "--out-dir",
                    "../../target/cli-preset-test",
                ])
                .args(flags)
                .output()
                .expect("run the workspace CLI");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let options: GenerateOptions =
                serde_json::from_slice(&output.stdout).expect("read the CLI's bindgen options");
            assert_eq!(
                config,
                TranspileConfig::from(options),
                "jco transpile {flags:?}",
            );
        }
    }

    #[test]
    fn validates_package_specs_with_the_wit_parser() {
        assert_eq!(
            parse_package_spec("docs:adder@0.1.0").as_deref(),
            Some("docs:adder@0.1.0")
        );
        assert_eq!(parse_package_spec("not-a-package"), None);
    }
}
