use super::wit_parser;
use std::collections::BTreeMap;
use std::fmt::Write;

use heck::ToLowerCamelCase;

use crate::intrinsics::{Intrinsic, webidl::WebIdlIntrinsic};
use crate::names::{Accessor, LocalNames, js_string_literal, maybe_quote_id, maybe_quote_member};
use crate::source::Source;
use crate::{TranspileOpts, uwrite, uwriteln};

/// JS local name
type LocalName = String;

/// Original Wasm function name
type WasmFuncName = String;

enum ImportBinding {
    Interface(BTreeMap<String, ImportBinding>),
    // an import binding can have multiple local names,
    // used in eg multi-version workflows
    Local(Vec<LocalName>),
}

enum ExportBinding {
    Interface(BTreeMap<String, ExportBinding>),
    Local(LocalName, WasmFuncName),
    Constant(LocalName),
    Property {
        get: Option<LocalName>,
        set: Option<LocalName>,
    },
}

/// An imported object whose properties are read and written on every access.
struct InterfaceObject {
    local_name: LocalName,
    /// Whether each property has a setter.
    properties: BTreeMap<String, bool>,
}

#[derive(Default)]
pub struct EsmBindgen {
    imports: BTreeMap<String, ImportBinding>,
    interface_objects: BTreeMap<(String, Option<String>), InterfaceObject>,
    exports: BTreeMap<String, ExportBinding>,
    export_aliases: BTreeMap<String, String>,
}

impl EsmBindgen {
    /// add imported function binding, using path segments starting with the import specifier as its
    /// first segment
    /// arbitrary nesting of interfaces is supported in order to support virtual WASI interfaces
    /// only two-level nesting supports serialization into imports currently
    pub fn add_import_binding(&mut self, path: &[String], binding_name: String) {
        let mut iface = &mut self.imports;

        // Process elements of the path in order
        // ex. ["@bytecodealliance/preview2-shim/filesystem", "types", "Descriptor"]
        for i in 0..path.len() - 1 {
            // Create the interface if it is not already present
            if !iface.contains_key(&path[i]) {
                iface.insert(
                    path[i].to_string(),
                    ImportBinding::Interface(BTreeMap::new()),
                );
            }

            iface = match iface.get_mut(&path[i]).unwrap() {
                ImportBinding::Interface(iface) => iface,
                ImportBinding::Local(local) => {
                    panic!(
                        "Internal bindgen error: Import '{}' cannot be both an interface '{}' and a function '{}'",
                        path[0..i + 1].join("."),
                        path[i + 1..].join("."),
                        local[0],
                    );
                }
            };
        }

        if let Some(ref mut existing) = iface.get_mut(&path[path.len() - 1]) {
            match existing {
                ImportBinding::Interface(_) => {
                    unreachable!("Multi-version interfaces must have the same shape")
                }
                ImportBinding::Local(binding_local_names) => {
                    if !binding_local_names.contains(&binding_name) {
                        binding_local_names.push(binding_name);
                    }
                }
            }
        } else {
            iface.insert(
                path[path.len() - 1].to_string(),
                ImportBinding::Local(vec![binding_name]),
            );
        }
    }

    /// Bind the owner of live properties without destructuring its members.
    pub(crate) fn import_interface_object(
        &mut self,
        specifier: &str,
        member: Option<&str>,
        property: &str,
        accessor: Accessor,
        names: &mut LocalNames,
    ) -> String {
        let object = self
            .interface_objects
            .entry((
                specifier.to_string(),
                member.map(ToLowerCamelCase::to_lower_camel_case),
            ))
            .or_insert_with(|| InterfaceObject {
                local_name: names.create_once(member.unwrap_or(specifier)).to_string(),
                properties: BTreeMap::new(),
            });
        *object.properties.entry(property.to_string()).or_default() |= accessor == Accessor::Set;
        object.local_name.clone()
    }

