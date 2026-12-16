//! Which generated files `transpile_with_input_ranges` returns as ranges of its input.

use js_component_bindgen::{
    InstantiationMode, TranspileConfig, TranspileOpts, transpile_with_diagnostics,
    transpile_with_input_ranges,
};

/// A component with a core module that validates without multiple memories,
/// and one that needs them polyfilled unless multi-memory output is enabled.
const COMPONENT: &str = r#"
(component
  (core module $single (func (export "run") (result i32) i32.const 42))
  (core module $multi
    (memory 1)
    (memory $second 1)
    (func (export "run") (result i32) (i32.load $second (i32.const 0))))
  (core instance $single (instantiate $single))
  (core instance $multi (instantiate $multi))
  (func (export "single") (result u32) (canon lift (core func $single "run")))
  (func (export "multi") (result u32) (canon lift (core func $multi "run"))))
"#;

/// Configure an instantiation-mode transpilation, which emits every core module as a file.
fn config(multi_memory: bool) -> TranspileConfig {
    let opts = TranspileOpts {
        name: "component".into(),
        no_typescript: true,
        instantiation_mode: Some(InstantiationMode::Async),
        base64_cutoff: 0,
        multi_memory,
        ..Default::default()
    };
    TranspileConfig::builder().opts(opts).build()
}

/// Whether `bytes` is a core module, rather than a component
fn is_core_module(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\0asm\x01\0\0\0")
}

#[test]
fn unchanged_core_modules_are_input_ranges() {
    let component = wat::parse_str(COMPONENT).expect("fixture should be valid WAT");
    let (transpiled, input_files, _) =
        transpile_with_input_ranges(&component, config(true)).expect("fixture should transpile");

    let names: Vec<_> = input_files.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["component.core.wasm", "component.core2.wasm"]);
    for (_, range) in &input_files {
        assert!(is_core_module(&component[range.clone()]));
    }
    assert!(
        transpiled
            .files
            .iter()
            .all(|(name, _)| !name.ends_with(".wasm")),
        "core modules returned as ranges are left out of the files"
    );
}

#[test]
fn augmented_core_modules_are_bytes() {
    let component = wat::parse_str(COMPONENT).expect("fixture should be valid WAT");
    let (transpiled, input_files, _) =
        transpile_with_input_ranges(&component, config(false)).expect("fixture should transpile");

    let names: Vec<_> = input_files.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["component.core.wasm"]);
    let (_, augmented) = transpiled
        .files
        .iter()
        .find(|(name, _)| name == "component.core2.wasm")
        .expect("the augmented core module is a file");
    assert!(is_core_module(augmented));
}

#[test]
fn diagnostics_output_includes_input_ranges() {
    let component = wat::parse_str(COMPONENT).expect("fixture should be valid WAT");
    let (with_ranges, input_files, _) =
        transpile_with_input_ranges(&component, config(false)).expect("fixture should transpile");
    let (transpiled, _) =
        transpile_with_diagnostics(&component, config(false)).expect("fixture should transpile");

    let mut expected = with_ranges.files;
    expected.extend(
        input_files
            .into_iter()
            .map(|(name, range)| (name, component[range].to_vec())),
    );
    expected.sort_by(|(left, _), (right, _)| left.cmp(right));
    assert_eq!(transpiled.files, expected);
}
