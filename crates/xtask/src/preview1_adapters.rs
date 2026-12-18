//! Narrow the world embedded in the vendored Preview 1 adapters.
//!
//! The upstream adapters embed the whole `wasi:cli/imports` world, including
//! `wasi:sockets` and other interfaces the adapter never imports. Building a
//! component merges the adapter's world with the module's, and
//! semver-compatible packages collapse to the newest version, so a module built
//! against an older 0.2.x release has its imports checked against the
//! adapter's newer interfaces. ComponentizeJS's StarlingMonkey imports
//! `wasi:sockets/network@0.2.10#network-error-code`, which is `@unstable` (and
//! so absent) in the adapter's 0.2.12 world. Keeping only the interfaces the
//! adapter imports leaves such packages to the module.
//!
//! ComponentizeJS can load the adapter from its own `@bytecodealliance/jco`
//! dependency, so this has to hold in the published package: run this command
//! whenever the adapters are refreshed.

use std::collections::{BTreeSet, HashSet};
use std::fs;

use anyhow::{Context, Result, bail};
use wit_component::StringEncoding;
use wit_parser::{InterfaceId, WorldItem, WorldKey};

use crate::build::WORKSPACE_DIR;

const ADAPTERS: &[&str] = &[
    "packages/jco/lib/wasi_snapshot_preview1.command.wasm",
    "packages/jco/lib/wasi_snapshot_preview1.reactor.wasm",
];

pub(crate) fn run(check: bool) -> Result<()> {
    let mut stale = Vec::new();
    for path in ADAPTERS {
        let path = WORKSPACE_DIR.join(path);
        let original = fs::read(&path).with_context(|| format!("reading [{}]", path.display()))?;
        let narrowed =
            narrow(&original).with_context(|| format!("narrowing [{}]", path.display()))?;
        if narrowed == original {
            continue;
        }
        if check {
            stale.push(path.display().to_string());
        } else {
            fs::write(&path, narrowed).with_context(|| format!("writing [{}]", path.display()))?;
            println!("narrowed [{}]", path.display());
        }
    }
    if !stale.is_empty() {
        bail!(
            "Preview 1 adapter worlds are not narrowed, run `cargo xtask update-preview1-adapters`: {}",
            stale.join(", ")
        );
    }
    Ok(())
}

/// Re-embed `adapter`'s world with only the interfaces its core module imports.
fn narrow(adapter: &[u8]) -> Result<Vec<u8>> {
    let (module, bindgen) = wit_component::metadata::decode(adapter)?;
    let mut module = module.context("adapter has no component-type section")?;
    let mut resolve = bindgen.resolve;

    // Core import modules name interfaces with versions that can differ from
    // the world's (the adapter imports `wasi:filesystem/preopens@0.2.6`), so
    // match on the unversioned name.
    let imported: HashSet<String> = wasmparser::Parser::new(0)
        .parse_all(&module)
        .filter_map(|payload| match payload {
            Ok(wasmparser::Payload::ImportSection(imports)) => Some(imports),
            _ => None,
        })
        .flat_map(|imports| imports.into_imports())
        .map(|import| import.map(|import| unversioned(import.module).to_string()))
        .collect::<Result<_, _>>()?;

    let world = &resolve.worlds[bindgen.world];
    let mut keep = BTreeSet::new();
    for item in world.imports.values() {
        if let WorldItem::Interface { id, .. } = item
            && resolve
                .id_of(*id)
                .is_some_and(|name| imported.contains(unversioned(&name)))
        {
            add_with_deps(&resolve, *id, &mut keep);
        }
    }

    resolve.worlds[bindgen.world]
        .imports
        .retain(|key, item| match (key, item) {
            (WorldKey::Interface(_), WorldItem::Interface { id, .. }) => keep.contains(id),
            _ => true,
        });
    wit_component::embed_component_metadata(
        &mut module,
        &resolve,
        bindgen.world,
        StringEncoding::UTF8,
        false,
    )?;
    Ok(module)
}

/// Interfaces a kept interface `use`s must stay in the world too.
fn add_with_deps(resolve: &wit_parser::Resolve, id: InterfaceId, keep: &mut BTreeSet<InterfaceId>) {
    if keep.insert(id) {
        for dep in resolve.interface_direct_deps(id) {
            add_with_deps(resolve, dep, keep);
        }
    }
}

fn unversioned(name: &str) -> &str {
    name.split_once('@').map_or(name, |(name, _)| name)
}