    /// Add an exported function binding, optionally on an interface id or kebab name
    pub fn add_export_binding(
        &mut self,
        iface_id_or_kebab: Option<&str>,
        local_name: String,
        func_name: String,
        func: &wit_parser::Function,
    ) {
        let mut iface = &mut self.exports;
        // If we weren't provided an interface ID, it's a local name
        let Some(iface_id_or_kebab) = iface_id_or_kebab else {
            iface.insert(
                func_name,
                ExportBinding::Local(local_name, func.name.to_string()),
            );
            return;
        };

        // convert kebab names to camel case, leave ids as-is
        let iface_id_or_kebab = if iface_id_or_kebab.contains(':') {
            iface_id_or_kebab.to_string()
        } else {
            iface_id_or_kebab.to_lower_camel_case()
        };

        if !iface.contains_key(&iface_id_or_kebab) {
            iface.insert(
                iface_id_or_kebab.to_string(),
                ExportBinding::Interface(BTreeMap::new()),
            );
        }

        iface = match iface.get_mut(&iface_id_or_kebab).unwrap() {
            ExportBinding::Interface(iface) => iface,
            _ => panic!(
                "Exported interface {iface_id_or_kebab} cannot be both a function and an interface"
            ),
        };

        if func.kind.resource().is_none()
            && let Some(accessor) = super::accessor(&func.kind)
        {
            let property = iface.entry(func_name).or_insert(ExportBinding::Property {
                get: None,
                set: None,
            });
            let ExportBinding::Property { get, set } = property else {
                unreachable!("accessor name conflicts with another interface export")
            };
            match accessor {
                Accessor::Get => *get = Some(local_name),
                Accessor::Set => *set = Some(local_name),
            }
            return;
        }
        iface.insert(
            func_name,
            ExportBinding::Local(local_name, func.name.to_string()),
        );
    }

    /// Add a generated constant to an exported interface.
    pub fn add_export_constant(
        &mut self,
        iface_id_or_kebab: &str,
        local_name: String,
        constant_name: String,
    ) {
        let iface_id_or_kebab = if iface_id_or_kebab.contains(':') {
            iface_id_or_kebab.to_string()
        } else {
            iface_id_or_kebab.to_lower_camel_case()
        };

        let iface = self
            .exports
            .entry(iface_id_or_kebab.clone())
            .or_insert_with(|| ExportBinding::Interface(BTreeMap::new()));
        let ExportBinding::Interface(iface) = iface else {
            panic!(
                "Exported interface {iface_id_or_kebab} cannot be both a value and an interface"
            );
        };
        iface.insert(constant_name, ExportBinding::Constant(local_name));
    }

    /// once all exports have been created, aliases can be populated for interface
    /// names that do not collide with kebab names or other interface names
    pub fn populate_export_aliases(&mut self) {
        for expt_name in self.exports.keys() {
            if let Some(path_idx) = expt_name.rfind('/') {
                let end = if let Some(version_idx) = expt_name.rfind('@') {
                    version_idx
                } else {
                    expt_name.len()
                };
                let alias = &expt_name[path_idx + 1..end].to_lower_camel_case();
                if !self.exports.contains_key(alias) && !self.export_aliases.contains_key(alias) {
                    self.export_aliases
                        .insert(alias.to_string(), expt_name.to_string());
                }
            }
        }
    }

    /// get the final top-level import specifier list
    pub fn import_specifiers(&self) -> Vec<String> {
        self.imports
            .keys()
            .chain(
                self.interface_objects
                    .keys()
                    .map(|(specifier, _)| specifier),
            )
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .cloned()
            .collect()
    }

    /// get the exports (including exported aliases) from the bindgen
    pub fn exports(&self) -> Vec<(&str, &str)> {
        self.export_aliases
            .iter()
            .map(|(alias, name)| (alias.as_ref(), name.as_ref()))
            .chain(self.exports.iter().map(|(name, binding)| {
                (
                    name.as_ref(),
                    match binding {
                        ExportBinding::Interface(_) => name.as_ref(),
                        ExportBinding::Constant(_) | ExportBinding::Property { .. } => {
                            unreachable!("constants are only emitted within interfaces")
                        }
                        ExportBinding::Local(_, wasm_func_name) => wasm_func_name.as_str(),
                    },
                )
            }))
            .collect()
    }

