//! Write an experimental binding plan and the core modules it references.
//! Run with `cargo run -p js-component-bindgen --example binding_plan -- INPUT OUTPUT_DIR`.

use std::collections::HashSet;
use std::{env, fs, path::PathBuf};

use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use wasmtime_environ::component::{
    ComponentTypesBuilder, CoreDef, Export, ExportItem, GlobalInitializer, InstantiateModule,
    InterfaceType, StaticModuleIndex, Translator,
};
use wasmtime_environ::wasmparser::Validator;
use wasmtime_environ::{ModuleTranslation, PrimaryMap, ScopeVec, Tunables};

#[derive(Serialize)]
struct CoreExport {
    instance: u32,
    name: String,
}

#[derive(Serialize)]
struct Instance {
    module: u32,
    // One argument per core import, in the order of WebAssembly.Module.imports.
    args: Vec<CoreExport>,
}

#[derive(Serialize)]
struct LiftS32 {
    name: String,
    source: CoreExport,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BindingPlan {
    version: u32,
    modules: Vec<String>,
    instances: Vec<Instance>,
    lift_s32: Vec<LiftS32>,
}

fn core_export(
    definition: &CoreDef,
    instances: &[StaticModuleIndex],
    modules: &PrimaryMap<StaticModuleIndex, ModuleTranslation<'_>>,
) -> Result<CoreExport> {
    let CoreDef::Export(export) = definition else {
        bail!("binding plan requires a reference to a prior core export");
    };
    let module = &modules[instances[export.instance.as_u32() as usize]].module;
    let name = match &export.item {
        ExportItem::Name(name) => name.clone(),
        ExportItem::Index(index) => module
            .exports
            .iter()
            .find_map(|(atom, entity)| (entity == index).then(|| module.strings[atom].to_string()))
            .context("core export has no name")?,
    };
    Ok(CoreExport {
        instance: export.instance.as_u32(),
        name,
    })
}

fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let input = args.next().context("missing component path")?;
    let output = PathBuf::from(args.next().context("missing output directory")?);
    ensure!(args.next().is_none(), "unexpected trailing argument");
    let bytes = wat::parse_file(input)?;

    // Validate function bodies too. The translator delegates core compilation to the engine.
    Validator::new().validate_all(&bytes)?;
    let mut validator = Validator::new();
    let mut types = ComponentTypesBuilder::new(&validator);
    let scope = ScopeVec::new();
    let tunables = Tunables::default_u32();
    let (translation, modules) = Translator::new(&tunables, &mut validator, &mut types, &scope)
        .translate(&bytes)
        .map_err(|error| anyhow::anyhow!("component translation failed: {error}"))?;
    let component = translation.component;
    let (types, _) = types.finish(&component);

    ensure!(
        component.import_types.is_empty(),
        "component imports are unsupported"
    );
    ensure!(
        component.num_runtime_component_instances == 1,
        "nested component instances are unsupported"
    );
    let mut instances = Vec::new();
    let mut instance_modules = Vec::new();
    for init in &component.initializers {
        let GlobalInitializer::InstantiateModule(InstantiateModule::Static(index, args), _) = init
        else {
            bail!("unsupported binding-plan initializer: {init:?}");
        };
        // A JS import object has only one value at each (module, name).
        let mut names = HashSet::new();
        ensure!(
            modules[*index]
                .module
                .imports()
                .all(|(module, name, _)| names.insert((module, name))),
            "duplicate core import name is unsupported"
        );
        instances.push(Instance {
            module: index.as_u32(),
            args: args
                .iter()
                .map(|arg| core_export(arg, &instance_modules, &modules))
                .collect::<Result<_>>()?,
        });
        instance_modules.push(*index);
    }

    let mut lift_s32 = Vec::new();
    for (name, (index, _)) in component.exports.raw_iter() {
        let Export::LiftedFunction { ty, func, options } = &component.export_items[*index] else {
            bail!("unsupported component export {name}");
        };
        let ty = &types[*ty];
        let options = &component.options[*options];
        ensure!(
            !ty.async_
                && !options.async_
                && options.post_return.is_none()
                && options.callback.is_none()
                && types[ty.params].types.is_empty()
                && types[ty.results].types.as_ref() == [InterfaceType::S32],
            "export {name} must be a synchronous () -> s32 lift without post-return"
        );
        lift_s32.push(LiftS32 {
            name: name.to_string(),
            source: core_export(func, &instance_modules, &modules)?,
        });
    }

    let plan = BindingPlan {
        version: 1,
        modules: modules
            .keys()
            .map(|index| format!("module-{}.wasm", index.as_u32()))
            .collect(),
        instances,
        lift_s32,
    };
    fs::create_dir_all(&output)?;
    for (index, module) in modules.iter() {
        fs::write(
            output.join(&plan.modules[index.as_u32() as usize]),
            module.wasm,
        )?;
    }
    fs::write(output.join("plan.json"), serde_json::to_vec_pretty(&plan)?)?;
    Ok(())
}
