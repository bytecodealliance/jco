//! Incremental component validation and linking for the synchronous binding-plan executor.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use wasmparser::component_types::{ComponentAnyTypeId, ComponentDefinedType, ComponentValType};
use wasmparser::{
    CanonicalFunction, CanonicalOption, Chunk, ComponentAlias, ComponentExternalKind, Encoding,
    ExternalKind, FuncValidatorAllocations, Instance, Parser, Payload, PrimitiveValType,
    ValidPayload, Validator,
};

wit_bindgen::generate!({
    path: "../js-component-bindgen-component/wit",
    world: "binding-plan-decoder",
});
use exports::local::js_component_bindgen::binding_plan::{
    CoreExport, CoreInstance, CoreRange, Guest, GuestDecoder, LiftedFunction, Plan,
};

struct Component;
export!(Component);
impl Guest for Component {
    type Decoder = Session;
}

struct Session(RefCell<Option<Decoder>>);

impl GuestDecoder for Session {
    fn new() -> Self {
        Self(RefCell::new(Some(Decoder::new())))
    }

    fn push(&self, bytes: Vec<u8>) -> Result<Vec<CoreRange>, String> {
        let mut session = self.0.borrow_mut();
        let decoder = session.as_mut().ok_or("decoder is closed")?;
        match decoder.feed(&bytes, false) {
            Ok(ranges) => Ok(ranges),
            Err(error) => {
                *session = None;
                Err(error)
            }
        }
    }

    fn finish(&self) -> Result<Plan, String> {
        let mut decoder = self.0.borrow_mut().take().ok_or("decoder is closed")?;
        decoder.feed(&[], true)?;
        Ok(decoder.links.plan)
    }
}

// The component's core-instance index space includes synthetic instances built from exports.
// Only actual instantiations allocate an instance slot in the executor.
enum InstanceSource {
    Runtime(u32),
    Exports(HashMap<String, CoreExport>),
}

struct Links {
    plan: Plan,
    imports: Vec<Vec<(String, String)>>,
    sources: Vec<InstanceSource>,
    aliases: HashMap<u8, Vec<CoreExport>>,
    functions: Vec<CoreExport>,
}

fn alias_space(kind: ExternalKind) -> u8 {
    match kind {
        ExternalKind::FuncExact => ExternalKind::Func as u8,
        other => other as u8,
    }
}

impl Links {
    fn resolve(&self, instance: u32, name: &str) -> Result<CoreExport, String> {
        match self.sources.get(instance as usize) {
            Some(InstanceSource::Runtime(slot)) => Ok(CoreExport {
                instance: *slot,
                name: name.into(),
            }),
            Some(InstanceSource::Exports(items)) => items
                .get(name)
                .cloned()
                .ok_or_else(|| format!("missing core export {name}")),
            None => Err(format!("unknown core instance {instance}")),
        }
    }

    fn instance(&mut self, declaration: Instance<'_>) -> Result<(), String> {
        let source = match declaration {
            Instance::Instantiate { module_index, args } => {
                let namespaces = args
                    .iter()
                    .map(|arg| (arg.name, arg.index))
                    .collect::<HashMap<_, _>>();
                let imports = self
                    .imports
                    .get(module_index as usize)
                    .ok_or("unknown core module")?;
                let mut seen = HashSet::new();
                let args = imports
                    .iter()
                    .map(|(namespace, name)| {
                        if !seen.insert((namespace, name)) {
                            return Err("duplicate core import name is unsupported".into());
                        }
                        let instance = namespaces
                            .get(namespace.as_str())
                            .ok_or("missing core import namespace")?;
                        self.resolve(*instance, name)
                    })
                    .collect::<Result<_, _>>()?;
                let slot = self.plan.instances.len() as u32;
                self.plan.instances.push(CoreInstance {
                    module: module_index,
                    args,
                });
                InstanceSource::Runtime(slot)
            }
            Instance::FromExports(exports) => {
                let mut items = HashMap::new();
                for export in exports {
                    let value = self
                        .aliases
                        .get(&alias_space(export.kind))
                        .and_then(|items| items.get(export.index as usize))
                        .ok_or("unsupported synthetic core export")?;
                    items.insert(export.name.into(), value.clone());
                }
                InstanceSource::Exports(items)
            }
        };
        self.sources.push(source);
        Ok(())
    }