    // TODO(breaking): give this method the `util_members` argument at the next major
    // release and remove `render_exports_with_util_members`.
    pub fn render_exports(
        &mut self,
        output: &mut Source,
        instantiation: bool,
        local_names: &mut LocalNames,
        opts: &TranspileOpts,
    ) {
        self.render_exports_with_util_members(output, instantiation, local_names, opts, None);
    }

    /// Render exports, adding `util_members` to the exported utilities when given.
    pub(crate) fn render_exports_with_util_members(
        &mut self,
        output: &mut Source,
        instantiation: bool,
        local_names: &mut LocalNames,
        opts: &TranspileOpts,
        util_members: Option<&str>,
    ) {
        if self.exports.is_empty() && util_members.is_none() {
            if instantiation {
                output.push_str("return {}");
            }
            return;
        }
        // first create all the interfaces
        // we currently only support first-level nesting so there is no ordering to figure out
        // in the process we also populate the alias info
        for (export_name, export) in self.exports.iter() {
            let ExportBinding::Interface(iface) = export else {
                continue;
            };
            let (local_name, _) =
                local_names.get_or_create(format!("export:{export_name}"), export_name);
            uwriteln!(output, "const {local_name} = {{");
            for (func_name, export) in iface {
                let local_name = match export {
                    ExportBinding::Local(local_name, _) | ExportBinding::Constant(local_name) => {
                        local_name
                    }
                    ExportBinding::Property { .. } => continue,
                    ExportBinding::Interface(_) => panic!("Unsupported nested export interface"),
                };
                uwriteln!(output, "{}: {local_name},", maybe_quote_id(func_name));
            }
            uwriteln!(output, "\n}};");
            for (member, export) in iface {
                if let ExportBinding::Property { get, set } = export {
                    let get = get.as_deref().unwrap_or("undefined");
                    let set = set.as_deref().unwrap_or("undefined");
                    uwriteln!(
                        output,
                        "Object.defineProperty({local_name}, {}, {{ get: {get}, set: {set}, enumerable: true, configurable: true }});",
                        js_string_literal(member)
                    );
                }
            }
        }
        uwrite!(
            output,
            "\n{} {{ ",
            if instantiation { "return" } else { "export" }
        );
        if let Some(members) = util_members {
            uwrite!(output, "_util: {{ {members} }}, ");
        }
        let mut first = true;
        for (alias, export_name) in &self.export_aliases {
            if first {
                first = false
            }
            let local_name = match &self.exports[export_name] {
                ExportBinding::Local(local_name, _) => local_name,
                ExportBinding::Constant(local_name) => local_name,
                ExportBinding::Property { .. } => unreachable!("property outside interface"),
                ExportBinding::Interface(_) => local_names.get(format!("export:{export_name}")),
            };
            let alias_maybe_quoted = maybe_quote_id(alias);
            if local_name == alias_maybe_quoted {
                output.push_str(local_name);
                uwrite!(output, ", ");
            } else if instantiation {
                uwrite!(output, "{alias_maybe_quoted}: {local_name}");
                uwrite!(output, ", ");
            } else if !self.contains_js_quote(&alias_maybe_quoted) || !opts.no_namespaced_exports {
                uwrite!(output, "{local_name} as {alias_maybe_quoted}");
                uwrite!(output, ", ");
            }
        }
        for (export_name, export) in &self.exports {
            if first {
                first = false
            }
            let local_name = match export {
                ExportBinding::Local(local_name, _) => local_name,
                ExportBinding::Constant(local_name) => local_name,
                ExportBinding::Property { .. } => unreachable!("property outside interface"),
                ExportBinding::Interface(_) => local_names.get(format!("export:{export_name}")),
            };
            let export_name_maybe_quoted = maybe_quote_id(export_name);
            if local_name == export_name_maybe_quoted {
                output.push_str(local_name);
                uwrite!(output, ", ");
            } else if instantiation {
                uwrite!(output, "{export_name_maybe_quoted}: {local_name}");
                uwrite!(output, ", ");
            } else if !self.contains_js_quote(&export_name_maybe_quoted)
                || !opts.no_namespaced_exports
            {
                uwrite!(output, "{local_name} as {export_name_maybe_quoted}");
                uwrite!(output, ", ");
            }
        }
        uwrite!(output, " }}");
    }

