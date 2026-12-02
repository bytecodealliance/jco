//! Rust bindings for wit-parser 0.262.

#![allow(
    clippy::duplicate_mod,
    reason = "compile shared generators against each public WIT toolchain"
)]

use ::wasmtime_environ;
pub use wit_bindgen_core::wit_parser;
pub(crate) use wit_bindgen_core_063 as wit_bindgen_core;
/// The `wit-component` release whose `Resolve` matches [`wit_parser`], so
/// consumers can decode components into types this module accepts.
pub use wit_component_262 as wit_component;

#[path = "wit_api.rs"]
mod api;
use api::feature_gate_allowed;
pub(crate) use api::{ResultErrorClass, result_error_class};
pub use api::{dealias, generate_types, generate_types_with_config, get_thrown_type};

#[path = "esm_bindgen.rs"]
pub mod esm_bindgen;
#[path = "function_bindgen.rs"]
pub mod function_bindgen;
#[path = "ts_bindgen.rs"]
pub(crate) mod ts_bindgen;

pub(crate) fn accessor(kind: &wit_parser::FunctionKind) -> Option<crate::names::Accessor> {
    use crate::names::Accessor;
    use wit_parser::AccessorKind;
    kind.accessor().map(|kind| match kind {
        AccessorKind::Getter => Accessor::Get,
        AccessorKind::Setter => Accessor::Set,
    })
}

/// Validate getter and setter pairs by the component model's rules.
///
/// wit-parser checks that every setter has a getter, but not that the setter's
/// parameter type matches the getter's property type. Components are validated
/// when they are transpiled, so this matters for declarations generated from WIT.
pub(crate) fn validate_accessors(resolve: &wit_parser::Resolve) -> anyhow::Result<()> {
    use anyhow::Context as _;
    use wit_parser::{AccessorKind, WorldItem};

    for (id, package) in resolve.packages.iter() {
        let interface_functions = package
            .interfaces
            .values()
            .flat_map(|&interface| resolve.interfaces[interface].functions.values());
        let world_functions = package.worlds.values().flat_map(|&world| {
            let world = &resolve.worlds[world];
            world
                .imports
                .values()
                .chain(world.exports.values())
                .filter_map(|item| match item {
                    WorldItem::Function(function) => Some(function),
                    _ => None,
                })
        });
        let has_setter = interface_functions
            .chain(world_functions)
            .any(|function| function.kind.accessor() == Some(AccessorKind::Setter));
        if !has_setter {
            continue;
        }
        let bytes = wit_component::encode(resolve, id, true)
            .with_context(|| format!("encoding WIT package `{}`", package.name))?;
        wasmparser::Validator::new_with_features(wasmparser::WasmFeatures::all())
            .validate_all(&bytes)
            .with_context(|| format!("invalid accessors in WIT package `{}`", package.name))?;
    }
    Ok(())
}

pub(crate) fn placement(kind: &wit_parser::FunctionKind) -> crate::names::Placement {
    use crate::names::Placement;
    use wit_parser::FunctionKind::*;
    match kind {
        Freestanding | AsyncFreestanding => Placement::Freestanding,
        Method(_) | AsyncMethod(_) => Placement::Method,
        Static(_) | AsyncStatic(_) => Placement::Static,
        Constructor(_) => Placement::Constructor,
        Getter | Setter => Placement::Freestanding,
        MethodGetter(_) | MethodSetter(_) => Placement::Method,
        StaticGetter(_) | StaticSetter(_) => Placement::Static,
    }
}

fn version_compat_track(version: &semver::Version) -> String {
    wit_parser::PackageName::version_compat_track_string(version).0
}