    fn component_payload(
        &mut self,
        payload: Payload<'_>,
        validator: &Validator,
    ) -> Result<(), String> {
        match payload {
            Payload::Version {
                encoding: Encoding::Component,
                ..
            }
            | Payload::CustomSection(_)
            | Payload::ComponentTypeSection(_)
            | Payload::CoreTypeSection(_) => {}
            Payload::InstanceSection(items) => {
                for item in items {
                    self.instance(item.map_err(parse_error)?)?;
                }
            }
            Payload::ComponentAliasSection(items) => {
                for item in items {
                    let ComponentAlias::CoreInstanceExport {
                        kind,
                        instance_index,
                        name,
                    } = item.map_err(parse_error)?
                    else {
                        return Err("unsupported component alias".into());
                    };
                    let source = self.resolve(instance_index, name)?;
                    self.aliases
                        .entry(alias_space(kind))
                        .or_default()
                        .push(source);
                }
            }
            Payload::ComponentCanonicalSection(items) => {
                let types = validator.types(0).ok_or("missing component types")?;
                for item in items {
                    let CanonicalFunction::Lift {
                        core_func_index,
                        type_index,
                        options,
                    } = item.map_err(parse_error)?
                    else {
                        return Err("unsupported canonical operation".into());
                    };
                    let ComponentAnyTypeId::Func(id) = types.component_any_type_at(type_index)
                    else {
                        return Err("expected component function type".into());
                    };
                    let ty = &types[id];
                    let returns_s32 = match ty.result {
                        Some(ComponentValType::Primitive(PrimitiveValType::S32)) => true,
                        Some(ComponentValType::Type(id)) => matches!(
                            types[id],
                            ComponentDefinedType::Primitive(PrimitiveValType::S32)
                        ),
                        _ => false,
                    };
                    if ty.async_
                        || !ty.params.is_empty()
                        || !returns_s32
                        || options.iter().any(|option| {
                            !matches!(
                                option,
                                CanonicalOption::UTF8
                                    | CanonicalOption::UTF16
                                    | CanonicalOption::CompactUTF16
                            )
                        })
                    {
                        return Err("binding plan requires synchronous () -> s32 lifts without canonical hooks".into());
                    }
                    self.functions.push(
                        self.aliases
                            .get(&alias_space(ExternalKind::Func))
                            .and_then(|items| items.get(core_func_index as usize))
                            .ok_or("unknown core function")?
                            .clone(),
                    );
                }
            }
            Payload::ComponentExportSection(items) => {
                for item in items {
                    let export = item.map_err(parse_error)?;
                    if export.kind != ComponentExternalKind::Func {
                        return Err("unsupported component export".into());
                    }
                    let source = self
                        .functions
                        .get(export.index as usize)
                        .ok_or("unknown component function")?
                        .clone();
                    self.plan.lift_s32.push(LiftedFunction {
                        name: export.name.full_name().into_owned(),
                        source: source.clone(),
                    });
                    // Exporting a function introduces another component function index.
                    self.functions.push(source);
                }
            }
            _ => return Err("unsupported component section for binding plan v1".into()),
        }
        Ok(())
    }
}

fn parse_error(error: wasmparser::BinaryReaderError) -> String {
    error.to_string()
}

struct Decoder {
    parser: Parser,
    parent: Option<(Parser, u64)>,
    validator: Validator,
    allocations: FuncValidatorAllocations,
    pending: Vec<u8>,
    needed: usize,
    links: Links,
}

impl Decoder {
    fn new() -> Self {
        Self {
            parser: Parser::new(0),
            parent: None,
            validator: Validator::new(),
            allocations: Default::default(),
            pending: Vec::new(),
            needed: 0,
            links: Links {
                plan: Plan {
                    version: 1,
                    modules: vec![],
                    instances: vec![],
                    lift_s32: vec![],
                },
                imports: vec![],
                sources: vec![],
                aliases: HashMap::new(),
                functions: vec![],
            },
        }
    }