    fn contains_js_quote(&self, js_string: &str) -> bool {
        js_string.contains("\"") || js_string.contains("'") || js_string.contains("`")
    }

    /// Render a block of imports
    ///
    /// This is normally right before the instantiation code in the generated output, e.g.:
    ///
    /// ```js
    /// const { someFn } = imports['ns:pkg/iface'];
    /// const { asyncOtherFn } = imports['ns:pkg/iface2'];
    /// const { someFn, asyncSomeFn } = imports['ns:pkg/iface3'];
    /// const { getDirectories } = imports['wasi:filesystem/preopens'];
    /// const { Descriptor, filesystemErrorCode } = imports['wasi:filesystem/types'];
    /// const { Error: Error$1 } = imports['wasi:io/error'];
    /// const { InputStream, OutputStream } = imports['wasi:io/streams'];
    /// let gen = (function* _initGenerator () {
    /// ```
    ///
    // TODO(breaking): give this method the `external_runtime` argument at the next major
    // release and remove `render_imports_with_runtime`.
    pub fn render_imports(
        &mut self,
        output: &mut Source,
        imports_object: Option<&str>,
        local_names: &mut LocalNames,
    ) {
        self.render_imports_with_runtime(output, imports_object, local_names, false);
    }

    /// Render imports, taking their intrinsics from an external runtime when
    /// `external_runtime` is set and from inline definitions otherwise.
    pub(crate) fn render_imports_with_runtime(
        &mut self,
        output: &mut Source,
        imports_object: Option<&str>,
        local_names: &mut LocalNames,
        external_runtime: bool,
    ) {
        let mut iface_imports = Vec::new();

        for ((specifier, member), object) in &self.interface_objects {
            let owner = &object.local_name;
            // A mapped interface with other imported members already has an
            // object binding in the regular import tree.
            if !specifier.starts_with("webidl:")
                && let Some(member) = member
                && let Some(ImportBinding::Interface(bindings)) = self.imports.get(specifier)
                && matches!(bindings.get(member), Some(ImportBinding::Interface(_)))
            {
                continue;
            }
            let quoted = js_string_literal(specifier);
            let member_path = member
                .as_ref()
                .map(|s| maybe_quote_member(s))
                .unwrap_or_default();
            if let Some(imports) = imports_object {
                uwriteln!(output, "const {owner} = {imports}[{quoted}]{member_path};");
                let message = js_string_literal(&format!(
                    "unexpectedly undefined instance import '{}{}', was it available at instantiation?",
                    specifier,
                    member.as_ref().map(|m| format!("#{m}")).unwrap_or_default(),
                ));
                uwriteln!(
                    output,
                    r#"
                    if ({owner} === undefined) {{
                        const err = new Error({message});
                        console.error("ERROR:", err.toString());
                        throw err;
                    }}
                    "#,
                );
            } else if let Some(path) = specifier.strip_prefix("webidl:") {
                // The legacy WebIDL proxy turns object-valued reads into calls.
                // Native WIT properties can use their actual JavaScript receiver.
                let iface = path.split_once('/').map_or("", |(_, iface)| iface);
                let iface = iface.split('@').next().unwrap();
                let mut target = String::from("globalThis");
                if let Some(global) = iface.strip_prefix("global-") {
                    for segment in global.split('-') {
                        target.push_str(&maybe_quote_member(&segment.to_lowercase()));
                    }
                }
                uwriteln!(output, "const {owner} = {target}{member_path};");
            } else if let Some(member) = member {
                uwriteln!(output, "import {{ {member} as {owner} }} from {quoted};");
            } else {
                // Properties come from a default-exported object when it has
                // any of them, so an unrelated default export is ignored. A module
                // namespace is read-only, so only getters can use named exports.
                let namespace = local_names.create_once(&format!("{owner}Module"));
                let names = object
                    .properties
                    .keys()
                    .map(|name| js_string_literal(name))
                    .collect::<Vec<_>>()
                    .join(", ");
                uwriteln!(output, "import * as {namespace} from {quoted};");
                uwriteln!(
                    output,
                    "const {owner} = [{names}].some((key) => key in Object({namespace}.default)) ? {namespace}.default : {namespace};"
                );
                let settable = object
                    .properties
                    .iter()
                    .filter(|(_, settable)| **settable)
                    .map(|(name, _)| name.as_str())
                    .collect::<Vec<_>>();
                if !settable.is_empty() {
                    let message = js_string_literal(&format!(
                        "module '{specifier}' must default-export an object with the settable properties: {}",
                        settable.join(", ")
                    ));
                    uwriteln!(
                        output,
                        "if ({owner} === {namespace}) throw new TypeError({message});"
                    );
                }
            }
        }

        for (specifier, binding) in &self.imports {
            // Build IDL binding if the specifier uses specifal WebIDL support
            let idl_binding = if specifier.starts_with("webidl:") {
                let iface_idx = specifier.find('/').unwrap() + 1;
                let iface_name = if let Some(version_idx) = specifier.find('@') {
                    &specifier[iface_idx..version_idx]
                } else {
                    &specifier[iface_idx..]
                };
                Some(iface_name.strip_prefix("global-").unwrap_or_default())
            } else {
                None
            };

            if imports_object.is_some() || idl_binding.is_some() {
                uwrite!(output, "const ");
            } else {
                uwrite!(output, "import ");
            }

            match binding {
                // For interfaces we import the entire object as one
                ImportBinding::Interface(bindings) => {
                    // If we there is no import object and it's not an IDL binding and there's only
                    // *one* binding, then we can directly import rather than attempting to extract
                    // individual imports
                    if imports_object.is_none() && idl_binding.is_none() && bindings.len() == 1 {
                        let (import_name, import) = bindings.iter().next().unwrap();
                        if import_name == "default" {
                            match import {
                                ImportBinding::Interface(iface) => {
                                    let iface_local_name = self
                                        .interface_objects
                                        .get(&(specifier.clone(), Some(import_name.clone())))
                                        .map(|object| object.local_name.as_str())
                                        .unwrap_or_else(|| local_names.create_once(specifier));
                                    iface_imports.push((iface_local_name.to_string(), iface));
                                    uwriteln!(
                                        output,
                                        "{iface_local_name} from {};",
                                        js_string_literal(specifier)
                                    );
                                }
                                ImportBinding::Local(local_names) => {
                                    let local_name = &local_names[0];
                                    uwriteln!(
                                        output,
                                        "{local_name} from {};",
                                        js_string_literal(specifier)
                                    );
                                    for other_local_name in &local_names[1..] {
                                        uwriteln!(
                                            output,
                                            "const {other_local_name} = {local_name};"
                                        );
                                    }
                                }
                            };
                            continue;
                        }
                    }

                    uwrite!(output, "{{");

                    let mut first = true;
                    let mut bound_external_names = Vec::new();
                    // Generate individual imports for all the bindings that were provided,
                    // to generate the lhs of the destructured assignment
                    for (external_name, import) in bindings {
                        match import {
                            ImportBinding::Interface(iface) => {
                                if first {
                                    output.push_str(" ");
                                    first = false;
                                } else {
                                    output.push_str(", ");
                                }
                                let iface_local_name = self
                                    .interface_objects
                                    .get(&(specifier.clone(), Some(external_name.clone())))
                                    .filter(|_| !specifier.starts_with("webidl:"))
                                    .map(|object| object.local_name.as_str())
                                    .unwrap_or_else(|| {
                                        local_names
                                            .get_or_create(
                                                format!("import:{specifier}#{external_name}"),
                                                external_name,
                                            )
                                            .0
                                    });
                                iface_imports.push((iface_local_name.to_string(), iface));
                                if external_name == iface_local_name {
                                    uwrite!(output, "{external_name}");
                                } else if imports_object.is_some() || idl_binding.is_some() {
                                    uwrite!(output, "{external_name}: {iface_local_name}");
                                } else {
                                    uwrite!(output, "{external_name} as {iface_local_name}");
                                }
                                bound_external_names.push((
                                    external_name.to_string(),
                                    iface_local_name.to_string(),
                                ));
                            }

                            ImportBinding::Local(local_names) => {
                                for local_name in local_names {
                                    if first {
                                        output.push_str(" ");
                                        first = false;
                                    } else {
                                        output.push_str(", ");
                                    }
                                    if external_name == local_name {
                                        uwrite!(output, "{external_name}");
                                    } else if imports_object.is_some() || idl_binding.is_some() {
                                        uwrite!(output, "{external_name}: {local_name}");
                                    } else {
                                        uwrite!(output, "{external_name} as {local_name}");
                                    }
                                    bound_external_names
                                        .push((external_name.to_string(), local_name.to_string()));
                                }
                            }
                        };
                    }

                    if !first {
                        output.push_str(" ");
                    }

                    // End the destructured assignment
                    if let Some(imports_object) = imports_object {
                        uwriteln!(
                            output,
                            "}} = {imports_object}{};",
                            maybe_quote_member(specifier)
                        );
                        for (external_name, local_name) in bound_external_names {
                            let message = js_string_literal(&format!(
                                "unexpectedly undefined instance import '{local_name}', was '{external_name}' available at instantiation?"
                            ));
                            uwriteln!(
                                output,
                                r#"
                                if ({local_name} === undefined) {{
                                    const err = new Error({message});
                                    console.error("ERROR:", err.toString());
                                    throw err;
                                }}
                                "#,
                            );
                        }
                    } else if let Some(idl_binding) = idl_binding {
                        let proxy = crate::intrinsics::runtime::select(external_runtime)
                            .call(Intrinsic::WebIdl(WebIdlIntrinsic::GlobalThisIdlProxy), "");
                        uwrite!(output, "}} = {proxy}");
                        if !idl_binding.is_empty() {
                            for segment in idl_binding.split('-') {
                                uwrite!(output, ".{}()", segment.to_lowercase());
                            }
                        }
                        uwrite!(output, ";\n");
                    } else {
                        uwriteln!(output, "}} from {};", js_string_literal(specifier));
                    }
                }

                // For local bindings we can use a simpler direct assignment
                ImportBinding::Local(binding_local_names) => {
                    let local_name = &binding_local_names[0];
                    if let Some(imports_object) = imports_object {
                        uwriteln!(
                            output,
                            "{local_name} = {imports_object}{}.default;",
                            maybe_quote_member(specifier)
                        );
                    } else {
                        uwriteln!(
                            output,
                            "{local_name} from {};",
                            js_string_literal(specifier)
                        );
                    }

                    for other_local_name in &binding_local_names[1..] {
                        uwriteln!(output, "const {other_local_name} = {local_name};");
                    }
                }
            }
        }

        // Render interface import member getters
        for (iface_local_name, iface_imports) in iface_imports {
            uwrite!(output, "const {{");
            let mut first = true;
            let mut generated_member_names = Vec::new();

            for (member_name, binding) in iface_imports {
                let ImportBinding::Local(binding_local_names) = binding else {
                    continue;
                };
                for local_name in binding_local_names {
                    if first {
                        output.push_str(" ");
                        first = false;
                    } else {
                        output.push_str(",\n");
                    }
                    if member_name == local_name {
                        output.push_str(local_name);
                    } else {
                        uwrite!(output, "{member_name}: {local_name}");
                    }
                    generated_member_names.push((member_name, local_name));
                }
            }
            if !first {
                output.push_str(" ");
            }
            uwriteln!(output, "}} = {iface_local_name};");

            // Process all external host-provided imports
            for (member_name, local_name) in generated_member_names {
                // Ensure that the imports we destructured were defined
                // (if they were not, the user is likely missing an import @ instantiation time)
                let message = js_string_literal(&format!(
                    "unexpectedly undefined local import '{local_name}', was '{member_name}' available at instantiation?"
                ));
                uwriteln!(
                    output,
                    r#"
                    if ({local_name} === undefined) {{
                        const err = new Error({message});
                        console.error("ERROR:", err.toString());
                        throw err;
                    }}
                    "#,
                );
            }
        }
    }
}