    fn feed(&mut self, bytes: &[u8], eof: bool) -> Result<Vec<CoreRange>, String> {
        // A function body or section may span many transport chunks. Re-enter the
        // parser once its requested prefix is available, or immediately at EOF.
        if !eof && bytes.len() < self.needed {
            self.pending.extend_from_slice(bytes);
            self.needed -= bytes.len();
            return Ok(Vec::new());
        }
        let mut pending = std::mem::take(&mut self.pending);
        let mut remaining = if pending.is_empty() {
            bytes
        } else {
            pending.extend_from_slice(bytes);
            &pending
        };
        let mut ranges = Vec::new();
        loop {
            let (consumed, payload) =
                match self.parser.parse(remaining, eof).map_err(parse_error)? {
                    Chunk::Parsed { consumed, payload } => (consumed, payload),
                    Chunk::NeedMoreData(needed) => {
                        self.needed = needed;
                        break;
                    }
                };
            remaining = &remaining[consumed..];
            let validation = self.validator.payload(&payload).map_err(parse_error)?;
            if let ValidPayload::Func(function, body) = validation {
                let mut validator = function.into_validator(std::mem::take(&mut self.allocations));
                validator.validate(&body).map_err(parse_error)?;
                self.allocations = validator.into_allocations();
            }
            match payload {
                Payload::ModuleSection {
                    parser,
                    unchecked_range,
                } => {
                    self.parent = Some((
                        std::mem::replace(&mut self.parser, parser),
                        unchecked_range.end,
                    ));
                    self.links.imports.push(Vec::new());
                    let name = format!("module-{}.wasm", self.links.plan.modules.len());
                    self.links.plan.modules.push(name.clone());
                    ranges.push(CoreRange {
                        name,
                        offset: unchecked_range.start,
                        length: (unchecked_range.end - unchecked_range.start) as u32,
                    });
                }
                Payload::End(offset) => {
                    if let Some((parent, end)) = self.parent.take() {
                        if offset != end {
                            return Err("truncated embedded core module".into());
                        }
                        self.parser = parent;
                    } else {
                        break;
                    }
                }
                Payload::ImportSection(items) if self.parent.is_some() => {
                    let imports = self.links.imports.last_mut().unwrap();
                    for item in items.into_imports() {
                        let import = item.map_err(parse_error)?;
                        imports.push((import.module.to_owned(), import.name.to_owned()));
                    }
                }
                _ if self.parent.is_some() => {}
                payload => self.links.component_payload(payload, &self.validator)?,
            }
        }
        let left = remaining.len();
        if left > 0 {
            if pending.is_empty() {
                pending.extend_from_slice(&bytes[bytes.len() - left..]);
            } else {
                pending.drain(..pending.len() - left);
            }
            self.pending = pending;
        }
        Ok(ranges)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_a_multibyte_length_at_the_last_header_byte() {
        let wat = format!(
            "(component (core module (memory 1) (data (i32.const 0) \"{}\")))",
            "a".repeat(16384)
        );
        let bytes = wat::parse_str(wat).unwrap();
        let mut decoder = Decoder::new();
        let mut ranges = Vec::new();
        for (index, byte) in bytes.iter().enumerate() {
            for range in decoder.feed(std::slice::from_ref(byte), false).unwrap() {
                assert_eq!(range.offset as usize, index + 1);
                assert_eq!(&bytes[index + 1..index + 5], b"\0asm");
                ranges.push(range);
            }
        }
        decoder.feed(&[], true).unwrap();
        assert_eq!(ranges.len(), 1);
        assert!(ranges[0].length > 16384);
    }

    #[test]
    fn links_a_synthetic_import_namespace_and_validates_simd_bodies() {
        let bytes = wat::parse_str(
            r#"(component
            (core module $provider
              (func (export "value") (result i32)
                (i32x4.extract_lane 1 (v128.const i32x4 0 42 0 0))))
            (core instance $instance (instantiate $provider))
            (alias core export $instance "value" (core func $value))
            (core instance $namespace (export "renamed" (func $value)))
            (core module $consumer (import "host" "renamed" (func (result i32))))
            (core instance (instantiate $consumer (with "host" (instance $namespace))))
            (func (export "read") (result s32) (canon lift (core func $value))))"#,
        )
        .unwrap();
        let session = Session::new();
        session.push(bytes).unwrap();
        let plan = session.finish().unwrap();
        assert_eq!(plan.instances.len(), 2);
        let link = &plan.instances[1].args[0];
        assert_eq!(link.instance, 0);
        assert_eq!(link.name, "value");
        assert_eq!(plan.lift_s32[0].name, "read");
    }

    #[test]
    fn rejects_eof_inside_the_last_embedded_module() {
        let mut bytes = wat::parse_str("(component (core module))").unwrap();
        // The valid, empty module ends one byte before its claimed section boundary.
        bytes[9] += 1;
        let session = Session::new();
        session.push(bytes).unwrap();
        assert!(session.finish().is_err());
        assert!(session.push(Vec::new()).is_err());
    }
}
