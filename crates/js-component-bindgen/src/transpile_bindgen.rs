use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write;
use std::mem;
use std::ops::Index;

use crate::engine::{
    accessor, dealias, placement, result_error_class, wit_bindgen_core, wit_component, wit_parser,
};
use base64::Engine as _;
use base64::engine::general_purpose;
use heck::{ToKebabCase, ToLowerCamelCase, ToUpperCamelCase};
use semver::Version;
use wasmtime_environ::component::{
    CanonicalOptions, CanonicalOptionsDataModel, Component, ComponentExtern, ComponentTranslation,
    ComponentTypes, CoreDef, CoreExport, Export, ExportItem, FixedEncoding, GlobalInitializer,
    InstantiateModule, InterfaceType, LinearMemoryOptions, LoweredIndex, ResourceIndex,
    RuntimeComponentInstanceIndex, RuntimeImportIndex, RuntimeInstanceIndex, StaticModuleIndex,
    Trampoline, TrampolineIndex, TypeDef, TypeFuncIndex, TypeFutureTableIndex, TypeResourceTable,
    TypeResourceTableIndex, TypeStreamTableIndex,
};
use wasmtime_environ::component::{
    ExtractCallback, ImportIndex, NameMapNoIntern, Transcode,
    TypeComponentLocalErrorContextTableIndex,
};
use wasmtime_environ::{EntityIndex, FuncIndex, ModuleInternedTypeIndex, PrimaryMap};
use wit_bindgen_core::abi::{self, LiftLower};
use wit_component::StringEncoding;
use wit_parser::abi::{AbiVariant, WasmType};
use wit_parser::{
    Function, FunctionKind, Handle, Resolve, Result_, SizeAlign, Type, TypeDefKind, TypeId,
    WorldId, WorldItem, WorldKey,
};

use crate::engine::esm_bindgen::EsmBindgen;
use crate::engine::function_bindgen::{
    ErrHandling, FunctionBindgen, FunctionBindgenComponentState, PayloadTypeMetadata, ResourceData,
    ResourceExtraData, ResourceMap, ResourceTable, SYNC_FAST_PATH_CALL_FAILURE, is_js_identifier,
};
use crate::engine::get_thrown_type;
use crate::files::Files;
use crate::intrinsics::component::ComponentIntrinsic;
use crate::intrinsics::js_helper::JsHelperIntrinsic;
use crate::intrinsics::lift::LiftIntrinsic;
use crate::intrinsics::lower::LowerIntrinsic;
use crate::intrinsics::p3::async_future::AsyncFutureIntrinsic;
use crate::intrinsics::p3::async_stream::AsyncStreamIntrinsic;
use crate::intrinsics::p3::async_task::AsyncTaskIntrinsic;
use crate::intrinsics::p3::error_context::ErrCtxIntrinsic;
use crate::intrinsics::p3::host::HostIntrinsic;
use crate::intrinsics::p3::waitable::WaitableIntrinsic;
use crate::intrinsics::resource::ResourceIntrinsic;
use crate::intrinsics::string::StringIntrinsic;
use crate::intrinsics::webidl::WebIdlIntrinsic;
use crate::intrinsics::{
    AsyncDeterminismProfile, Intrinsic, RenderIntrinsicsArgs, ext::ExternalRuntime,
    render_intrinsics, runtime, runtime::IntrinsicRuntime,
};
use crate::names::{
    Accessor, LocalNames, Placement, function_expression_name, is_readonly_class_static,
    js_string_literal, maybe_quote_member, static_member_name,
};
use crate::{
    ManagesIntrinsics, core, is_async_fn, requires_async_porcelain, requires_async_world_export,
    source, uwrite, uwriteln,
};

/// Size of flat parameters that can be sent, for example via the `task.return`
/// intrinsic, when returning from an async func
const MAX_FLAT_PARAMS: usize = 16;
/// Maximum direct flat results for sync canonical lowering.
const MAX_FLAT_RESULTS: usize = 1;

// TODO(breaking): replace this exhaustively constructible options type with the
// non-exhaustive TranspileConfig at the next major release.
/// Options for generating component bindings. See [`crate::config::presets::jco_transpile`]
/// for the Jco CLI preset.
#[derive(Debug, Default, Clone, PartialEq, Eq, bon::Builder)]
pub struct TranspileOpts {
    pub name: String,
    /// Disables generation of `*.d.ts` files and instead only generates `*.js`
    /// source files.
    #[builder(default)]
    pub no_typescript: bool,
    /// Provide a custom JS instantiation API for the component instead
    /// of the direct importable native ESM output.
    pub instantiation_mode: Option<InstantiationMode>,
    /// Configure how import bindings are provided, as high-level JS bindings,
    /// or as hybrid optimized bindings.
    pub import_bindings: Option<BindingsMode>,
    /// Comma-separated list of "from-specifier=./to-specifier.js" mappings of
    /// component import specifiers to JS import specifiers.
    pub map: Option<HashMap<String, String>>,
    /// Disables compatibility in Node.js without a fetch global.
    #[builder(default)]
    pub nodejs_compat_disabled: bool,
    /// Set the cutoff byte size for base64 inlining core Wasm in instantiation mode
    /// (set to 0 to disable all base64 inlining)
    #[builder(default)]
    pub base64_cutoff: usize,
    /// Gzip-compress core Wasm modules at or above this byte size when writing
    /// them as separate fetched files, and generate loader code that
    /// decompresses them before compilation. The loader also decodes
    /// zstd-compressed modules, for hosts that recompress the written files.
    /// Does not affect base64-inlined modules. 0 (the default) disables
    /// compression entirely.
    #[builder(default)]
    pub core_compression_cutoff: usize,
    /// Enables compatibility for JS environments without top-level await support
    /// via an async $init promise export to wait for instead.
    #[builder(default)]
    pub tla_compat: bool,
    /// Disable verification of component Wasm data structures when
    /// lifting as a production optimization
    #[builder(default)]
    pub valid_lifting_optimization: bool,
    /// Whether or not to emit `tracing` calls on function entry/exit.
    #[builder(default)]
    pub tracing: bool,
    /// Throw the lifted error payload directly for top-level `result` errors
    /// instead of wrapping it in a generated `ComponentError`.
    #[builder(default)]
    pub no_component_error_wrapping: bool,
    /// Whether to generate namespaced exports like `foo as "local:package/foo"`.
    /// These exports can break typescript builds.
    #[builder(default)]
    pub no_namespaced_exports: bool,
    /// Whether to output core Wasm utilizing multi-memory or to polyfill
    /// this handling.
    #[builder(default)]
    pub multi_memory: bool,
    /// Whether to generate types for a guest module using module declarations.
    #[builder(default)]
    pub guest: bool,
    /// Configure whether to use `async` imports or exports with
    /// JavaScript Promise Integration (JSPI).
    pub async_mode: Option<AsyncMode>,
    /// Configure whether to generate code that includes strict type checks
    #[builder(default)]
    pub strict: bool,
    /// Skip validating utf8 strings that are copied between components which
    /// both use utf8.
    ///
    /// The canonical ABI requires the validation, so by default every such
    /// string is decoded in full before it is copied. Skipping it trades that
    /// cost for passing invalid utf8 on to the receiving component.
    #[builder(default)]
    pub perf_strings_skip_copy_utf8_validation: bool,
    /// Skip validating utf16 strings that are copied between components which
    /// both use utf16.
    ///
    /// The canonical ABI requires the validation, so by default every code
    /// unit is checked as it is copied. Skipping it trades that cost for
    /// passing unpaired surrogates on to the receiving component.
    #[builder(default)]
    pub perf_strings_skip_copy_utf16_validation: bool,
    /// Represent WIT flags as bigint values instead of objects of booleans.
    #[builder(default)]
    pub flags_as_bigint: bool,
    /// Inline WIT variant cases in their discriminated unions instead of
    /// generating a named interface for each case.
    #[builder(default)]
    pub variants_inline_cases: bool,
    /// Generate runtime namespace objects for WIT flags, enums, and variants.
    /// Implies `flags_as_bigint` and conflicts with `variants_inline_cases`.
    #[builder(default)]
    pub use_namespace_objects: bool,
    /// Represent WIT enum values as SCREAMING_SNAKE_CASE strings.
    #[builder(default)]
    pub enum_values_screaming_snake_case: bool,
    /// Whether the core module(s) to be wrapped were actually transpiled from Wasm to JS (asm.js) and thus need shimming for i64
    #[builder(default)]
    pub asmjs: bool,
    /// Whether the target JS engine supports the exception handling proposal
    /// (`try_table`/exnref).
    ///
    /// When disabled (the default), the exceptions feature is masked off
    /// during component validation so that wasmtime-environ's FACT-generated
    /// adapters do not wrap calls in exception barriers, which would only run
    /// behind a flag in today's JS engines.
    #[builder(default)]
    pub supports_wasm_exnref: bool,
    /// Emit the Wasm of conditional-suspending trampolines as files loaded through
    /// `getCoreModule`. Takes effect only with `instantiation_mode`.
    #[builder(default)]
    pub emit_conditional_suspending_wasm: bool,
}

impl TranspileOpts {
    /// Whether the trampoline Wasm is loaded through `getCoreModule`
    pub(crate) fn loads_conditional_suspending_wasm(&self) -> bool {
        self.emit_conditional_suspending_wasm && self.instantiation_mode.is_some()
    }
}

#[derive(Default, Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum AsyncMode {
    #[default]
    Sync,
    JavaScriptPromiseIntegration {
        imports: Vec<String>,
        exports: Vec<String>,
    },
}

#[derive(Default, Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum InstantiationMode {
    #[default]
    Async,
    Sync,
}

/// The first reason found for a component to keep the task machinery in its
/// synchronous calls although [`TranspileConfig::perf_sync_fast_path`] was set.
///
/// For each call the task machinery creates a task and a thread (and for an
/// import a subtask and a host task), installs them in the current-task
/// registers, and retires them. A component is taken off that path as a whole,
/// and only if every reader of that state is absent from it:
///
/// - other tasks: with no asynchronous lift, lower or function type, no JSPI
///   import or export and no task, thread, waitable, subtask or backpressure
///   built-in, every call runs to completion within one JavaScript job. No
///   other task exists to be scheduled around it, to wait for the exclusive
///   lock (which synchronous function types never take) or for backpressure,
///   and no promise reaction (such as one of `whenIdle`) runs while a call is
///   on the stack;
/// - the current thread: nothing reads `context.get`/`context.set`, whose
///   slots belong to a thread;
/// - the current component instance: when one instance owns every core module
///   and every lift and lower, there is no fused adapter that enters another
///   instance on behalf of the current task, no borrow whose scope is the
///   callee's task, and a trap of a built-in that names no instance still
///   reaches the wrapper of the export that is running, which records it
///   against that one instance;
/// - the task of a call itself: neither call tracking nor asm.js `i64`
///   returns, which keep data on it, are in use.
///
/// What a call on the fast path still does, because it is observable: an
/// export refuses to enter an instance that trapped or was stopped, records a
/// trap of its core function and of its post-return, and fails if the store
/// was stopped or a host function threw while it ran, as its rejected task
/// would (see `SYNC_FAST_PATH_CALL_FAILURE`); an import checks `may_leave`,
/// runs the host function as a tracked host operation, records a trap the
/// host function throws, and does not return to the guest once the instance
/// trapped or stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SyncFastPathBlocker {
    /// Core modules, lifts or lowers of more than one component instance, or a
    /// fused adapter between instances, which runs on behalf of the calling task.
    MultipleComponentInstances,
    /// JSPI imports or exports were requested.
    AsyncMode,
    /// asm.js output keeps the high bits of an `i64` result on the task.
    AsmJs,
    /// Call tracking attaches each invocation to its task.
    CallTracking,
    /// Optimized and hybrid import bindings replace the lowered import.
    ImportBindings,
    /// A canonical built-in other than a synchronous `lower`, `resource.new`,
    /// `resource.rep` or `resource.drop`, by the name of its trampoline.
    Builtin(String),
    /// A core module imports `context.get` or `context.set`.
    ContextSlots,
    /// An asynchronous lift or lower, or one with a callback.
    AsyncCanonicalOptions,
    /// A function whose component-level type is `async`.
    AsyncFunctionType,
    /// A stream, future or error-context type.
    AsyncValueType,
}

impl std::fmt::Display for SyncFastPathBlocker {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MultipleComponentInstances => {
                formatter.write_str("more than one component instance owns core modules")
            }
            Self::AsyncMode => formatter.write_str("JSPI async imports or exports were requested"),
            Self::AsmJs => formatter.write_str("asm.js output was requested"),
            Self::CallTracking => formatter.write_str("call tracking is enabled"),
            Self::ImportBindings => {
                formatter.write_str("optimized or hybrid import bindings were requested")
            }
            Self::Builtin(trampoline) => {
                write!(formatter, "a core module uses the built-in {trampoline}")
            }
            Self::ContextSlots => {
                formatter.write_str("a core module imports context.get or context.set")
            }
            Self::AsyncCanonicalOptions => {
                formatter.write_str("a lift or lower is asynchronous or has a callback")
            }
            Self::AsyncFunctionType => formatter.write_str("a function is async"),
            Self::AsyncValueType => {
                formatter.write_str("a stream, future or error-context type is used")
            }
        }
    }
}

/// Find out whether the synchronous calls of a component may skip the task
/// machinery, returning the first reason why not (see [`SyncFastPathBlocker`]).
pub(crate) fn sync_fast_path_blocker(
    component: &Component,
    trampolines: &PrimaryMap<TrampolineIndex, Trampoline>,
    types: &ComponentTypes,
    opts: &TranspileOpts,
    call_tracking: bool,
) -> Option<SyncFastPathBlocker> {
    // (a core module without an owner is a fused adapter, and component
    // instances that only define types or re-export functions own nothing)
    let mut owners = component
        .options
        .values()
        .map(|options| Some(options.instance))
        .chain(
            component
                .initializers
                .iter()
                .filter_map(|initializer| match initializer {
                    GlobalInitializer::InstantiateModule(_, owner) => Some(*owner),
                    _ => None,
                }),
        );
    let owner = owners.next().flatten();
    if owner.is_none() || owners.any(|other| other != owner) {
        return Some(SyncFastPathBlocker::MultipleComponentInstances);
    }
    if let Some(AsyncMode::JavaScriptPromiseIntegration { imports, exports }) = &opts.async_mode
        && !(imports.is_empty() && exports.is_empty())
    {
        return Some(SyncFastPathBlocker::AsyncMode);
    }
    if opts.asmjs {
        return Some(SyncFastPathBlocker::AsmJs);
    }
    if call_tracking {
        return Some(SyncFastPathBlocker::CallTracking);
    }
    if !matches!(opts.import_bindings, None | Some(BindingsMode::Js)) {
        return Some(SyncFastPathBlocker::ImportBindings);
    }
    if component.num_stream_tables != 0
        || component.num_future_tables != 0
        || component.num_error_context_tables != 0
    {
        return Some(SyncFastPathBlocker::AsyncValueType);
    }
    if component
        .options
        .values()
        .any(|options| options.async_ || options.callback.is_some())
    {
        return Some(SyncFastPathBlocker::AsyncCanonicalOptions);
    }
    for trampoline in trampolines.values() {
        match trampoline {
            Trampoline::LowerImport { lower_ty, .. } => {
                if types[*lower_ty].async_ {
                    return Some(SyncFastPathBlocker::AsyncFunctionType);
                }
            }
            Trampoline::ResourceNew { .. }
            | Trampoline::ResourceRep { .. }
            | Trampoline::ResourceDrop { .. } => {}
            // (this includes the trap stubs of fused adapters, which record a
            // trap against the instance of the task that is running)
            other => {
                // (the name of the variant, without its fields)
                let description = format!("{other:?}");
                let name = description
                    .split(|character: char| !character.is_alphanumeric())
                    .next()
                    .unwrap_or_default();
                return Some(SyncFastPathBlocker::Builtin(name.into()));
            }
        }
    }
    if component
        .export_items
        .values()
        .any(|export| matches!(export, Export::LiftedFunction { ty, .. } if types[*ty].async_))
    {
        return Some(SyncFastPathBlocker::AsyncFunctionType);
    }
    let imports_context_slots = component.initializers.iter().any(|initializer| {
        matches!(
            initializer,
            GlobalInitializer::InstantiateModule(InstantiateModule::Static(_, args), _)
                if args.iter().any(|def| matches!(def, CoreDef::UnsafeIntrinsic(_)))
        )
    });
    if imports_context_slots {
        return Some(SyncFastPathBlocker::ContextSlots);
    }
    None
}

/// Internal Bindgen calling convention
enum CallType {
    /// Standard calls - inner function is called directly with parameters
    Standard,
    /// Exported resource method calls - this is passed as the first argument
    FirstArgIsThis,
    /// Imported resource method calls - callee is a member of the parameter
    CalleeResourceDispatch,
}

#[derive(Default, Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum BindingsMode {
    Hybrid,
    #[default]
    Js,
    Optimized,
    DirectOptimized,
}

struct HostImportModule {
    bytes: Vec<u8>,
    local_name: String,
    file_name: String,
}

struct JsBindgen<'a> {
    local_names: LocalNames,

    esm_bindgen: EsmBindgen,

    /// The source code for the "main" file that's going to be created for the
    /// component we're generating bindings for. This is incrementally added to
    /// over time and primarily contains the main `instantiate` function as well
    /// as a type-description of the input/output interfaces.
    src: Source,

    /// Core module count
    core_module_cnt: usize,

    /// Typed JSPI dispatchers, shared by host imports with the same core signature.
    host_import_modules: BTreeMap<ModuleInternedTypeIndex, HostImportModule>,

    /// Various options for code generation.
    opts: &'a TranspileOpts,

    /// Optional external Component Model runtime provider.
    cm_runtime_es_module: Option<&'a str>,
    current_adapters: bool,
    uses_sync_export_runner: bool,
    /// A generated boundary that needs engine support for stack suspension.
    jspi_boundary: Option<String>,
    call_tracking: bool,
    typed_error_classes: bool,
    tracked_exports: u32,

    /// List of all intrinsics emitted to `src` so far.
    all_intrinsics: BTreeSet<Intrinsic>,

    /// List of all core Wasm exported functions (and if is async) referenced in
    /// `src` so far.
    ///
    /// The boolean selects the JSPI activation for a core export.
    all_core_exported_funcs: Vec<(String, bool)>,
}

/// Arguments provided to `JSBindgen::bindgen`, normally called to perform bindgen on a given function
struct JsFunctionBindgenArgs<'a> {
    /// Number of params that the function expects
    nparams: usize,
    /// Internal convention for function calls (ex. whether the first argument is known to be 'this')
    call_type: CallType,
    /// Interface name (if inside an interface)
    iface_name: Option<&'a str>,
    /// Callee of the function
    callee: &'a str,
    /// Canon opts provided for the functions
    opts: &'a CanonicalOptions,
    /// Parsed function metadata
    func: &'a Function,
    resource_map: &'a ResourceMap,
    /// ABI variant of the function
    abi: AbiVariant,
    /// Whether the function in question is a host async function (i.e. JSPI)
    requires_async_porcelain: bool,
    /// Whether the function in question is a guest async function (i.e. WASI P3)
    is_async: bool,
    /// Whether the function in question is an import generated as a generator function
    /// (see `FunctionBindgen::host_import_generator`)
    host_import_generator: bool,
    /// Whether an async export must preserve its future result as an awaitable layer.
    wrap_async_future_result: bool,
    /// Whether the function in question is being generated for an import
    /// (false implies generation is happening for an export)
    for_import: bool,
    /// The interned index of the function's result tuple type, for exports
    result_type_idx: Option<u32>,
    tracked_export: Option<u32>,
    isolated_numeric_export: bool,
    /// The class to throw the error of the function's result as, if the
    /// function has one of its own (see `result_error_class`)
    result_error_class: Option<String>,
}

impl<'a> ManagesIntrinsics for JsBindgen<'a> {
    fn add_intrinsic(&mut self, intrinsic: Intrinsic) {
        self.intrinsic(intrinsic);
    }
}

#[derive(PartialEq, Eq, Clone)]
#[non_exhaustive]
pub enum ExportKind {
    /// Maps to `wasmtime_environ::export::LiftedFunction`
    LiftedFunction,
    /// Maps to `wasmtime_environ::export::Instance`
    Instance,
}

/// Outputs and metadata produced while generating JavaScript bindings.
pub struct TranspileBindgenResult {
    pub imports: Vec<String>,
    pub exports: Vec<(String, ExportKind)>,
    pub inferred_async_exports: HashSet<String>,
    /// Why the sync fast path is not used, if it was requested
    pub sync_fast_path_blocker: Option<String>,
    /// The boundary that needs JavaScript Promise Integration, if any
    pub jspi_requirement: Option<String>,
}

/// A sync-only leaf has no guest-visible subtask handle, task-local intrinsic,
/// or cross-component borrowing scope. The export task owns its lifetime.
/// Check the translated trampolines as well as the WIT signatures. A synchronous
/// signature can still call a task intrinsic or transfer a borrow between
/// instances. New trampoline kinds use the general adapter until reviewed here.
fn is_sync_import_leaf(component: &ComponentTranslation, types: &ComponentTypes) -> bool {
    component.component.num_runtime_component_instances == 1
        && component.component.num_future_tables == 0
        && component.component.num_stream_tables == 0
        && component.component.num_error_context_tables == 0
        && component.component.num_resources as usize
            == component.component.imported_resources.len()
        && component
            .component
            .unsafe_intrinsics
            .iter()
            .all(|ty| ty.is_none())
        && component
            .component
            .export_items
            .values()
            .all(|export| match export {
                Export::LiftedFunction { ty, .. } => !types[*ty].async_,
                _ => true,
            })
        && component
            .component
            .options
            .values()
            .all(|opts| !opts.async_)
        && component
            .trampolines
            .values()
            .all(|trampoline| match trampoline {
                Trampoline::LowerImport { lower_ty, .. } => !types[*lower_ty].async_,
                Trampoline::ResourceDrop { .. } => true,
                _ => false,
            })
}

/// The name of the first accessor function that the world imports, if any.
fn imported_accessor(resolve: &Resolve, world: WorldId) -> Option<String> {
    resolve.worlds[world]
        .imports
        .values()
        .flat_map(|item| match item {
            WorldItem::Function(func) => vec![func],
            WorldItem::Interface { id, .. } => resolve.interfaces[*id].functions.values().collect(),
            WorldItem::Type { .. } => Vec::new(),
        })
        .find(|func| accessor(&func.kind).is_some())
        .map(|func| func.name.clone())
}

#[allow(clippy::too_many_arguments)]
pub fn transpile_bindgen(
    name: &str,
    component: &ComponentTranslation,
    modules: &PrimaryMap<StaticModuleIndex, core::Translation<'_>>,
    types: &ComponentTypes,
    num_resource_tables: usize,
    resolve: &Resolve,
    id: WorldId,
    opts: TranspileOpts,
    cm_runtime_es_module: Option<&str>,
    specialize_sync_imports: bool,
    current_adapters: bool,
    call_tracking: bool,
    typed_error_classes: bool,
    perf_sync_fast_path: bool,
    files: &mut Files,
) -> anyhow::Result<TranspileBindgenResult> {
    let (async_imports, async_exports) = match opts.async_mode.clone() {
        None | Some(AsyncMode::Sync) => (Default::default(), Default::default()),
        Some(AsyncMode::JavaScriptPromiseIntegration { imports, exports }) => {
            (imports.into_iter().collect(), exports.into_iter().collect())
        }
    };

    // A direct optimized import is itself the lowering factory. A host property
    // has no such function, and calling its getter or setter during
    // initialization would run host code without its receiver.
    if matches!(opts.import_bindings, Some(BindingsMode::DirectOptimized))
        && let Some(name) = imported_accessor(resolve, id)
    {
        anyhow::bail!(
            "imported WIT accessor {name} is not supported with direct optimized import bindings"
        );
    }

    let mut bindgen = JsBindgen {
        local_names: LocalNames::default(),
        src: Source::default(),
        esm_bindgen: EsmBindgen::default(),
        core_module_cnt: 0,
        host_import_modules: BTreeMap::new(),
        opts: &opts,
        cm_runtime_es_module,
        current_adapters,
        uses_sync_export_runner: false,
        jspi_boundary: None,
        call_tracking,
        typed_error_classes,
        tracked_exports: 0,
        all_intrinsics: BTreeSet::new(),
        all_core_exported_funcs: Vec::new(),
    };
    bindgen.local_names.exclude_globals(
        &Intrinsic::get_global_names()
            .into_iter()
            .collect::<Vec<_>>(),
    );
    bindgen
        .local_names
        .exclude_globals(&["_jcoCreateSyncExportRunner", "_jcoRunSyncExport"]);
    bindgen.core_module_cnt = modules.len();

    // Generate mapping of stream tables to components that are related
    let mut stream_tables = BTreeMap::new();
    for idx in 0..component.component.num_stream_tables {
        let stream_table_idx = TypeStreamTableIndex::from_u32(idx as u32);
        let stream_table_ty = &types[stream_table_idx];
        stream_tables.insert(stream_table_idx, stream_table_ty.instance);
    }

    // Generate mapping of future tables to components that are related
    let mut future_tables = BTreeMap::new();
    for idx in 0..component.component.num_future_tables {
        let future_table_idx = TypeFutureTableIndex::from_u32(idx as u32);
        let future_table_ty = &types[future_table_idx];
        future_tables.insert(future_table_idx, future_table_ty.instance);
    }

    // Generate mapping of err_ctx tables to components that are related
    let mut err_ctx_tables = BTreeMap::new();
    for idx in 0..component.component.num_error_context_tables {
        let err_ctx_table_idx = TypeComponentLocalErrorContextTableIndex::from_u32(idx as u32);
        let err_ctx_table_ty = &types[err_ctx_table_idx];
        err_ctx_tables.insert(err_ctx_table_idx, err_ctx_table_ty.instance);
    }

    // Why the sync fast path is not used although it was requested
    let mut unused_sync_fast_path_reason = None;
    let sync_fast_path = perf_sync_fast_path
        && match sync_fast_path_blocker(
            &component.component,
            &component.trampolines,
            types,
            &opts,
            call_tracking,
        ) {
            None => {
                log::debug!("component [{name}] uses the sync fast path");
                true
            }
            Some(blocker) => {
                log::debug!("component [{name}] does not use the sync fast path: {blocker}");
                unused_sync_fast_path_reason = Some(blocker.to_string());
                false
            }
        };

    // Bindings are generated when the `instantiate` method is called on the
    // Instantiator structure created below
    let mut instantiator = Instantiator {
        src: Source::default(),
        sizes: SizeAlign::default(),
        bindgen: &mut bindgen,
        modules,
        instances: Default::default(),
        core_instance_owners: component
            .component
            .initializers
            .iter()
            .filter_map(|init| match init {
                GlobalInitializer::InstantiateModule(_, instance) => Some(*instance),
                _ => None,
            })
            .collect(),
        error_context_component_initialized: (0..component
            .component
            .num_runtime_component_instances)
            .map(|_| false)
            .collect(),
        error_context_component_table_initialized: (0..component
            .component
            .num_error_context_tables)
            .map(|_| false)
            .collect(),
        resolve,
        world: id,
        translation: component,
        component: &component.component,
        types,
        async_imports,
        async_exports,
        imports: Default::default(),
        exports: Default::default(),
        lowering_options: Default::default(),
        used_instance_flags: Default::default(),
        defined_resource_classes: Default::default(),
        imports_resource_types: Default::default(),
        imports_resource_index_types: Default::default(),
        exports_resource_types: Default::default(),
        exports_resource_index_types: Default::default(),
        resource_exports: Default::default(),
        resource_imports: Default::default(),
        resources_initialized: BTreeMap::new(),
        resource_tables_initialized: BTreeMap::new(),
        stream_tables,
        future_tables,
        err_ctx_tables,
        init_current_module: None,
        context_components: Default::default(),
        // A taskless export has no caller task for the synchronous lower to reuse.
        direct_sync_imports: !sync_fast_path
            && specialize_sync_imports
            && !opts.guest
            && !call_tracking
            && matches!(opts.import_bindings, None | Some(BindingsMode::Js))
            && matches!(opts.async_mode, None | Some(AsyncMode::Sync))
            && is_sync_import_leaf(component, types)
            // A caught host exception must still reject the exporting task, even if a
            // custom instantiator made the lower callable without a known caller.
            // Keep the subtask that propagates the first failure in these components.
            && !modules.values().any(core::Translation::can_catch_exceptions),
        async_analysis: Default::default(),
        sync_fast_path,
        lift_lower_fn_names: HashMap::new(),
        lift_lower_fn_defs: Vec::new(),
        pinned_lift_lower_fns: HashSet::new(),
        export_task_descriptors: Vec::new(),
    };
    instantiator
        .sizes
        .fill(resolve)
        .expect("WIT type sizes must fit in the target address space");
    instantiator.initialize();
    instantiator.instantiate(num_resource_tables)?;

    instantiator.resource_definitions();
    instantiator.instance_flags();
    instantiator.hoisted_definitions();

    instantiator.bindgen.src.js(&instantiator.src.js);
    instantiator.bindgen.src.js_init(&instantiator.src.js_init);

    instantiator.bindgen.finish_component(
        name,
        files,
        &opts,
        source::Source::default(),
        instantiator.direct_sync_imports,
    );

    let exports = instantiator
        .bindgen
        .esm_bindgen
        .exports()
        .iter()
        .map(|(export_name, canon_export_name)| {
            let expected_export_name =
                if canon_export_name.contains(':') || canon_export_name.starts_with('[') {
                    canon_export_name.to_string()
                } else {
                    canon_export_name.to_kebab_case()
                };
            let (export_idx, _extern_data) = instantiator
                .component
                .exports
                .get(&expected_export_name, &NameMapNoIntern)
                .unwrap_or_else(|| panic!("failed to find component export [{expected_export_name}] (original '{canon_export_name}')"));

            let export_kind = match &instantiator.component.export_items[*export_idx] {
                wasmtime_environ::component::Export::LiftedFunction { .. } => {
                    ExportKind::LiftedFunction
                }
                wasmtime_environ::component::Export::Instance { .. } => {
                    ExportKind::Instance
                }
                _ => panic!("unexpected export kind"),
            };

            (export_name.to_string(), export_kind)
        })
        .collect();

    let imports = instantiator.bindgen.esm_bindgen.import_specifiers();
    let inferred_async_exports = instantiator.async_analysis.inferred_exports.clone();
    let jspi_requirement = instantiator.bindgen.jspi_boundary.clone();
    Ok(TranspileBindgenResult {
        imports,
        exports,
        inferred_async_exports,
        sync_fast_path_blocker: unused_sync_fast_path_reason,
        jspi_requirement,
    })
}

/// Local names used by the generated `instantiate()`/`$init` helper
///
/// These are allocated via `LocalNames` so that they are deconflicted from
/// imports/exports that use the same identifiers (ex. an import named `reject`)
struct InstantiationHelperNames {
    /// Generator that drives instantiation (`gen`)
    generator: String,
    promise: String,
    resolve: String,
    reject: String,
    normalize_instantiation_error: String,
    run_next: String,
    maybe_sync_return: String,
}

impl InstantiationHelperNames {
    /// Drive a custom or TLA-compatible initializer synchronously until it
    /// yields a promise. A completed generator's value belongs to the caller.
    /// In module mode it is undefined, so never try to resume it with .then().
    fn write_driver(&self, output: &mut source::Source) {
        uwriteln!(
            output,
            "\
                let {promise}, {resolve}, {reject};
                function {normalize} (e) {{
                    // Native JSPI rejects a suspending import called from a
                    // core start function before entering its JS wrapper.
                    // At component instantiation time that always means the
                    // implicit synchronous task attempted to block.
                    if (typeof WebAssembly !== 'undefined' && typeof WebAssembly.SuspendError === 'function' && e instanceof WebAssembly.SuspendError) {{
                        return new WebAssembly.RuntimeError('cannot block a synchronous task before returning');
                    }}
                    return e;
                }}
                function {run_next} (value) {{
                    try {{
                        let done;
                        do {{
                            ({{ value, done }} = {gen}.next(value));
                        }} while (!(value instanceof Promise) && !done);
                        if (done) {{
                            return {resolve} ? {resolve}(value) : value;
                        }}
                        if (!{promise}) {promise} = new Promise((_resolve, _reject) => ({resolve} = _resolve, {reject} = _reject));
                        value.then({run_next}, e => {reject}({normalize}(e)));
                    }}
                    catch (e) {{
                        e = {normalize}(e);
                        if ({reject}) {reject}(e);
                        else throw e;
                    }}
                }}
                const {maybe_sync} = {run_next}(null);
                return {promise} || {maybe_sync};",
            gen = self.generator,
            promise = self.promise,
            resolve = self.resolve,
            reject = self.reject,
            normalize = self.normalize_instantiation_error,
            run_next = self.run_next,
            maybe_sync = self.maybe_sync_return,
        );
    }
}

impl JsBindgen<'_> {
    /// Return the JS binding for a host import's typed Wasm dispatcher.
    /// Generate its bytes and emit module loading/compilation code once per interned
    /// core type; the dispatcher bypasses JSPI when the caller cannot block.
    fn generate_host_import_module(
        &mut self,
        core_type: ModuleInternedTypeIndex,
        types: &ComponentTypes,
    ) -> String {
        if let Some(module) = self.host_import_modules.get(&core_type) {
            return module.local_name.clone();
        }

        let bytes = core::conditional_host_import(types[core_type].unwrap_func());
        let local_name = self.local_names.create_once("hostImportModule").to_string();
        let file_name = format!(
            "{}.conditional-host-import-{}.wasm",
            self.opts.name,
            self.host_import_modules.len(),
        );
        let bytes_js = bytes
            .iter()
            .map(|b| format!("0x{b:02x}"))
            .collect::<Vec<_>>()
            .join(", ");
        let compile = format!("new WebAssembly.Module(new Uint8Array([{bytes_js}]))");
        if self.opts.loads_conditional_suspending_wasm() {
            uwriteln!(
                self.src.js,
                "const {local_name} = (yield getCoreModule('{file_name}')) ?? {compile};"
            );
        } else {
            uwriteln!(self.src.js, "const {local_name} = {compile};");
        }
        self.host_import_modules.insert(
            core_type,
            HostImportModule {
                bytes,
                local_name: local_name.clone(),
                file_name,
            },
        );
        local_name
    }

    /// Allocate deconflicted local names for the instantiation helper
    fn instantiation_helper_names(&mut self) -> InstantiationHelperNames {
        InstantiationHelperNames {
            generator: self.local_names.create_once("gen").to_string(),
            promise: self.local_names.create_once("promise").to_string(),
            resolve: self.local_names.create_once("resolve").to_string(),
            reject: self.local_names.create_once("reject").to_string(),
            normalize_instantiation_error: self
                .local_names
                .create_once("normalizeInstantiationError")
                .to_string(),
            run_next: self.local_names.create_once("runNext").to_string(),
            maybe_sync_return: self.local_names.create_once("maybeSyncReturn").to_string(),
        }
    }

    /// Ordinary ES modules already wait for native core compilation and
    /// instantiation. Custom loaders and TLA-compatible modules keep the
    /// generator so callers can still observe synchronous completion.
    fn native_module_init(&self) -> bool {
        self.opts.instantiation_mode.is_none()
            && !self.opts.tla_compat
            && self
                .cm_runtime_es_module
                .is_none_or(crate::is_standard_checked_runtime)
    }

    /// Bind the operations for all synchronous export wrappers of this store.
    fn sync_export_runner(&mut self, sync_import_leaf: bool) -> String {
        let create = self.intrinsic_callback_reference(Intrinsic::AsyncTask(
            AsyncTaskIntrinsic::CreateNewCurrentImplicitThread,
        ));
        let lookup = self.intrinsic_callback_reference(Intrinsic::Component(
            ComponentIntrinsic::GetOrCreateAsyncState,
        ));
        let with_task = self.intrinsic_callback_reference(Intrinsic::WithGlobalCurrentThreadMetaFn);
        let runtime_error = self.intrinsic(Intrinsic::WebAssemblyRuntimeError);
        let may_block = if sync_import_leaf && self.current_adapters {
            String::new()
        } else {
            format!(
                "mayBlock: {},",
                self.intrinsic(Intrinsic::AsyncTask(
                    AsyncTaskIntrinsic::CurrentTaskMayBlock
                ))
            )
        };
        let uncaught = wasmtime_environ::Trap::UncaughtException.to_string();
        format!(
            "const _jcoRunSyncExport = _jcoCreateSyncExportRunner({{ createTask: {create}, lookup: {lookup}, withTask: {with_task}, {may_block} Exception: typeof WebAssembly === 'undefined' ? undefined : WebAssembly.Exception, RuntimeError: {runtime_error}, uncaughtException: {uncaught:?} }});"
        )
    }

    fn finish_component(
        &mut self,
        name: &str,
        files: &mut Files,
        opts: &TranspileOpts,
        intrinsic_definitions: source::Source,
        sync_import_leaf: bool,
    ) {
        // An empty component has no runtime state to stop. Keep its utility a
        // no-op so it does not acquire an otherwise-unused external runtime.
        let (stop_instance, when_idle) = if self.all_intrinsics.is_empty() {
            ("() => {}".to_string(), "async () => {}".to_string())
        } else {
            (
                self.intrinsic_callback_reference(Intrinsic::Component(
                    ComponentIntrinsic::StopInstance,
                )),
                self.intrinsic_callback_reference(Intrinsic::Component(
                    ComponentIntrinsic::WhenIdle,
                )),
            )
        };
        let call_tracking = self
            .call_tracking
            .then(|| self.intrinsic(Intrinsic::Component(ComponentIntrinsic::CallTracking)));
        let mut output = source::Source::default();
        let mut compilation_promises = source::Source::default();
        let mut core_exported_funcs = source::Source::default();

        for (core_export_fn, promising) in &self.all_core_exported_funcs {
            let local_name = self.local_names.get((core_export_fn, promising));
            if *promising {
                uwriteln!(
                    core_exported_funcs,
                    "{local_name} = WebAssembly.promising({core_export_fn});",
                );
            } else {
                uwriteln!(core_exported_funcs, "{local_name} = {core_export_fn};",);
            }
        }

        // adds a default implementation of `getCoreModule`
        if matches!(self.opts.instantiation_mode, Some(InstantiationMode::Async)) {
            uwriteln!(
                compilation_promises,
                "if (!getCoreModule) getCoreModule = (name) => {}new URL('./' + name, import.meta.url));",
                self.intrinsic_call_prefix(Intrinsic::FetchCompile)
            );
        }

        // A composition can embed the same core module more than once. Each
        // copy after the first reuses the first one's compiled module rather
        // than being emitted and compiled again.
        let duplicate_of = duplicate_core_modules(files, name, self.core_module_cnt);

        // Setup the compilation data and compilation promises
        let mut removed = BTreeSet::new();
        for (i, original) in duplicate_of.into_iter().enumerate() {
            let local_name = format!("module{i}");
            let mut name_idx = core_file_name(name, i as u32);
            if let Some(original) = original {
                // Leave a gap that later files fill, as for an inlined module
                files.remove(&name_idx).unwrap();
                if self.opts.instantiation_mode.is_none() {
                    assert!(removed.insert(i));
                }
                uwriteln!(
                    compilation_promises,
                    "const {local_name} = module{original};"
                );
                continue;
            }
            if self.opts.instantiation_mode.is_some() {
                // The caller supplies `getCoreModule`, so jco only picks the
                // file name; the caller's loader decides how to fetch it.
                //
                // The code appends `.gz` to the name only for a compressed
                // module. A loader that never sets `core_compression_cutoff`
                // sees the same uncompressed names as before.
                if self.opts.core_compression_cutoff > 0
                    && files.get_size(&name_idx).unwrap() >= self.opts.core_compression_cutoff
                {
                    let data = files.remove(&name_idx).unwrap();
                    let compressed = gzip_compress(&data);
                    let gz_name = format!("{name_idx}.gz");
                    files.insert(&gz_name, Cow::Owned(compressed));
                    uwriteln!(
                        compilation_promises,
                        "const {local_name} = getCoreModule('{gz_name}');"
                    );
                } else {
                    uwriteln!(
                        compilation_promises,
                        "const {local_name} = getCoreModule('{name_idx}');"
                    );
                }
            } else if files.get_size(&name_idx).unwrap() < self.opts.base64_cutoff {
                assert!(removed.insert(i));
                let data = files.remove(&name_idx).unwrap();
                uwriteln!(
                    compilation_promises,
                    "const {local_name} = {}'{}');",
                    self.intrinsic_call_prefix(Intrinsic::Base64Compile),
                    general_purpose::STANDARD_NO_PAD.encode(&data),
                );
            } else if self.opts.core_compression_cutoff > 0
                && files.get_size(&name_idx).unwrap() >= self.opts.core_compression_cutoff
            {
                // Maintain numerical file orderings when a previous file was
                // inlined
                if let Some(&replacement) = removed.iter().next() {
                    assert!(removed.remove(&replacement) && removed.insert(i));
                    let data = files.remove(&name_idx).unwrap();
                    name_idx = core_file_name(name, replacement as u32);
                    files.insert(&name_idx, data);
                }
                let data = files.remove(&name_idx).unwrap();
                let compressed = gzip_compress(&data);
                let gz_name = format!("{name_idx}.gz");
                files.insert(&gz_name, Cow::Owned(compressed));
                uwriteln!(
                    compilation_promises,
                    "const {local_name} = {}new URL('./{gz_name}', import.meta.url));",
                    self.intrinsic_call_prefix(Intrinsic::FetchCompressedCompile)
                );
            } else {
                // Maintain numerical file orderings when a previous file was
                // inlined
                if let Some(&replacement) = removed.iter().next() {
                    assert!(removed.remove(&replacement) && removed.insert(i));
                    let data = files.remove(&name_idx).unwrap();
                    name_idx = core_file_name(name, replacement as u32);
                    files.insert(&name_idx, data);
                }
                uwriteln!(
                    compilation_promises,
                    "const {local_name} = {}new URL('./{name_idx}', import.meta.url));",
                    self.intrinsic_call_prefix(Intrinsic::FetchCompile)
                );
            }
            if matches!(
                self.opts.instantiation_mode,
                None | Some(InstantiationMode::Async)
            ) {
                // Observe each load before another declaration can throw or
                // initialization can suspend. Keep the original value so its
                // error still propagates when the module is consumed.
                uwriteln!(
                    compilation_promises,
                    "Promise.resolve({local_name}).catch(() => {{}});"
                );
            }
        }

        // Render the telemery directive
        uwriteln!(output, r#""use components";"#);

        // Emit conditional-suspending trampolines as files so hosts can precompile them
        let mut conditional_suspending_compilations = source::Source::default();
        if self.opts.loads_conditional_suspending_wasm() {
            for module in self.host_import_modules.values() {
                files.push(&module.file_name, &module.bytes);
            }
            let wasm = Intrinsic::ConditionalSuspendingWasm.name();
            for intrinsic in self.all_intrinsics.iter() {
                let Some((suffix, bytes)) = intrinsic.conditional_suspending_wasm() else {
                    continue;
                };
                let file_name = format!("{name}.{suffix}.wasm");
                files.push(&file_name, bytes);
                uwriteln!(
                    conditional_suspending_compilations,
                    "{wasm}.{} = (yield getCoreModule('{file_name}')) ?? {};",
                    intrinsic.name(),
                    intrinsic.compile_conditional_suspending_js(),
                );
            }
        }

        let sync_export_runner = self
            .uses_sync_export_runner
            .then(|| self.sync_export_runner(sync_import_leaf));
        let render_args = RenderIntrinsicsArgs::builder()
            .intrinsics(&mut self.all_intrinsics)
            .instantiation_occurred(self.opts.instantiation_mode.is_some())
            .determinism_profile(AsyncDeterminismProfile::default())
            .transpile_opts(opts)
            .call_tracking(self.call_tracking)
            .sync_import_leaf(sync_import_leaf);
        #[cfg(feature = "external-runtime")]
        let render_args = render_args
            .external_runtime(self.cm_runtime_es_module.is_some())
            .standard_runtime(self.current_adapters);
        let mut js_intrinsics = render_intrinsics(render_args.build());
        if let Some(boundary) = &self.jspi_boundary {
            let message = js_string_literal(&format!(
                "WebAssembly JSPI is required for {boundary} (WebAssembly.Suspending and WebAssembly.promising)"
            ));
            js_intrinsics.prepend_str(&format!(
                "if (typeof WebAssembly === 'undefined' || typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function') throw new Error({message});\n"
            ));
        }
        if let Some(initializer) = sync_export_runner {
            let specifier = crate::intrinsics::ext::module_specifier(
                self.cm_runtime_es_module.expect("shared runtime"),
                "intrinsics/sync-export",
            )
            .expect("validated runtime base");
            uwriteln!(
                output,
                "import {{ createSyncExportRunner as _jcoCreateSyncExportRunner }} from {};",
                js_string_literal(&specifier)
            );
            uwriteln!(js_intrinsics, "{initializer}");
        }
        let mut util_members = format!("stop: {stop_instance}, whenIdle: {when_idle},");
        if let Some(tracking) = call_tracking {
            util_members.push_str(&format!("calls: {tracking}.publicAPI,"));
        }
        if self.all_intrinsics.contains(&Intrinsic::ComponentError) {
            util_members.push_str(
                "/** Test whether a value is a declared WIT result error from this instance. */
                isComponentError: value => value instanceof ComponentError,",
            );
        }
        let early_webidl_intrinsics = opts.instantiation_mode.is_none()
            && self.cm_runtime_es_module.is_some()
            && self
                .all_intrinsics
                .contains(&Intrinsic::WebIdl(WebIdlIntrinsic::GlobalThisIdlProxy));
        if let Some(base) = self.cm_runtime_es_module {
            ExternalRuntime.render_imports(
                &mut output,
                &self.all_intrinsics,
                base,
                sync_import_leaf,
                self.current_adapters,
            );
        }

        // Write out instantiation
        if let Some(instantiation) = &self.opts.instantiation_mode {
            // Bind the WebAssembly override before the intrinsics, which refer to it
            // by name. A nullish value at any level of `options` falls back to the
            // platform global. The default core instantiator is chosen afterwards so
            // that it uses the override too, and it calls the implementation as a
            // method so that custom implementations may rely on `this`.
            uwrite!(
                output,
                "\
                    export function instantiate(getCoreModule, imports, instantiateCore, options) {{
                        const WebAssembly = options?.shim?.globals?.WebAssembly ?? globalThis.WebAssembly;
                        {native_numeric_exports}{native_sync_imports}if (typeof instantiateCore === 'undefined') {{
                            if (typeof WebAssembly === 'undefined') throw new Error('no WebAssembly implementation is available: pass instantiateCore or options.shim.globals.WebAssembly');
                            instantiateCore = {};
                        }}
                        {}
                        {}
                        {}
                ",
                match instantiation {
                    InstantiationMode::Async =>
                        "(module, importObject) => WebAssembly.instantiate(module, importObject)",
                    InstantiationMode::Sync =>
                        "(module, importObject) => new WebAssembly.Instance(module, importObject)",
                },
                &js_intrinsics as &str,
                &intrinsic_definitions as &str,
                &compilation_promises as &str,
                native_sync_imports = self.local_names.try_get("native sync import instantiation")
                    .map(|name| format!("const {name} = instantiateCore === undefined && options == null;\n"))
                    .unwrap_or_default(),
                native_numeric_exports = self.local_names.try_get("native numeric export instantiation")
                    .map(|name| format!("const {name} = instantiateCore === undefined && options == null;\n"))
                    .unwrap_or_default(),
            );
        } else if early_webidl_intrinsics {
            // Direct WebIDL import destructuring invokes the contextual proxy.
            // Its version check and cache must already be initialized.
            output.push_str(&js_intrinsics);
        }

        // Render all imports
        let imports_object = if self.opts.instantiation_mode.is_some() {
            Some("imports")
        } else {
            None
        };
        self.esm_bindgen.render_imports_with_runtime(
            &mut output,
            imports_object,
            &mut self.local_names,
            self.cm_runtime_es_module.is_some(),
        );

        // Create instantiation code
        if self.opts.instantiation_mode.is_some() {
            uwrite!(&mut self.src.js, "{}", &core_exported_funcs as &str);
            self.esm_bindgen.render_exports_with_util_members(
                &mut self.src.js,
                self.opts.instantiation_mode.is_some(),
                &mut self.local_names,
                opts,
                Some(&util_members),
            );
            let helper = self.instantiation_helper_names();
            uwrite!(
                output,
                "\
                        let {gen} = (function* _initGenerator () {{
                            {}\
                            {}\
                            {};
                        }})();
                ",
                &conditional_suspending_compilations as &str,
                &self.src.js_init as &str,
                &self.src.js as &str,
                gen = helper.generator,
            );
            helper.write_driver(&mut output);
            uwriteln!(output, "}};");
        } else {
            if !early_webidl_intrinsics {
                output.push_str(&js_intrinsics);
            }
            output.push_str(&intrinsic_definitions);
            output.push_str(&self.src.js);
            if self.native_module_init() {
                uwrite!(
                    output,
                    "await (async () => {{
                        try {{
                            {}\
                            {}\
                            {}\
                        }} catch (e) {{
                            if (typeof WebAssembly !== 'undefined' && typeof WebAssembly.SuspendError === 'function' && e instanceof WebAssembly.SuspendError) {{
                                throw new WebAssembly.RuntimeError('cannot block a synchronous task before returning');
                            }}
                            throw e;
                        }}
                    }})();",
                    &compilation_promises as &str,
                    &self.src.js_init as &str,
                    &core_exported_funcs as &str,
                );
            } else {
                let (maybe_init_export, maybe_init) = if self.opts.tla_compat {
                    uwriteln!(self.src.js_init, "_initialized = true;");
                    ("let _initialized = false;\nexport ", "")
                } else {
                    ("", "await $init;")
                };
                let helper = self.instantiation_helper_names();
                uwrite!(
                    output,
                    "\
                    {maybe_init_export}const $init = (() => {{
                        let {gen} = (function* _initGenerator () {{
                            {}\
                            {}\
                            {}\
                        }})();
                    ",
                    &compilation_promises as &str,
                    &self.src.js_init as &str,
                    &core_exported_funcs as &str,
                    gen = helper.generator,
                );
                helper.write_driver(&mut output);
                uwriteln!(output, "}})();\n{maybe_init}");
            }

            self.esm_bindgen.render_exports_with_util_members(
                &mut output,
                self.opts.instantiation_mode.is_some(),
                &mut self.local_names,
                opts,
                None,
            );
        }

        // The generated ES module will have a `util` member that can be used,
        // (but may be empty), which hosts can use to perform special functionality
        // like nesting futures where necessary.
        self.write_util_export(&mut output, &util_members);

        let mut bytes = output.as_bytes();
        // strip leading newline
        if bytes[0] == b'\n' {
            bytes = &bytes[1..];
        }
        files.push(&format!("{name}.js"), bytes);
    }

    /// The runtime generating intrinsics for these bindings.
    fn runtime(&self) -> &'static dyn IntrinsicRuntime {
        runtime::select(self.cm_runtime_es_module.is_some())
    }

    fn intrinsic(&mut self, intrinsic: Intrinsic) -> String {
        self.all_intrinsics.insert(intrinsic);
        self.runtime().reference(intrinsic).to_string()
    }

    fn intrinsic_call(&mut self, intrinsic: Intrinsic, operands: &str) -> String {
        self.all_intrinsics.insert(intrinsic);
        self.runtime().call(intrinsic, operands)
    }

    fn intrinsic_call_prefix(&mut self, intrinsic: Intrinsic) -> String {
        self.all_intrinsics.insert(intrinsic);
        self.runtime().call_prefix(intrinsic, true)
    }

    fn intrinsic_bind_callback_prefix(&mut self, intrinsic: Intrinsic) -> String {
        self.all_intrinsics.insert(intrinsic);
        self.runtime().bind_callback_prefix(intrinsic, true)
    }

    fn intrinsic_bind_callback(&mut self, intrinsic: Intrinsic, operands: &str) -> String {
        self.all_intrinsics.insert(intrinsic);
        self.runtime().bind_callback(intrinsic, operands)
    }

    fn intrinsic_callback_reference(&mut self, intrinsic: Intrinsic) -> String {
        self.all_intrinsics.insert(intrinsic);
        self.runtime().callback_reference(intrinsic)
    }

    /// Write out utility helpers/objects (available via esModule._util)
    fn write_util_export(&mut self, output: &mut source::Source, util_members: &str) {
        // Future` class that can be used by external consumers (e.g. host code) to build nested future values
        //
        // This class is exposed via module._util, always
        let needs_host_future = if self.cm_runtime_es_module.is_some() {
            crate::intrinsics::ext::uses_context(
                &self.all_intrinsics,
                crate::intrinsics::ext::RuntimeContextIntrinsic::Future(
                    crate::intrinsics::ext::FutureContextIntrinsic::InitializeHostFutureClass,
                ),
            )
        } else {
            self.all_intrinsics.contains(&Intrinsic::AsyncFuture(
                AsyncFutureIntrinsic::HostFutureClass,
            ))
        };
        let maybe_ext_future_class = if needs_host_future {
            r#"
                  Future: class Future {
                      #value;
                      #hidden = 0;
                      constructor(value) {
                          this.#value = value;
                      }
                      get then() {
                          if (this.#hidden !== 0) {
                              return undefined;
                          }
                          return (resolve) => {
                              if (this.#value instanceof Future) {
                                  this.#value.resolveAsValue(resolve);
                              } else {
                                  resolve(this.#value);
                              }
                          };
                      }
                      resolveAsValue(resolve) {
                          this.#hidden++;
                          try {
                              resolve(this);
                          } finally {
                              this.#hidden--;
                          }
                      }
                  },
                "#
            .to_string()
        } else {
            "".into()
        };

        let members = if self.opts.instantiation_mode.is_none() {
            util_members
        } else {
            ""
        };
        uwriteln!(
            output,
            r#"
              export const _util = {{
                  {members}
                  {maybe_ext_future_class}
              }}
            "#,
        );
    }
}

#[derive(Default)]
struct AsyncAnalysis {
    /// Lowered imports which were colored async while their bindings were generated.
    suspending_trampolines: HashSet<TrampolineIndex>,

    /// Async properties of each instantiated core module's functions.
    core_functions: PrimaryMap<RuntimeInstanceIndex, CoreFunctionAsyncAnalysis>,

    /// Component exports inferred to need Promise-returning JS bindings.
    inferred_exports: HashSet<String>,
}

struct CoreFunctionAsyncAnalysis {
    /// Core functions which transitively reach a JSPI-suspending import.
    may_suspend: HashSet<FuncIndex>,

    /// Core functions which transitively require Promise-returning export bindings.
    requires_promise_binding: HashSet<FuncIndex>,
}

/// Helper structure used to generate the `instantiate` method of a component.
///
/// This is the main structure for parsing the output of Wasmtime.
pub(crate) struct Instantiator<'a, 'b> {
    src: Source,
    bindgen: &'a mut JsBindgen<'b>,
    modules: &'a PrimaryMap<StaticModuleIndex, core::Translation<'a>>,
    instances: PrimaryMap<RuntimeInstanceIndex, StaticModuleIndex>,
    /// Owning component for each core instance; fused adapters have no owner.
    core_instance_owners: PrimaryMap<RuntimeInstanceIndex, Option<RuntimeComponentInstanceIndex>>,
    types: &'a ComponentTypes,
    resolve: &'a Resolve,
    world: WorldId,
    sizes: SizeAlign,
    component: &'a Component,

    /// Map of error contexts tables for a given component & error context index pair
    /// that have been initialized
    error_context_component_initialized: PrimaryMap<RuntimeComponentInstanceIndex, bool>,
    error_context_component_table_initialized:
        PrimaryMap<TypeComponentLocalErrorContextTableIndex, bool>,

    /// Component-level translation information, including trampolines
    translation: &'a ComponentTranslation,

    /// Lookup of exported types to resource indices
    exports_resource_types: BTreeMap<TypeId, ResourceIndex>,
    /// Lookup of resource indices to exported types
    exports_resource_index_types: BTreeMap<ResourceIndex, TypeId>,

    /// Lookup of imported types to resource indices
    imports_resource_types: BTreeMap<TypeId, ResourceIndex>,
    /// Lookup of resource indices to imported types
    #[allow(unused)]
    imports_resource_index_types: BTreeMap<ResourceIndex, TypeId>,

    resources_initialized: BTreeMap<ResourceIndex, bool>,
    resource_tables_initialized: BTreeMap<TypeResourceTableIndex, bool>,

    exports: BTreeMap<String, WorldKey>,
    imports: BTreeMap<String, WorldKey>,
    /// Instance flags which references have been emitted externally at least once.
    /// Maps each flags cell to whether a core module imports it as a Wasm global.
    used_instance_flags: RefCell<BTreeMap<RuntimeComponentInstanceIndex, bool>>,
    defined_resource_classes: BTreeSet<String>,
    async_imports: HashSet<String>,
    async_exports: HashSet<String>,
    lowering_options:
        PrimaryMap<LoweredIndex, (&'a CanonicalOptions, TrampolineIndex, TypeFuncIndex)>,

    /// Mapping of stream table indices to component indices
    stream_tables: BTreeMap<TypeStreamTableIndex, RuntimeComponentInstanceIndex>,

    /// Mapping of future table indices to component indices
    future_tables: BTreeMap<TypeFutureTableIndex, RuntimeComponentInstanceIndex>,

    /// Mapping of err ctx indices to component indices
    err_ctx_tables:
        BTreeMap<TypeComponentLocalErrorContextTableIndex, RuntimeComponentInstanceIndex>,

    /// Map of exported resources built during export bindgen
    resource_exports: ResourceMap,
    /// Map of imported resources built during export bindgen
    resource_imports: ResourceMap,

    /// Component index of the module that is currentlty being initialized
    ///
    /// This is only populated after processing of `GlobalInitializer::InstantiateModule`
    /// blocks has started, and is likely to be stale if read too late (i.e. it will be set
    /// to the last module processed).
    init_current_module: Option<RuntimeComponentInstanceIndex>,

    /// Component instances whose core modules import `context.get`/`context.set`.
    /// These need a task whenever generated host-side JS enters guest core
    /// Wasm, including core start functions and resource destructors.
    context_components: RefCell<BTreeSet<RuntimeComponentInstanceIndex>>,

    direct_sync_imports: bool,
    async_analysis: AsyncAnalysis,

    /// Whether synchronous calls are generated without the task machinery
    /// (see [`SyncFastPathBlocker`]).
    sync_fast_path: bool,

    /// Lift and lower function expressions that have been given a shared name,
    /// keyed by the expression they evaluate.
    ///
    /// An expression used by several functions is emitted once as a memoizing
    /// getter that every use site calls, so a type's metadata is built at most
    /// once per instance rather than at every use site and on every call.
    /// Each entry is an index into `lift_lower_fn_defs`.
    lift_lower_fn_names: HashMap<String, usize>,
    /// Getter names and expressions in the order they were first requested.
    lift_lower_fn_defs: Vec<(String, String)>,
    /// Getters that per-call code uses, such as stream and future element
    /// metadata. They are always emitted so that a call never rebuilds them.
    pinned_lift_lower_fns: HashSet<String>,

    /// Static descriptors of guest exports whose tasks the runtime starts, by name.
    export_task_descriptors: Vec<(String, String)>,
}

/// Bytes of repeated lift or lower expressions that a shared getter must save
/// before it is emitted. Compression already removes nearby repetition, so a
/// getter for a small or rarely repeated expression only adds code.
const HOISTED_LIFT_LOWER_MIN_SAVING: usize = 1000;

impl<'a> ManagesIntrinsics for Instantiator<'a, '_> {
    fn add_intrinsic(&mut self, intrinsic: Intrinsic) {
        self.bindgen.intrinsic(intrinsic);
    }
}

impl<'a> Instantiator<'a, '_> {
    /// Give a lift or lower function expression a shared, lazily built name.
    ///
    /// Expressions that are already a plain identifier are returned as-is.
    /// Any other expression builds metadata (and closures) when evaluated, so an
    /// expression that several functions use is emitted once as a memoizing
    /// getter, and the returned call to that getter is used in its place.
    /// [`Self::hoisted_definitions`] puts an expression used only once back in place.
    fn shared_lift_lower_fn(&mut self, prefix: &str, expr: String) -> String {
        let expr = expr.trim();
        if is_js_identifier(expr) {
            return expr.to_string();
        }
        let index = match self.lift_lower_fn_names.get(expr) {
            Some(&index) => index,
            None => {
                let index = self.lift_lower_fn_defs.len();
                self.lift_lower_fn_names.insert(expr.to_string(), index);
                self.lift_lower_fn_defs
                    .push((format!("{prefix}{index}"), expr.to_string()));
                index
            }
        };
        format!("{}()", self.lift_lower_fn_defs[index].0)
    }

    /// Share a lift or lower expression that per-call code embeds, whatever its size.
    ///
    /// Stream and future element metadata is built when a stream or future is
    /// created or transferred, so an inlined expression would be rebuilt then.
    fn pinned_lift_lower_fn(&mut self, expr: String) -> String {
        if let Some(name) = expr.strip_suffix("()")
            && self.lift_lower_fn_defs.iter().any(|(def, _)| def == name)
        {
            self.pinned_lift_lower_fns.insert(name.to_string());
        }
        expr
    }

    /// Emit the definitions shared by the instance's functions ahead of them.
    ///
    /// Export task descriptors only refer to later bindings from within functions.
    /// The memoizing getters created by [`Self::shared_lift_lower_fn`] are function
    /// declarations, and evaluate their expression on first use, after the tables
    /// and classes it refers to have been initialized.
    fn hoisted_definitions(&mut self) {
        let mut definitions = source::Source::default();
        for (name, descriptor) in mem::take(&mut self.export_task_descriptors) {
            uwriteln!(definitions, "const {name} = {descriptor};");
        }
        // A getter pays for itself only when it replaces enough repeated code;
        // otherwise its expression is put back at each call. A call can sit
        // inside a later getter's expression, so later getters are resolved
        // first. The emitted text is what counts: one requested expression can
        // be written more than once.
        let mut getters = mem::take(&mut self.lift_lower_fn_defs);
        let mut hoisted = vec![true; getters.len()];
        for index in (0..getters.len()).rev() {
            let call = format!("{}()", getters[index].0);
            let (_, later) = getters.split_at_mut(index);
            let (getter, later) = later.split_first_mut().expect("getter at index");
            let texts: Vec<&mut String> = later
                .iter_mut()
                .zip(&hoisted[index + 1..])
                .filter(|(_, hoisted)| **hoisted)
                .map(|((_, expr), _)| expr)
                .chain([
                    self.src.js.as_mut_string(),
                    self.src.js_init.as_mut_string(),
                ])
                .collect();
            let calls: usize = texts.iter().map(|text| text.matches(&call).count()).sum();
            if calls == 0
                || self.pinned_lift_lower_fns.contains(&getter.0)
                || getter.1.len() * (calls - 1) > HOISTED_LIFT_LOWER_MIN_SAVING
            {
                continue;
            }
            let inline = format!("({})", getter.1);
            for text in texts {
                if text.contains(&call) {
                    *text = text.replace(&call, &inline);
                }
            }
            hoisted[index] = false;
        }
        for ((name, expr), hoisted) in getters.into_iter().zip(hoisted) {
            if !hoisted {
                continue;
            }
            uwriteln!(
                definitions,
                "let {name}Value;\nfunction {name}() {{ return {name}Value || ({name}Value = {expr}); }}"
            );
        }
        if !definitions.is_empty() {
            self.src.js.prepend_str(&definitions);
        }
    }

    /// A matching runtime permits the standard task shortcuts. Implementing
    /// only the sync-import extension preserves observable provider calls.
    fn is_standard_sync_leaf(&self) -> bool {
        self.direct_sync_imports && self.bindgen.current_adapters
    }

    fn stream_elem_meta_js(&mut self, table_idx: TypeStreamTableIndex) -> String {
        let stream_ty = &self.types[self.types[table_idx].ty];
        self.async_payload_meta_js(stream_ty.payload)
    }

    fn async_payload_meta_js(&mut self, payload: Option<InterfaceType>) -> String {
        let payload_ty_name_js = payload
            .map(|ty| format!("'{ty:?}'"))
            .unwrap_or_else(|| "null".into());

        let (
            align32,
            size32,
            flat_count,
            lift_fn,
            lower_fn,
            is_none,
            is_numeric,
            is_borrowed,
            is_async_value,
            typed_array,
        ) = match payload {
            None => (
                0,
                0,
                "0".into(),
                "null".into(),
                "null".into(),
                true,
                false,
                false,
                false,
                "undefined",
            ),
            Some(ty) => {
                let cabi = self.types.canonical_abi(&ty);
                (
                    cabi.align32,
                    cabi.size32,
                    cabi.flat_count
                        .map(|count| count.to_string())
                        .unwrap_or_else(|| "null".into()),
                    {
                        let expr = gen_flat_lift_fn_js_expr(self, &ty, &None);
                        self.pinned_lift_lower_fn(expr)
                    },
                    {
                        let expr = gen_flat_lower_fn_js_expr(self, &ty, &None);
                        self.pinned_lift_lower_fn(expr)
                    },
                    false,
                    matches!(
                        ty,
                        InterfaceType::U8
                            | InterfaceType::U16
                            | InterfaceType::U32
                            | InterfaceType::U64
                            | InterfaceType::S8
                            | InterfaceType::S16
                            | InterfaceType::S32
                            | InterfaceType::S64
                            | InterfaceType::Float32
                            | InterfaceType::Float64
                    ),
                    matches!(ty, InterfaceType::Borrow(_)),
                    matches!(ty, InterfaceType::Stream(_) | InterfaceType::Future(_)),
                    js_typed_array_ctor(&ty).unwrap_or("undefined"),
                )
            }
        };

        format!(
            r#"{{
                liftFn: {lift_fn},
                lowerFn: {lower_fn},
                payloadTypeName: {payload_ty_name_js},
                isNone: {is_none},
                isNumeric: {is_numeric},
                isBorrowed: {is_borrowed},
                isAsyncValue: {is_async_value},
                typedArray: {typed_array},
                flatCount: {flat_count},
                align32: {align32},
                size32: {size32},
            }}"#
        )
    }

    fn initialize(&mut self) {
        // Populate reverse map from import and export names to world items
        for (key, _) in &self.resolve.worlds[self.world].imports {
            let name = &self.resolve.name_world_key(key);
            self.imports.insert(name.to_string(), key.clone());
        }
        for (key, _) in &self.resolve.worlds[self.world].exports {
            let name = &self.resolve.name_world_key(key);
            self.exports.insert(name.to_string(), key.clone());
        }

        // Populate reverse map from TypeId to ResourceIndex
        // Populate the resource type to resource index map
        for (key, item) in &self.resolve.worlds[self.world].imports {
            let name = &self.resolve.name_world_key(key);
            let Some((_, (_, import))) = self
                .component
                .import_types
                .iter()
                .find(|(_, (impt_name, _))| impt_name.as_str() == name.as_str())
            else {
                match item {
                    WorldItem::Interface { .. } => {
                        unreachable!("unexpected interface in import types during initialization")
                    }
                    WorldItem::Function(_) => {
                        unreachable!("unexpected function in import types during initialization")
                    }
                    WorldItem::Type { id, .. } => {
                        assert!(!matches!(
                            self.resolve.types[*id].kind,
                            TypeDefKind::Resource
                        ))
                    }
                }
                continue;
            };
            match item {
                WorldItem::Interface { id, .. } => {
                    let TypeDef::ComponentInstance(instance) = &import.ty else {
                        unreachable!("unexpectedly non-component instance import in interface")
                    };
                    let import_ty = &self.types[*instance];
                    let iface = &self.resolve.interfaces[*id];
                    for (ty_name, ty) in &iface.types {
                        match &import_ty.exports.get(ty_name.as_str()) {
                            None => {}
                            Some(ComponentExtern {
                                ty: TypeDef::Resource(resource_table_idx),
                                ..
                            }) => {
                                let ty = dealias(self.resolve, *ty);
                                let resource_table_ty = &self.types[*resource_table_idx];
                                let concrete_ty = resource_table_ty.unwrap_concrete_ty();
                                self.imports_resource_types.insert(ty, concrete_ty);
                                self.imports_resource_index_types.insert(concrete_ty, ty);
                            }
                            Some(ComponentExtern {
                                ty: TypeDef::Interface(_),
                                ..
                            }) => {}
                            Some(_) => unreachable!("unexpected type in interface"),
                        }
                    }
                }
                WorldItem::Function(_) => {}
                WorldItem::Type { id, .. } => match import {
                    ComponentExtern {
                        ty: TypeDef::Resource(resource),
                        ..
                    } => {
                        let ty = dealias(self.resolve, *id);
                        let resource_table_ty = &self.types[*resource];
                        let concrete_ty = resource_table_ty.unwrap_concrete_ty();
                        self.imports_resource_types.insert(ty, concrete_ty);
                        self.imports_resource_index_types.insert(concrete_ty, ty);
                    }
                    ComponentExtern {
                        ty: TypeDef::Interface(_),
                        ..
                    } => {}
                    _ => unreachable!("unexpected type in import world item"),
                },
            }
        }
        self.exports_resource_types = self.imports_resource_types.clone();
        self.exports_resource_index_types = self.imports_resource_index_types.clone();

        for (key, item) in &self.resolve.worlds[self.world].exports {
            let name = &self.resolve.name_world_key(key);
            let (_, (export_idx, _extern_data)) = self
                .component
                .exports
                .raw_iter()
                .find(|(expt_name, _)| ***expt_name == **name)
                .unwrap();
            let export = &self.component.export_items[*export_idx];
            match item {
                WorldItem::Interface { id, .. } => {
                    let iface = &self.resolve.interfaces[*id];
                    let Export::Instance { exports, .. } = &export else {
                        unreachable!("unexpectedly non export instance item")
                    };
                    for (ty_name, ty) in &iface.types {
                        let (export_idx, _exern_data) =
                            exports.get(ty_name, &NameMapNoIntern).unwrap();
                        match self.component.export_items[*export_idx] {
                            Export::Type(TypeDef::Resource(resource)) => {
                                let ty = dealias(self.resolve, *ty);
                                let resource_table_ty = &self.types[resource];
                                let concrete_ty = resource_table_ty.unwrap_concrete_ty();
                                self.exports_resource_types.insert(ty, concrete_ty);
                                self.exports_resource_index_types.insert(concrete_ty, ty);
                            }
                            Export::Type(_) => {}
                            _ => unreachable!(
                                "unexpected type in component export items on iface [{iface_name}]",
                                iface_name = iface.name.as_deref().unwrap_or("<unknown>"),
                            ),
                        }
                    }
                }
                WorldItem::Function(_) => {}
                WorldItem::Type { .. } => unreachable!("unexpected exported world item type"),
            }
        }
    }

    fn instantiate(&mut self, num_resource_tables: usize) -> anyhow::Result<()> {
        // Handle all built in trampolines
        for (i, trampoline) in self.translation.trampolines.iter() {
            let Trampoline::LowerImport {
                index,
                lower_ty,
                options,
            } = trampoline
            else {
                continue;
            };

            let options = self
                .component
                .options
                .get(*options)
                .expect("failed to find canon options");

            let i = self.lowering_options.push((options, i, *lower_ty));
            assert_eq!(i, *index);
        }

        if self.sync_fast_path {
            uwriteln!(
                self.src.js,
                "// Sync fast path: the first error a host function threw in the running export call, boxed, or null."
            );
            uwriteln!(self.src.js, "let {SYNC_FAST_PATH_CALL_FAILURE} = null;");
        }

        // Set up global stream map, which is used by intrinsics like stream.transfer.
        // Register the intrinsic so the `const STREAM_TABLES = {};` declaration
        // is emitted before these per-table assignments — without that, the
        // generated module references an undeclared identifier and fails to
        // load (ReferenceError: STREAM_TABLES is not defined).
        if !self.stream_tables.is_empty() {
            let global_stream_table_map = self.bindgen.intrinsic(Intrinsic::AsyncStream(
                AsyncStreamIntrinsic::GlobalStreamTableMap,
            ));
            let rep_table_class = self.bindgen.intrinsic(Intrinsic::RepTableClass);
            for (table_idx, component_idx) in self.stream_tables.iter() {
                self.src.js.push_str(&format!(
                    "{global_stream_table_map}[{}] = {{ componentIdx: {}, table: new {rep_table_class}() }};\n",
                    table_idx.as_u32(),
                    component_idx.as_u32(),
                ));
            }
        }

        // Set up global future map, which is used by intrinsics like future.transfer.
        // Same registration fix as above for FUTURE_TABLES.
        if !self.future_tables.is_empty() {
            let global_future_table_map = self.bindgen.intrinsic(Intrinsic::AsyncFuture(
                AsyncFutureIntrinsic::GlobalFutureTableMap,
            ));
            let rep_table_class = self.bindgen.intrinsic(Intrinsic::RepTableClass);
            for (table_idx, component_idx) in self.future_tables.iter() {
                self.src.js.push_str(&format!(
                    "{global_future_table_map}[{}] = {{ componentIdx: {}, table: new {rep_table_class}() }};\n",
                    table_idx.as_u32(),
                    component_idx.as_u32(),
                ));
            }
        }

        // Set up global error context map, which is used by intrinsics like err_ctx.transfer.
        // Same registration fix as above for ERR_CTX_TABLES.
        if !self.err_ctx_tables.is_empty() {
            let global_err_ctx_table_map = self
                .bindgen
                .intrinsic(Intrinsic::ErrCtx(ErrCtxIntrinsic::GlobalErrCtxTableMap));
            let rep_table_class = self.bindgen.intrinsic(Intrinsic::RepTableClass);
            for (table_idx, component_idx) in self.err_ctx_tables.iter() {
                self.src.js.push_str(&format!(
                    "{global_err_ctx_table_map}[{}] = {{ componentIdx: {}, table: new {rep_table_class}() }};\n",
                    table_idx.as_u32(),
                    component_idx.as_u32(),
                ));
            }
        }

        // Process global initializers
        //
        // The order of initialization is unfortunately quite fragile.
        //
        // We take care in processing module instantiations because we must ensure that
        // $wit-component.fixups must be instantiated directly after $wit-component.shim
        //
        let mut lower_import_initializers = Vec::new();

        // Process first n lower import initializers until the first instantiate module initializer
        for init in self.component.initializers.iter() {
            match init {
                GlobalInitializer::InstantiateModule(_m, _maybe_idx) => {
                    // Ensure lower import initializers are processed before the first module instantiation
                    for lower_import_init in lower_import_initializers.drain(..) {
                        self.instantiation_global_initializer(lower_import_init);
                    }
                }

                // We push lower import initializers down to right before instantiate, so that the
                // memory, realloc and postReturn functions are available to the import lowerings
                // for optimized bindgen
                GlobalInitializer::LowerImport { .. } => {
                    lower_import_initializers.push(init);
                    continue;
                }
                _ => {}
            }

            self.instantiation_global_initializer(init);
        }

        // Process lower import initializers that were discovered after the last module instantiation
        for init in lower_import_initializers.drain(..) {
            self.instantiation_global_initializer(init);
        }

        // Fused adapters can transfer a returned resource into a table whose
        // instance never uses resource.new/rep/drop or exposes it to JS. Such a
        // table still needs its owning instance before its first allocation,
        // otherwise the transfer helper creates a separate handle index space.
        for index in 0..num_resource_tables {
            let table = TypeResourceTableIndex::from_u32(index as u32);
            if matches!(self.types[table], TypeResourceTable::Concrete { .. }) {
                self.ensure_resource_table(table);
            }
        }

        // Process imports and build mappings
        self.process_imports();

        // Process exports and build mappings
        self.process_exports()?;

        // Some trampolines that correspond to host-provided imports need to be defined before the
        // instantiation bits since they are referred to.
        for (i, trampoline) in self
            .translation
            .trampolines
            .iter()
            .filter(|(_, t)| Instantiator::is_early_trampoline(t))
        {
            self.trampoline(i, trampoline);
        }

        self.wrap_initialization_in_context_tasks();

        if self.bindgen.opts.instantiation_mode.is_some() {
            let js_init = mem::take(&mut self.src.js_init);
            self.src.js.push_str(&js_init);
        }

        // Trampolines here so we have static module indices, and resource maps populated
        // (both imports and exports may still be populting resource map)
        for (i, trampoline) in self
            .translation
            .trampolines
            .iter()
            .filter(|(_, t)| !Instantiator::is_early_trampoline(t))
        {
            self.trampoline(i, trampoline);
        }
        Ok(())
    }

    fn wrap_initialization_in_context_tasks(&mut self) {
        let component_indices = self
            .context_components
            .borrow()
            .iter()
            .copied()
            .collect::<Vec<_>>();
        if component_indices.is_empty() {
            return;
        }

        let create_implicit_thread = self.bindgen.intrinsic_call_prefix(Intrinsic::AsyncTask(
            AsyncTaskIntrinsic::CreateNewCurrentImplicitThread,
        ));
        let set_thread_meta = self
            .bindgen
            .intrinsic_call_prefix(Intrinsic::SetGlobalCurrentThreadMetaFn);
        let clear_thread_meta = self
            .bindgen
            .intrinsic_call_prefix(Intrinsic::ClearGlobalCurrentThreadMetaFn);

        let mut setup = source::Source::default();
        for component_idx in &component_indices {
            uwriteln!(setup, "let _initTask{};", component_idx.as_u32());
            uwriteln!(setup, "let _initTaskID{};", component_idx.as_u32());
            uwriteln!(setup, "let _initThreadID{};", component_idx.as_u32());
        }
        uwriteln!(setup, "try {{");
        for component_idx in &component_indices {
            let component_idx = component_idx.as_u32();
            uwriteln!(
                setup,
                r#"
                {{
                  const {{ task, taskID, threadID }} = {create_implicit_thread}{{
                      componentIdx: {component_idx},
                      isAsync: false,
                      callingWasmExport: true,
                      entryFnName: '<initialize>',
                  }});
                  _initTask{component_idx} = task;
                  _initTaskID{component_idx} = taskID;
                  _initThreadID{component_idx} = threadID;
                  {set_thread_meta}{{ componentIdx: {component_idx}, taskID, threadID }});
                }}
                "#,
            );
        }
        self.src.js_init.prepend_str(&setup);

        uwriteln!(self.src.js_init, "}} finally {{");
        for component_idx in component_indices.iter().rev() {
            let component_idx = component_idx.as_u32();
            uwriteln!(
                self.src.js_init,
                r#"
                  {clear_thread_meta}{{ componentIdx: {component_idx}, taskID: _initTaskID{component_idx}, threadID: _initThreadID{component_idx} }});
                  // Initialization is finished: retire its task and release the
                  // implicit thread's instance-scoped index for the first call.
                  if (_initTask{component_idx}) {{
                    _initTask{component_idx}.resolve([]);
                    _initTask{component_idx}.exit({{ skipExclusiveLockCheck: true }});
                  }}
                "#,
            );
        }
        uwriteln!(self.src.js_init, "}}");
    }

    fn begin_local_resource_class(&mut self, local_name: &str) {
        self.defined_resource_classes.insert(local_name.to_string());
        // Set the roots once at class definition. Lifted handles and constructor
        // results can then share the resource's methods and retain instanceof.
        uwriteln!(
            self.src.js,
            "\nclass {local_name} {{
                static {{
                    Object.setPrototypeOf(this.prototype, null);
                    Object.setPrototypeOf(this, null);
                }}"
        );
    }

    fn ensure_local_resource_class(&mut self, local_name: String) {
        if !self.defined_resource_classes.contains(&local_name) {
            self.begin_local_resource_class(&local_name);
            uwriteln!(
                self.src.js,
                "constructor () {{
                    throw new Error('\"{local_name}\" resource does not define a constructor');
                }}
            }}"
            );
        }
    }

    /// Make the static member `member_name` of a resource class assignable,
    /// when a class does not let that member be assigned as it is.
    fn make_class_static_writable(&mut self, local_name: &str, member_name: &str) {
        if is_readonly_class_static(member_name) {
            uwriteln!(
                self.src.js,
                "\nObject.defineProperty({local_name}, '{member_name}', {{ writable: true, configurable: true }});"
            );
        }
    }

    fn resource_definitions(&mut self) {
        // It is theoretically possible for locally defined resources used in no functions
        // to still be exported
        for resource in 0..self.component.num_resources {
            let resource = ResourceIndex::from_u32(resource);
            let is_imported = self.component.defined_resource_index(resource).is_none();
            if is_imported {
                continue;
            }
            if let Some(local_name) = self.bindgen.local_names.try_get(resource) {
                self.ensure_local_resource_class(local_name.to_string());
            }
        }

        // TODO(feat): In the past, we could eagerly build a mapping of resources defined to the tables they correspond to
        // to make runtime checks of which table a resource must have been created into first (i.e. the component that implements
        // creation of a given resource) a particular resource faster.
        //
        // This logic was based on component.num_resources and was broken for composed components --
        // wasmtime-environ reported a smaller number of resources, and the check was geared towards a *single* component,
        // not tying a particular component to a particular table (it is possible for *sub components* to originate different
        // resources).
        //
        // In theory, it should be posible to build this knowledge statically rather than at resource creation,
        // so in the future we should attempt to rebulid that code, if possible.
        //
        // Note that at runtime wasmtime maintains this information and looks it up during a transfer operation, see:
        //   - https://github.com/bytecodealliance/wasmtime/blob/5f3b67ea055857020bd1ac1f2c3f7fa2e6c31ec0/crates/wasmtime/src/runtime/component/instance.rs#L424
        //   - https://github.com/bytecodealliance/wasmtime/blob/9c49989a2e71382fd8639288088472f150f2f534/crates/wasmtime/src/runtime/vm/component.rs#L847
    }

    /// Ensure a component-local `error-context` table has been created
    ///
    /// # Arguments
    ///
    /// * `component_idx` - component index
    /// * `err_ctx_tbl_idx` - The component-local error-context table index
    ///
    fn ensure_error_context_local_table(
        &mut self,
        component_idx: RuntimeComponentInstanceIndex,
        err_ctx_tbl_idx: TypeComponentLocalErrorContextTableIndex,
    ) {
        if self.error_context_component_initialized[component_idx]
            && self.error_context_component_table_initialized[err_ctx_tbl_idx]
        {
            return;
        }
        let err_ctx_local_tables = self
            .bindgen
            .intrinsic(Intrinsic::ErrCtx(ErrCtxIntrinsic::ComponentLocalTable));
        let rep_table_class = self.bindgen.intrinsic(Intrinsic::RepTableClass);
        let c = component_idx.as_u32();
        if !self.error_context_component_initialized[component_idx] {
            uwriteln!(self.src.js, "{err_ctx_local_tables}.set({c}, new Map());");
            self.error_context_component_initialized[component_idx] = true;
        }
        if !self.error_context_component_table_initialized[err_ctx_tbl_idx] {
            let t = err_ctx_tbl_idx.as_u32();
            uwriteln!(
                self.src.js,
                "{err_ctx_local_tables}.get({c}).set({t}, new {rep_table_class}({{ target: `component [{c}] local error ctx table [{t}]` }}));"
            );
            self.error_context_component_table_initialized[err_ctx_tbl_idx] = true;
        }
    }

    /// Ensure that a resource table has been initialized
    ///
    /// For the relevant resource table, this function will generate initialization
    /// blocks, exactly once.
    ///
    /// This is not done for *all* resources, but instead for those that are explicitly used.
    fn ensure_resource_table(&mut self, resource_table_idx: TypeResourceTableIndex) {
        if self
            .resource_tables_initialized
            .contains_key(&resource_table_idx)
        {
            return;
        }

        let resource_table_ty = &self.types[resource_table_idx];
        let resource_idx = resource_table_ty.unwrap_concrete_ty();
        let component_idx = resource_table_ty.unwrap_concrete_instance().as_u32();

        let (is_imported, maybe_dtor) =
            if let Some(resource_idx) = self.component.defined_resource_index(resource_idx) {
                let resource_def = self
                    .component
                    .initializers
                    .iter()
                    .find_map(|i| match i {
                        GlobalInitializer::Resource(r) if r.index == resource_idx => Some(r),
                        _ => None,
                    })
                    .unwrap();

                if let Some(dtor) = &resource_def.dtor {
                    let dtor = self.core_def(dtor);
                    let maybe_dtor = if self
                        .context_components
                        .borrow()
                        .contains(&resource_table_ty.unwrap_concrete_instance())
                    {
                        let call = self.bindgen.intrinsic_call(
                            Intrinsic::Resource(ResourceIntrinsic::ResourceDestructorCall),
                            &format!("{{ componentIdx: {component_idx}, dtor: {dtor}, rep }}"),
                        );
                        format!("\n{call};")
                    } else {
                        format!("\n{dtor}(rep);")
                    };
                    let store = self
                        .bindgen
                        .intrinsic(Intrinsic::Component(ComponentIntrinsic::GlobalStoreTrap));
                    (false, format!("\nif (!{store}.stopped) {{ {maybe_dtor} }}"))
                } else {
                    (false, "".into())
                }
            } else {
                (true, "".into())
            };

        let rsc_table_flag = self
            .bindgen
            .intrinsic(Intrinsic::Resource(ResourceIntrinsic::ResourceTableFlag));
        // Create the relevant handle table
        let rtid = resource_table_idx.as_u32();
        uwriteln!(
            self.src.js,
            "const handleTable{rtid} = [{rsc_table_flag}, 0];"
        );
        // Only a transfer between instances can look up a previously created rep.
        // Checked synchronous leaves pass trackRep=false on every owned insertion.
        // Custom providers can inspect the table, so keep its original shape there.
        if !self.is_standard_sync_leaf() {
            uwriteln!(self.src.js, "handleTable{rtid}._createdReps = new Set();");
        }
        uwriteln!(
            self.src.js,
            "handleTable{rtid}._componentIdx = {component_idx};"
        );
        // Resource tables of one instance share handle indices. Inspect sibling
        // tables only on a failed lookup, so successful operations need no owner map.
        let kind = if is_imported {
            "host-defined resource"
        } else {
            "guest-defined resource"
        };
        uwriteln!(self.src.js, "handleTable{rtid}._resourceKind = '{kind}';");
        if let Some(peer) = self
            .resource_tables_initialized
            .keys()
            .find(|peer| self.types[**peer].unwrap_concrete_instance().as_u32() == component_idx)
        {
            let peer = peer.as_u32();
            uwriteln!(self.src.js, "handleTable{rtid}._resourcePeers = handleTable{peer}._resourcePeers ??= [handleTable{peer}];
                handleTable{rtid}._resourcePeers.push(handleTable{rtid});");
        }
        if is_imported {
            let ridx = resource_idx.as_u32();
            let first_table = !self.resources_initialized.contains_key(&resource_idx);
            if first_table {
                let captures = if self.direct_sync_imports {
                    let class = self.bindgen.intrinsic(Intrinsic::Resource(
                        ResourceIntrinsic::IndexedResourceCaptures,
                    ));
                    format!("new {class}(handleTable{rtid})")
                } else {
                    "new Map()".into()
                };
                uwriteln!(
                    self.src.js,
                    r#"
                      const captureTable{ridx} = {captures};
                      let captureCnt{ridx} = 0;
                    "#
                );
                self.resources_initialized.insert(resource_idx, true);
            } else if self.direct_sync_imports {
                // Two tables can refer to the same resource. Handles only identify
                // their own table, while a capture by rep is shared between both.
                uwriteln!(self.src.js, "captureTable{ridx}.byRep();");
            }
            let store = self
                .bindgen
                .intrinsic(Intrinsic::Component(ComponentIntrinsic::GlobalStoreTrap));
            // The standard capture object already knows its first handle table.
            // Further tables for the same resource need their own handles entry.
            // Custom providers only promise byRep(), so keep their original record.
            let entry = if first_table && self.is_standard_sync_leaf() {
                format!("captureTable{ridx}")
            } else if self.direct_sync_imports {
                format!(
                    "{{ handles: handleTable{rtid}, get captures() {{ return captureTable{ridx}.byRep(); }} }}"
                )
            } else {
                format!("{{ handles: handleTable{rtid}, captures: captureTable{ridx} }}")
            };
            uwriteln!(self.src.js, "{store}.resourceTables.push({entry});");
        } else {
            // Only guest-defined resources register a finalizer here. Explicit
            // resource drops select the removal operation in their own trampoline.
            let rsc_table_remove = self.bindgen.intrinsic_call(
                Intrinsic::Resource(ResourceIntrinsic::ResourceTableRemove),
                &format!("handleTable{rtid}, handle"),
            );
            let finalization_registry_create = self
                .bindgen
                .intrinsic(Intrinsic::FinalizationRegistryCreate);
            uwriteln!(
                self.src.js,
                r#"
                   const finalizationRegistry{rtid} = {finalization_registry_create}((handle) => {{
                       const {{ rep }} = {rsc_table_remove};{maybe_dtor}
                   }});
                "#,
            );
        }

        // A checked synchronous leaf addresses each resource table directly. It has
        // no transfer trampoline or async payload that needs to find a table by ID.
        // Shutdown has its own list of tables and captures above. Custom providers
        // can observe the registry and must still receive its entries.
        if !self.is_standard_sync_leaf() {
            let handle_tables = self.bindgen.intrinsic(Intrinsic::HandleTables);
            uwriteln!(self.src.js, "{handle_tables}[{rtid}] = handleTable{rtid};");
        }
        self.resource_tables_initialized
            .insert(resource_table_idx, true);
    }

    fn instance_flags_name(&mut self, index: u32) -> String {
        self.bindgen
            .local_names
            .get_or_create(("instance flags", index), &format!("instanceFlags{index}"))
            .0
            .to_owned()
    }

    fn instance_flags(&mut self) {
        let used_instance_flags = self.used_instance_flags.borrow().clone();
        if used_instance_flags.is_empty() {
            return;
        }

        let instance_flags_map = self.bindgen.intrinsic(Intrinsic::Component(
            ComponentIntrinsic::GlobalInstanceFlagsMap,
        ));
        let mut instance_flag_defs = String::new();
        for (used, imported_by_wasm) in used_instance_flags {
            let i = used.as_u32();
            // As of wasmtime-environ 47 the per-instance flags global holds a
            // single boolean `may_leave` flag, so initialize it to `1`.
            let cell = if imported_by_wasm || !self.direct_sync_imports {
                "new WebAssembly.Global({ value: \"i32\", mutable: true }, 1)"
            } else {
                "{ value: 1 }"
            };
            let flags = self.instance_flags_name(i);
            uwriteln!(&mut instance_flag_defs, "const {flags} = {cell};");
            uwriteln!(
                &mut instance_flag_defs,
                "{instance_flags_map}.set({i}, {flags});",
            );
            if let Some(tasks) = self.bindgen.local_names.try_get(("sync import tasks", i)) {
                // The runtime pushes and pops the same stack for this instance.
                let tasks = tasks.to_owned();
                let task_map = self.bindgen.intrinsic(Intrinsic::AsyncTask(
                    AsyncTaskIntrinsic::GlobalAsyncCurrentTaskMap,
                ));
                uwriteln!(&mut instance_flag_defs, "const {tasks} = [];");
                uwriteln!(&mut instance_flag_defs, "{task_map}.set({i}, {tasks});");
            }
        }
        if self.direct_sync_imports {
            // Both module and factory trampolines close over these cells.
            self.src.js.prepend_str(&instance_flag_defs);
        } else {
            self.src.js_init.prepend_str(&instance_flag_defs);
        }
    }

    /// Return the component instance whose canonical ABI `may_leave` flag a
    /// guest-callable trampoline must check.
    fn trampoline_may_leave_instance(
        &self,
        trampoline: &Trampoline,
    ) -> Option<RuntimeComponentInstanceIndex> {
        let instance = match trampoline {
            Trampoline::ResourceRep { .. }
            | Trampoline::BackpressureInc { .. }
            | Trampoline::BackpressureDec { .. }
            | Trampoline::ResourceTransferOwn
            | Trampoline::ResourceTransferBorrow
            | Trampoline::ResourceTransferBorrowToOwner
            | Trampoline::HostcallFuel
            | Trampoline::PrepareCall { .. }
            | Trampoline::StartCall { .. }
            | Trampoline::FutureTransfer
            | Trampoline::StreamTransfer
            | Trampoline::ErrorContextTransfer
            | Trampoline::Trap(_)
            | Trampoline::EnterSyncCall
            | Trampoline::ExitSyncCall
            | Trampoline::Transcoder { .. } => return None,

            Trampoline::LowerImport { options, .. } => {
                self.component
                    .options
                    .get(*options)
                    .expect("failed to find lower import options")
                    .instance
            }

            Trampoline::ResourceNew { instance, .. }
            | Trampoline::ResourceDrop { instance, .. }
            | Trampoline::TaskReturn { instance, .. }
            | Trampoline::TaskCancel { instance }
            | Trampoline::WaitableSetNew { instance }
            | Trampoline::WaitableSetWait { instance, .. }
            | Trampoline::WaitableSetPoll { instance, .. }
            | Trampoline::WaitableSetDrop { instance }
            | Trampoline::WaitableJoin { instance }
            | Trampoline::ThreadYield { instance, .. }
            | Trampoline::ThreadIndex { instance }
            | Trampoline::ThreadNewIndirect { instance, .. }
            | Trampoline::ThreadSuspend { instance, .. }
            | Trampoline::ThreadSuspendThenPromote { instance, .. }
            | Trampoline::ThreadSuspendThenResume { instance, .. }
            | Trampoline::ThreadResumeLater { instance, .. }
            | Trampoline::ThreadYieldThenPromote { instance, .. }
            | Trampoline::ThreadYieldThenResume { instance, .. }
            | Trampoline::SubtaskDrop { instance }
            | Trampoline::SubtaskCancel { instance, .. }
            | Trampoline::ErrorContextNew { instance, .. }
            | Trampoline::ErrorContextDebugMessage { instance, .. }
            | Trampoline::ErrorContextDrop { instance, .. }
            | Trampoline::StreamNew { instance, .. }
            | Trampoline::StreamRead { instance, .. }
            | Trampoline::StreamWrite { instance, .. }
            | Trampoline::StreamCancelRead { instance, .. }
            | Trampoline::StreamCancelWrite { instance, .. }
            | Trampoline::StreamDropReadable { instance, .. }
            | Trampoline::StreamDropWritable { instance, .. }
            | Trampoline::FutureNew { instance, .. }
            | Trampoline::FutureRead { instance, .. }
            | Trampoline::FutureWrite { instance, .. }
            | Trampoline::FutureCancelRead { instance, .. }
            | Trampoline::FutureCancelWrite { instance, .. }
            | Trampoline::FutureDropReadable { instance, .. }
            | Trampoline::FutureDropWritable { instance, .. } => *instance,
        };
        Some(instance)
    }

    /// These trampolines check `may_leave` inside their JSPI-compatible
    /// wrapper (or, for lower imports, inside the lowering helper itself).
    fn trampoline_checks_may_leave_internally(trampoline: &Trampoline) -> bool {
        matches!(
            trampoline,
            Trampoline::LowerImport { .. }
                | Trampoline::SubtaskCancel { .. }
                | Trampoline::WaitableSetWait { .. }
                | Trampoline::StreamRead { .. }
                | Trampoline::StreamWrite { .. }
                | Trampoline::StreamCancelRead { .. }
                | Trampoline::StreamCancelWrite { .. }
                | Trampoline::FutureRead { .. }
                | Trampoline::FutureWrite { .. }
                | Trampoline::FutureCancelRead { .. }
                | Trampoline::FutureCancelWrite { .. }
                | Trampoline::FutureDropReadable { .. }
                | Trampoline::FutureDropWritable { .. }
                | Trampoline::ThreadYield { .. }
                | Trampoline::ThreadSuspend { .. }
                | Trampoline::ThreadSuspendThenResume { .. }
                | Trampoline::ThreadSuspendThenPromote { .. }
                | Trampoline::ThreadYieldThenResume { .. }
                | Trampoline::ThreadYieldThenPromote { .. }
        )
    }

    /// Whether a generated trampoline is exposed to core Wasm as a JSPI-suspending import.
    fn trampoline_may_suspend(&self, index: TrampolineIndex, trampoline: &Trampoline) -> bool {
        match trampoline {
            Trampoline::LowerImport {
                lower_ty, options, ..
            } => {
                let options = &self.component.options[*options];
                // Async lowering reports a subtask status immediately, even for a
                // deferred host completion. It never suspends this Wasm stack.
                !options.async_
                    && (self.async_analysis.suspending_trampolines.contains(&index)
                        || self.types[*lower_ty].async_)
            }
            Trampoline::FutureRead { options, .. }
            | Trampoline::FutureWrite { options, .. }
            | Trampoline::StreamRead { options, .. }
            | Trampoline::StreamWrite { options, .. } => !self.component.options[*options].async_,
            // Even async cancellation can take the eager resumption path.
            Trampoline::SubtaskCancel { .. } => true,
            Trampoline::StreamCancelRead { async_, .. }
            | Trampoline::StreamCancelWrite { async_, .. }
            | Trampoline::FutureCancelRead { async_, .. }
            | Trampoline::FutureCancelWrite { async_, .. } => !async_,
            Trampoline::WaitableSetWait { .. }
            | Trampoline::ThreadYield { .. }
            | Trampoline::ThreadSuspend { .. }
            | Trampoline::ThreadSuspendThenResume { .. }
            | Trampoline::ThreadSuspendThenPromote { .. }
            | Trampoline::ThreadYieldThenResume { .. }
            | Trampoline::ThreadYieldThenPromote { .. } => true,
            // The sync start call trampoline is always a Suspending import: a
            // sync-lowered call into an async-lifted callee suspends the caller
            // while the callee blocks. Every core function that can reach it
            // must therefore run in a promising activation (callbacks included).
            Trampoline::StartCall { .. } => true,
            _ => false,
        }
    }

    /// Whether a core definition reaches a JSPI-suspending import.
    fn core_def_may_suspend(&self, def: &CoreDef) -> bool {
        match def {
            CoreDef::Trampoline(index) => {
                self.trampoline_may_suspend(*index, &self.translation.trampolines[*index])
            }
            CoreDef::Export(export) => {
                let Some(module_idx) = self.instances.get(export.instance) else {
                    return false;
                };
                let function_idx = match &export.item {
                    ExportItem::Index(EntityIndex::Function(index)) => *index,
                    ExportItem::Index(_) => return false,
                    ExportItem::Name(name) => {
                        let exports = self.modules[*module_idx].exports();
                        let Some(EntityIndex::Function(index)) = exports.get(name.as_str()) else {
                            return false;
                        };
                        *index
                    }
                };
                self.async_analysis
                    .core_functions
                    .get(export.instance)
                    .is_some_and(|analysis| analysis.may_suspend.contains(&function_idx))
            }
            CoreDef::InstanceFlags(_) | CoreDef::UnsafeIntrinsic(_) => false,
        }
    }

    fn core_def_is_function(&self, def: &CoreDef) -> bool {
        match def {
            CoreDef::Trampoline(_) => true,
            CoreDef::Export(export) => {
                let Some(module_idx) = self.instances.get(export.instance) else {
                    return false;
                };
                match &export.item {
                    ExportItem::Index(EntityIndex::Function(_)) => true,
                    ExportItem::Index(_) => false,
                    ExportItem::Name(name) => matches!(
                        self.modules[*module_idx].exports().get(name.as_str()),
                        Some(EntityIndex::Function(_))
                    ),
                }
            }
            CoreDef::InstanceFlags(_) | CoreDef::UnsafeIntrinsic(_) => false,
        }
    }

    /// Whether a core definition transitively requires a Promise-returning export binding.
    fn core_def_requires_async_export(
        &self,
        def: &CoreDef,
        include_suspending_exports: bool,
    ) -> bool {
        match def {
            CoreDef::Trampoline(index) => {
                let trampoline = &self.translation.trampolines[*index];
                match trampoline {
                    Trampoline::LowerImport {
                        lower_ty, options, ..
                    } => self.component.options[*options].async_ || self.types[*lower_ty].async_,
                    _ => {
                        include_suspending_exports
                            && self.trampoline_may_suspend(*index, trampoline)
                    }
                }
            }
            CoreDef::Export(export) => {
                let Some(module_idx) = self.instances.get(export.instance) else {
                    return false;
                };
                let function_idx = match &export.item {
                    ExportItem::Index(EntityIndex::Function(index)) => *index,
                    ExportItem::Index(_) => return false,
                    ExportItem::Name(name) => {
                        let exports = self.modules[*module_idx].exports();
                        let Some(EntityIndex::Function(index)) = exports.get(name.as_str()) else {
                            return false;
                        };
                        *index
                    }
                };
                self.async_analysis
                    .core_functions
                    .get(export.instance)
                    .is_some_and(|analysis| {
                        analysis.requires_promise_binding.contains(&function_idx)
                    })
                    || include_suspending_exports
                        && self
                            .async_analysis
                            .core_functions
                            .get(export.instance)
                            .is_some_and(|analysis| analysis.may_suspend.contains(&function_idx))
            }
            CoreDef::InstanceFlags(_) | CoreDef::UnsafeIntrinsic(_) => false,
        }
    }

    // Trampolines defined in is_early_trampoline() below that use:
    //   const trampoline{} = ...
    // require early initialization since their bindings aren't auto-hoisted
    // like JS functions are in the JS runtime.
    fn is_early_trampoline(trampoline: &Trampoline) -> bool {
        matches!(
            trampoline,
            Trampoline::StartCall { .. }
                | Trampoline::BackpressureDec { .. }
                | Trampoline::BackpressureInc { .. }
                | Trampoline::EnterSyncCall
                | Trampoline::ErrorContextDebugMessage { .. }
                | Trampoline::ErrorContextDrop { .. }
                | Trampoline::ErrorContextNew { .. }
                | Trampoline::ErrorContextTransfer
                | Trampoline::ExitSyncCall
                | Trampoline::FutureCancelRead { .. }
                | Trampoline::FutureCancelWrite { .. }
                | Trampoline::FutureDropReadable { .. }
                | Trampoline::FutureDropWritable { .. }
                | Trampoline::FutureNew { .. }
                | Trampoline::FutureRead { .. }
                | Trampoline::FutureTransfer
                | Trampoline::FutureWrite { .. }
                | Trampoline::LowerImport { .. }
                | Trampoline::PrepareCall { .. }
                | Trampoline::ResourceDrop { .. }
                | Trampoline::ResourceNew { .. }
                | Trampoline::ResourceRep { .. }
                | Trampoline::ResourceTransferBorrow
                | Trampoline::ResourceTransferOwn
                | Trampoline::StreamCancelRead { .. }
                | Trampoline::StreamCancelWrite { .. }
                | Trampoline::StreamDropReadable { .. }
                | Trampoline::StreamDropWritable { .. }
                | Trampoline::StreamNew { .. }
                | Trampoline::StreamRead { .. }
                | Trampoline::StreamTransfer
                | Trampoline::StreamWrite { .. }
                | Trampoline::SubtaskCancel { .. }
                | Trampoline::SubtaskDrop { .. }
                | Trampoline::TaskCancel { .. }
                | Trampoline::TaskReturn { .. }
                | Trampoline::ThreadIndex { .. }
                | Trampoline::ThreadNewIndirect { .. }
                | Trampoline::ThreadResumeLater { .. }
                | Trampoline::ThreadSuspend { .. }
                | Trampoline::ThreadSuspendThenPromote { .. }
                | Trampoline::ThreadSuspendThenResume { .. }
                | Trampoline::ThreadYield { .. }
                | Trampoline::ThreadYieldThenPromote { .. }
                | Trampoline::ThreadYieldThenResume { .. }
                | Trampoline::WaitableJoin { .. }
                | Trampoline::WaitableSetDrop { .. }
                | Trampoline::WaitableSetNew { .. }
                | Trampoline::WaitableSetPoll { .. }
                | Trampoline::WaitableSetWait { .. }
        )
    }

    fn thread_concede_trampoline(
        &mut self,
        i: u32,
        intrinsic: AsyncTaskIntrinsic,
        cancellable: bool,
        instance: u32,
    ) {
        let concede_fn = self.bindgen.intrinsic_bind_callback(
            Intrinsic::AsyncTask(intrinsic),
            &format!("{{ isCancellable: {cancellable}, componentIdx: {instance} }}"),
        );
        let suspending_wrap_fn = self
            .bindgen
            .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
        let wrapped = format!("{suspending_wrap_fn}{instance}, {concede_fn})");
        let adapter = if matches!(intrinsic, AsyncTaskIntrinsic::ThreadYield) {
            // Yield can immediately resume the caller. A nonblocking stack must
            // reach that path without crossing a JSPI suspending import.
            let core_type = self.component.trampolines[TrampolineIndex::from_u32(i)];
            let module = self
                .bindgen
                .generate_host_import_module(core_type, self.types);
            let dispatch = self.bindgen.intrinsic_call_prefix(Intrinsic::JsHelper(
                JsHelperIntrinsic::ConditionalSuspendingHostImportFn,
            ));
            format!("{dispatch}{module}, {instance}, {wrapped})")
        } else {
            format!("new WebAssembly.Suspending({wrapped})")
        };
        uwriteln!(self.src.js, "const trampoline{i} = {adapter};");
    }

    fn trampoline(&mut self, i: TrampolineIndex, trampoline: &'a Trampoline) {
        // A manually async host import chooses its adapter at instantiation.
        // A sync lowering of an async WIT function always uses JSPI.
        let needs_jspi = match trampoline {
            Trampoline::LowerImport {
                lower_ty, options, ..
            } => !self.component.options[*options].async_ && self.types[*lower_ty].async_,
            _ => self.trampoline_may_suspend(i, trampoline),
        };
        if needs_jspi {
            // Prefer a concrete blocking operation over the enclosing export name.
            self.bindgen.jspi_boundary = Some(trampoline.symbol_name());
        }
        let i = i.as_u32();
        match trampoline {
            Trampoline::TaskCancel { instance } => {
                let task_cancel_callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::AsyncTask(AsyncTaskIntrinsic::TaskCancel),
                    &instance.as_u32().to_string(),
                );
                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {task_cancel_callback};\n",
                );
            }

            Trampoline::SubtaskCancel { instance, async_ } => {
                let subtask_cancel_callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::AsyncTask(AsyncTaskIntrinsic::SubtaskCancel),
                    &format!("{}, {}", instance.as_u32(), async_),
                );
                let suspending_wrap_fn = self
                    .bindgen
                    .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
                let conditional_suspending_fn = self
                    .bindgen
                    .intrinsic_call_prefix(Intrinsic::ConditionalSuspending1I32ToI32Fn);
                let guard_trap_fn = self
                    .bindgen
                    .intrinsic_call_prefix(Intrinsic::Component(ComponentIntrinsic::GuardTrap));
                // NOTE: core wasm passes the subtask handle as the remaining argument.
                // Async-lowered cancellation reports BLOCKED directly unless a
                // cancellable child is already resuming toward eager completion.
                // Only that eager path and sync-lowered cancellation may suspend.
                uwriteln!(
                    self.src.js,
                    r#"
                    const trampoline{i}Cancel = {subtask_cancel_callback};
                    const trampoline{i} = {conditional_suspending_fn}
                        {guard_trap_fn}{instance_idx}, trampoline{i}Cancel, true),
                        {suspending_wrap_fn}{instance_idx}, (subtaskRep) => trampoline{i}Cancel(subtaskRep, true)),
                    );
                    "#,
                    instance_idx = instance.as_u32(),
                );
            }

            Trampoline::SubtaskDrop { instance } => {
                let component_idx = instance.as_u32();
                let subtask_drop_callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::AsyncTask(AsyncTaskIntrinsic::SubtaskDrop),
                    &component_idx.to_string(),
                );
                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {subtask_drop_callback};"
                );
            }

            Trampoline::WaitableSetNew { instance } => {
                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Waitable(WaitableIntrinsic::WaitableSetNew),
                    &instance.as_u32().to_string(),
                );
                uwriteln!(self.src.js, "const trampoline{i} = {callback};\n",);
            }

            Trampoline::WaitableSetWait { instance, options } => {
                let options = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options");
                assert_eq!(
                    instance.as_u32(),
                    options.instance.as_u32(),
                    "options index instance must match trampoline"
                );

                let CanonicalOptions {
                    instance,
                    async_,
                    data_model:
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions { memory, .. }),
                    ..
                } = options
                else {
                    panic!("unexpected/missing memory data model during waitable-set.wait");
                };

                let instance_idx = instance.as_u32();
                let memory_idx = memory
                    .expect("missing memory idx for waitable-set.wait")
                    .as_u32();
                let wait_callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Waitable(WaitableIntrinsic::WaitableSetWait),
                    &format!("{{ componentIdx: {instance_idx}, isAsync: {async_}, isCancellable: false, memoryIdx: {memory_idx}, getMemoryFn: () => memory{memory_idx} }}"),
                );
                let suspending_wrap_fn = self
                    .bindgen
                    .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
                let conditional_suspending_fn = self
                    .bindgen
                    .intrinsic_call_prefix(Intrinsic::ConditionalSuspending2I32ToI32Fn);

                uwriteln!(
                    self.src.js,
                    r#"
                    const trampoline{i}Wait = {wait_callback};
                    const trampoline{i} = {conditional_suspending_fn}
                        {suspending_wrap_fn}{instance_idx}, (waitableSetRep, resultPtr) => trampoline{i}Wait(waitableSetRep, resultPtr, true), true),
                        {suspending_wrap_fn}{instance_idx}, trampoline{i}Wait),
                    );
                    "#,
                );
            }

            Trampoline::WaitableSetPoll { options, .. } => {
                let CanonicalOptions {
                    instance,
                    async_,
                    data_model:
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions { memory, .. }),
                    ..
                } = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options")
                else {
                    panic!("unexpected memory data model during waitable-set.poll");
                };

                let instance_idx = instance.as_u32();
                let memory_idx = memory
                    .expect("missing memory idx for waitable-set.poll")
                    .as_u32();
                let poll_callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Waitable(WaitableIntrinsic::WaitableSetPoll),
                    &format!("{{ componentIdx: {instance_idx}, isAsync: {async_}, isCancellable: false, memoryIdx: {memory_idx}, getMemoryFn: () => memory{memory_idx} }}"),
                );

                uwriteln!(
                    self.src.js,
                    r#"
                    const trampoline{i} = {poll_callback};
                    "#,
                );
            }

            Trampoline::WaitableSetDrop { instance } => {
                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Waitable(WaitableIntrinsic::WaitableSetDrop),
                    &instance.as_u32().to_string(),
                );
                uwriteln!(self.src.js, "const trampoline{i} = {callback};\n",);
            }

            Trampoline::WaitableJoin { instance } => {
                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Waitable(WaitableIntrinsic::WaitableJoin),
                    &instance.as_u32().to_string(),
                );
                uwriteln!(self.src.js, "const trampoline{i} = {callback};\n",);
            }

            Trampoline::StreamNew { ty, instance } => {
                let stream_new_fn =
                    self.bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncStream(
                            AsyncStreamIntrinsic::StreamNew,
                        ));
                let instance_idx = instance.as_u32();
                let stream_table_idx = ty.as_u32();

                let elem_meta_js = self.stream_elem_meta_js(*ty);

                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {stream_new_fn}{{
                        streamTableIdx: {stream_table_idx},
                        callerComponentIdx: {instance_idx},
                        elemMeta: {elem_meta_js},
                    }});\n",
                );
            }

            Trampoline::StreamRead {
                instance,
                ty,
                options,
            } => {
                let options = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options");
                assert_eq!(
                    instance.as_u32(),
                    options.instance.as_u32(),
                    "options index instance must match trampoline"
                );

                let CanonicalOptions {
                    instance,
                    string_encoding,
                    async_,
                    data_model:
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions { memory, realloc }),
                    ..
                } = options
                else {
                    unreachable!("missing/invalid data model for options during stream.read")
                };
                let (memory_idx_js, get_memory_fn_js) = match memory {
                    Some(idx) => (
                        idx.as_u32().to_string(),
                        format!("() => memory{}", idx.as_u32()),
                    ),
                    None => ("undefined".into(), "undefined".into()),
                };
                let (realloc_idx, get_realloc_fn_js) = match realloc {
                    Some(v) => {
                        let v = v.as_u32().to_string();
                        (v.to_string(), format!("() => realloc{v}"))
                    }
                    None => ("undefined".into(), "undefined".into()),
                };

                let component_instance_id = instance.as_u32();
                let string_encoding = string_encoding_js_literal(string_encoding);
                let stream_table_idx = ty.as_u32();
                let elem_meta_js = self.stream_elem_meta_js(*ty);
                let stream_read_fn =
                    self.bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncStream(
                            AsyncStreamIntrinsic::StreamRead,
                        ));

                // PrepareCall for an async call is sometimes missing memories,
                // so we augment and save here, knowing that any stream.write/read operation
                // that uses a memory is indicative of that component's memory
                //
                if let Some(memory_idx) = memory {
                    let memory_idx = memory_idx.as_u32();
                    let register_global_memory_for_component_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::RegisterGlobalMemoryForComponent);
                    uwriteln!(
                        self.src.js_init,
                        r#"{register_global_memory_for_component_fn}{{
                             componentIdx: {component_instance_id},
                             memoryIdx: {memory_idx},
                             memory: memory{memory_idx},
                         }});"#
                    );
                }

                let ctx = format!(
                    r#"{{
                    componentIdx: {component_instance_id},
                    memoryIdx: {memory_idx_js},
                    getMemoryFn: {get_memory_fn_js},
                    reallocIdx: {realloc_idx},
                    getReallocFn: {get_realloc_fn_js},
                    stringEncoding: {string_encoding},
                    isAsync: {async_},
                    streamTableIdx: {stream_table_idx},
                    elemMeta: {elem_meta_js},
                }}"#
                );
                if *async_ {
                    uwriteln!(self.src.js, "const trampoline{i} = {stream_read_fn}{ctx});",);
                } else {
                    let suspending_wrap_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
                    let conditional_suspending_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::ConditionalSuspending3I32ToI32Fn);
                    let guard_trap_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::Component(ComponentIntrinsic::GuardTrap));
                    uwriteln!(
                        self.src.js,
                        r#"
                        const trampoline{i} = {conditional_suspending_fn}
                            {guard_trap_fn}{component_instance_id}, {stream_read_fn}{{ ...{ctx}, isAsync: true, syncFastOnly: true }}), true),
                            {suspending_wrap_fn}{component_instance_id}, {stream_read_fn}{{ ...{ctx}, deferSyncFinish: true }})),
                        );"#,
                    );
                }
            }

            Trampoline::StreamWrite {
                instance,
                ty,
                options,
            } => {
                let options = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options");
                assert_eq!(
                    instance.as_u32(),
                    options.instance.as_u32(),
                    "options index instance must match trampoline"
                );

                let CanonicalOptions {
                    instance,
                    string_encoding,
                    async_,
                    data_model:
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions { memory, realloc }),
                    ..
                } = options
                else {
                    unreachable!("unexpected memory data model during stream.write");
                };
                let component_instance_id = instance.as_u32();
                let (memory_idx_js, get_memory_fn_js) = match memory {
                    Some(idx) => (
                        idx.as_u32().to_string(),
                        format!("() => memory{}", idx.as_u32()),
                    ),
                    None => ("undefined".into(), "undefined".into()),
                };
                let (realloc_idx, get_realloc_fn_js) = match realloc {
                    Some(v) => {
                        let v = v.as_u32().to_string();
                        (v.to_string(), format!("() => realloc{v}"))
                    }
                    None => ("undefined".into(), "undefined".into()),
                };

                let string_encoding = string_encoding_js_literal(string_encoding);
                let stream_table_idx = ty.as_u32();
                let elem_meta_js = self.stream_elem_meta_js(*ty);
                let stream_write_fn =
                    self.bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncStream(
                            AsyncStreamIntrinsic::StreamWrite,
                        ));

                // PrepareCall for an async call is sometimes missing memories,
                // so we augment and save here, knowing that any stream.write/read operation
                // that uses a memory is indicative of that component's memory
                if let Some(memory_idx) = memory {
                    let memory_idx = memory_idx.as_u32();
                    let register_global_memory_for_component_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::RegisterGlobalMemoryForComponent);
                    uwriteln!(
                        self.src.js_init,
                        r#"{register_global_memory_for_component_fn}{{
                             componentIdx: {component_instance_id},
                             memoryIdx: {memory_idx},
                             memory: memory{memory_idx},
                         }});"#
                    );
                }

                let ctx = format!(
                    r#"{{
                    componentIdx: {component_instance_id},
                    memoryIdx: {memory_idx_js},
                    getMemoryFn: {get_memory_fn_js},
                    reallocIdx: {realloc_idx},
                    getReallocFn: {get_realloc_fn_js},
                    stringEncoding: {string_encoding},
                    isAsync: {async_},
                    streamTableIdx: {stream_table_idx},
                    elemMeta: {elem_meta_js},
                }}"#
                );
                if *async_ {
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = {stream_write_fn}{ctx});",
                    );
                } else {
                    let suspending_wrap_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
                    let conditional_suspending_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::ConditionalSuspending3I32ToI32Fn);
                    let guard_trap_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::Component(ComponentIntrinsic::GuardTrap));
                    uwriteln!(
                        self.src.js,
                        r#"
                        const trampoline{i} = {conditional_suspending_fn}
                            {guard_trap_fn}{component_instance_id}, {stream_write_fn}{{ ...{ctx}, isAsync: true, syncFastOnly: true }}), true),
                            {suspending_wrap_fn}{component_instance_id}, {stream_write_fn}{{ ...{ctx}, deferSyncFinish: true }})),
                        );"#,
                    );
                }
            }

            Trampoline::StreamCancelRead {
                instance,
                ty,
                async_,
            }
            | Trampoline::StreamCancelWrite {
                instance,
                ty,
                async_,
            } => {
                let stream_cancel_fn = match trampoline {
                    Trampoline::StreamCancelRead { .. } => self
                        .bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncStream(
                            AsyncStreamIntrinsic::StreamCancelRead,
                        )),
                    Trampoline::StreamCancelWrite { .. } => self
                        .bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncStream(
                            AsyncStreamIntrinsic::StreamCancelWrite,
                        )),
                    _ => unreachable!("unexpected trampoline"),
                };

                let stream_table_idx = ty.as_u32();
                let component_idx = instance.as_u32();
                let ctx = format!(
                    r#"{{
                          streamTableIdx: {stream_table_idx},
                          isAsync: {async_},
                          componentIdx: {component_idx},
                      }}"#
                );
                if *async_ {
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = {stream_cancel_fn}{ctx});",
                    );
                } else {
                    let suspending_wrap_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = new WebAssembly.Suspending({suspending_wrap_fn}{component_idx}, {stream_cancel_fn}{ctx})));",
                    );
                }
            }

            Trampoline::StreamDropReadable { ty, instance }
            | Trampoline::StreamDropWritable { ty, instance } => {
                let intrinsic_fn = match trampoline {
                    Trampoline::StreamDropReadable { .. } => self
                        .bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncStream(
                            AsyncStreamIntrinsic::StreamDropReadable,
                        )),
                    Trampoline::StreamDropWritable { .. } => self
                        .bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncStream(
                            AsyncStreamIntrinsic::StreamDropWritable,
                        )),
                    _ => unreachable!("unexpected trampoline"),
                };
                let stream_idx = ty.as_u32();
                let instance_idx = instance.as_u32();
                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {intrinsic_fn}{{
                        streamTableIdx: {stream_idx},
                        componentIdx: {instance_idx},
                    }});\n",
                );
            }

            Trampoline::StreamTransfer => {
                let stream_transfer_fn =
                    self.bindgen
                        .intrinsic_callback_reference(Intrinsic::AsyncStream(
                            AsyncStreamIntrinsic::StreamTransfer,
                        ));
                uwriteln!(self.src.js, "const trampoline{i} = {stream_transfer_fn};\n",);
            }

            Trampoline::FutureNew { instance, ty } => {
                let future_new_fn =
                    self.bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncFuture(
                            AsyncFutureIntrinsic::FutureNew,
                        ));
                let future_table_idx = ty.as_u32();
                let component_idx = instance.as_u32();

                let elem_meta_js =
                    self.async_payload_meta_js(self.types[self.types[*ty].ty].payload);

                uwriteln!(
                    self.src.js,
                    r#"
                      const trampoline{i} = {future_new_fn}{{
                          componentIdx: {component_idx},
                          futureTableIdx: {future_table_idx},
                          elemMeta: {elem_meta_js},
                      }});
                    "#,
                );
            }

            Trampoline::FutureWrite {
                instance,
                ty,
                options,
            }
            | Trampoline::FutureRead {
                instance,
                ty,
                options,
            } => {
                let intrinsic_fn =
                    match trampoline {
                        Trampoline::FutureRead { .. } => self
                            .bindgen
                            .intrinsic_bind_callback_prefix(Intrinsic::AsyncFuture(
                                AsyncFutureIntrinsic::FutureRead,
                            )),
                        Trampoline::FutureWrite { .. } => self
                            .bindgen
                            .intrinsic_bind_callback_prefix(Intrinsic::AsyncFuture(
                                AsyncFutureIntrinsic::FutureWrite,
                            )),
                        _ => unreachable!("invalid trampoline"),
                    };

                let options = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options");
                let CanonicalOptions {
                    async_,
                    string_encoding,
                    callback,
                    post_return,
                    data_model:
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions { memory, realloc }),
                    ..
                } = options
                else {
                    unreachable!("unexpected memory data model during future intrinsic");
                };

                assert_eq!(
                    *instance, options.instance,
                    "component instances should match"
                );
                assert!(
                    callback.is_none(),
                    "callback should not be present for future intrinsic"
                );
                assert!(
                    post_return.is_none(),
                    "post_return should not be present for future intrinsic"
                );

                let elem_meta_js =
                    self.async_payload_meta_js(self.types[self.types[*ty].ty].payload);
                let future_table_idx = ty.as_u32();
                let component_idx = instance.as_u32();
                let (memory_idx_js, get_memory_fn_js) = match memory {
                    Some(idx) => (
                        idx.as_u32().to_string(),
                        format!("() => memory{}", idx.as_u32()),
                    ),
                    None => ("undefined".into(), "undefined".into()),
                };
                let (realloc_idx, get_realloc_fn_js) = match realloc {
                    Some(idx) => (
                        idx.as_u32().to_string(),
                        format!("() => realloc{}", idx.as_u32()),
                    ),
                    None => ("undefined".into(), "undefined".to_string()),
                };
                let string_encoding = string_encoding_js_literal(string_encoding);

                let ctx = format!(
                    r#"{{
                        componentIdx: {component_idx},
                        memoryIdx: {memory_idx_js},
                        getMemoryFn: {get_memory_fn_js},
                        reallocIdx: {realloc_idx},
                        getReallocFn: {get_realloc_fn_js},
                        stringEncoding: {string_encoding},
                        futureTableIdx: {future_table_idx},
                        elemMeta: {elem_meta_js},
                        isAsync: {async_},
                    }}"#,
                );
                if *async_ {
                    uwriteln!(self.src.js, "const trampoline{i} = {intrinsic_fn}{ctx});",);
                } else {
                    let suspending_wrap_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = new WebAssembly.Suspending({suspending_wrap_fn}{component_idx}, {intrinsic_fn}{ctx})));",
                    );
                }
            }

            Trampoline::FutureCancelRead {
                instance,
                ty,
                async_,
            }
            | Trampoline::FutureCancelWrite {
                instance,
                ty,
                async_,
            } => {
                let future_cancel_op_fn = match trampoline {
                    Trampoline::FutureCancelRead { .. } => self
                        .bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncFuture(
                            AsyncFutureIntrinsic::FutureCancelRead,
                        )),
                    Trampoline::FutureCancelWrite { .. } => self
                        .bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncFuture(
                            AsyncFutureIntrinsic::FutureCancelWrite,
                        )),
                    _ => unreachable!(),
                };

                let component_idx = instance.as_u32();
                let future_table_idx = ty.as_u32();

                let ctx = format!(
                    r#"{{
                              futureTableIdx: {future_table_idx},
                              componentIdx: {component_idx},
                              isAsync: {async_},
                          }}"#
                );
                if *async_ {
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = {future_cancel_op_fn}{ctx});",
                    );
                } else {
                    let suspending_wrap_fn = self
                        .bindgen
                        .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = new WebAssembly.Suspending({suspending_wrap_fn}{component_idx}, {future_cancel_op_fn}{ctx})));",
                    );
                }
            }

            Trampoline::FutureDropReadable { instance, ty }
            | Trampoline::FutureDropWritable { instance, ty } => {
                let future_drop_op_fn = match trampoline {
                    Trampoline::FutureDropReadable { .. } => self
                        .bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncFuture(
                            AsyncFutureIntrinsic::FutureDropReadable,
                        )),
                    Trampoline::FutureDropWritable { .. } => self
                        .bindgen
                        .intrinsic_bind_callback_prefix(Intrinsic::AsyncFuture(
                            AsyncFutureIntrinsic::FutureDropWritable,
                        )),
                    _ => unreachable!(),
                };

                let component_idx = instance.as_u32();
                let future_table_idx = ty.as_u32();

                uwriteln!(
                    self.src.js,
                    r#"
                      const trampoline{i} = {future_drop_op_fn}{{
                              futureTableIdx: {future_table_idx},
                              componentIdx: {component_idx},
                          }},
                      );
                "#,
                );
            }

            Trampoline::FutureTransfer => {
                let future_transfer_fn =
                    self.bindgen
                        .intrinsic_callback_reference(Intrinsic::AsyncFuture(
                            AsyncFutureIntrinsic::FutureTransfer,
                        ));
                uwriteln!(self.src.js, "const trampoline{i} = {future_transfer_fn};");
            }

            Trampoline::ErrorContextNew { ty, options, .. } => {
                let CanonicalOptions {
                    instance,
                    string_encoding,
                    data_model:
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions { memory, .. }),
                    ..
                } = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options")
                else {
                    panic!("unexpected memory data model during error-context.new");
                };

                self.ensure_error_context_local_table(*instance, *ty);

                let local_err_tbl_idx = ty.as_u32();
                let component_idx = instance.as_u32();

                let memory_idx = memory
                    .expect("missing realloc fn idx for error-context.debug-message")
                    .as_u32();

                let decode = match string_encoding {
                    wasmtime_environ::component::StringEncoding::Utf8 => {
                        let decoder = self
                            .bindgen
                            .intrinsic(Intrinsic::String(StringIntrinsic::GlobalTextDecoderUtf8));
                        let decode_utf8 = self
                            .bindgen
                            .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::DecodeUtf8));
                        format!(
                            "{decode_utf8}{decoder}, new Uint8Array(memory{memory_idx}.buffer, ptr >>> 0, len >>> 0))"
                        )
                    }
                    wasmtime_environ::component::StringEncoding::Utf16 => {
                        let decoder = self
                            .bindgen
                            .intrinsic(Intrinsic::String(StringIntrinsic::Utf16Decoder));
                        format!(
                            "{decoder}.decode(new Uint16Array(memory{memory_idx}.buffer, ptr >>> 0, len >>> 0))"
                        )
                    }
                    wasmtime_environ::component::StringEncoding::CompactUtf16 => {
                        self.bindgen.intrinsic_call(
                            Intrinsic::String(StringIntrinsic::CompactUtf16Decode),
                            &format!("memory{memory_idx}, ptr, len"),
                        )
                    }
                };
                uwriteln!(
                    self.src.js,
                    "function trampoline{i}InputStr(ptr, len) {{ return {decode}; }}"
                );

                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::ErrCtx(ErrCtxIntrinsic::ErrorContextNew),
                    &format!("{{ componentIdx: {component_idx}, localTableIdx: {local_err_tbl_idx}, readStrFn: trampoline{i}InputStr }}"),
                );
                // Store the options associated with this new error context for later use in the global array
                uwriteln!(self.src.js, "const trampoline{i} = {callback};");
            }

            Trampoline::ErrorContextDebugMessage {
                instance, options, ..
            } => {
                let CanonicalOptions {
                    async_,
                    callback,
                    post_return,
                    string_encoding,
                    data_model:
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions { memory, realloc }),
                    ..
                } = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options")
                else {
                    panic!("unexpected memory data model during error-context.debug-message");
                };

                let realloc_fn_idx = realloc
                    .expect("missing realloc fn idx for error-context.debug-message")
                    .as_u32();
                let memory_idx = memory
                    .expect("missing realloc fn idx for error-context.debug-message")
                    .as_u32();

                let encode_intrinsic = match string_encoding {
                    wasmtime_environ::component::StringEncoding::Utf8 => {
                        StringIntrinsic::Utf8Encode
                    }
                    wasmtime_environ::component::StringEncoding::Utf16 => {
                        StringIntrinsic::Utf16Encode
                    }
                    wasmtime_environ::component::StringEncoding::CompactUtf16 => {
                        StringIntrinsic::CompactUtf16Encode
                    }
                };
                let encode_fn = self.bindgen.intrinsic_call(
                    Intrinsic::String(encode_intrinsic),
                    &format!("s, realloc{realloc_fn_idx}, memory"),
                );
                uwriteln!(
                    self.src.js,
                    "function trampoline{i}OutputStr(s, outputPtr) {{
                         const memory = memory{memory_idx};
                         const {{ ptr, len }} = {encode_fn};
                         outputPtr >>>= 0;
                         const view = new DataView(memory.buffer);
                         view.setUint32(outputPtr, ptr, true);
                         view.setUint32(outputPtr + 4, len, true);
                     }}"
                );

                let options_obj = format!(
                    "{{callback:{callback}, postReturn: {post_return}, async: {async_}}}",
                    callback = callback
                        .map(|v| v.as_u32().to_string())
                        .unwrap_or_else(|| "null".into()),
                    post_return = post_return
                        .map(|v| v.as_u32().to_string())
                        .unwrap_or_else(|| "null".into()),
                );

                let component_idx = instance.as_u32();
                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::ErrCtx(ErrCtxIntrinsic::ErrorContextDebugMessage),
                    &format!("{{ componentIdx: {component_idx}, options: {options_obj}, writeStrFn: trampoline{i}OutputStr }}"),
                );
                uwriteln!(self.src.js, "const trampoline{i} = {callback};");
            }

            Trampoline::ErrorContextDrop { instance, ty } => {
                let local_err_tbl_idx = ty.as_u32();
                let component_idx = instance.as_u32();
                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::ErrCtx(ErrCtxIntrinsic::ErrorContextDrop),
                    &format!(
                        "{{ componentIdx: {component_idx}, localTableIdx: {local_err_tbl_idx} }}"
                    ),
                );
                uwriteln!(
                    self.src.js,
                    r#"
                      const trampoline{i} = {callback};
                    "#
                );
            }

            Trampoline::ErrorContextTransfer => {
                let transfer_fn = self.bindgen.intrinsic_callback_reference(Intrinsic::ErrCtx(
                    ErrCtxIntrinsic::ErrorContextTransfer,
                ));
                uwriteln!(self.src.js, "const trampoline{i} = {transfer_fn};");
            }

            // This sets up a subtask (sets parent, etc) for guest -> guest calls
            Trampoline::PrepareCall { memory } => {
                let (memory_idx_js, memory_fn_js) = memory
                    .map(|v| {
                        (
                            v.as_u32().to_string(),
                            format!("() => memory{}", v.as_u32()),
                        )
                    })
                    .unwrap_or_else(|| ("null".into(), "() => null".into()));
                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Host(HostIntrinsic::PrepareCall),
                    &format!("{memory_idx_js}, {memory_fn_js}"),
                );
                uwriteln!(self.src.js, "const trampoline{i} = {callback};",)
            }

            Trampoline::StartCall {
                callback,
                post_return,
            } => {
                let (callback_idx, callback_fn) = callback
                    .map(|v| (v.as_u32().to_string(), format!("callback_{}", v.as_u32())))
                    .unwrap_or_else(|| ("null".into(), "null".into()));
                let (post_return_idx, post_return_fn) = post_return
                    .map(|v| (v.as_u32().to_string(), format!("postReturn{}", v.as_u32())))
                    .unwrap_or_else(|| ("null".into(), "null".into()));
                let options = format!(
                    "{{ postReturnIdx: {post_return_idx}, getPostReturnFn: () => {post_return_fn}, callbackIdx: {callback_idx}, getCallbackFn: () => {callback_fn} }}"
                );
                let async_start = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Host(HostIntrinsic::AsyncStartCall),
                    &options,
                );
                let sync_start = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Host(HostIntrinsic::SyncStartCall),
                    &options,
                );
                let async_caller = wasmtime_environ::component::START_FLAG_ASYNC_CALLER;
                // FACT selects blocking or status-returning calls with a runtime flag.
                uwriteln!(
                    self.src.js,
                    r#"
                    const trampoline{i}Async = {async_start};
                    const trampoline{i}Sync = {sync_start};
                    const trampoline{i} = new WebAssembly.Suspending((callee, paramCount, resultCount, flags) =>
                        (flags & {async_caller}) !== 0
                            ? trampoline{i}Async(callee, paramCount, resultCount, flags)
                            : trampoline{i}Sync(callee, paramCount, resultCount, flags));
                "#
                );
            }

            Trampoline::LowerImport {
                index: _,
                lower_ty,
                options,
            } => {
                let canon_opts = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options");

                // TODO(fix): remove Global lowers, should enable using just exports[x] to export[y] call
                // TODO(fix): promising for the run (*as well as exports*)
                // TODO(fix): delete all asyncImports/exports
                // TODO(opt): opt-in sync import

                // On the sync fast path the function generated for the import is
                // what the core module imports: there is no subtask to create for it.
                if self.sync_fast_path {
                    uwriteln!(self.src.js, "const trampoline{i} = _trampoline{i};");
                    return;
                }

                let component_idx = canon_opts.instance.as_u32();
                let is_async = canon_opts.async_;

                // Stackful calls no longer have a cancellable canonical option.
                let cancellable = false;

                let func_ty = self.types.index(*lower_ty);

                if self.direct_sync_imports {
                    // The generated adapter already produces the core Wasm return value.
                    let lower = self.bindgen.intrinsic_call_prefix(Intrinsic::AsyncTask(
                        AsyncTaskIntrinsic::LowerSyncImport,
                    ));
                    let tasks = self
                        .bindgen
                        .local_names
                        .get_or_create(
                            ("sync import tasks", component_idx),
                            &format!("syncImportTasks{component_idx}"),
                        )
                        .0
                        .to_owned();
                    let flags = self.instance_flags_name(component_idx);
                    let runtime_error = self.bindgen.intrinsic(Intrinsic::WebAssemblyRuntimeError);
                    let record = self.bindgen.intrinsic_call_prefix(Intrinsic::Component(
                        ComponentIntrinsic::RecordTrap,
                    ));
                    let arity = self.types[canon_opts.core_type]
                        .unwrap_func()
                        .params()
                        .len();
                    let params = (0..arity)
                        .map(|idx| format!("arg{idx}"))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let registers = self.bindgen.intrinsic(Intrinsic::GlobalCurrentTaskMeta);
                    // An instantiation hook can retain the raw lower and invoke it from
                    // host code while an unrelated task is live. Only native instantiation
                    // guarantees this trampoline is being called by the guest.
                    let native = if self.bindgen.opts.instantiation_mode.is_some() {
                        let (name, _) = self
                            .bindgen
                            .local_names
                            .get_or_create("native sync import instantiation", "nativeSyncImports");
                        format!("{name} && ")
                    } else {
                        String::new()
                    };
                    // Give the engine a fixed-arity, monomorphic call site. A core
                    // start function can call imports before the first export task.
                    self.used_instance_flags
                        .borrow_mut()
                        .entry(canon_opts.instance)
                        .or_insert(false);
                    uwriteln!(
                        self.src.js,
                        r#"
                        function trampoline{i}({params}) {{
                            try {{
                                if ({flags}.value !== 1)
                                    throw new {runtime_error}('cannot leave component instance');
                                const owner = {registers}.current;
                                if ({native}owner?.componentIdx === {component_idx} &&
                                    {tasks}[{tasks}.length - 1]?.id === owner.taskID)
                                    return _trampoline{i}({params});
                                return {lower}{component_idx}, _trampoline{i}, {params});
                            }} catch (err) {{
                                throw {record}{component_idx}, err, false);
                            }}
                        }}
                    "#
                    );
                    return;
                }

                // Build list of lift functions for the params of the lowered import
                let param_types = &self.types.index(func_ty.params).types;
                let param_lift_fns_js =
                    gen_flat_lift_fn_list_js_expr(self, param_types.iter().as_slice(), &None);

                // Build list of lower functions for the results of the lowered import
                let result_types = &self.types.index(func_ty.results).types;
                let result_lower_fns_js =
                    gen_flat_lower_fn_list_js_expr(self, result_types.iter().as_slice(), &None);
                let result_flat_count = result_types.iter().try_fold(0usize, |count, ty| {
                    self.types
                        .canonical_abi(ty)
                        .flat_count
                        .map(|flat_count| count + usize::from(flat_count))
                });

                let get_callback_fn_js = canon_opts
                    .callback
                    .map(|idx| format!("() => callback_{}", idx.as_u32()))
                    .unwrap_or_else(|| "() => null".into());
                let get_post_return_fn_js = canon_opts
                    .post_return
                    .map(|idx| format!("() => postReturn{}", idx.as_u32()))
                    .unwrap_or_else(|| "() => null".into());

                // Build the memory and realloc js expressions, retrieving the memory index and getter functions
                let (memory_exprs, realloc_expr_js) =
                    if let CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions {
                        memory,
                        realloc,
                    }) = canon_opts.data_model
                    {
                        (
                            memory.map(|idx| {
                                (
                                    idx.as_u32().to_string(),
                                    format!("() => memory{}", idx.as_u32()),
                                )
                            }),
                            realloc.map(|idx| format!("() => realloc{}", idx.as_u32())),
                        )
                    } else {
                        (None, None)
                    };
                let (memory_idx_js, memory_expr_js) =
                    memory_exprs.unwrap_or_else(|| ("null".into(), "() => null".into()));
                let realloc_expr_js = realloc_expr_js.unwrap_or_else(|| "undefined".into());
                let string_encoding_js = string_encoding_js_literal(&canon_opts.string_encoding);

                // Build the lower import call that will wrap the actual trampoline
                let func_ty_async = func_ty.async_;
                // Result storage follows the canonical lower, independently of
                // whether the component function's WIT type is async.
                let max_direct_results = if is_async { 0 } else { MAX_FLAT_RESULTS };
                let has_result_pointer = result_flat_count
                    .map(|count| count > max_direct_results)
                    .unwrap_or(true);
                let metadata = format!(
                    r#"{{
                            trampolineIdx: {i},
                            componentIdx: {component_idx},
                            isAsync: {is_async},
                            isManualAsync: _trampoline{i}.manuallyAsync,
                            paramLiftFns: {param_lift_fns_js},
                            resultLowerFns: {result_lower_fns_js},
                            hasResultPointer: {has_result_pointer},
                            funcTypeIsAsync: {func_ty_async},
                            getCallbackFn: {get_callback_fn_js},
                            getPostReturnFn: {get_post_return_fn_js},
                            isCancellable: {cancellable},
                            memoryIdx: {memory_idx_js},
                            stringEncoding: {string_encoding_js},
                            getMemoryFn: {memory_expr_js},
                            getReallocFn: {realloc_expr_js},
                            importFn: _trampoline{i},
                        }}"#
                );
                let lower = if is_async || func_ty_async {
                    AsyncTaskIntrinsic::LowerImport
                } else {
                    AsyncTaskIntrinsic::LowerImportBackwardsCompat
                };
                let call = self
                    .bindgen
                    .intrinsic_bind_callback(Intrinsic::AsyncTask(lower), &metadata);

                // NOTE: For Trampoline::LowerImport, the trampoline index is actually already defined,
                // but we *redefine* it to call the lower import function first.
                let suspending_wrap_fn = self
                    .bindgen
                    .intrinsic_call_prefix(Intrinsic::SuspendingImportWrapperFn);
                if is_async {
                    uwriteln!(
                        self.src.js,
                        "let trampoline{i} = {suspending_wrap_fn}{component_idx}, {call}, true, false, false);"
                    );
                } else if func_ty_async {
                    uwriteln!(
                        self.src.js,
                        "let trampoline{i} = new WebAssembly.Suspending({suspending_wrap_fn}{component_idx}, {call}, false, false, false));"
                    );
                } else if self
                    .async_analysis
                    .suspending_trampolines
                    .contains(&TrampolineIndex::from_u32(i))
                {
                    let conditional_host_import = self.bindgen.intrinsic_call_prefix(
                        Intrinsic::JsHelper(JsHelperIntrinsic::ConditionalSuspendingHostImportFn),
                    );
                    let module = self
                        .bindgen
                        .generate_host_import_module(canon_opts.core_type, self.types);
                    // TODO(breaking): once manually specifying async imports is removed,
                    // we can avoid the second check below.
                    uwriteln!(
                        self.src.js,
                        "let trampoline{i} = _trampoline{i}.manuallyAsync ? {conditional_host_import}{module}, {component_idx}, {suspending_wrap_fn}{component_idx}, {call}, false, false, false, true)) : {call};"
                    );
                } else {
                    uwriteln!(self.src.js, "let trampoline{i} = {call};");
                }
            }

            Trampoline::Transcoder {
                op,
                from,
                from64,
                to,
                to64,
            } => {
                if *from64 || *to64 {
                    unimplemented!("memory 64 transcoder");
                }
                let from = from.as_u32();
                let to = to.as_u32();
                match op {
                    // The bytes are copied as they are, but must still be valid UTF-8
                    // unless validation has been explicitly skipped
                    Transcode::Copy(FixedEncoding::Utf8) => {
                        let validate = if self.bindgen.opts.perf_strings_skip_copy_utf8_validation {
                            String::new()
                        } else {
                            let utf8_decoder = self.bindgen.intrinsic(Intrinsic::String(
                                StringIntrinsic::GlobalTextDecoderUtf8,
                            ));
                            let decode_utf8 = self
                                .bindgen
                                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::DecodeUtf8));
                            format!("{decode_utf8}{utf8_decoder}, from);")
                        };
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (from_ptr, len, to_ptr) {{
                                  from_ptr >>>= 0;
                                  to_ptr >>>= 0;
                                  const from = new Uint8Array(memory{from}.buffer, from_ptr, len);
                                  {validate}
                                  new Uint8Array(memory{to}.buffer, to_ptr, len).set(from);
                              }}
                            "#
                        );
                    }
                    // The code units are copied as they are, but must still be valid UTF-16
                    // unless validation has been explicitly skipped
                    Transcode::Copy(FixedEncoding::Utf16) => {
                        // `len` is in UTF-16 code units, i.e. `2 * len` bytes
                        let copy = if self.bindgen.opts.perf_strings_skip_copy_utf16_validation {
                            format!(
                                "new Uint8Array(memory{to}.buffer, to_ptr, len * 2).set(new Uint8Array(memory{from}.buffer, from_ptr, len * 2));"
                            )
                        } else {
                            let utf16_validating_copy = self
                                .bindgen
                                .intrinsic(Intrinsic::String(StringIntrinsic::Utf16ValidatingCopy));
                            format!(
                                "{utf16_validating_copy}(
                                     new Uint16Array(memory{from}.buffer, from_ptr, len),
                                     new Uint16Array(memory{to}.buffer, to_ptr, len),
                                 );"
                            )
                        };
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (from_ptr, len, to_ptr) {{
                                  from_ptr >>>= 0;
                                  to_ptr >>>= 0;
                                  {copy}
                              }}
                            "#
                        );
                    }
                    // All byte sequences are valid latin1, so this is a plain copy
                    Transcode::Copy(FixedEncoding::Latin1) => {
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (from_ptr, len, to_ptr) {{
                                  from_ptr >>>= 0;
                                  to_ptr >>>= 0;
                                  new Uint8Array(memory{to}.buffer, to_ptr, len).set(new Uint8Array(memory{from}.buffer, from_ptr, len));
                              }}
                            "#
                        );
                    }
                    // Every latin1 byte inflates to exactly one UTF-16 code unit
                    Transcode::Latin1ToUtf16 => {
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (from_ptr, len, to_ptr) {{
                                  from_ptr >>>= 0;
                                  to_ptr >>>= 0;
                                  new Uint16Array(memory{to}.buffer, to_ptr, len).set(new Uint8Array(memory{from}.buffer, from_ptr, len));
                              }}
                            "#
                        );
                    }
                    // Returns the latin1 bytes read and UTF-8 bytes written, which may be
                    // a partial transcode if the destination is too small. The first pass
                    // must stop at the first byte that needs a multi-byte UTF-8 sequence.
                    Transcode::Latin1ToUtf8 => {
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (src, src_len, dst, dst_len, first_pass) {{
                                  src >>>= 0;
                                  dst >>>= 0;
                                  const from = new Uint8Array(memory{from}.buffer, src, src_len);
                                  const to = new Uint8Array(memory{to}.buffer, dst, dst_len);
                                  let read = 0;
                                  let written = 0;
                                  for (; read < src_len; read++) {{
                                      const byte = from[read];
                                      if (byte < 0x80) {{
                                          if (written === dst_len) {{ break; }}
                                          to[written++] = byte;
                                      }} else {{
                                          if (first_pass || written + 2 > dst_len) {{ break; }}
                                          to[written++] = 0xc0 | (byte >> 6);
                                          to[written++] = 0x80 | (byte & 0x3f);
                                      }}
                                  }}
                                  return [read, written];
                              }}
                            "#,
                        );
                    }
                    // Transcodes UTF-16 into a destination of the same code unit length,
                    // then deflates it in place to latin1 if every code unit fits. The
                    // returned length is tagged when the destination was left as UTF-16.
                    Transcode::Utf16ToCompactProbablyUtf16 => {
                        let utf16_validating_copy = self
                            .bindgen
                            .intrinsic(Intrinsic::String(StringIntrinsic::Utf16ValidatingCopy));
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (from_ptr, len, to_ptr) {{
                                  from_ptr >>>= 0;
                                  to_ptr >>>= 0;
                                  const from = new Uint16Array(memory{from}.buffer, from_ptr, len);
                                  const to = new Uint16Array(memory{to}.buffer, to_ptr, len);
                                  if (!{utf16_validating_copy}(from, to)) {{ return len | 0x80000000; }}
                                  const deflated = new Uint8Array(memory{to}.buffer, to_ptr, len);
                                  for (let i = 0; i < len; i++) {{ deflated[i] = to[i]; }}
                                  return len;
                              }}
                            "#,
                        );
                    }
                    // Second step of transcoding to latin1+utf16, after `Utf16ToLatin1`
                    // stopped early: inflates the latin1 bytes already in the destination
                    // to UTF-16 in place, then transcodes the rest of the source after them.
                    // Returns the total number of code units in the destination.
                    Transcode::Utf16ToCompactUtf16 => {
                        let utf16_validating_copy = self
                            .bindgen
                            .intrinsic(Intrinsic::String(StringIntrinsic::Utf16ValidatingCopy));
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (src, src_len, dst, dst_len, latin1_bytes_so_far) {{
                                  src >>>= 0;
                                  dst >>>= 0;
                                  const latin1 = new Uint8Array(memory{to}.buffer, dst, latin1_bytes_so_far);
                                  const inflated = new Uint16Array(memory{to}.buffer, dst, latin1_bytes_so_far);
                                  for (let i = latin1_bytes_so_far - 1; i >= 0; i--) {{ inflated[i] = latin1[i]; }}
                                  const from = new Uint16Array(memory{from}.buffer, src, src_len);
                                  const to = new Uint16Array(memory{to}.buffer, dst + 2 * latin1_bytes_so_far, src_len);
                                  {utf16_validating_copy}(from, to);
                                  return latin1_bytes_so_far + src_len;
                              }}
                            "#,
                        );
                    }
                    // First step of transcoding to latin1+utf16: stops at the first code
                    // unit that is not latin1, returning the code units read and bytes written.
                    Transcode::Utf16ToLatin1 => {
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (from_ptr, len, to_ptr) {{
                                  from_ptr >>>= 0;
                                  to_ptr >>>= 0;
                                  const from = new Uint16Array(memory{from}.buffer, from_ptr, len);
                                  const to = new Uint8Array(memory{to}.buffer, to_ptr, len);
                                  let i = 0;
                                  for (; i < len; i++) {{
                                      const unit = from[i];
                                      if (unit > 0xff) {{ break; }}
                                      to[i] = unit;
                                  }}
                                  return [i, i];
                              }}
                            "#,
                        );
                    }
                    Transcode::Utf16ToUtf8 => {
                        let utf16_decoder = self
                            .bindgen
                            .intrinsic(Intrinsic::String(StringIntrinsic::Utf16Decoder));
                        let utf8_encoder = self
                            .bindgen
                            .intrinsic(Intrinsic::String(StringIntrinsic::GlobalTextEncoderUtf8));
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (src, src_len, dst, dst_len) {{
                                  src >>>= 0;
                                  dst >>>= 0;
                                  const content = {utf16_decoder}.decode(new Uint16Array(memory{from}.buffer, src, src_len));
                                  const {{ read, written }} = {utf8_encoder}.encodeInto(content, new Uint8Array(memory{to}.buffer, dst, dst_len));
                                  return [read, written];
                              }}
                            "#,
                        );
                    }
                    // Second step of transcoding to latin1+utf16, after `Utf8ToLatin1`
                    // stopped early: inflates the latin1 bytes already in the destination
                    // to UTF-16 in place, then transcodes the rest of the source after them.
                    // Returns the total number of code units in the destination.
                    Transcode::Utf8ToCompactUtf16 => {
                        let utf8_decoder = self
                            .bindgen
                            .intrinsic(Intrinsic::String(StringIntrinsic::GlobalTextDecoderUtf8));
                        let decode_utf8 = self
                            .bindgen
                            .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::DecodeUtf8));
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (src, src_len, dst, dst_len, latin1_bytes_so_far) {{
                                  src >>>= 0;
                                  dst >>>= 0;
                                  const latin1 = new Uint8Array(memory{to}.buffer, dst, latin1_bytes_so_far);
                                  const inflated = new Uint16Array(memory{to}.buffer, dst, latin1_bytes_so_far);
                                  for (let i = latin1_bytes_so_far - 1; i >= 0; i--) {{ inflated[i] = latin1[i]; }}
                                  const content = {decode_utf8}{utf8_decoder}, new Uint8Array(memory{from}.buffer, src, src_len));
                                  const codeUnits = content.length;
                                  const to = new Uint16Array(memory{to}.buffer, dst + 2 * latin1_bytes_so_far, codeUnits);
                                  for (let i = 0; i < codeUnits; i++) {{
                                      to[i] = content.charCodeAt(i);
                                  }}
                                  return latin1_bytes_so_far + codeUnits;
                              }}
                            "#,
                        );
                    }
                    // First step of transcoding to latin1+utf16: stops at the first byte
                    // that starts an invalid or non-latin1 sequence, returning the bytes
                    // read and bytes written.
                    Transcode::Utf8ToLatin1 => {
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (from_ptr, len, to_ptr) {{
                                  from_ptr >>>= 0;
                                  to_ptr >>>= 0;
                                  const from = new Uint8Array(memory{from}.buffer, from_ptr, len);
                                  const to = new Uint8Array(memory{to}.buffer, to_ptr, len);
                                  let read = 0;
                                  let written = 0;
                                  while (read < len) {{
                                      const byte = from[read];
                                      if (byte < 0x80) {{
                                          to[written++] = byte;
                                          read += 1;
                                      }} else if ((byte === 0xc2 || byte === 0xc3) && read + 1 < len && (from[read + 1] & 0xc0) === 0x80) {{
                                          to[written++] = (byte & 0x03) << 6 | (from[read + 1] & 0x3f);
                                          read += 2;
                                      }} else {{
                                          break;
                                      }}
                                  }}
                                  return [read, written];
                              }}
                            "#,
                        );
                    }
                    Transcode::Utf8ToUtf16 => {
                        let utf8_decoder = self
                            .bindgen
                            .intrinsic(Intrinsic::String(StringIntrinsic::GlobalTextDecoderUtf8));
                        let decode_utf8 = self
                            .bindgen
                            .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::DecodeUtf8));
                        uwriteln!(
                            self.src.js,
                            r#"
                              function trampoline{i} (from_ptr, len, to_ptr) {{
                                  from_ptr >>>= 0;
                                  to_ptr >>>= 0;
                                  const content = {decode_utf8}{utf8_decoder}, new Uint8Array(memory{from}.buffer, from_ptr, len));
                                  const codeUnits = content.length;
                                  const view = new Uint16Array(memory{to}.buffer, to_ptr, codeUnits);
                                  for (var i = 0; i < codeUnits; i++) {{
                                      view[i] = content.charCodeAt(i);
                                  }}
                                  return codeUnits;
                              }}
                            "#,
                        );
                    }
                };
            }

            Trampoline::ResourceNew {
                ty: resource_ty_idx,
                ..
            } => {
                self.ensure_resource_table(*resource_ty_idx);
                let rid = resource_ty_idx.as_u32();
                let rsc_table_create_own = self.bindgen.intrinsic_call(
                    Intrinsic::Resource(ResourceIntrinsic::ResourceTableCreateOwn),
                    &format!("handleTable{rid}, rep"),
                );
                if self.bindgen.cm_runtime_es_module.is_some() {
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = rep => {rsc_table_create_own};"
                    );
                } else {
                    let name = ResourceIntrinsic::ResourceTableCreateOwn.name();
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = {name}.bind(null, handleTable{rid});"
                    );
                }
            }

            Trampoline::ResourceRep {
                ty: resource_ty_idx,
                ..
            } => {
                self.ensure_resource_table(*resource_ty_idx);
                let rid = resource_ty_idx.as_u32();
                let table_get_call = self.bindgen.intrinsic_call(
                    Intrinsic::Resource(ResourceIntrinsic::ResourceTableGet),
                    &format!("handleTable{rid}, handle"),
                );
                uwriteln!(
                    self.src.js,
                    "function trampoline{i} (handle) {{
                        return {table_get_call}.rep;
                    }}"
                );
            }

            Trampoline::ResourceDrop {
                ty: resource_table_ty_idx,
                instance,
                ..
            } => {
                self.ensure_resource_table(*resource_table_ty_idx);
                let tid = resource_table_ty_idx.as_u32();
                let resource_table_ty = &self.types[*resource_table_ty_idx];
                let resource_ty = resource_table_ty.unwrap_concrete_ty();
                let rid = resource_ty.as_u32();

                // Build the code fragment that encapsulates calling the destructor
                let dtor = if let Some(resource_idx) =
                    self.component.defined_resource_index(resource_ty)
                {
                    let resource_def = self
                        .component
                        .initializers
                        .iter()
                        .find_map(|i| match i {
                            GlobalInitializer::Resource(r) if r.index == resource_idx => Some(r),
                            _ => None,
                        })
                        .unwrap();

                    // If a destructor index is defined for the resource, call it
                    if let Some(dtor) = &resource_def.dtor {
                        let dtor = self.core_def(dtor);
                        let component_instance = resource_def.instance;
                        if self
                            .context_components
                            .borrow()
                            .contains(&component_instance)
                        {
                            let component_idx = component_instance.as_u32();
                            self.bindgen.intrinsic_call(Intrinsic::Resource(ResourceIntrinsic::ResourceDestructorCall), &format!("{{ componentIdx: {component_idx}, dtor: {dtor}, rep: handleEntry.rep }}")) + ";"
                        } else {
                            format!("{dtor}(handleEntry.rep);")
                        }
                    } else {
                        "".into()
                    }
                } else {
                    // Imported resource is one without a defined resource index.
                    // If it is a captured instance (class instance was created externally so had to
                    // be assigned a rep), and there is a Symbol.dispose handler, call it explicitly
                    // for imported resources when the resource is dropped.
                    // Otherwise if it is an instance without a captured class definition, then
                    // call the low-level bindgen destructor.
                    let symbol_dispose = self.bindgen.intrinsic(Intrinsic::SymbolDispose);
                    let symbol_cabi_dispose = self.bindgen.intrinsic(Intrinsic::SymbolCabiDispose);

                    let store = self
                        .bindgen
                        .intrinsic(Intrinsic::Component(ComponentIntrinsic::GlobalStoreTrap));

                    // previous imports walk should define all imported resources which are accessible
                    if let Some(imported_resource_local_name) =
                        self.bindgen.local_names.try_get(resource_ty)
                    {
                        let table = format!("captureTable{rid}");
                        let mut lookup = format!("{table}.get(handleEntry.rep)");
                        let mut release = format!("{table}.delete(handleEntry.rep);");
                        if self.direct_sync_imports {
                            // Auto-assigned reps use handle-indexed slots. A host-supplied
                            // rep may have moved all live captures into the map, so the
                            // drop must consult the current storage just as a borrow does.
                            lookup = format!("{table}.slots ? {table}.slots[handle] : {lookup}");
                            release = format!(
                                "if ({table}.slots) {table}.slots[handle] = undefined; else {release}"
                            );
                        }
                        // Mark the drop before looking up Symbol.dispose. Even its getter
                        // can stop the store while another handle still owns this object.
                        format!(
                            "const rsc = {lookup};
                            if (rsc) {{
                                {release}
                                {store}.disposed.add(rsc);
                                if (rsc[{symbol_dispose}]) rsc[{symbol_dispose}]();
                            }} else if ({imported_resource_local_name}[{symbol_cabi_dispose}]) {{
                                {imported_resource_local_name}[{symbol_cabi_dispose}](handleEntry.rep);
                            }}"
                        )
                    } else {
                        // If not, then capture / disposal paths are never called
                        format!(
                            "throw new TypeError('unreachable trampoline for resource [{:?}]')",
                            resource_ty
                        )
                    }
                };

                let rsc_table_remove = self.bindgen.intrinsic_call(
                    Intrinsic::Resource(ResourceIntrinsic::ResourceTableRemove),
                    &format!("handleTable{tid}, handle"),
                );
                // Source adjusts indentation once per line. A destructor can end
                // in its own closing brace, so close the ownership check on a new line.
                let drop = format!(
                    "const handleEntry = {rsc_table_remove};
                    if (handleEntry.own) {{
                        {dtor}
                    }}"
                );
                if self.direct_sync_imports {
                    let idx = instance.as_u32();
                    let flags = self.instance_flags_name(idx);
                    let runtime_error = self.bindgen.intrinsic(Intrinsic::WebAssemblyRuntimeError);
                    let record = self.bindgen.intrinsic_call_prefix(Intrinsic::Component(
                        ComponentIntrinsic::RecordTrap,
                    ));
                    uwriteln!(self.src.js, "function trampoline{i}(handle) {{
                        try {{
                            if ({flags}.value !== 1) throw new {runtime_error}('cannot leave component instance');
                            {drop}
                        }} catch (err) {{ throw {record}{idx}, err, true); }}
                    }}");
                } else {
                    uwriteln!(
                        self.src.js,
                        "function trampoline{i}(handle) {{
                            {drop}
                        }}"
                    );
                }
            }

            Trampoline::ResourceTransferOwn => {
                let resource_transfer = self.bindgen.intrinsic_call(
                    Intrinsic::Resource(ResourceIntrinsic::ResourceTransferOwn),
                    "handle, fromTid, toTid",
                );
                if self.bindgen.cm_runtime_es_module.is_some() {
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = (handle, fromTid, toTid) => {resource_transfer};"
                    );
                } else {
                    let name = ResourceIntrinsic::ResourceTransferOwn.name();
                    uwriteln!(self.src.js, "const trampoline{i} = {name};");
                }
            }

            Trampoline::ResourceTransferBorrow => {
                let resource_transfer = self.bindgen.intrinsic_call(
                    if self.bindgen.opts.valid_lifting_optimization {
                        Intrinsic::Resource(ResourceIntrinsic::ResourceTransferBorrowValidLifting)
                    } else {
                        Intrinsic::Resource(ResourceIntrinsic::ResourceTransferBorrow)
                    },
                    "handle, fromTid, toTid",
                );
                if self.bindgen.cm_runtime_es_module.is_some() {
                    uwriteln!(
                        self.src.js,
                        "const trampoline{i} = (handle, fromTid, toTid) => {resource_transfer};"
                    );
                } else {
                    let name = if self.bindgen.opts.valid_lifting_optimization {
                        ResourceIntrinsic::ResourceTransferBorrowValidLifting.name()
                    } else {
                        ResourceIntrinsic::ResourceTransferBorrow.name()
                    };
                    uwriteln!(self.src.js, "const trampoline{i} = {name};");
                }
            }

            Trampoline::ResourceTransferBorrowToOwner => {
                let tables = self.bindgen.intrinsic(Intrinsic::HandleTables);
                let table_get = self.bindgen.intrinsic_call(
                    Intrinsic::Resource(ResourceIntrinsic::ResourceTableGet),
                    "fromTable, handle",
                );
                let current_meta = self
                    .bindgen
                    .intrinsic_call(Intrinsic::GetGlobalCurrentThreadMetaFn, "");
                let current_task = self.bindgen.intrinsic_call(
                    Intrinsic::AsyncTask(AsyncTaskIntrinsic::GetCurrentTask),
                    "meta.componentIdx, meta.taskID",
                );
                let runtime_error = self.bindgen.intrinsic(Intrinsic::WebAssemblyRuntimeError);
                // FACT enters the receiving task before transferring a borrow.
                // The owner takes the representation directly, so there is no
                // destination handle to allocate or drop.
                uwriteln!(
                    self.src.js,
                    r#"
                        function trampoline{i}(handle, fromTid) {{
                            const fromTable = {tables}[fromTid];
                            const {{ rep, own }} = {table_get};
                            const meta = {current_meta};
                            const task = meta && {current_task}?.task;
                            if (!task) {{
                                throw new {runtime_error}('missing resource borrow task');
                            }}
                            // A borrow handle counts lends above the task scope in the same slot.
                            fromTable[handle * 2] += own ? 1 : 2 ** 32;
                            task.addResourceLender(fromTable, handle);
                            return rep;
                        }}
                    "#
                );
            }

            Trampoline::TaskReturn {
                results, options, ..
            } => {
                let canon_opts = self
                    .component
                    .options
                    .get(*options)
                    .expect("failed to find options");
                let CanonicalOptions {
                    instance,
                    async_,
                    data_model:
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions { memory, realloc }),
                    callback,
                    post_return,
                    string_encoding,
                    ..
                } = canon_opts
                else {
                    unreachable!("unexpected memory data model during task.return");
                };

                // Validate canonopts
                if realloc.is_some() && memory.is_none() {
                    panic!("memory must be present if realloc is");
                }
                if *async_ && post_return.is_some() {
                    panic!("async and post return must not be specified together");
                }
                if *async_ && callback.is_none() {
                    panic!("callback must be specified for async");
                }
                if let Some(cb_idx) = callback {
                    let cb_fn = &self.types[TypeFuncIndex::from_u32(cb_idx.as_u32())];
                    match self.types[cb_fn.params].types[..] {
                        [InterfaceType::S32, InterfaceType::S32, InterfaceType::S32] => {}
                        _ => panic!("unexpected params for async callback fn"),
                    }
                    match self.types[cb_fn.results].types[..] {
                        [InterfaceType::S32] => {}
                        _ => panic!("unexpected results for async callback fn"),
                    }
                }

                let result_types = &self.types[*results].types;

                // Calculate the number of parameters required to represent the results,
                // and whether they'll be stored in memory
                let result_flat_param_total = result_types.iter().try_fold(0usize, |total, t| {
                    self.types
                        .canonical_abi(t)
                        .flat_count
                        .map(|count| total + usize::from(count))
                });
                let use_direct_params =
                    result_flat_param_total.is_some_and(|count| count <= MAX_FLAT_PARAMS);

                // Build up a list of all the lifting functions that will be needed for the types
                // that are actually being passed through task.return
                let mut lift_fns: Vec<String> = Vec::with_capacity(result_types.len());
                for result_ty in result_types {
                    lift_fns.push(gen_flat_lift_fn_js_expr(self, result_ty, &None));
                }
                let lift_fns_js = format!("[{}]", lift_fns.join(","));

                // Build up a list of all the lowering functions that will be needed for the types
                // that are actually being passed through task.return
                //
                // This is usually only necessary if this task is part of a guest->guest async call
                // (i.e. via prepare & async start call)
                let mut lower_fns: Vec<String> = Vec::with_capacity(result_types.len());
                for result_ty in result_types {
                    lower_fns.push(gen_flat_lower_fn_js_expr(self, result_ty, &None));
                }
                let lower_fns_js = format!("[{}]", lower_fns.join(","));

                let get_memory_fn_js = memory
                    .map(|idx| format!("() => memory{}", idx.as_u32()))
                    .unwrap_or_else(|| "() => null".into());
                let memory_idx_js = memory
                    .map(|idx| idx.as_u32().to_string())
                    .unwrap_or_else(|| "null".into());
                let component_idx = instance.as_u32();
                let callback_fn_idx = callback
                    .map(|v| v.as_u32().to_string())
                    .unwrap_or_else(|| "null".into());
                let string_encoding_js = string_encoding_js_literal(string_encoding);

                let result_type_idx = results.as_u32();
                let task_return_callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::AsyncTask(AsyncTaskIntrinsic::TaskReturn),
                    &format!(
                        r#"{{
                             componentIdx: {component_idx},
                             useDirectParams: {use_direct_params},
                             getMemoryFn: {get_memory_fn_js},
                             memoryIdx: {memory_idx_js},
                             callbackFnIdx: {callback_fn_idx},
                             liftFns: {lift_fns_js},
                             lowerFns: {lower_fns_js},
                             stringEncoding: {string_encoding_js},
                             resultTypeIdx: {result_type_idx},
                         }}"#
                    ),
                );
                uwriteln!(self.src.js, "const trampoline{i} = {task_return_callback};");
            }

            Trampoline::BackpressureInc { instance } => {
                let backpressure_inc_callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Component(ComponentIntrinsic::BackpressureInc),
                    &instance.as_u32().to_string(),
                );
                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {backpressure_inc_callback};\n",
                );
            }

            Trampoline::BackpressureDec { instance } => {
                let backpressure_dec_callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::Component(ComponentIntrinsic::BackpressureDec),
                    &instance.as_u32().to_string(),
                );
                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {backpressure_dec_callback};\n",
                );
            }

            Trampoline::ThreadYield { instance } => {
                self.thread_concede_trampoline(
                    i,
                    AsyncTaskIntrinsic::ThreadYield,
                    false,
                    instance.as_u32(),
                );
            }

            Trampoline::ThreadIndex { instance } => {
                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::AsyncTask(AsyncTaskIntrinsic::ThreadIndex),
                    &instance.as_u32().to_string(),
                );
                uwriteln!(self.src.js, "const trampoline{i} = {callback};");
            }
            Trampoline::ThreadNewIndirect {
                instance,
                start_func_table_idx,
                ..
            } => {
                let component_idx = instance.as_u32();
                let table = start_func_table_idx.as_u32();
                let callback = self.bindgen.intrinsic_bind_callback(Intrinsic::AsyncTask(AsyncTaskIntrinsic::ThreadNewIndirect), &format!("{{ componentIdx: {component_idx}, getStartFuncTableFn: () => table{table} }}"));
                let guard = self
                    .bindgen
                    .intrinsic_call_prefix(Intrinsic::Component(ComponentIntrinsic::GuardTrap));
                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {guard}{component_idx}, {callback});"
                );
            }

            Trampoline::ThreadSuspend { instance } => {
                self.thread_concede_trampoline(
                    i,
                    AsyncTaskIntrinsic::ThreadSuspend,
                    false,
                    instance.as_u32(),
                );
            }
            Trampoline::ThreadSuspendThenResume { instance } => {
                self.thread_concede_trampoline(
                    i,
                    AsyncTaskIntrinsic::ThreadSuspendThenResume,
                    false,
                    instance.as_u32(),
                );
            }
            Trampoline::ThreadSuspendThenPromote { instance } => {
                self.thread_concede_trampoline(
                    i,
                    AsyncTaskIntrinsic::ThreadSuspendThenPromote,
                    false,
                    instance.as_u32(),
                );
            }
            Trampoline::ThreadYieldThenResume { instance } => {
                self.thread_concede_trampoline(
                    i,
                    AsyncTaskIntrinsic::ThreadYieldThenResume,
                    false,
                    instance.as_u32(),
                );
            }
            Trampoline::ThreadYieldThenPromote { instance } => {
                self.thread_concede_trampoline(
                    i,
                    AsyncTaskIntrinsic::ThreadYieldThenPromote,
                    false,
                    instance.as_u32(),
                );
            }
            Trampoline::ThreadResumeLater { instance } => {
                let component_idx = instance.as_u32();
                let callback = self.bindgen.intrinsic_bind_callback(
                    Intrinsic::AsyncTask(AsyncTaskIntrinsic::ThreadResumeLater),
                    &format!("{{ componentIdx: {component_idx} }}"),
                );
                let guard = self
                    .bindgen
                    .intrinsic_call_prefix(Intrinsic::Component(ComponentIntrinsic::GuardTrap));
                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {guard}{component_idx}, {callback});"
                );
            }

            Trampoline::Trap(trap) => {
                let runtime_error = self.bindgen.intrinsic(Intrinsic::WebAssemblyRuntimeError);
                let message = trap.to_string();
                uwriteln!(
                    self.src.js,
                    r#"
                        function trampoline{i}() {{
                            throw new {runtime_error}({message:?});
                        }}
                    "#
                );
            }

            Trampoline::HostcallFuel => {
                // Use Wasmtime's default 128 MiB budget for adapter string copies.
                uwriteln!(
                    self.src.js,
                    "function trampoline{i}() {{ return 128n << 20n; }}"
                );
            }

            Trampoline::EnterSyncCall => {
                let enter = self.bindgen.intrinsic_call_prefix(Intrinsic::AsyncTask(
                    AsyncTaskIntrinsic::EnterSymmetricSyncGuestCall,
                ));
                let current = self
                    .bindgen
                    .intrinsic_call(Intrinsic::GetGlobalCurrentThreadMetaFn, "");
                // Wasmtime 50 supplies only the callee type flag and instance.
                // Async-typed calls use StartCall; this synchronous entry cannot
                // suspend and takes its caller from the active thread register.
                uwriteln!(
                    self.src.js,
                    r#"
                    const trampoline{i} = (calleeIsAsync, calleeComponentIdx) =>
                        {enter}{current}.componentIdx, calleeIsAsync, calleeComponentIdx);
                "#
                );
            }

            Trampoline::ExitSyncCall => {
                let exit_symmetric_sync_guest_call_fn =
                    self.bindgen
                        .intrinsic_callback_reference(Intrinsic::AsyncTask(
                            AsyncTaskIntrinsic::ExitSymmetricSyncGuestCall,
                        ));
                uwriteln!(
                    self.src.js,
                    "const trampoline{i} = {exit_symmetric_sync_guest_call_fn};\n",
                );
            }
        }
    }

    fn instantiation_global_initializer(&mut self, init: &GlobalInitializer) {
        match init {
            // Extracting callbacks is a part of the async support for hosts -- it ensures that
            // a given core export can be turned into a callback function that will be used
            // later.
            //
            // Generally what we have to do here is to create a callback that can be called upon re-entrance
            // into the component after a related suspension.
            GlobalInitializer::ExtractCallback(ExtractCallback { index, def }) => {
                let callback_idx = index.as_u32();
                let may_suspend = self.core_def_may_suspend(def);
                let core_def = self.core_def(def);
                let core_def_name = js_string_literal(&core_def);

                uwriteln!(self.src.js, "let callback_{callback_idx};",);

                // If the function returns an async value like a stream or future,
                // the callback that is executed in the the event loop (`AsyncTaskIntrinsic::DriverLoop`)
                // may attempt to wait due to calling necessarily async host imports like {stream, future}.{write, read}.
                //
                // Here, we mark the task with an indicator that denotes whether the callback should be run this way.
                //
                if may_suspend {
                    self.bindgen
                        .jspi_boundary
                        .get_or_insert_with(|| format!("callback {core_def}"));
                    uwriteln!(
                        self.src.js_init,
                        r#"
                          callback_{callback_idx} = WebAssembly.promising({core_def});
                          callback_{callback_idx}.fnName = {core_def_name};
                        "#
                    );
                } else {
                    uwriteln!(
                        self.src.js_init,
                        r#"
                          callback_{callback_idx} = Object.assign({core_def}, {{ _jcoMaySuspend: false }});
                          callback_{callback_idx}.fnName = {core_def_name};
                        "#
                    );
                }
            }

            GlobalInitializer::InstantiateModule(m, instance) => {
                // NOTE: we keep track of the current component instance index for the module being instantiatied
                // because some  because context.set/context.get are no longer trampolines,
                // and we do not have access to the correct component index that each operation belongs to at build time
                self.init_current_module = *instance;

                match m {
                    InstantiateModule::Static(idx, args) => {
                        self.instantiate_static_module(*idx, args, *instance);
                    }
                    // This is only needed when instantiating an imported core wasm
                    // module which while easy to implement here is not possible to
                    // test at this time so it's left unimplemented.
                    InstantiateModule::Import(..) => unimplemented!(),
                }
            }

            GlobalInitializer::LowerImport { index, import } => {
                self.lower_import(*index, *import);
            }

            GlobalInitializer::ExtractMemory(m) => {
                let def = self.core_export_var_name(&m.export);
                let idx = m.index.as_u32();
                uwriteln!(self.src.js, "let memory{idx};");
                uwriteln!(self.src.js_init, "memory{idx} = {def};");
            }

            GlobalInitializer::ExtractRealloc(r) => {
                let def = self.core_def(&r.def);
                let idx = r.index.as_u32();
                let owner = self.canonical_options_owner(|options| {
                    matches!(
                        options.data_model,
                        CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions {
                            realloc: Some(realloc),
                            ..
                        }) if realloc == r.index
                    )
                });
                let guard =
                    |this: &mut Self, func: &str| this.guard_cannot_leave(owner, func, true);
                uwriteln!(self.src.js, "let realloc{idx};");
                // Core functions return pointers as signed 32-bit integers, which are negative
                // for allocations at or above 2GiB, so make them unsigned for use as offsets
                let call = format!(
                    "(oldPtr, oldSize, align, newSize) => {def}(oldPtr, oldSize, align, newSize)"
                );
                let realloc = if let Some(owner) = owner.filter(|_| self.direct_sync_imports) {
                    // This leaf cannot access context slots. Every path out of it checks
                    // the same flag, including adapters that import it as a Wasm global.
                    self.used_instance_flags
                        .borrow_mut()
                        .entry(owner)
                        .or_insert(false);
                    let flags = self.instance_flags_name(owner.as_u32());
                    self.bindgen.intrinsic_call(
                        AsyncTaskIntrinsic::GuardSyncRealloc.into(),
                        &format!("{flags}, {call}"),
                    )
                } else {
                    guard(self, &format!("{call} >>> 0"))
                };
                uwriteln!(self.src.js_init, "realloc{idx} = {realloc};");
                // All canonical options and guest functions of this leaf are synchronous.
                // Only async bindings ever reference the companion allocator.
                if self.direct_sync_imports {
                    return;
                }
                uwriteln!(self.src.js, "let realloc{idx}Async;");
                // NOTE: sometimes we may be fed a realloc that isn't a webassembly function at all
                // but has instead been converted to JS (see 'flavorful' test in test/runtime.js')
                let realloc_promising = guard(self, &format!("WebAssembly.promising({def})"));
                let has_jspi = self.has_jspi();
                uwriteln!(
                    self.src.js_init,
                    r#"
                      realloc{idx}Async = realloc{idx};
                      if ({has_jspi}) {{
                          try {{
                              const realloc{idx}Promising = {realloc_promising};
                              realloc{idx}Async = async (oldPtr, oldSize, align, newSize) => (await realloc{idx}Promising(oldPtr, oldSize, align, newSize)) >>> 0;
                          }} catch(err) {{}}
                      }}
                    "#
                );
            }

            GlobalInitializer::ExtractPostReturn(p) => {
                let def = self.core_def(&p.def);
                let idx = p.index.as_u32();
                let owner =
                    self.canonical_options_owner(|options| options.post_return == Some(p.index));
                let guard =
                    |this: &mut Self, func: &str| this.guard_cannot_leave(owner, func, false);
                uwriteln!(self.src.js, "let postReturn{idx};");
                let post_return = guard(self, &def);
                uwriteln!(self.src.js_init, "postReturn{idx} = {post_return};");
                if self.direct_sync_imports {
                    return;
                }
                uwriteln!(self.src.js, "let postReturn{idx}Async;");
                // NOTE: sometimes we may be fed a post return fn that isn't a webassembly function
                // at all but has instead been converted to JS (see 'flavorful' test in test/runtime.js)
                let post_return_promising = guard(self, &format!("WebAssembly.promising({def})"));
                let has_jspi = self.has_jspi();
                uwriteln!(
                    self.src.js_init,
                    r#"
                      postReturn{idx}Async = postReturn{idx};
                      if ({has_jspi}) {{
                          try {{
                              postReturn{idx}Async = {post_return_promising};
                          }} catch(err) {{}}
                      }}
                    "#
                );
            }

            GlobalInitializer::Resource(_) => {}

            GlobalInitializer::ExtractTable(t) => {
                let def = self.core_export_var_name(&t.export);
                let idx = t.index.as_u32();
                uwriteln!(self.src.js, "let table{idx};");
                uwriteln!(self.src.js_init, "table{idx} = {def};");
            }
        }
    }

    /// Return the name of a local that is true when the host has JSPI (`WebAssembly.promising`).
    ///
    /// Without JSPI every `WebAssembly.promising` call throws, and with one throw per extracted
    /// realloc and post-return function a large component takes seconds to initialize. The local
    /// is declared at its first use, so the host is tested once per instantiation.
    fn has_jspi(&mut self) -> String {
        let (name, seen) = self
            .bindgen
            .local_names
            .get_or_create("has JSPI", "hasJspi");
        let name = name.to_string();
        if !seen {
            // An injected WebAssembly implementation can have a throwing `promising` getter.
            uwriteln!(
                self.src.js_init,
                r#"
                  let {name} = false;
                  try {{
                      {name} = typeof WebAssembly !== 'undefined' && typeof WebAssembly.promising === 'function';
                  }} catch {{}}
                "#
            );
        }
        name
    }

    /// Return the component instance whose canonical options select a function, such as a
    /// realloc or a post-return, as determined by `selects`.
    ///
    /// Canonical options only name core functions of their own component instance, so every
    /// bundle selecting the same function agrees on the instance.
    fn canonical_options_owner(
        &self,
        selects: impl Fn(&CanonicalOptions) -> bool,
    ) -> Option<RuntimeComponentInstanceIndex> {
        self.component
            .options
            .values()
            .find(|options| selects(options))
            .map(|options| options.instance)
    }

    /// Wrap a guest function which the host calls while lifting or lowering so that it runs
    /// without leaving its component instance, and with fresh context slots if it is a realloc
    /// (see [`AsyncTaskIntrinsic::GuardCannotLeave`]).
    ///
    /// Wrapping the function once, where it is extracted, covers every host call to it. A
    /// function which no canonical options select is never called by the host and stays as is.
    fn guard_cannot_leave(
        &mut self,
        owner: Option<RuntimeComponentInstanceIndex>,
        func: &str,
        fresh_context_slots: bool,
    ) -> String {
        let Some(owner) = owner else {
            return func.to_string();
        };
        let guard = self
            .bindgen
            .intrinsic_call_prefix(Intrinsic::AsyncTask(AsyncTaskIntrinsic::GuardCannotLeave));
        format!("{guard}{}, {func}, {fresh_context_slots})", owner.as_u32())
    }

    fn instantiate_static_module(
        &mut self,
        module_idx: StaticModuleIndex,
        args: &[CoreDef],
        instance: Option<RuntimeComponentInstanceIndex>,
    ) {
        if self.modules[module_idx].has_start()
            && let Some(component_idx) = instance
        {
            self.context_components.borrow_mut().insert(component_idx);
        }
        // Build a JS "import object" which represents `args`. The `args` is a
        // flat representation which needs to be zip'd with the list of names to
        // correspond to the JS wasm embedding API. This is one of the major
        // differences between Wasmtime's and JS's embedding API.
        let mut import_obj = BTreeMap::new();
        // Accesses to a memory share one cached view per memory (see `augmented_import_def`).
        // The index of the instance being created keeps the names of those views unique.
        let view_prefix = format!("memoryView{}_", self.instances.len());
        let mut memory_views = Vec::new();
        for (module, name, arg) in self.modules[module_idx].imports(args) {
            let def = if instance.is_none() && module == "post_return" {
                // FACT calls cleanup inside Wasm, bypassing the export wrapper.
                let core::AugmentedImport::CoreDef(CoreDef::Export(export)) = &arg else {
                    panic!("fused post-return must be a core export");
                };
                let owner = self.core_instance_owners[export.instance]
                    .expect("post-return must belong to a component instance")
                    .as_u32();
                let guard = self.bindgen.intrinsic_call_prefix(Intrinsic::Component(
                    ComponentIntrinsic::GuardPostReturn,
                ));
                let value = self.core_export_var_name(export);
                format!("Object.assign({guard}{owner}, {value}), {{ _jcoMaySuspend: false }})")
            } else {
                self.augmented_import_def(&arg, &view_prefix, &mut memory_views)
            };
            let dst = import_obj.entry(module).or_insert(BTreeMap::new());
            let prev = dst.insert(name, def);
            assert!(
                prev.is_none(),
                "unsupported duplicate import of `{module}::{name}`"
            );
            assert!(prev.is_none());
        }

        if self.bindgen.opts.asmjs {
            let component_instance_idx = instance
                .expect("missing runtime component index during static module instantiation")
                .as_u32();

            self.add_intrinsic(Intrinsic::AsyncTask(AsyncTaskIntrinsic::GetCurrentTask));
            self.add_intrinsic(Intrinsic::GetGlobalCurrentThreadMetaFn);
            let current_task_get_fn = self.bindgen.runtime().call_prefix(
                Intrinsic::AsyncTask(AsyncTaskIntrinsic::GetCurrentTask),
                true,
            );
            let get_global_current_thread_meta_fn = self
                .bindgen
                .runtime()
                .call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn, true);

            let dst = import_obj.entry("env").or_insert(BTreeMap::new());
            let prev = dst.insert(
                "setTempRet0",
                format!(
                    "(x) => {{
                const {{ taskID }} = {get_global_current_thread_meta_fn}{component_instance_idx});

                const taskMeta = {current_task_get_fn}{component_instance_idx}, taskID);
                if (!taskMeta) {{ throw new Error('invalid/missing async task meta'); }}

                const task = taskMeta.task;
                if (!task) {{ throw new Error('invalid/missing async task'); }}

                task.tmpRetI64HighBits = x|0;
            }}"
                ),
            );
            assert!(
                prev.is_none(),
                "unsupported duplicate import of `env::setTempRet0`"
            );
            assert!(prev.is_none());
        }

        // A view of a memory is current until the memory grows, which gives the memory
        // another buffer: the one viewed is then detached, or keeps its length if shared.
        for (view, memory) in memory_views.iter().enumerate() {
            uwriteln!(
                self.src.js_init,
                "const {view_prefix}{view} = (() => {{
                    const memory = {memory};
                    let view = new DataView(memory.buffer);
                    return () => (view.buffer === memory.buffer ? view : (view = new DataView(memory.buffer)));
                }})();"
            );
        }

        // Build list of imports
        let mut imports = String::new();
        if !import_obj.is_empty() {
            // Keep both levels free of inherited imports. Computed keys also let
            // a module explicitly import a binding named "__proto__".
            imports.push_str(", {\n__proto__: null,\n");
            for (module, names) in import_obj {
                uwriteln!(
                    imports,
                    "[{}]: {{\n__proto__: null,",
                    js_string_literal(module)
                );
                for (name, val) in names {
                    uwriteln!(imports, "[{}]: {val},", js_string_literal(name));
                }
                imports.push_str("},\n");
            }
            imports.push('}');
        }

        // Select the start function's task after the compiled module is yielded,
        // immediately before instantiation. Other components have initialization
        // tasks too, so the last task created need not own this core module.
        if let Some(component_idx) =
            instance.filter(|idx| self.context_components.borrow().contains(idx))
        {
            let set_task_meta = self
                .bindgen
                .intrinsic_call_prefix(Intrinsic::SetGlobalCurrentThreadMetaFn);
            let idx = component_idx.as_u32();
            let import_object = imports.strip_prefix(", ").unwrap_or("{ __proto__: null }");
            imports = format!(
                ", ({set_task_meta}{{ componentIdx: {idx}, taskID: _initTaskID{idx}, threadID: _initThreadID{idx} }}), {import_object})"
            );
        }

        let externally_mutable_tables_may_suspend = self
            .component
            .options
            .values()
            .any(|opts| opts.callback.is_some())
            || self
                .translation
                .trampolines
                .iter()
                .any(|(index, trampoline)| self.trampoline_may_suspend(index, trampoline));
        let suspending_functions = self.modules[module_idx].suspending_functions(
            args,
            externally_mutable_tables_may_suspend,
            |def| self.core_def_may_suspend(def),
        );
        // A synchronous component call can import a core export which must
        // suspend internally. Only that boundary turns technical JSPI
        // suspension into a Promise-returning component export.
        let crosses_sync_call_boundary = args.iter().any(|def| {
            matches!(
                def,
                CoreDef::Trampoline(index)
                    if matches!(
                        self.translation.trampolines[*index],
                        Trampoline::EnterSyncCall | Trampoline::StartCall { .. }
                    )
            )
        });
        let uses_thread_suspension = args.iter().any(|def| {
            let CoreDef::Trampoline(index) = def else {
                return false;
            };
            match &self.translation.trampolines[*index] {
                // Yield may resume the caller immediately. Keep a suspending
                // stack when a loop can depend on another thread making
                // progress, including an async task after task.return.
                Trampoline::ThreadYield { instance } => {
                    self.translation.trampolines.values().any(|other| {
                        matches!(other,
                            Trampoline::ThreadNewIndirect { instance: owner, .. }
                            | Trampoline::TaskReturn { instance: owner, .. } if owner == instance
                        )
                    })
                }
                Trampoline::ThreadSuspend { .. }
                | Trampoline::ThreadSuspendThenResume { .. }
                | Trampoline::ThreadSuspendThenPromote { .. }
                | Trampoline::ThreadYieldThenResume { .. }
                | Trampoline::ThreadYieldThenPromote { .. } => true,
                _ => false,
            }
        });
        // Mutable imported/exported tables make indirect calls unsafe to run
        // directly, but do not by themselves change a component export's API
        // into a Promise-returning one. Only known suspending targets propagate
        // across that public binding boundary.
        let async_export_functions =
            self.modules[module_idx].suspending_functions(args, false, |def| {
                self.core_def_requires_async_export(
                    def,
                    crosses_sync_call_boundary || uses_thread_suspension,
                )
            });
        let i = self.instances.push(module_idx);
        let async_analysis_instance =
            self.async_analysis
                .core_functions
                .push(CoreFunctionAsyncAnalysis {
                    may_suspend: suspending_functions,
                    requires_promise_binding: async_export_functions,
                });
        assert_eq!(i, async_analysis_instance);
        let iu32 = i.as_u32();
        let instantiate = if self.bindgen.opts.instantiation_mode.is_some() {
            runtime::select(false).call_prefix(Intrinsic::InstantiateCore, true)
        } else {
            self.bindgen
                .intrinsic_call_prefix(Intrinsic::InstantiateCore)
        };
        uwriteln!(self.src.js, "let exports{iu32};");

        match self.bindgen.opts.instantiation_mode {
            Some(InstantiationMode::Async) | None => {
                let wait = if self.bindgen.native_module_init() {
                    "await"
                } else {
                    "yield"
                };
                uwriteln!(
                    self.src.js_init,
                    "({{ exports: exports{iu32} }} = {wait} {instantiate}{wait} module{}{imports}));",
                    module_idx.as_u32(),
                )
            }

            Some(InstantiationMode::Sync) => {
                uwriteln!(
                    self.src.js_init,
                    "({{ exports: exports{iu32} }} = {instantiate}module{}{imports}));",
                    module_idx.as_u32(),
                );
            }
        }
    }

    /// Map all types in parameters and results to local resource types
    ///
    /// # Arguments
    ///
    /// * `func` - The function in question
    /// * `ty_func_idx` - Type index of the function
    /// * `resource_map` - resource map of locally resolved types
    fn create_resource_fn_map(
        &mut self,
        func: &Function,
        ty_func_idx: TypeFuncIndex,
        resource_map: &mut ResourceMap,
    ) {
        // Connect resources used in parameters
        let params_ty = &self.types[self.types[ty_func_idx].params];
        for (p, iface_ty) in func.params.iter().zip(params_ty.types.iter()) {
            if let Type::Id(id) = p.ty {
                self.connect_resource_types(id, iface_ty, resource_map);
            }
        }
        // Connect resources used in results
        let results_ty = &self.types[self.types[ty_func_idx].results];
        if let (Some(Type::Id(id)), Some(iface_ty)) = (func.result, results_ty.types.first()) {
            self.connect_resource_types(id, iface_ty, resource_map);
        }
    }

    fn resource_name<'names>(
        resolve: &Resolve,
        local_names: &'names mut LocalNames,
        resource: TypeId,
        resource_map: &BTreeMap<TypeId, ResourceIndex>,
    ) -> &'names str {
        let resource = dealias(resolve, resource);
        local_names
            .get_or_create(
                resource_map[&resource],
                &resolve.types[resource]
                    .name
                    .as_ref()
                    .unwrap()
                    .to_upper_camel_case(),
            )
            .0
    }

    /// Returns the local JS class name for an imported resource attached to
    /// the lowered import `import_index` (as the receiver class of a
    /// method/static or the target of a constructor).
    ///
    /// The same interface -- and thus the same `wit-parser` resource type --
    /// may be imported more than once under different labels via the
    /// component model `implements` feature, each import with its own
    /// resource table. The class must therefore be resolved through the
    /// specific import instance rather than through the wit type, which is
    /// shared by all labels.
    fn imported_resource_name(&mut self, import_index: ImportIndex, resource: TypeId) -> String {
        let resolve = self.resolve;
        let types = self.types;
        let component = self.component;
        let resource = dealias(resolve, resource);
        let resource_wit_name = resolve.types[resource].name.as_ref().unwrap();
        if let (
            _,
            ComponentExtern {
                ty: TypeDef::ComponentInstance(inst),
                ..
            },
        ) = &component.import_types[import_index]
            && let Some(ComponentExtern {
                ty: TypeDef::Resource(rt_idx),
                ..
            }) = types[*inst].exports.get(resource_wit_name.as_str())
        {
            let rid = types[*rt_idx].unwrap_concrete_ty();
            return self
                .bindgen
                .local_names
                .get_or_create(rid, &resource_wit_name.to_upper_camel_case())
                .0
                .to_string();
        }
        // World-level resource imports (and any other shape) are uniquely
        // identified by their wit type.
        Instantiator::resource_name(
            resolve,
            &mut self.bindgen.local_names,
            resource,
            &self.imports_resource_types,
        )
        .to_string()
    }

    /// Finds the component import that provides the given resource table.
    ///
    /// Returns the import name along with whether the resource is provided
    /// by an imported instance (`true`) or directly by a world-level
    /// resource import (`false`).
    ///
    /// The same interface may be imported under multiple labels (component
    /// model `implements` feature), each label with its own resource table,
    /// so the import is identified through the wasmtime resource index
    /// rather than through the wit type's owning interface, which is shared
    /// by all labels.
    fn find_import_providing_resource(
        &self,
        resource_idx: ResourceIndex,
    ) -> Option<(&'a str, bool)> {
        let component = self.component;
        let types = self.types;
        for (_, (imp_name, extern_)) in component.import_types.iter() {
            match &extern_.ty {
                TypeDef::ComponentInstance(inst) => {
                    for (_, export) in types[*inst].exports.iter() {
                        if let TypeDef::Resource(rt) = &export.ty
                            && types[*rt].unwrap_concrete_ty() == resource_idx
                        {
                            return Some((imp_name.as_str(), true));
                        }
                    }
                }
                TypeDef::Resource(rt) if types[*rt].unwrap_concrete_ty() == resource_idx => {
                    return Some((imp_name.as_str(), false));
                }
                _ => {}
            }
        }
        None
    }

    fn lower_import(&mut self, index: LoweredIndex, import: RuntimeImportIndex) {
        let (options, trampoline, func_ty) = self.lowering_options[index];

        // Get the world key for the CM import
        let (import_index, path) = &self.component.imports[import];
        let (import_name, _) = &self.component.import_types[*import_index];
        let import_name = import_name.as_str();
        let world_key = &self.imports[import_name];

        // Determine the name of the function
        let (func, func_name, iface_name) =
            match &self.resolve.worlds[self.world].imports[world_key] {
                WorldItem::Function(func) => {
                    assert_eq!(path.len(), 0);
                    (func, import_name, None)
                }
                WorldItem::Interface { id, .. } => {
                    assert_eq!(path.len(), 1);
                    let iface = &self.resolve.interfaces[*id];
                    let func = &iface.functions[path[0].as_str()];
                    (
                        func,
                        path[0].as_str(),
                        Some(iface.name.as_deref().unwrap_or(import_name)),
                    )
                }
                WorldItem::Type { .. } => unreachable!("unexpected imported world item type"),
            };

        let is_async = is_async_fn(func, options);

        if options.async_ {
            assert!(
                options.post_return.is_none(),
                "async function {func_name} (import {import_name}) can't have post return",
            );
        }

        // Host lifted async import (i.e. JSPI)
        let requires_async_porcelain =
            requires_async_porcelain(&func.name, import_name, &self.async_imports);
        let host_import_generator = options.async_ || (requires_async_porcelain && !is_async);
        // A canonical async lower returns status without suspending its caller.
        if !options.async_ && (is_async || self.types[func_ty].async_ || requires_async_porcelain) {
            self.async_analysis
                .suspending_trampolines
                .insert(trampoline);
        }

        // A labeled import of a named interface (the component model
        // `implements` feature) falls back to a mapping for the implemented
        // interface id when the label itself has no mapping, so that e.g.
        // WASI shim mappings apply to labeled imports as well.
        let implements = crate::engine::implements(
            self.resolve,
            world_key,
            &self.resolve.worlds[self.world].imports[world_key],
        );

        // Nested interfaces only currently possible through mapping
        let (import_specifier, maybe_iface_member) = map_import_with_implements(
            &self.bindgen.opts.map,
            if iface_name.is_none()
                && let Some(id) = func.kind.resource()
            {
                self.resolve.types[id].name.as_deref().unwrap()
            } else {
                import_name
            },
            implements.as_deref(),
        );

        // Create mappings for resources
        let mut import_resource_map = ResourceMap::new();

        self.create_resource_fn_map(func, func_ty, &mut import_resource_map);

        let placement = placement(&func.kind);
        let accessor = accessor(&func.kind);
        let class = func
            .kind
            .resource()
            .map(|id| self.imported_resource_name(*import_index, id));
        let property = if placement == Placement::Static {
            static_member_name(func.item_name())
        } else {
            func.item_name().to_lower_camel_case()
        };
        // Keep the interface object so a host accessor is evaluated on every call.
        let interface_owner = accessor
            .filter(|_| placement == Placement::Freestanding && iface_name.is_some())
            .map(|accessor| {
                self.bindgen.esm_bindgen.import_interface_object(
                    &import_specifier,
                    maybe_iface_member.as_deref(),
                    &property,
                    accessor,
                    &mut self.bindgen.local_names,
                )
            });
        let (callee_name, call_type) = match placement {
            Placement::Freestanding => {
                let async_prefix = if func.kind.is_async() { "async-" } else { "" };
                let (name, exists) = self.bindgen.local_names.get_or_create(
                    format!(
                        "import:{async_prefix}{import_specifier}-{}-{}",
                        maybe_iface_member.as_deref().unwrap_or(""),
                        func.name
                    ),
                    &func.name,
                );
                if let (Some(owner), Some(accessor)) = (&interface_owner, accessor)
                    && !exists
                {
                    match accessor {
                        Accessor::Get => uwriteln!(
                            self.src.js,
                            "function {name}() {{ return {owner}.{property}; }}"
                        ),
                        Accessor::Set => uwriteln!(
                            self.src.js,
                            "function {name}(value) {{ {owner}.{property} = value; }}"
                        ),
                    }
                }
                (name.to_string(), CallType::Standard)
            }
            Placement::Method => (property.clone(), CallType::CalleeResourceDispatch),
            Placement::Static => (
                format!("{}.{property}", class.as_ref().unwrap()),
                CallType::Standard,
            ),
            Placement::Constructor => (
                format!("new {}", class.as_ref().unwrap()),
                CallType::Standard,
            ),
        };

        // A function's interface type can be async while its canonical lower is
        // sync. In that case the core caller uses the regular flat canonical
        // ABI and blocks while the async callee runs. Deriving this from
        // `is_async` instead would incorrectly apply the async argument-buffer
        // ABI to sync-lowered functions with more than four flat parameters.
        let abi = if options.async_ {
            AbiVariant::GuestImportAsync
        } else {
            AbiVariant::GuestImport
        };

        // Use the translated core function type as the source of truth for the
        // JavaScript trampoline's arity. Keep the canonical ABI calculation
        // checked against it since `abi::call` below uses that calculation to
        // generate the trampoline body.
        let core_ty = self.types[options.core_type].unwrap_func();
        let wasm_signature = self.resolve.wasm_signature(abi, func);
        assert_eq!(wasm_signature.params.len(), core_ty.params().len());
        assert_eq!(wasm_signature.results.len(), core_ty.results().len());
        let nparams = core_ty.params().len();

        // Generate the JS trampoline function for a bound import
        let trampoline_idx = trampoline.as_u32();
        match self.bindgen.opts.import_bindings {
            None | Some(BindingsMode::Js) | Some(BindingsMode::Hybrid) => {
                // Preserve synchronous argument validation and host completion for canonical
                // async lowers, and for JSPI imports used by tasks that cannot block.
                //
                // TODO(breaking): remove as we do not not need to manually specify async imports anymore in P3 w/ native coloring
                if host_import_generator {
                    let maybe_sync_generator_fn = self
                        .bindgen
                        .intrinsic(Intrinsic::JsHelper(JsHelperIntrinsic::MaybeSyncGeneratorFn));
                    uwrite!(
                        self.src.js,
                        "\nconst _trampoline{trampoline_idx} = {maybe_sync_generator_fn}(function*"
                    );
                } else if is_async | requires_async_porcelain {
                    // NOTE: for async imports that will go through Trampoline::LowerImport,
                    // we prefix the raw import with '_' as it will later be used in the
                    // definition of trampoline{i} which will actually be fed into
                    // unbundled modules
                    uwrite!(
                        self.src.js,
                        "\nconst _trampoline{trampoline_idx} = async function"
                    );
                } else {
                    uwrite!(
                        self.src.js,
                        "\nconst _trampoline{trampoline_idx} = function"
                    );
                }

                let iface_name = if import_name.is_empty() {
                    None
                } else {
                    Some(import_name.to_string())
                };

                // Write out the function (brace + body + brace)
                self.bindgen(JsFunctionBindgenArgs {
                    nparams,
                    call_type,
                    iface_name: iface_name.as_deref(),
                    callee: &callee_name,
                    opts: options,
                    func,
                    resource_map: &import_resource_map,
                    abi,
                    requires_async_porcelain,
                    is_async,
                    host_import_generator,
                    wrap_async_future_result: false,
                    for_import: true,
                    result_type_idx: None,
                    tracked_export: None,
                    isolated_numeric_export: false,
                    result_error_class: None,
                });
                uwriteln!(
                    self.src.js,
                    "{}",
                    if host_import_generator { ");" } else { "" }
                );

                // The general lower copies this name onto its subtask for diagnostics.
                // A checked synchronous leaf never creates that subtask, even when a
                // detached import needs its own task. Custom providers may read the name.
                if !self.is_standard_sync_leaf() {
                    uwriteln!(
                        self.src.js,
                        "_trampoline{trampoline_idx}.fnName = '{}#{callee_name}';",
                        iface_name.unwrap_or_default(),
                    );
                }

                // TODO(breaking): remove once support for manually specified async imports is removed
                if requires_async_porcelain {
                    uwriteln!(
                        self.src.js,
                        "_trampoline{trampoline_idx}.manuallyAsync = true;"
                    );
                }
            }

            Some(BindingsMode::Optimized) | Some(BindingsMode::DirectOptimized) => {
                uwriteln!(self.src.js, "let trampoline{trampoline_idx};");
            }
        };

        // Build import bindings & trampolines for the import
        //
        // This is only necessary if an import binding mode is specified and not JS (the default),
        // (e.g. Optimized, Direct, Hybrid).
        if !matches!(
            self.bindgen.opts.import_bindings,
            None | Some(BindingsMode::Js)
        ) {
            let (memory, realloc) =
                if let CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions {
                    memory,
                    realloc,
                }) = options.data_model
                {
                    (
                        memory.map(|idx| format!(" memory: memory{},", idx.as_u32())),
                        realloc.map(|idx| format!(" realloc: realloc{},", idx.as_u32())),
                    )
                } else {
                    (None, None)
                };
            let memory = memory.unwrap_or_default();
            let realloc = realloc.unwrap_or_default();

            let post_return = options
                .post_return
                .map(|idx| format!(" postReturn: postReturn{},", idx.as_u32()))
                .unwrap_or("".into());
            let string_encoding = match options.string_encoding {
                wasmtime_environ::component::StringEncoding::Utf8 => "",
                wasmtime_environ::component::StringEncoding::Utf16 => " stringEncoding: 'utf16',",
                wasmtime_environ::component::StringEncoding::CompactUtf16 => {
                    " stringEncoding: 'compact-utf16',"
                }
            };

            let owner = match placement {
                Placement::Method => Some(format!("{}.prototype", class.as_ref().unwrap())),
                Placement::Static => class.clone(),
                _ => interface_owner.clone(),
            };
            // Optimized bindings belong to the accessor function. Reading the property
            // here would invoke guest-visible host code during initialization.
            let property_binding = accessor.is_some() && owner.is_some();
            let optional = if property_binding { "?." } else { "" };
            let callee_name = if let (Some(accessor), Some(owner)) = (accessor, &owner) {
                let (lookup, exists) = self
                    .bindgen
                    .local_names
                    .get_or_create("optimized accessor lookup", "lookupAccessor");
                if !exists {
                    uwriteln!(
                        self.src.js,
                        "function {lookup}(owner, key, kind) {{
                        for (; owner != null; owner = Object.getPrototypeOf(owner)) {{
                            const descriptor = Object.getOwnPropertyDescriptor(owner, key);
                            if (descriptor) return descriptor[kind];
                        }}
                    }}"
                    );
                }
                let lookup = lookup.to_string();
                let binding = self.bindgen.local_names.create_once("accessorBinding");
                let kind = accessor.keyword();
                uwriteln!(
                    self.src.js_init,
                    "const {binding} = {lookup}({owner}, '{property}', '{kind}');"
                );
                binding.to_string()
            } else if placement == Placement::Method {
                format!("{}.{property}", owner.unwrap())
            } else if placement == Placement::Constructor {
                class.clone().unwrap()
            } else {
                callee_name.clone()
            };

            // Save information about imported resources for later
            self.resource_imports.extend(import_resource_map.clone());

            let resource_tables = {
                let mut resource_table_ids: Vec<TypeResourceTableIndex> = Vec::new();

                for (_, data) in import_resource_map {
                    let ResourceTable {
                        data: ResourceData::Host { tid, .. },
                        ..
                    } = &data
                    else {
                        unreachable!("unexpected non-host resource table");
                    };
                    resource_table_ids.push(*tid);
                }

                if resource_table_ids.is_empty() {
                    "".to_string()
                } else {
                    format!(
                        " resourceTables: [{}],",
                        resource_table_ids
                            .iter()
                            .map(|x| format!("handleTable{}", x.as_u32()))
                            .collect::<Vec<String>>()
                            .join(", ")
                    )
                }
            };

            // Build trampolines for the import
            match self.bindgen.opts.import_bindings {
                Some(BindingsMode::Hybrid) => {
                    let symbol_cabi_lower = self.bindgen.intrinsic(Intrinsic::SymbolCabiLower);
                    uwriteln!(self.src.js_init, "if ({callee_name}{optional}[{symbol_cabi_lower}]) {{
                        trampoline{} = {callee_name}[{symbol_cabi_lower}]({{{memory}{realloc}{post_return}{string_encoding}{resource_tables}}});
                    }}", trampoline.as_u32());
                }
                Some(BindingsMode::Optimized) => {
                    let symbol_cabi_lower = self.bindgen.intrinsic(Intrinsic::SymbolCabiLower);
                    if property_binding && self.bindgen.opts.valid_lifting_optimization {
                        uwriteln!(self.src.js_init, "if (typeof {callee_name} !== 'function') {{
                            throw new TypeError('import for \"{import_name}\" does not define a property accessor');
                        }}");
                    } else if !self.bindgen.opts.valid_lifting_optimization {
                        uwriteln!(self.src.js_init, "if (!{callee_name}{optional}[{symbol_cabi_lower}]) {{
                            throw new TypeError('import for \"{import_name}\" does not define a Symbol.for(\"cabiLower\") optimized binding');
                        }}");
                    }
                    uwriteln!(
                        self.src.js_init,
                        "trampoline{} = {callee_name}[{symbol_cabi_lower}]({{{memory}{realloc}{post_return}{string_encoding}{resource_tables}}});",
                        trampoline.as_u32()
                    );
                }
                Some(BindingsMode::DirectOptimized) => {
                    uwriteln!(
                        self.src.js_init,
                        "trampoline{} = {callee_name}({{{memory}{realloc}{post_return}{string_encoding}}});",
                        trampoline.as_u32()
                    );
                }
                None | Some(BindingsMode::Js) => unreachable!("invalid bindings mode"),
            };
        }

        // Figure out the function name and callee (e.g. class for a given resource) to use
        if interface_owner.is_some() {
            return;
        }
        let (import_name, binding_name) = if let Some(tid) = func.kind.resource() {
            (
                self.resolve.types[tid]
                    .name
                    .as_ref()
                    .unwrap()
                    .to_upper_camel_case(),
                class.unwrap(),
            )
        } else {
            (func_name.to_lower_camel_case(), callee_name)
        };

        self.ensure_import(
            import_specifier,
            iface_name,
            maybe_iface_member.as_deref(),
            if iface_name.is_some() {
                Some(import_name.to_string())
            } else {
                None
            },
            binding_name,
        );
    }

    /// Process an import if it has not already been processed
    ///
    /// # Arguments
    ///
    /// * `import_specifier` - The specifier of the import as used in JS (ex. `"@bytecodealliance/preview2-shim/random"`)
    /// * `iface_name` - The name of the WIT interface related to this binding, if present (ex. `"random"`)
    /// * `iface_member` - The name of the interface member, if present (ex. `"random"`)
    /// * `import_binding` - The name of binding, if present (ex. `"getRandomBytes"`)
    /// * `local_name` - Local name of the import (ex. `"getRandomBytes"`)
    ///
    fn ensure_import(
        &mut self,
        import_specifier: String,
        iface_name: Option<&str>,
        iface_member: Option<&str>,
        import_binding: Option<String>,
        local_name: String,
    ) {
        if import_specifier.starts_with("webidl:")
            && (self.bindgen.cm_runtime_es_module.is_none()
                || self.bindgen.opts.instantiation_mode.is_none())
        {
            self.bindgen
                .intrinsic(Intrinsic::WebIdl(WebIdlIntrinsic::GlobalThisIdlProxy));
        }

        // Build the import path depending on the kind of interface
        let mut import_path = Vec::with_capacity(2);
        import_path.push(import_specifier);
        if let Some(_iface_name) = iface_name {
            // Mapping can be used to construct virtual nested namespaces
            // which is used eg to support WASI interface groupings
            if let Some(iface_member) = iface_member {
                import_path.push(iface_member.to_lower_camel_case());
            }
            import_path.push(import_binding.clone().unwrap());
        } else if let Some(iface_member) = iface_member {
            import_path.push(iface_member.into());
        } else if let Some(import_binding) = &import_binding {
            import_path.push(import_binding.into());
        }

        // Add the import binding that represents this import
        self.bindgen
            .esm_bindgen
            .add_import_binding(&import_path, local_name);
    }

    /// Connect resources that have no types
    ///
    /// Commonly this is used for resources that have a type on on the import side
    /// but no relevant type on the receiving side, for which local types must be generated locally:
    /// - `error-context`
    /// - `future<_>`
    /// - `stream<_>`
    ///
    fn connect_p3_resources(
        &mut self,
        id: &TypeId,
        maybe_elem_ty: &Option<Type>,
        iface_ty: &InterfaceType,
        resource_map: &mut ResourceMap,
    ) {
        let remote_resource = match iface_ty {
            InterfaceType::Future(table_idx) => {
                let future_table_ty = &self.types[*table_idx];
                let future_ty = &self.types[future_table_ty.ty];

                // Determine the level of future nesting
                let mut future_nesting_level = 0;
                let mut payload_ty = future_ty.payload;
                while let Some(InterfaceType::Future(inner_ty)) = payload_ty {
                    future_nesting_level += 1;
                    payload_ty = self.types[self.types[inner_ty].ty].payload;
                }

                ResourceTable {
                    imported: true,
                    data: ResourceData::Guest {
                        resource_name: "Future".into(),
                        prefix: Some(format!("${}", table_idx.as_u32())),
                        extra: Some(ResourceExtraData::Future {
                            table_idx: *table_idx,
                            nesting_level: future_nesting_level,
                            elem_ty: maybe_elem_ty.map(|ty| {
                                let table_ty = &self.types[*table_idx];
                                let future_ty_idx = table_ty.ty;
                                let future_ty = &self.types[future_ty_idx];
                                let iface_ty = future_ty.payload.expect(
                                    "missing future payload despite elem type being present",
                                );
                                let abi = self.types.canonical_abi(&iface_ty);
                                PayloadTypeMetadata {
                                    ty,
                                    iface_ty,

                                    // TODO: we need to use the currently-being-built resource map here,
                                    // because it may contain *just inserted* information (could be either imports or exports)
                                    // that should be used
                                    //
                                    // We need to *augment* the normal built in
                                    // `instantiator.resource_{exports,imports}` with things that we're resolving now.
                                    lift_js_expr: {
                                        let expr = gen_flat_lift_fn_js_expr(
                                            self,
                                            &iface_ty,
                                            &Some(resource_map),
                                        );
                                        self.pinned_lift_lower_fn(expr)
                                    },
                                    lower_js_expr: {
                                        let expr = gen_flat_lower_fn_js_expr(
                                            self,
                                            &iface_ty,
                                            &Some(resource_map),
                                        );
                                        self.pinned_lift_lower_fn(expr)
                                    },
                                    size32: abi.size32,
                                    align32: abi.align32,
                                    flat_count: abi.flat_count,
                                }
                            }),
                        }),
                    },
                }
            }
            InterfaceType::Stream(table_idx) => ResourceTable {
                imported: true,
                data: ResourceData::Guest {
                    resource_name: "Stream".into(),
                    prefix: Some(format!("${}", table_idx.as_u32())),
                    extra: Some(ResourceExtraData::Stream {
                        table_idx: *table_idx,
                        elem_ty: maybe_elem_ty.map(|ty| {
                            let table_ty = &self.types[*table_idx];
                            let stream_ty_idx = table_ty.ty;
                            let stream_ty = &self.types[stream_ty_idx];
                            let iface_ty = stream_ty
                                .payload
                                .expect("missing payload despite elem type being present");
                            let abi = self.types.canonical_abi(&iface_ty);
                            PayloadTypeMetadata {
                                ty,
                                iface_ty,
                                lift_js_expr: {
                                    let expr = gen_flat_lift_fn_js_expr(
                                        self,
                                        &iface_ty,
                                        &Some(resource_map),
                                    );
                                    self.pinned_lift_lower_fn(expr)
                                },
                                lower_js_expr: {
                                    let expr = gen_flat_lower_fn_js_expr(
                                        self,
                                        &iface_ty,
                                        &Some(resource_map),
                                    );
                                    self.pinned_lift_lower_fn(expr)
                                },
                                size32: abi.size32,
                                align32: abi.align32,
                                flat_count: abi.flat_count,
                            }
                        }),
                    }),
                },
            },
            InterfaceType::ErrorContext(table_idx) => ResourceTable {
                imported: true,
                data: ResourceData::Guest {
                    resource_name: "ErrorContext".into(),
                    prefix: Some(format!("${}", table_idx.as_u32())),
                    extra: Some(ResourceExtraData::ErrorContext {
                        table_idx: *table_idx,
                    }),
                },
            },
            _ => unreachable!("unexpected interface type [{iface_ty:?}] with no type"),
        };

        resource_map.insert(*id, remote_resource);
    }

    /// Connect two types as host resources
    ///
    /// # Arguments
    ///
    /// * `t` - the TypeId
    /// * `tid` - Index into the type resource table of the interface (foreign side)
    /// * `resource_map` - Resource map that holds resource pairings
    ///
    fn connect_host_resource(
        &mut self,
        t: TypeId,
        resource_table_ty_idx: TypeResourceTableIndex,
        resource_map: &mut ResourceMap,
    ) {
        self.ensure_resource_table(resource_table_ty_idx);

        // Figure out whether the resource index we're dealing with is for an imported type
        let resource_table_ty = &self.types[resource_table_ty_idx];
        let resource_idx = resource_table_ty.unwrap_concrete_ty();
        let imported = self
            .component
            .defined_resource_index(resource_idx)
            .is_none();

        // Retrieve the resource id for the type definition
        let resource_id = dealias(self.resolve, t);
        let ty = &self.resolve.types[resource_id];

        // If the resource is defined by this component (i.e. exported/used internally, *not* imported),
        // then determine the destructor that should be run based on the relevant resource
        let mut dtor_str = None;
        if let Some(resource_idx) = self.component.defined_resource_index(resource_idx) {
            assert!(!imported);
            let resource_def = self
                .component
                .initializers
                .iter()
                .find_map(|i| match i {
                    GlobalInitializer::Resource(r) if r.index == resource_idx => Some(r),
                    _ => None,
                })
                .unwrap();

            if let Some(dtor) = &resource_def.dtor {
                dtor_str = Some(self.core_def(dtor));
            }
        }

        // Look up the local import name
        let resource_name = ty.name.as_ref().unwrap().to_upper_camel_case();

        let local_name = if imported {
            // Resolve the specific import that provides this resource table:
            // see [`Instantiator::find_import_providing_resource`].
            let imported_resource_entry = self.find_import_providing_resource(resource_idx);

            let (world_key, iface_name) = match imported_resource_entry {
                // Resource provided by an imported instance: derive the
                // interface member name from the world key shape.
                Some((imp_name, _is_from_instance @ true)) => {
                    let key = self.imports[imp_name].clone();
                    let iface_name = match &key {
                        WorldKey::Name(name) => Some(name.clone()),
                        WorldKey::Interface(_) => {
                            match &self.resolve.worlds[self.world].imports[&key] {
                                WorldItem::Interface { id, .. } => {
                                    self.resolve.interfaces[*id].name.clone()
                                }
                                _ => None,
                            }
                        }
                    };
                    (key, iface_name)
                }
                // A world-level `import x: resource` style import
                Some((imp_name, _is_from_instance @ false)) => {
                    (self.imports[imp_name].clone(), None)
                }
                // Fall back to locating the import through the wit type's
                // owner; reachable only if the resource table doesn't appear
                // in the component's import types.
                None => match ty.owner {
                    wit_parser::TypeOwner::World(world) => (
                        self.resolve.worlds[world]
                            .imports
                            .iter()
                            .find(
                                |&(_, item)| matches!(item, WorldItem::Type { id, .. } if *id == t),
                            )
                            .unwrap()
                            .0
                            .clone(),
                        None,
                    ),
                    wit_parser::TypeOwner::Interface(iface) => {
                        let key = self.resolve.worlds[self.world]
                            .imports
                            .iter()
                            .find(|&(_, item)| match item {
                                WorldItem::Interface { id, .. } => *id == iface,
                                _ => false,
                            })
                            .map(|(key, _)| key)
                            .unwrap_or_else(|| {
                                panic!(
                                    "unable to find world import for interface [{}]",
                                    self.resolve.interfaces[iface]
                                        .name
                                        .as_deref()
                                        .unwrap_or("<unnamed>")
                                )
                            });
                        (
                            key.clone(),
                            match key {
                                WorldKey::Name(name) => Some(name.clone()),
                                WorldKey::Interface(_) => {
                                    self.resolve.interfaces[iface].name.clone()
                                }
                            },
                        )
                    }
                    wit_parser::TypeOwner::None => unimplemented!(),
                },
            };
            let iface_name = iface_name.as_deref();

            let import_name = self.resolve.name_world_key(&world_key);
            let implements = self.resolve.worlds[self.world]
                .imports
                .get(&world_key)
                .and_then(|item| crate::engine::implements(self.resolve, &world_key, item));
            let (local_name, _) = self
                .bindgen
                .local_names
                .get_or_create(resource_idx, &resource_name);

            let local_name_str = local_name.to_string();

            // Nested interfaces only currently possible through mapping; must
            // resolve to the same specifier as the owning interface's
            // functions, including the `implements` mapping fallback.
            let (import_specifier, maybe_iface_member) = map_import_with_implements(
                &self.bindgen.opts.map,
                &import_name,
                implements.as_deref(),
            );

            // Ensure that the import exists
            self.ensure_import(
                import_specifier,
                iface_name,
                maybe_iface_member.as_deref(),
                iface_name.map(|_| resource_name),
                local_name_str.to_string(),
            );
            local_name_str
        } else {
            let (local_name, _) = self
                .bindgen
                .local_names
                .get_or_create(resource_idx, &resource_name);
            local_name.to_string()
        };

        // Add a resource table to track the host resource
        let entry = ResourceTable {
            imported,
            data: ResourceData::Host {
                tid: resource_table_ty_idx,
                rid: resource_idx,
                component_idx: resource_table_ty.unwrap_concrete_instance(),
                needs_task_context: self
                    .context_components
                    .borrow()
                    .contains(&resource_table_ty.unwrap_concrete_instance()),
                local_name,
                dtor_name: dtor_str,
            },
        };

        // If the the resource already exists, then  ensure that it is exactly the same as the
        // value we're attempting to insert
        if let Some(existing) = resource_map.get(&resource_id) {
            // The same wit resource type may be imported more than once under
            // different labels (component model `implements` feature), giving
            // it one resource table per label. Shared type-keyed maps keep
            // the first table encountered; maps built per lowered function
            // only ever see the table of that function's own instance.
            if *existing != entry {
                assert!(
                    imported && existing.imported,
                    "conflicting resource tables for non-imported resource"
                );
            }
            return;
        }

        // Insert the resource into the map,
        resource_map.insert(resource_id, entry);
    }

    /// Connect resources that are defined at the type levels in `wit-parser`
    /// to their types as defined in `wasmtime-environ`
    ///
    /// The types that are connected here are stored in the `resource_map` for
    /// use later.
    ///
    /// # Arguments
    ///
    /// * `id` - The ID of the type if present (can be missing when dealing with `error-context`s, `future<_>`, etc)
    /// * `iface_ty` - The relevant interface type
    /// * `resource_map` - Resource map that we will update with pairings
    ///
    fn connect_resource_types(
        &mut self,
        id: TypeId,
        iface_ty: &InterfaceType,
        resource_map: &mut ResourceMap,
    ) {
        let kind = &self.resolve.types[id].kind;
        match (kind, iface_ty) {
            // For flags and enums we can do nothing -- they're simple values (string/number)
            (TypeDefKind::Flags(_), InterfaceType::Flags(_))
            | (TypeDefKind::Enum(_), InterfaceType::Enum(_)) => {}

            // Connect records to records
            (TypeDefKind::Record(t1), InterfaceType::Record(t2)) => {
                let t2 = &self.types[*t2];
                for (f1, f2) in t1.fields.iter().zip(t2.fields.iter()) {
                    if let Type::Id(id) = f1.ty {
                        self.connect_resource_types(id, &f2.ty, resource_map);
                    }
                }
            }

            // Handle connecting owned/borrowed handles to owned/borrowed handles
            (
                TypeDefKind::Handle(Handle::Own(t1) | Handle::Borrow(t1)),
                InterfaceType::Own(t2) | InterfaceType::Borrow(t2),
            ) => {
                self.connect_host_resource(*t1, *t2, resource_map);
            }

            // Connect tuples to interface tuples
            (TypeDefKind::Tuple(t1), InterfaceType::Tuple(t2)) => {
                let t2 = &self.types[*t2];
                for (f1, f2) in t1.types.iter().zip(t2.types.iter()) {
                    if let Type::Id(id) = f1 {
                        self.connect_resource_types(*id, f2, resource_map);
                    }
                }
            }

            // Connect inner types of variants to their interface types
            (TypeDefKind::Variant(t1), InterfaceType::Variant(t2)) => {
                let t2 = &self.types[*t2];
                for (f1, f2) in t1.cases.iter().zip(t2.cases.iter()) {
                    if let Some(Type::Id(id)) = &f1.ty {
                        self.connect_resource_types(*id, f2.1.as_ref().unwrap(), resource_map);
                    }
                }
            }

            // Connect option<t> to option<t>
            (TypeDefKind::Option(t1), InterfaceType::Option(t2)) => {
                let t2 = &self.types[*t2];
                if let Type::Id(id) = t1 {
                    self.connect_resource_types(*id, &t2.ty, resource_map);
                }
            }

            // Connect result<t> to result<t>
            (TypeDefKind::Result(t1), InterfaceType::Result(t2)) => {
                let t2 = &self.types[*t2];
                if let Some(Type::Id(id)) = &t1.ok {
                    self.connect_resource_types(*id, &t2.ok.unwrap(), resource_map);
                }
                if let Some(Type::Id(id)) = &t1.err {
                    self.connect_resource_types(*id, &t2.err.unwrap(), resource_map);
                }
            }

            // Connect list<t> to list types
            (TypeDefKind::List(t1), InterfaceType::List(t2)) => {
                let t2 = &self.types[*t2];
                if let Type::Id(id) = t1 {
                    self.connect_resource_types(*id, &t2.element, resource_map);
                }
            }

            // Connect map key and value types
            (TypeDefKind::Map(key, value), InterfaceType::Map(map)) => {
                let map = &self.types[*map];
                if let Type::Id(id) = key {
                    self.connect_resource_types(*id, &map.key, resource_map);
                }
                if let Type::Id(id) = value {
                    self.connect_resource_types(*id, &map.value, resource_map);
                }
            }

            // Connect list<t, size> to list types
            (TypeDefKind::FixedLengthList(t1, _len), InterfaceType::FixedLengthList(t2)) => {
                let t2 = &self.types[*t2];
                if let Type::Id(id) = t1 {
                    self.connect_resource_types(*id, &t2.element, resource_map);
                }
            }

            // Connect named types
            (TypeDefKind::Type(ty), _) => {
                if let Type::Id(id) = ty {
                    self.connect_resource_types(*id, iface_ty, resource_map);
                }
            }

            // Connect futures & stream types
            (TypeDefKind::Future(maybe_elem_ty), container_iface_ty)
            | (TypeDefKind::Stream(maybe_elem_ty), container_iface_ty) => {
                match maybe_elem_ty {
                    // The case of an empty future is the propagation of a `null`-like value, usually a simple signal
                    // which we'll connect with the *normally invalid* type value 0 as an indicator
                    None => {
                        self.connect_p3_resources(&id, maybe_elem_ty, iface_ty, resource_map);
                    }
                    // For custom types we must recur to properly connect the inner type
                    Some(elem_ty @ Type::Id(elem_ty_id)) => {
                        // As the internal type could be a resource, and connecting p3 resources
                        // may generate lifting/lowering fns, we must connect the payload of the
                        // future/stream first, if necessary
                        //
                        let maybe_elem_iface_ty = match container_iface_ty {
                            InterfaceType::Future(future_table_ty_idx) => {
                                let future_table_ty = &self.types[*future_table_ty_idx];
                                let future = &self.types[future_table_ty.ty];
                                future.payload
                            }
                            InterfaceType::Stream(stream_table_ty_idx) => {
                                let stream_table_ty = &self.types[*stream_table_ty_idx];
                                let stream = &self.types[stream_table_ty.ty];
                                stream.payload
                            }
                            _ => unreachable!("unexpected iface type"),
                        };
                        if let Some(elem_iface_ty) = maybe_elem_iface_ty {
                            // TODO(refactor): the last arg of `connect_resource_types()` (`extra_resource_map`) is
                            // necessary because we are not building the imports/exports array directly.
                            //
                            // It's a hack that *should* be removable if we do more explicit and intentional
                            // building of import/export resource mappings (i.e. not building a partial map that we
                            // later `.extend()` onto the instantiator's maps, depending on whether we were working on
                            // imports or exports).
                            self.connect_resource_types(*elem_ty_id, &elem_iface_ty, resource_map);
                        }

                        self.connect_p3_resources(&id, &Some(*elem_ty), iface_ty, resource_map);
                    }
                    // For basic types that are connected (non inner types) we can do a generic connect
                    Some(_) => {
                        self.connect_p3_resources(&id, maybe_elem_ty, iface_ty, resource_map);
                    }
                }
            }

            // Connect the types in an ok/error variant of a Result to the future that they're being sent in
            (
                TypeDefKind::Result(Result_ { ok, err }),
                tk2 @ (InterfaceType::Future(_) | InterfaceType::Stream(_)),
            ) => {
                if let Some(Type::Id(ok_t)) = ok {
                    self.connect_resource_types(*ok_t, tk2, resource_map)
                }
                if let Some(Type::Id(err_t)) = err {
                    self.connect_resource_types(*err_t, tk2, resource_map)
                }
            }

            // Connect the types in an option to the future that they're being sent in
            (
                TypeDefKind::Option(ty),
                tk2 @ (InterfaceType::Future(_) | InterfaceType::Stream(_)),
            ) => {
                if let Type::Id(some_t) = ty {
                    self.connect_resource_types(*some_t, tk2, resource_map)
                }
            }

            // Connect resources to the future/stream that they're being sent in
            (
                TypeDefKind::Handle(Handle::Own(t1) | Handle::Borrow(t1)),
                tk2 @ (InterfaceType::Future(_) | InterfaceType::Stream(_)),
            ) => self.connect_resource_types(*t1, tk2, resource_map),

            (TypeDefKind::Resource, InterfaceType::Future(_) | InterfaceType::Stream(_)) => {}

            // Connect the inner types of variants to the future they're being sent in
            (
                TypeDefKind::Variant(variant),
                tk2 @ (InterfaceType::Future(_) | InterfaceType::Stream(_)),
            ) => {
                for f1 in variant.cases.iter() {
                    if let Some(Type::Id(id)) = &f1.ty {
                        self.connect_resource_types(*id, tk2, resource_map);
                    }
                }
            }

            // Connect the inner types of variants to the future they're being sent in
            (
                TypeDefKind::Record(record),
                tk2 @ (InterfaceType::Future(_) | InterfaceType::Stream(_)),
            ) => {
                for f1 in record.fields.iter() {
                    if let Type::Id(id) = f1.ty {
                        self.connect_resource_types(id, tk2, resource_map);
                    }
                }
            }

            // Simliar to the non-stream/future case, we don't have to do anything for
            // flags and plain enums as they are read directly
            (
                TypeDefKind::Enum(_) | TypeDefKind::Flags(_),
                InterfaceType::Future(_) | InterfaceType::Stream(_),
            ) => {}

            (TypeDefKind::Resource, tk2) => {
                unreachable!(
                    "resource types do not need to be connected (in this case, to [{tk2:?}])"
                )
            }

            (TypeDefKind::Unknown, tk2) => {
                unreachable!("unknown types cannot be connected (in this case to [{tk2:?}])")
            }

            (tk1, tk2) => unreachable!("invalid typedef kind combination [{tk1:?}] [{tk2:?}]",),
        }
    }

    fn bindgen(&mut self, args: JsFunctionBindgenArgs) {
        let JsFunctionBindgenArgs {
            nparams,
            call_type,
            iface_name,
            callee,
            opts,
            func,
            resource_map,
            abi,
            requires_async_porcelain,
            is_async,
            host_import_generator,
            wrap_async_future_result,
            for_import,
            result_type_idx,
            tracked_export,
            isolated_numeric_export,
            result_error_class,
        } = args;

        let (memory, realloc) =
            if let CanonicalOptionsDataModel::LinearMemory(LinearMemoryOptions {
                memory,
                realloc,
            }) = opts.data_model
            {
                (
                    memory.map(|idx| format!("memory{}", idx.as_u32())),
                    realloc.map(|idx| {
                        format!(
                            "realloc{}{}",
                            idx.as_u32(),
                            if is_async && !host_import_generator {
                                "Async"
                            } else {
                                Default::default()
                            }
                        )
                    }),
                )
            } else {
                (None, None)
            };

        let post_return = opts.post_return.map(|idx| {
            format!(
                "postReturn{}{}",
                idx.as_u32(),
                if is_async {
                    "Async"
                } else {
                    Default::default()
                }
            )
        });

        let tracing_prefix = format!(
            "[iface=\"{}\", function=\"{}\"]",
            iface_name.unwrap_or("<no iface>"),
            func.name
        );

        // Write the function argument list
        //
        // At this point, only the function preamble (e.g. 'function nameOfFunc()') has been written
        self.src.js("(");
        let mut params = Vec::new();
        let mut first = true;
        for i in 0..nparams {
            if i == 0 && matches!(call_type, CallType::FirstArgIsThis) {
                params.push("this".into());
                continue;
            }
            if !first {
                self.src.js(", ");
            } else {
                first = false;
            }
            let param = format!("arg{i}");
            self.src.js(&param);
            params.push(param);
        }
        uwriteln!(self.src.js, ") {{");
        if for_import {
            // Normalize core pointers once, before memory accesses or derived
            // addresses. Masking derived addresses would wrap them at 4 GiB.
            let sig = self.resolve.wasm_signature(abi, func);
            for (param, ty) in params.iter_mut().zip(&sig.params) {
                if matches!(ty, WasmType::Pointer) {
                    *param = format!("({param} >>> 0)");
                }
            }
        }
        if let Some(export_id) = tracked_export {
            let tracking = self
                .bindgen
                .intrinsic(Intrinsic::Component(ComponentIntrinsic::CallTracking));
            uwriteln!(
                self.src.js,
                "const _trackedCall = {tracking}.capture({export_id});"
            );
        }
        // An import on the sync fast path is the function its core module imports,
        // so it does itself what lowering the import and guarding the trampoline
        // otherwise do around it: a guest may only call out while it may leave its
        // instance, and a trap thrown anywhere in the import is recorded against
        // that instance.
        let sync_fast_path_import = for_import && self.sync_fast_path;
        if sync_fast_path_import {
            let check_may_leave = self.bindgen.intrinsic_call(
                Intrinsic::Component(ComponentIntrinsic::CheckMayLeave),
                &opts.instance.as_u32().to_string(),
            );
            uwriteln!(self.src.js, "try {{\n{check_may_leave};");
        }
        // An export on the sync fast path starts with no failed host function, as
        // a new task would, and leaves its caller's failure as it found it: an
        // export can run while an import of another export call is on the stack.
        let sync_fast_path_export = !for_import && self.sync_fast_path;
        if sync_fast_path_export {
            uwriteln!(
                self.src.js,
                "const callerFailure = {SYNC_FAST_PATH_CALL_FAILURE};"
            );
            uwriteln!(self.src.js, "{SYNC_FAST_PATH_CALL_FAILURE} = null;");
            uwriteln!(self.src.js, "try {{");
        }
        if wrap_async_future_result {
            let future_value = self.bindgen.intrinsic(Intrinsic::AsyncFuture(
                AsyncFutureIntrinsic::FutureValueClass,
            ));
            if tracked_export.is_some() {
                uwriteln!(self.src.js, "const _startCall = () => (async () => {{");
            } else {
                uwriteln!(
                    self.src.js,
                    "return new {future_value}(() => (async () => {{"
                );
            }
        }
        // Class constructors cannot be `async`, so an async exported constructor
        // runs its body in an async closure and returns the resulting promise
        // (`this` and `new.target` are inherited by the arrow function).
        let wrap_async_constructor = !for_import
            && matches!(func.kind, FunctionKind::Constructor(_))
            && (requires_async_porcelain || is_async);
        if wrap_async_constructor {
            uwriteln!(self.src.js, "return (async () => {{");
        }

        // If tracing is enabled, output a function entry tracing message
        if self.bindgen.opts.tracing {
            let event_fields = func
                .params
                .iter()
                .enumerate()
                .map(|(i, p)| format!("{}=${{arguments[{i}]}}", p.name))
                .collect::<Vec<String>>();
            uwriteln!(
                self.src.js,
                "console.error(`{tracing_prefix} call {}`);",
                event_fields.join(", ")
            );
        }

        // If TLA compat was enabled, ensure that it was initialized
        if self.bindgen.opts.tla_compat
            && matches!(abi, AbiVariant::GuestExport)
            && self.bindgen.opts.instantiation_mode.is_none()
        {
            let throw_uninitialized = self.bindgen.intrinsic(Intrinsic::ThrowUninitialized);
            uwrite!(
                self.src.js,
                "\
                if (!_initialized) {throw_uninitialized}();
            "
            );
        }

        let direct_export = isolated_numeric_export.then(|| {
            let mut guards = Vec::new();
            if self.bindgen.opts.instantiation_mode.is_some() {
                let (name, _) = self.bindgen.local_names.get_or_create(
                    "native numeric export instantiation",
                    "nativeNumericExports",
                );
                guards.push(name.to_owned());
            }
            // Coercing objects can execute user code before the core call.
            // Keep a real task on the stack throughout those conversions.
            for (param, arg) in func.params.iter().zip(&params) {
                let primitive = if matches!(param.ty, Type::U64 | Type::S64) {
                    "bigint"
                } else {
                    "number"
                };
                guards.push(format!("typeof {arg} === '{primitive}'"));
            }
            let trap = self
                .bindgen
                .intrinsic(Intrinsic::Component(ComponentIntrinsic::GlobalStoreTrap));
            guards.push(format!("{trap}.error === null"));
            // An object argument on an enclosing call may reenter here from
            // valueOf. Preserve the nested call's task and lock semantics.
            let tasks = self.bindgen.intrinsic(Intrinsic::AsyncTask(
                AsyncTaskIntrinsic::GlobalAsyncCurrentTaskMap,
            ));
            let instance = opts.instance.as_u32();
            guards.push(format!("!{tasks}.get({instance})?.length"));
            let lookup = self.bindgen.intrinsic_call_prefix(Intrinsic::Component(
                ComponentIntrinsic::GetOrCreateAsyncState,
            ));
            let runtime_error = self.bindgen.intrinsic(Intrinsic::WebAssemblyRuntimeError);
            (
                guards.join(" && "),
                crate::mark_core_export_trap(&format!("{lookup}{instance})"), &runtime_error),
            )
        });

        // Generate function body
        let standard_sync_leaf = self.is_standard_sync_leaf();
        let shared_sync_export = self.bindgen.current_adapters
            && !for_import
            && !self.sync_fast_path
            && !is_async
            && !requires_async_porcelain
            && tracked_export.is_none()
            && opts.callback.is_none()
            && !self.bindgen.opts.asmjs
            && !self.bindgen.opts.guest
            && !matches!(call_type, CallType::CalleeResourceDispatch);
        self.bindgen.uses_sync_export_runner |= shared_sync_export;
        // With current adapters, an export's task options are declared once per
        // instance: the shared runner takes them for a synchronous export, and
        // `startExportTask` for an async one. The baseline expands them per call.
        let export_task_name = (self.bindgen.current_adapters
            && matches!(
                abi,
                AbiVariant::GuestExport
                    | AbiVariant::GuestExportAsync
                    | AbiVariant::GuestExportAsyncStackful
            )
            && !self.sync_fast_path
            && tracked_export.is_none()
            && (shared_sync_export || is_async || requires_async_porcelain))
            .then(|| format!("_jcoExportTask{}", self.export_task_descriptors.len()));
        let mut f = FunctionBindgen {
            shared_sync_export,
            resource_map,
            guest_resource_class_names: None,
            skip_fn_call_task_management: false,
            sync_fast_path: self.sync_fast_path,
            direct_sync_import: for_import && self.direct_sync_imports,
            standard_sync_leaf,
            track_call: tracked_export.is_some(),
            export_task_name: export_task_name.clone(),
            export_task_descriptor: None,
            clear_resource_borrows: false,
            intrinsics: &mut self.bindgen.all_intrinsics,
            external_runtime: self.bindgen.cm_runtime_es_module.is_some(),
            valid_lifting_optimization: self.bindgen.opts.valid_lifting_optimization,
            flags_as_bigint: self.bindgen.opts.flags_as_bigint,
            enum_values_screaming_snake_case: self.bindgen.opts.enum_values_screaming_snake_case,
            sizes: &self.sizes,
            err: if get_thrown_type(self.resolve, func.result).is_some() {
                match abi {
                    AbiVariant::GuestExport
                    | AbiVariant::GuestExportAsync
                    | AbiVariant::GuestExportAsyncStackful => ErrHandling::ThrowResultErr,
                    AbiVariant::GuestImport | AbiVariant::GuestImportAsync => {
                        ErrHandling::ResultCatchHandler
                    }
                }
            } else {
                ErrHandling::None
            },
            block_storage: Vec::new(),
            blocks: Vec::new(),
            callee,
            callee_resource_dynamic: matches!(call_type, CallType::CalleeResourceDispatch),
            memory: memory.as_ref(),
            realloc: realloc.as_ref(),
            dealloc: None,
            tmp: 0,
            params,
            post_return: post_return.as_ref(),
            tracing_prefix: &tracing_prefix,
            tracing_enabled: self.bindgen.opts.tracing,
            no_component_error_wrapping: self.bindgen.opts.no_component_error_wrapping,
            result_error_class,
            encoding: match opts.string_encoding {
                wasmtime_environ::component::StringEncoding::Utf8 => StringEncoding::UTF8,
                wasmtime_environ::component::StringEncoding::Utf16 => StringEncoding::UTF16,
                wasmtime_environ::component::StringEncoding::CompactUtf16 => {
                    StringEncoding::CompactUTF16
                }
            },
            src: source::Source::default(),
            resolve: self.resolve,
            requires_async_porcelain,
            is_async,
            host_import_generator,
            canonical_abi_async: opts.async_,
            return_result_type_idx: result_type_idx,
            func_type_async: matches!(
                func.kind,
                FunctionKind::AsyncFreestanding
                    | FunctionKind::AsyncMethod(_)
                    | FunctionKind::AsyncStatic(_)
            ),
            wrap_async_future_result,
            result_ty: func.result.as_ref(),
            iface_name,
            asmjs: self.bindgen.opts.asmjs,
            component_state: Some(FunctionBindgenComponentState {
                component_idx: opts.instance,
                realloc_fn_idx: if let CanonicalOptionsDataModel::LinearMemory(
                    LinearMemoryOptions { realloc, .. },
                ) = opts.data_model
                {
                    realloc
                } else {
                    None
                },
                memory_idx: opts.memory(),
                callback_fn_idx: opts.callback,
            }),
            for_import: Some(for_import),
        };

        let is_guest_export = matches!(
            abi,
            AbiVariant::GuestExport
                | AbiVariant::GuestExportAsync
                | AbiVariant::GuestExportAsyncStackful
        );
        if let Some((guard, mark_trapped)) = direct_export {
            // Emit the ordinary canonical conversions on both paths. A core
            // trap still poisons the instance even when it has never had a task.
            uwriteln!(self.src.js, "if ({guard}) {{ try {{");
            f.skip_fn_call_task_management = true;
            abi::call(
                self.resolve,
                abi,
                LiftLower::LowerArgsLiftResults,
                func,
                &mut f,
                false,
            );
            self.src.js(&f.src);
            uwriteln!(
                self.src.js,
                "}} catch (err) {{ {mark_trapped} throw err; }} }}"
            );
            f.src = source::Source::default();
            f.skip_fn_call_task_management = false;
        }
        if is_guest_export {
            f.start_wasm_export_task();
            f.begin_wasm_export_body();
        }

        // Emit (and visit, via the `FunctionBindgen` object) an abstract sequence of
        // instructions which represents the function being generated.
        abi::call(
            self.resolve,
            abi,
            match abi {
                AbiVariant::GuestImport | AbiVariant::GuestImportAsync => {
                    LiftLower::LiftArgsLowerResults
                }
                AbiVariant::GuestExport
                | AbiVariant::GuestExportAsync
                | AbiVariant::GuestExportAsyncStackful => LiftLower::LowerArgsLiftResults,
            },
            func,
            &mut f,
            if for_import { is_async } else { opts.async_ },
        );

        if is_guest_export {
            f.end_wasm_export_body();
        }
        if let (Some(name), Some(descriptor)) = (export_task_name, f.export_task_descriptor.take())
        {
            self.export_task_descriptors.push((name, descriptor));
        }

        let body = f.src;
        if is_guest_export
            && !is_async
            && (requires_async_porcelain
                || !self.async_exports.is_empty()
                || self
                    .async_analysis
                    .core_functions
                    .values()
                    .any(|analysis| !analysis.requires_promise_binding.is_empty()))
            && self.resolve.wasm_signature(abi, func).retptr
        {
            self.emit_indirect_sync_export(&body, opts, requires_async_porcelain);
        } else {
            self.src.js(&body);
        }
        if wrap_async_future_result {
            if tracked_export.is_some() {
                let tracking = self
                    .bindgen
                    .intrinsic(Intrinsic::Component(ComponentIntrinsic::CallTracking));
                let future_value = self.bindgen.intrinsic(Intrinsic::AsyncFuture(
                    AsyncFutureIntrinsic::FutureValueClass,
                ));
                uwriteln!(self.src.js, "}})();");
                // Start the invocation without reading its future-valued result.
                uwriteln!(
                    self.src.js,
                    "const _startedCall = _trackedCall ? {tracking}.observe(_trackedCall, _startCall()) : undefined;"
                );
                uwriteln!(
                    self.src.js,
                    "return new {future_value}(() => _startedCall ?? _startCall());"
                );
            } else {
                self.src.js("})());");
            }
        }
        if wrap_async_constructor {
            self.src.js("})();");
        }
        if sync_fast_path_import {
            let record_trap = self.bindgen.intrinsic_call(
                Intrinsic::Component(ComponentIntrinsic::RecordTrap),
                &format!("{}, err, false", opts.instance.as_u32()),
            );
            uwriteln!(self.src.js, "}} catch (err) {{\nthrow {record_trap};\n}}");
        }
        if sync_fast_path_export {
            uwriteln!(self.src.js, "}} finally {{");
            uwriteln!(
                self.src.js,
                "{SYNC_FAST_PATH_CALL_FAILURE} = callerFailure;"
            );
            uwriteln!(self.src.js, "}}");
        }

        // Close function body
        self.src.js("}");
    }

    /// A sync lift can return a pointer into a static return area. JSPI leaves
    /// a gap between the core return and lifting that pointer. Serialize calls
    /// sharing the memory through post-return, including across export names.
    fn emit_indirect_sync_export(
        &mut self,
        body: &str,
        opts: &CanonicalOptions,
        returns_promise: bool,
    ) {
        let (pending, existed) = self
            .bindgen
            .local_names
            .get_or_create(("pending sync return", opts.memory()), "pendingSyncReturn");
        if !existed {
            uwriteln!(self.bindgen.src.js, "let {pending};");
        }
        if !returns_promise {
            // A synchronous JS caller cannot wait for a suspended call.
            uwriteln!(
                self.src.js,
                "if ({pending}) throw new Error('cannot reuse the return area while a synchronous call is pending');"
            );
            self.src.js(body);
            return;
        }

        let pending = pending.to_owned();
        let new_turn = self
            .bindgen
            .intrinsic_call(Intrinsic::PromiseWithResolversPonyfill, "");
        uwriteln!(
            self.src.js,
            "const previous = {pending};
             const turn = {pending} = {new_turn};
             try {{
                 if (previous) await previous.promise;
                 {body}
             }} finally {{
                 if ({pending} === turn) {pending} = undefined;
                 turn.resolve();
             }}"
        );
    }

    /// The JS value of an import of a core module, which may be an access to a memory.
    ///
    /// Such an access takes its view from a function named `view_prefix` followed by
    /// the index of the memory in `memory_views`, where a memory is added when it is
    /// first accessed. The caller defines those functions.
    fn augmented_import_def(
        &mut self,
        def: &core::AugmentedImport<'_>,
        view_prefix: &str,
        memory_views: &mut Vec<String>,
    ) -> String {
        match def {
            core::AugmentedImport::CoreDef(def) => {
                let value = self.core_def(def);
                // Only callback dispatch and cross-component calls read the marker. Keep it
                // on imports exposed to custom core instantiators as well.
                let mark_functions = !self.direct_sync_imports
                    || self.bindgen.opts.instantiation_mode.is_some()
                    || self.bindgen.opts.asmjs;
                if mark_functions
                    && self.core_def_is_function(def)
                    && !self.core_def_may_suspend(def)
                {
                    format!("Object.assign({value}, {{ _jcoMaySuspend: false }})")
                } else {
                    value
                }
            }
            core::AugmentedImport::Memory { mem, op } => {
                let mem = self.core_def(mem);
                let (params, access) = match op {
                    core::AugmentedOp::I32Load => ("ptr, off", "getInt32((ptr >>> 0) + off, true)"),
                    core::AugmentedOp::I32Load8U => ("ptr, off", "getUint8((ptr >>> 0) + off)"),
                    core::AugmentedOp::I32Load8S => ("ptr, off", "getInt8((ptr >>> 0) + off)"),
                    core::AugmentedOp::I32Load16U => {
                        ("ptr, off", "getUint16((ptr >>> 0) + off, true)")
                    }
                    core::AugmentedOp::I32Load16S => {
                        ("ptr, off", "getInt16((ptr >>> 0) + off, true)")
                    }
                    core::AugmentedOp::I64Load => {
                        ("ptr, off", "getBigInt64((ptr >>> 0) + off, true)")
                    }
                    core::AugmentedOp::F32Load => {
                        ("ptr, off", "getFloat32((ptr >>> 0) + off, true)")
                    }
                    core::AugmentedOp::F64Load => {
                        ("ptr, off", "getFloat64((ptr >>> 0) + off, true)")
                    }
                    core::AugmentedOp::I32Store8 => {
                        ("ptr, val, off", "setInt8((ptr >>> 0) + off, val)")
                    }
                    core::AugmentedOp::I32Store16 => {
                        ("ptr, val, off", "setInt16((ptr >>> 0) + off, val, true)")
                    }
                    core::AugmentedOp::I32Store => {
                        ("ptr, val, off", "setInt32((ptr >>> 0) + off, val, true)")
                    }
                    core::AugmentedOp::I64Store => {
                        ("ptr, val, off", "setBigInt64((ptr >>> 0) + off, val, true)")
                    }
                    core::AugmentedOp::F32Store => {
                        ("ptr, val, off", "setFloat32((ptr >>> 0) + off, val, true)")
                    }
                    core::AugmentedOp::F64Store => {
                        ("ptr, val, off", "setFloat64((ptr >>> 0) + off, val, true)")
                    }
                    core::AugmentedOp::MemorySize => {
                        return format!("ptr => {mem}.buffer.byteLength / 65536");
                    }
                };

                // An adapter calls these once per scalar that it copies, so the accesses
                // to one memory share a view of it instead of making one per call.
                let view = match memory_views.iter().position(|viewed| *viewed == mem) {
                    Some(view) => view,
                    None => {
                        memory_views.push(mem);
                        memory_views.len() - 1
                    }
                };
                format!("({params}) => {view_prefix}{view}().{access}")
            }
        }
    }

    fn core_def(&mut self, def: &CoreDef) -> String {
        match def {
            CoreDef::Export(e) => self.core_export_var_name(e),
            CoreDef::Trampoline(i) => {
                let trampoline = &self.translation.trampolines[*i];
                let name = format!("trampoline{}", i.as_u32());
                // A suspending trampoline cannot be wrapped in JS (the wrapper frame
                // would break JSPI suspension); the suspending import wrapper records
                // its traps itself. Every other trampoline is wrapped so that a trap it
                // throws is recorded before it propagates: nothing else in the store
                // may run after a trap, not even a call that was already queued.
                // Async lowers also record their own traps in the status-returning wrapper.
                let already_guarded = self.trampoline_may_suspend(*i, trampoline)
                    || matches!(trampoline, Trampoline::LowerImport { options, .. } if self.component.options[*options].async_);
                // (host imports keep their own errors; only built-ins turn an out-of-bounds
                // DataView access into the out-of-bounds trap)
                let converts_range_errors = !matches!(trampoline, Trampoline::LowerImport { .. });
                let instance_js = self
                    .trampoline_may_leave_instance(trampoline)
                    .map(|instance| instance.as_u32().to_string())
                    .unwrap_or_else(|| "null".into());
                let guard_trap = |this: &mut Self, expr: String| {
                    if already_guarded {
                        expr
                    } else {
                        let guard_trap_fn = this.bindgen.intrinsic_call_prefix(
                            Intrinsic::Component(ComponentIntrinsic::GuardTrap),
                        );
                        format!("{guard_trap_fn}{instance_js}, {expr}, {converts_range_errors})")
                    }
                };
                let Some(instance) = self.trampoline_may_leave_instance(trampoline) else {
                    return guard_trap(self, name);
                };
                self.used_instance_flags
                    .borrow_mut()
                    .entry(instance)
                    .or_insert(false);
                // Taskless imports record their own traps.
                if self.sync_fast_path && matches!(trampoline, Trampoline::LowerImport { .. }) {
                    return name;
                }
                if self.direct_sync_imports
                    && matches!(
                        trampoline,
                        Trampoline::LowerImport { .. } | Trampoline::ResourceDrop { .. }
                    )
                {
                    return name;
                }
                if Self::trampoline_checks_may_leave_internally(trampoline) {
                    guard_trap(self, name)
                } else {
                    let guard_may_leave_fn = self.bindgen.intrinsic_call_prefix(
                        Intrinsic::Component(ComponentIntrinsic::GuardMayLeave),
                    );
                    let expr = format!("{guard_may_leave_fn}{}, {name})", instance.as_u32());
                    guard_trap(self, expr)
                }
            }
            CoreDef::InstanceFlags(i) => {
                // SAFETY: short-lived borrow-mut.
                self.used_instance_flags.borrow_mut().insert(*i, true);
                self.instance_flags_name(i.as_u32())
            }
            CoreDef::UnsafeIntrinsic(ui) => {
                use wasmtime_environ::component::UnsafeIntrinsic;
                let (intrinsic, operation, slot) = match ui {
                    UnsafeIntrinsic::ContextGetI32_0 => (AsyncTaskIntrinsic::ContextGet, "get", 0),
                    UnsafeIntrinsic::ContextSetI32_0 => (AsyncTaskIntrinsic::ContextSet, "set", 0),
                    UnsafeIntrinsic::ContextGetI32_1 => (AsyncTaskIntrinsic::ContextGet, "get", 1),
                    UnsafeIntrinsic::ContextSetI32_1 => (AsyncTaskIntrinsic::ContextSet, "set", 1),
                    ui => return format!("unsafeIntrinsic{}", ui.index()),
                };
                // FACT adapters have no owning component: their context operations
                // follow the executing task as enter/exit-sync-call switches it.
                let Some(component_idx) = self.init_current_module else {
                    return self
                        .bindgen
                        .intrinsic_bind_callback(intrinsic.into(), &format!("{{ slot: {slot} }}"));
                };
                self.context_components.borrow_mut().insert(component_idx);

                // A component's own code may access its context slots in every
                // function (e.g. for a stack pointer kept there), so let the
                // runtime choose how such an import is implemented.
                self.bindgen.intrinsic_call(
                    AsyncTaskIntrinsic::ContextSlotAccessor.into(),
                    &format!(
                        "{{ componentIdx: {}, slot: {slot} }}, '{operation}'",
                        component_idx.as_u32()
                    ),
                )
            }
        }
    }

    fn core_export_var_name<T>(&self, export: &CoreExport<T>) -> String
    where
        T: Into<EntityIndex> + Copy,
    {
        let name = match &export.item {
            ExportItem::Index(idx) => {
                let module_idx = self
                    .instances
                    .get(export.instance)
                    .expect("unexpectedly missing export instance");
                let module = &self
                    .modules
                    .get(*module_idx)
                    .expect("unexpectedly missing module by idx");
                let idx = (*idx).into();
                module
                    .exports()
                    .iter()
                    .find_map(|(name, i)| if *i == idx { Some(name) } else { None })
                    .unwrap()
                    .to_string()
            }
            ExportItem::Name(s) => s.to_string(),
        };
        let i = export.instance.as_u32() as usize;
        let quoted = maybe_quote_member(&name);
        format!("exports{i}{quoted}")
    }

    /// Process the component imports and build mappings
    fn process_imports(&mut self) {
        let mut import_resource_map = ResourceMap::new();
        for (_import_name, (import_idx, _import_path)) in self.component.imports.iter() {
            let (import_name, import_type_def) = &self.component.import_types[*import_idx];
            let import_world_key = &self
                .imports
                .get(import_name.as_str())
                .expect("missing import mapping");
            let import_world_item = &self
                .resolve
                .worlds
                .get(self.world)
                .expect("missing world")
                .imports
                .get(*import_world_key)
                .expect("missing import in world for import");

            // Generate type information for types used in functions
            match import_world_item {
                WorldItem::Interface { id: iface_id, .. } => {
                    let iface = &self.resolve.interfaces[*iface_id];

                    // Process functions imported by the iface, which will use (as arg or param)
                    // relevant resources
                    for (fn_name, iface_fn) in iface.functions.iter() {
                        match import_type_def {
                            ComponentExtern {
                                ty: TypeDef::ComponentInstance(instance_ty),
                                ..
                            } => {
                                if let Some(ComponentExtern {
                                    ty: TypeDef::ComponentFunc(type_func_index),
                                    ..
                                }) = &self.types[*instance_ty].exports.get(fn_name.as_str())
                                {
                                    self.create_resource_fn_map(
                                        iface_fn,
                                        *type_func_index,
                                        &mut import_resource_map,
                                    );
                                }
                            }
                            ComponentExtern {
                                ty: TypeDef::ComponentFunc(type_func_idx),
                                ..
                            } => {
                                self.create_resource_fn_map(
                                    iface_fn,
                                    *type_func_idx,
                                    &mut import_resource_map,
                                );
                            }
                            _ => {}
                        }
                    }
                }

                // Process imported functions directly to build resource maps
                WorldItem::Function(func) => {
                    let TypeDef::ComponentFunc(func_ty_idx) = &import_type_def.ty else {
                        unreachable!("invalid fn export");
                    };
                    self.create_resource_fn_map(func, *func_ty_idx, &mut import_resource_map);
                }
                // Simply informational at this point
                WorldItem::Type { .. } => {}
            }
        }

        self.resource_imports.extend(import_resource_map);
    }

    fn export_local_name(&mut self, func: &Function, name: &str) -> String {
        if let Some(resource) = func.kind.resource() {
            Self::resource_name(
                self.resolve,
                &mut self.bindgen.local_names,
                resource,
                &self.exports_resource_types,
            )
            .to_string()
        } else {
            self.bindgen.local_names.create_once(name).to_string()
        }
    }

    fn export_binding_name(&self, func: &Function, world_level: bool) -> String {
        if let Some(resource) = func.kind.resource() {
            self.resolve.types[resource]
                .name
                .as_ref()
                .unwrap()
                .to_upper_camel_case()
        } else if world_level && let Some(accessor) = accessor(&func.kind) {
            accessor.world_name(func.item_name())
        } else {
            func.item_name().to_lower_camel_case()
        }
    }

    /// Process component exports and build mappings
    fn process_exports(&mut self) -> anyhow::Result<()> {
        // Since imports may be referred to by exports, we include all imports in the exports array
        self.resource_exports.extend(self.resource_imports.clone());

        // Process individual component exports
        for (export_name, (export_idx, _extern_data)) in self.component.exports.raw_iter() {
            let export_name = export_name.as_ref().to_string();
            let export = &self.component.export_items[*export_idx];
            let world_key = &self.exports[&export_name];
            let item = &self.resolve.worlds[self.world].exports[world_key];
            let mut export_resource_map = ResourceMap::new();

            match export {
                Export::LiftedFunction {
                    func: def,
                    options,
                    ty: func_ty,
                } => {
                    let func = match item {
                        WorldItem::Function(f) => f,
                        WorldItem::Interface { .. } | WorldItem::Type { .. } => {
                            unreachable!("unexpectedly non-function lifted function export")
                        }
                    };

                    self.create_resource_fn_map(func, *func_ty, &mut export_resource_map);

                    let local_name = self.export_local_name(func, &export_name);

                    let options = self
                        .component
                        .options
                        .get(*options)
                        .expect("failed to find options");

                    self.export_bindgen(
                        &local_name,
                        def,
                        options,
                        func,
                        func_ty,
                        &export_name,
                        &export_resource_map,
                        requires_async_world_export(&func.name, &export_name, &self.async_exports),
                        None,
                    )?;

                    let js_binding_name = self.export_binding_name(func, true);

                    // Add the export binding
                    self.bindgen.esm_bindgen.add_export_binding(
                        None,
                        local_name,
                        js_binding_name,
                        func,
                    );
                }

                Export::Instance { exports, .. } => {
                    let iface_id = match item {
                        WorldItem::Interface { id, .. } => *id,
                        WorldItem::Function(_) | WorldItem::Type { .. } => {
                            unreachable!("unexpectedly non-interface export instance")
                        }
                    };

                    if self.bindgen.opts.flags_as_bigint || self.bindgen.opts.use_namespace_objects
                    {
                        let mut namespace_locals = BTreeMap::<TypeId, String>::new();
                        for (type_name, type_id) in &self.resolve.interfaces[iface_id].types {
                            let type_id = dealias(self.resolve, *type_id);
                            let kind = &self.resolve.types[type_id].kind;
                            let generate = matches!(kind, TypeDefKind::Flags(_))
                                && self.bindgen.opts.flags_as_bigint
                                || matches!(kind, TypeDefKind::Enum(_) | TypeDefKind::Variant(_))
                                    && self.bindgen.opts.use_namespace_objects;
                            if !generate {
                                continue;
                            }

                            let local_name = self
                                .bindgen
                                .local_names
                                .create_once(&type_name.to_upper_camel_case())
                                .to_string();
                            if let Some(existing) = namespace_locals.get(&type_id) {
                                uwriteln!(self.src.js, "const {local_name} = {existing};");
                            } else {
                                uwriteln!(self.src.js, "const {local_name} = Object.freeze({{");
                                match kind {
                                    TypeDefKind::Flags(flags) => {
                                        for (index, flag) in flags.flags.iter().enumerate() {
                                            uwriteln!(
                                                self.src.js,
                                                "{}: 1n << {index}n,",
                                                flag.name.to_upper_camel_case()
                                            );
                                        }
                                    }
                                    TypeDefKind::Enum(enum_) => {
                                        for case in &enum_.cases {
                                            let case_value = crate::enum_case_name(
                                                &case.name,
                                                self.bindgen.opts.enum_values_screaming_snake_case,
                                            );
                                            uwriteln!(
                                                self.src.js,
                                                "{}: '{}',",
                                                case.name.to_upper_camel_case(),
                                                case_value
                                            );
                                        }
                                    }
                                    TypeDefKind::Variant(variant) => {
                                        for case in &variant.cases {
                                            let case_name = case.name.to_upper_camel_case();
                                            if case.ty.is_some() {
                                                uwriteln!(
                                                    self.src.js,
                                                    "{case_name}: (val) => ({{ tag: '{}', val }}),",
                                                    case.name
                                                );
                                            } else {
                                                uwriteln!(
                                                    self.src.js,
                                                    "{case_name}: () => ({{ tag: '{}' }}),",
                                                    case.name
                                                );
                                            }
                                        }
                                    }
                                    _ => unreachable!(),
                                }
                                uwriteln!(self.src.js, "}});");
                                namespace_locals.insert(type_id, local_name.clone());
                            }
                            self.bindgen.esm_bindgen.add_export_constant(
                                &export_name,
                                local_name,
                                type_name.to_upper_camel_case(),
                            );
                        }
                    }

                    // The error classes of the interface, by the names they are exported under
                    let mut result_error_classes = BTreeMap::<String, String>::new();

                    // Process exported instances
                    let constructors = exports
                        .raw_iter()
                        .filter(|(name, _)| name.starts_with("[constructor]"));
                    let other_members = exports
                        .raw_iter()
                        .filter(|(name, _)| !name.starts_with("[constructor]"));
                    for (func_name, (export_idx, _extern_data)) in constructors.chain(other_members)
                    {
                        let func_name = func_name.as_ref().to_string();
                        let export = &self.component.export_items[*export_idx];

                        // Gather function information for all lifted functions in the isntance export
                        let (def, options, func_ty) = match export {
                            Export::LiftedFunction { func, options, ty } => (func, options, ty),
                            Export::Type(_) => continue, // ignored
                            _ => unreachable!("unexpected non-lifted function export"),
                        };

                        let func = &self.resolve.interfaces[iface_id].functions[&func_name];

                        self.create_resource_fn_map(func, *func_ty, &mut export_resource_map);

                        let local_name = self.export_local_name(func, &func_name);

                        let options = self
                            .component
                            .options
                            .get(*options)
                            .expect("failed to find options");

                        let result_error_class = self.export_result_error_class(
                            iface_id,
                            &export_name,
                            func,
                            &mut result_error_classes,
                        );

                        self.export_bindgen(
                            &local_name,
                            def,
                            options,
                            func,
                            func_ty,
                            &export_name,
                            &export_resource_map,
                            requires_async_porcelain(&func.name, &export_name, &self.async_exports),
                            result_error_class,
                        )?;

                        // Determine the export func name (this can also be a class name)
                        let export_binding_name = self.export_binding_name(func, false);

                        // Add the export binding
                        self.bindgen.esm_bindgen.add_export_binding(
                            Some(&export_name),
                            local_name,
                            export_binding_name,
                            func,
                        );
                    }
                }

                // ignore type exports for now
                Export::Type(_) => {}

                // This can't be tested at this time so leave it unimplemented
                Export::ModuleStatic { .. } | Export::ModuleImport { .. } => unimplemented!(),
            }

            // Save information about exported resources for later
            self.resource_exports.extend(export_resource_map);
        }

        self.bindgen.esm_bindgen.populate_export_aliases();

        // Async `instantiate` resolves to the exports object, which an export
        // named `then` would make a thenable that never settles
        if matches!(
            self.bindgen.opts.instantiation_mode,
            Some(InstantiationMode::Async)
        ) && let Some((_, export)) = self
            .bindgen
            .esm_bindgen
            .exports()
            .into_iter()
            .find(|(name, _)| *name == "then")
        {
            let alias = if export == "then" {
                String::new()
            } else {
                format!(" (for `{export}`)")
            };
            anyhow::bail!(
                "export `then`{alias} is not supported with async instantiation, \
                 as it would make the exports object that `instantiate` resolves to a thenable; \
                 rename the export or use sync instantiation"
            );
        }
        Ok(())
    }

    /// Define the class that an exported function of an interface throws the
    /// error of its result as, unless another function of the interface already
    /// did, and export it from the interface.
    ///
    /// Returns the local name of the class, or `None` if the function throws
    /// the generic error class or the raw error.
    fn export_result_error_class(
        &mut self,
        iface_id: wit_parser::InterfaceId,
        export_name: &str,
        func: &Function,
        classes: &mut BTreeMap<String, String>,
    ) -> Option<String> {
        if self.bindgen.opts.no_component_error_wrapping || !self.bindgen.typed_error_classes {
            return None;
        }
        let class = result_error_class(self.resolve, iface_id, func)?;
        if let Some(local_name) = classes.get(&class.name) {
            return Some(local_name.clone());
        }

        let component_error = self.bindgen.intrinsic(Intrinsic::ComponentError);
        let local_name = self
            .bindgen
            .local_names
            .create_once(&class.name)
            .to_string();
        uwriteln!(
            self.src.js,
            "class {local_name} extends {component_error} {{}}"
        );
        self.bindgen.esm_bindgen.add_export_constant(
            export_name,
            local_name.clone(),
            class.name.clone(),
        );
        classes.insert(class.name, local_name.clone());
        Some(local_name)
    }

    #[allow(clippy::too_many_arguments)]
    fn export_bindgen(
        &mut self,
        local_name: &str,
        def: &CoreDef,
        options: &CanonicalOptions,
        func: &Function,
        func_ty_idx: &TypeFuncIndex,
        export_name: &String,
        export_resource_map: &ResourceMap,
        selected_async: bool,
        result_error_class: Option<String>,
    ) -> anyhow::Result<()> {
        // Determine whether the function should be generated as async
        let inferred_async = self.core_def_requires_async_export(def, false);
        if inferred_async {
            let func_name = func.name.as_str();
            self.async_analysis
                .inferred_exports
                .insert(if export_name == func_name {
                    func_name.to_string()
                } else {
                    format!("{export_name}#{func_name}")
                });
        }
        let requires_async_porcelain = inferred_async || selected_async;
        // If the function is *also* async lifted, it
        if options.async_ {
            assert!(
                options.post_return.is_none(),
                "async function {local_name} (export {export_name}) can't have post return"
            );
        }

        let is_async = is_async_fn(func, options);

        if accessor(&func.kind).is_some()
            && (func.kind.resource().is_some() || export_name != &func.name)
        {
            anyhow::ensure!(
                !is_async && !requires_async_porcelain,
                "cannot expose suspending export {export_name}#{} as a synchronous JavaScript property",
                func.name
            );
        }

        let wrap_async_future_result = (requires_async_porcelain || is_async)
            && matches!(
                func.result.as_ref(),
                Some(Type::Id(id))
                    if matches!(
                        self.resolve.types[dealias(self.resolve, *id)].kind,
                        TypeDefKind::Future(_)
                    )
            );

        let maybe_async = if (requires_async_porcelain || is_async) && !wrap_async_future_result {
            "async "
        } else {
            ""
        };
        let placement = placement(&func.kind);
        let accessor = accessor(&func.kind);
        let member = if placement == Placement::Static {
            static_member_name(func.item_name())
        } else {
            func.item_name().to_lower_camel_case()
        };
        let owner = match placement {
            Placement::Method => Some(format!("{local_name}.prototype")),
            Placement::Static => Some(local_name.to_string()),
            _ => None,
        };
        let target = || match (&owner, accessor) {
            (Some(owner), Some(accessor)) => format!(
                "Object.getOwnPropertyDescriptor({owner}, '{member}').{}",
                accessor.keyword()
            ),
            (Some(owner), None) => format!("{owner}.{member}"),
            (None, _) => local_name.to_string(),
        };

        // Start building early variable declarations
        // A callback lift returns control to the driver at each yield. Its core
        // entry only needs a promising activation if the stack itself can suspend.
        // A stackful lift and a manually selected JSPI export retain their activation.
        let promising = if options.callback.is_some() {
            selected_async || self.core_def_may_suspend(def)
        } else {
            is_async || requires_async_porcelain
        };
        if promising {
            self.bindgen
                .jspi_boundary
                .get_or_insert_with(|| format!("export {}", func.name));
        }
        let core_export_fn = self.core_def(def);
        let (callee, existed) = self
            .bindgen
            .local_names
            .get_or_create((&core_export_fn, promising), &core_export_fn);
        let callee = callee.to_owned();
        if !existed {
            uwriteln!(self.src.js, "let {callee};");
            self.bindgen
                .all_core_exported_funcs
                .push((core_export_fn, promising));
        }

        let iface_name = if export_name.is_empty() {
            None
        } else {
            Some(export_name)
        };

        // Write function preamble (everything up to the `(` in `function (...`)
        match placement {
            Placement::Freestanding => uwrite!(self.src.js, "\n{maybe_async}function {local_name}"),
            Placement::Method | Placement::Static => {
                self.ensure_local_resource_class(local_name.to_string());
                let owner = owner.as_ref().unwrap();
                let fn_name = function_expression_name(&member);
                if let Some(accessor) = accessor {
                    let keyword = accessor.keyword();
                    // An omitted accessor is preserved when redefining a configurable property.
                    uwrite!(
                        self.src.js,
                        "\nObject.defineProperty({owner}, '{member}', {{ configurable: true, {keyword}: {maybe_async}function {fn_name}"
                    );
                } else {
                    if placement == Placement::Static {
                        self.make_class_static_writable(local_name, &member);
                    }
                    uwrite!(
                        self.src.js,
                        "\n{owner}.{member} = {maybe_async}function {fn_name}"
                    );
                }
            }
            Placement::Constructor => {
                assert!(
                    !self.defined_resource_classes.contains(local_name),
                    "resource constructor must precede members"
                );
                self.begin_local_resource_class(local_name);
                self.src.js("constructor");
            }
        }

        let tracked_export = self.bindgen.call_tracking.then(|| {
            let id = self.bindgen.tracked_exports;
            self.bindgen.tracked_exports += 1;
            id
        });
        // An import-free core in a single-instance component cannot call a
        // host function, another adapter, or a task intrinsic. Flat numeric
        // arguments and results need neither guest memory nor post-return.
        // Restrict results to full-width numbers: lifting these cannot trap
        // after the core call. A narrow result has a separate validation step.
        let isolated_numeric_export = self.is_standard_sync_leaf()
            && !self.bindgen.opts.tracing
            && !self.bindgen.opts.asmjs
            && !requires_async_porcelain
            && !is_async
            && matches!(func.kind, FunctionKind::Freestanding)
            && options.callback.is_none()
            && options.post_return.is_none()
            && export_resource_map.is_empty()
            && self.instances.len() == 1
            && matches!(def, CoreDef::Export(export)
                if matches!(&self.modules[self.instances[export.instance]],
                    core::Translation::Normal(module) if module.module.imports().len() == 0))
            && func.params.len() <= MAX_FLAT_PARAMS
            && func.params.iter().all(|param| {
                matches!(
                    param.ty,
                    Type::U8
                        | Type::S8
                        | Type::U16
                        | Type::S16
                        | Type::U32
                        | Type::S32
                        | Type::U64
                        | Type::S64
                        | Type::F32
                        | Type::F64
                )
            })
            && matches!(
                func.result,
                None | Some(Type::U32 | Type::S32 | Type::U64 | Type::S64 | Type::F32 | Type::F64)
            );

        // Perform bindgen
        self.bindgen(JsFunctionBindgenArgs {
            nparams: func.params.len(),
            call_type: if placement == Placement::Method {
                CallType::FirstArgIsThis
            } else {
                CallType::Standard
            },
            iface_name: iface_name.map(|v| v.as_str()),
            callee: &callee,
            opts: options,
            func,
            resource_map: export_resource_map,
            abi: AbiVariant::GuestExport,
            requires_async_porcelain,
            is_async,
            host_import_generator: false,
            wrap_async_future_result,
            for_import: false,
            result_type_idx: Some(self.types[*func_ty_idx].results.as_u32()),
            tracked_export,
            isolated_numeric_export,
            result_error_class,
        });
        match placement {
            Placement::Freestanding => self.src.js("\n"),
            Placement::Constructor => self.src.js("\n}\n"),
            _ if accessor.is_some() => self.src.js("});\n"),
            _ => self.src.js(";\n"),
        }
        if wrap_async_future_result {
            let target = target();
            let async_fn_ctor = self.bindgen.intrinsic(Intrinsic::AsyncFunctionCtor);
            uwriteln!(
                self.src.js,
                "\nObject.setPrototypeOf({target}, {async_fn_ctor}.prototype);"
            );
        }
        if let Some(export_id) = tracked_export {
            let tracking = self
                .bindgen
                .intrinsic(Intrinsic::Component(ComponentIntrinsic::CallTracking));
            let target = target();
            let construct = matches!(func.kind, FunctionKind::Constructor(_));
            let asynchronous = (requires_async_porcelain || is_async) && !wrap_async_future_result;
            uwriteln!(
                self.src.js,
                "{tracking}.register({target}, {export_id}, {construct}, {asynchronous}, {wrap_async_future_result});"
            );
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Source {
    pub js: source::Source,
    pub js_init: source::Source,
}

impl Source {
    pub fn js(&mut self, s: &str) {
        self.js.push_str(s);
    }
    pub fn js_init(&mut self, s: &str) {
        self.js_init.push_str(s);
    }
}

/// Compute the semver "compatibility track" for a version string.
/// Mirrors wasmtime's `alternate_lookup_key()` logic.
///
/// Returns the compat key and parsed `Version` on success.
///
/// Examples (showing just the key):
///   "1.2.3"  → Some(("1", ..))     — major > 0, compat within major
///   "0.2.10" → Some(("0.2", ..))   — minor > 0, compat within 0.minor
///   "0.0.1"  → None                — no semver compat
///   "1.0.0-rc.1" → None            — pre-release, no compat
fn semver_compat_key(version_str: &str) -> Option<(String, Version)> {
    let version = Version::parse(version_str).ok()?;
    if !version.pre.is_empty() {
        None
    } else if version.major != 0 {
        Some((format!("{}", version.major), version))
    } else if version.minor != 0 {
        Some((format!("0.{}", version.minor), version))
    } else {
        None
    }
}

fn parse_mapping(mapping: &str) -> (String, Option<String>) {
    if mapping.len() > 1
        && let Some(hash_idx) = mapping[1..].find('#')
    {
        return (
            mapping[0..hash_idx + 1].to_string(),
            Some(mapping[hash_idx + 2..].into()),
        );
    }
    (mapping.into(), None)
}

fn resolve_wildcard_mapping(key: &str, mapping: &str, impt: &str) -> Option<String> {
    let idx = key.find('*')?;
    let lhs = &key[..idx];
    let rhs = &key[idx + 1..];

    if !impt.starts_with(lhs) || !impt.ends_with(rhs) {
        return None;
    }

    let matched_len = impt.len() - lhs.len() - rhs.len();
    let matched = &impt[lhs.len()..lhs.len() + matched_len];
    Some(mapping.replace('*', matched))
}

/// Same as [`map_import`], except that when `impt` itself has no mapping and
/// the import is a labeled import of a named interface (the component model
/// `implements` feature 🏷️), a mapping for the implemented interface id is
/// consulted as a fallback.
fn map_import_with_implements(
    map: &Option<HashMap<String, String>>,
    impt: &str,
    implements: Option<&str>,
) -> (String, Option<String>) {
    let (specifier, iface_member) = map_import(map, impt);
    if specifier == impt
        && iface_member.is_none()
        && let Some(target) = implements
    {
        let (mapped, member) = map_import(map, target);
        // An unmapped name is returned with just its version stripped
        let target_sans_version = unversioned_import_name(target);
        if mapped != target_sans_version || member.is_some() {
            return (mapped, member);
        }
    }
    (specifier, iface_member)
}

pub(crate) fn unversioned_import_name(name: &str) -> &str {
    name.split_once('@').map_or(name, |(base, _)| base)
}

fn map_import(map: &Option<HashMap<String, String>>, impt: &str) -> (String, Option<String>) {
    let impt_sans_version = unversioned_import_name(impt);
    if let Some(map) = map.as_ref() {
        // 1. Exact match (including version)
        if let Some(mapping) = map.get(impt) {
            return parse_mapping(mapping);
        }

        // 2. Exact match without version
        if let Some(mapping) = map.get(impt_sans_version) {
            return parse_mapping(mapping);
        }

        // 3. Wildcard match including the version
        for (key, mapping) in map {
            if !key.contains('@') {
                continue;
            }
            if let Some(mapping) = resolve_wildcard_mapping(key, mapping, impt) {
                return parse_mapping(&mapping);
            }
        }

        // 4. Highest semver-compatible entry. This must precede unversioned
        // wildcards: `wasi:cli/*` is the preview2 fallback, so a new 0.3 patch
        // release has to find `wasi:cli/*@0.3.0` first.
        if let Some(at) = impt.find('@') {
            let impt_ver_str = &impt[at + 1..];
            if let Some((impt_compat, _)) = semver_compat_key(impt_ver_str) {
                let mut best_match: Option<(String, Version)> = None;

                for (key, mapping) in map {
                    let key_at = match key.find('@') {
                        Some(at) => at,
                        None => continue,
                    };
                    let key_base = &key[..key_at];
                    let key_ver_str = &key[key_at + 1..];

                    let (key_compat, key_ver) = match semver_compat_key(key_ver_str) {
                        Some(k) => k,
                        None => continue,
                    };
                    if impt_compat != key_compat {
                        continue;
                    }

                    let resolved = if let Some(mapping) =
                        resolve_wildcard_mapping(key_base, mapping, impt_sans_version)
                    {
                        Some(mapping)
                    } else if key_base == impt_sans_version {
                        Some(mapping.clone())
                    } else {
                        None
                    };

                    if let Some(resolved_mapping) = resolved {
                        match &best_match {
                            Some((_, prev_ver)) if key_ver <= *prev_ver => {}
                            _ => {
                                best_match = Some((resolved_mapping, key_ver));
                            }
                        }
                    }
                }

                if let Some((mapping, _)) = best_match {
                    return parse_mapping(&mapping);
                }
            }
        }

        // 5. Unversioned wildcards, applied to the version-stripped import
        for (key, mapping) in map {
            if key.contains('@') {
                continue;
            }
            if let Some(mapping) = resolve_wildcard_mapping(key, mapping, impt_sans_version) {
                return parse_mapping(&mapping);
            }
        }
    }
    (impt_sans_version.to_string(), None)
}

pub fn parse_world_key(name: &str) -> Option<(&str, &str, &str)> {
    let registry_idx = name.find(':')?;
    let ns = &name[0..registry_idx];
    match name.rfind('/') {
        Some(sep_idx) => {
            let end = if let Some(version_idx) = name.rfind('@') {
                version_idx
            } else {
                name.len()
            };
            Some((
                ns,
                &name[registry_idx + 1..sep_idx],
                &name[sep_idx + 1..end],
            ))
        }
        // interface is a namespace, function is a default export
        None => Some((ns, &name[registry_idx + 1..], "")),
    }
}

fn core_file_name(name: &str, idx: u32) -> String {
    let i_str = if idx == 0 {
        String::from("")
    } else {
        (idx + 1).to_string()
    };
    format!("{name}.core{i_str}.wasm")
}

/// Gzip-compresses a core Wasm module for the `.gz` output file.
///
/// See `TranspileOpts::core_compression_cutoff`.
fn gzip_compress(data: &[u8]) -> Vec<u8> {
    use zlib_rs::{DeflateConfig, compress_bound, compress_slice};

    let config = DeflateConfig {
        // 15 is zlib's maximum window size; this crate does not export it as
        // a constant. Adding 16 selects the gzip header and trailer (RFC
        // 1952) instead of zlib's own. Both decoders the generated loader
        // uses, `DecompressionStream('gzip')` and `node:zlib`'s
        // `gunzipSync`, require the gzip format.
        window_bits: 15 + 16,
        ..DeflateConfig::best_compression()
    };
    // `compress_bound` sizes its bound for the zlib wrapper (6 bytes), not
    // the larger gzip header and trailer (18 bytes, RFC 1952) that
    // `window_bits` above selects. The extra 12 bytes cover that gap. Without
    // it, compression fails with `BufError` on small modules.
    let mut buf = vec![0u8; compress_bound(data.len()) + 12];
    let (written, return_code) = compress_slice(&mut buf, data, config);
    assert!(
        return_code.is_ok(),
        "gzip compression of a core Wasm module failed: {return_code:?}"
    );
    let len = written.len();
    buf.truncate(len);
    buf
}

/// For each core module, the index of the first earlier core module with the
/// same bytes, if there is one.
fn duplicate_core_modules(files: &Files, name: &str, module_count: usize) -> Vec<Option<usize>> {
    let mut first_by_len: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut duplicate_of = Vec::with_capacity(module_count);
    for index in 0..module_count {
        let bytes = files
            .get(&core_file_name(name, index as u32))
            .expect("core module file");
        let candidates = first_by_len.entry(bytes.len()).or_default();
        let original = candidates
            .iter()
            .copied()
            .find(|&candidate| files.get(&core_file_name(name, candidate as u32)) == Some(bytes));
        if original.is_none() {
            candidates.push(index);
        }
        duplicate_of.push(original);
    }
    duplicate_of
}

/// Encode a [`StringEncoding`] as a string that can be used in Javascript
fn string_encoding_js_literal(val: &wasmtime_environ::component::StringEncoding) -> &'static str {
    match val {
        wasmtime_environ::component::StringEncoding::Utf8 => "'utf8'",
        wasmtime_environ::component::StringEncoding::Utf16 => "'utf16'",
        wasmtime_environ::component::StringEncoding::CompactUtf16 => "'compact-utf16'",
    }
}

/// Generate the javascript that corresponds to a list of lifting functions for a given list of types
///
/// # Arguments
///
/// * `instantiator`
/// * `types` - Types for which to generate lift functions
/// * `extra_resource_map` - Extra resource mapping that do not exist on the `instantiatior` that should be used ad-hoc
///
pub fn gen_flat_lift_fn_list_js_expr(
    instantiator: &mut Instantiator,
    types: &[InterfaceType],
    extra_resource_map: &Option<&mut ResourceMap>,
) -> String {
    let mut lift_fns: Vec<String> = Vec::with_capacity(types.len());
    for ty in types.iter() {
        lift_fns.push(gen_flat_lift_fn_js_expr(
            instantiator,
            ty,
            extra_resource_map,
        ));
    }
    format!("[{}]", lift_fns.join(","))
}

fn flat_count_js_expr(flat_count: &Option<u8>) -> String {
    flat_count
        .map(|count| count.to_string())
        .unwrap_or_else(|| "null".into())
}

fn interface_type_maybe_null(component_types: &ComponentTypes, ty: &InterfaceType) -> bool {
    match ty {
        InterfaceType::Option(idx) => {
            !interface_type_maybe_null(component_types, &component_types[*idx].ty)
        }
        _ => false,
    }
}

/// The Canonical ABI `join` operation over flat core types, used when
/// computing the flat representation of variant payloads.
fn join_flat_core_types(a: &'static str, b: &'static str) -> &'static str {
    if a == b {
        a
    } else if (a == "i32" && b == "f32") || (a == "f32" && b == "i32") {
        "i32"
    } else {
        "i64"
    }
}

/// Compute the flat core types of a type per the Canonical ABI's
/// `flatten_type` (32-bit memories), for use in lift/lower metadata.
///
/// Returns `None` when the type has no flat representation of at most
/// [`MAX_FLAT_PARAMS`] core values (such types are passed via memory).
fn flat_core_types(
    component_types: &ComponentTypes,
    ty: &InterfaceType,
) -> Option<Vec<&'static str>> {
    component_types
        .canonical_abi(ty)
        .flat_count(MAX_FLAT_PARAMS)?;
    let mut flat = Vec::new();
    push_flat_core_types(component_types, ty, &mut flat);
    Some(flat)
}

/// Compute the join of the flat core types of a group of variant case
/// payloads, per the Canonical ABI's `flatten_variant` (excluding the
/// discriminant).
fn flat_core_types_variant_payload_join<'a>(
    component_types: &ComponentTypes,
    cases: impl Iterator<Item = Option<&'a InterfaceType>>,
) -> Vec<&'static str> {
    let mut joined: Vec<&'static str> = Vec::new();
    for maybe_ty in cases {
        let Some(ty) = maybe_ty else { continue };
        let mut case_flat = Vec::new();
        push_flat_core_types(component_types, ty, &mut case_flat);
        for (idx, flat_ty) in case_flat.into_iter().enumerate() {
            match joined.get_mut(idx) {
                Some(existing) => {
                    *existing = join_flat_core_types(existing, flat_ty);
                }
                None => joined.push(flat_ty),
            }
        }
    }
    joined
}

fn push_flat_core_types(
    component_types: &ComponentTypes,
    ty: &InterfaceType,
    flat: &mut Vec<&'static str>,
) {
    match ty {
        InterfaceType::Bool
        | InterfaceType::S8
        | InterfaceType::U8
        | InterfaceType::S16
        | InterfaceType::U16
        | InterfaceType::S32
        | InterfaceType::U32
        | InterfaceType::Char
        | InterfaceType::Flags(_)
        | InterfaceType::Enum(_)
        | InterfaceType::Own(_)
        | InterfaceType::Borrow(_)
        | InterfaceType::Future(_)
        | InterfaceType::Stream(_)
        | InterfaceType::ErrorContext(_) => flat.push("i32"),

        InterfaceType::S64 | InterfaceType::U64 => flat.push("i64"),

        InterfaceType::Float32 => flat.push("f32"),
        InterfaceType::Float64 => flat.push("f64"),

        InterfaceType::String | InterfaceType::List(_) | InterfaceType::Map(_) => {
            flat.push("i32");
            flat.push("i32");
        }

        InterfaceType::Record(ty_idx) => {
            for field in &component_types[*ty_idx].fields {
                push_flat_core_types(component_types, &field.ty, flat);
            }
        }

        InterfaceType::Tuple(ty_idx) => {
            for ty in &component_types[*ty_idx].types {
                push_flat_core_types(component_types, ty, flat);
            }
        }

        InterfaceType::FixedLengthList(ty_idx) => {
            let list_ty = &component_types[*ty_idx];
            for _ in 0..list_ty.size {
                push_flat_core_types(component_types, &list_ty.element, flat);
            }
        }

        InterfaceType::Variant(ty_idx) => {
            let variant_ty = &component_types[*ty_idx];
            flat.push("i32");
            flat.extend(flat_core_types_variant_payload_join(
                component_types,
                variant_ty.cases.iter().map(|(_, ty)| ty.as_ref()),
            ));
        }

        InterfaceType::Option(ty_idx) => {
            let option_ty = &component_types[*ty_idx];
            flat.push("i32");
            flat.extend(flat_core_types_variant_payload_join(
                component_types,
                [None, Some(&option_ty.ty)].into_iter(),
            ));
        }

        InterfaceType::Result(ty_idx) => {
            let result_ty = &component_types[*ty_idx];
            flat.push("i32");
            flat.extend(flat_core_types_variant_payload_join(
                component_types,
                [result_ty.ok.as_ref(), result_ty.err.as_ref()].into_iter(),
            ));
        }
    }
}

/// Render a (possibly missing) flat core type list as a JS expression
fn flat_core_types_js_expr(flat: &Option<Vec<&'static str>>) -> String {
    match flat {
        Some(flat) => format!(
            "[{}]",
            flat.iter()
                .map(|t| format!("'{t}'"))
                .collect::<Vec<_>>()
                .join(",")
        ),
        None => "null".into(),
    }
}

/// Generate the javascript lifting function for a given type
///
/// This function will a function object that can be executed with the right
/// context in order to perform the lift. For example, running this for bool
/// will produce the following:
///
/// ```js
/// _liftFlatBool
/// ```
///
/// This is becasue all it takes to lift a flat boolean is to run the _liftFlatBool function intrinsic.
///
/// The intrinsic it guaranteed to be in scope once execution time because it wlil be used in the relevant branch.
///
/// # Arguments
///
/// * `instantiator`
/// * `ty` - The type for which to generate a lift function
/// * `extra_resource_map` - Extra resource mapping that do not exist on the `instantiatior` that should be used ad-hoc
///
pub fn gen_flat_lift_fn_js_expr(
    instantiator: &mut Instantiator,
    ty: &InterfaceType,
    extra_resource_map: &Option<&mut ResourceMap>,
) -> String {
    let expr = gen_flat_lift_fn_js_expr_uncached(instantiator, ty, extra_resource_map);
    instantiator.shared_lift_lower_fn("_jcoLiftFn", expr)
}

/// Generate the expression for [`gen_flat_lift_fn_js_expr`] without sharing it.
fn gen_flat_lift_fn_js_expr_uncached(
    instantiator: &mut Instantiator,
    ty: &InterfaceType,
    extra_resource_map: &Option<&mut ResourceMap>,
) -> String {
    let component_types = instantiator.types;

    match ty {
        InterfaceType::Bool => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatBool));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatBool))
        }

        InterfaceType::S8 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatS8));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatS8))
        }

        InterfaceType::U8 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatU8));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatU8))
        }

        InterfaceType::S16 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatS16));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatS16))
        }

        InterfaceType::U16 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatU16));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatU16))
        }

        InterfaceType::S32 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatS32));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatS32))
        }

        InterfaceType::U32 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatU32));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatU32))
        }

        InterfaceType::S64 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatS64));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatS64))
        }

        InterfaceType::U64 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatU64));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatU64))
        }

        InterfaceType::Float32 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatFloat32));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatFloat32))
        }

        InterfaceType::Float64 => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatFloat64));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatFloat64))
        }

        InterfaceType::Char => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatChar));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatChar))
        }

        InterfaceType::String => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatStringAny));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lift(LiftIntrinsic::LiftFlatStringAny))
        }

        InterfaceType::Record(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatRecord));
            let lift_fn = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatRecord));
            let record_ty = &component_types[*ty_idx];
            let size32 = record_ty.abi.size32;
            let align32 = record_ty.abi.align32;
            let mut keys_and_lifts_expr = String::from("[");
            // For each field we build a list of [name, liftFn, 32bit alignment]
            // so that the record lifting function (which is a higher level function)
            // can properly generate a function that lifts the fields.
            for f in &record_ty.fields {
                let field_abi = component_types.canonical_abi(&f.ty);
                let field_size32 = field_abi.size32;
                let field_align32 = field_abi.align32;
                keys_and_lifts_expr.push_str(&format!(
                    "['{}', {}, {}, {}],",
                    f.name.to_lower_camel_case(),
                    gen_flat_lift_fn_js_expr(instantiator, &f.ty, extra_resource_map),
                    field_size32,
                    field_align32,
                ));
            }
            keys_and_lifts_expr.push(']');
            format!(
                "{lift_fn}{{ fieldMetas: {keys_and_lifts_expr}, size32: {size32}, align32: {align32} }})"
            )
        }

        InterfaceType::Variant(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatVariant));
            let lift_fn = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatVariant));
            let variant_ty = &component_types[*ty_idx];
            let variant_flat_count = flat_count_js_expr(&variant_ty.abi.flat_count);
            let variant_size32 = variant_ty.abi.size32;
            let variant_align32 = variant_ty.abi.align32;
            let variant_payload_offset32 = variant_ty.info.payload_offset32;
            let variant_payload_flat_types = flat_core_types_js_expr(
                &flat_core_types(component_types, ty).map(|flat| flat[1..].to_vec()),
            );

            let mut lift_metas_expr = String::from("[");
            for (name, maybe_ty) in &variant_ty.cases {
                let (lift_fn_js, case_size32, case_align32, case_flat_count, case_flat_types) =
                    match maybe_ty {
                        Some(ty) => {
                            let cabi_info = component_types.canonical_abi(ty);
                            (
                                gen_flat_lift_fn_js_expr(instantiator, ty, extra_resource_map),
                                cabi_info.size32.to_string(),
                                cabi_info.align32.to_string(),
                                cabi_info
                                    .flat_count(MAX_FLAT_PARAMS)
                                    .map(|v| v.to_string())
                                    .unwrap_or_else(|| "null".into()),
                                flat_core_types_js_expr(&flat_core_types(component_types, ty)),
                            )
                        }
                        None => (
                            "null".into(),
                            "0".into(),
                            "0".into(),
                            "0".into(),
                            "[]".into(),
                        ),
                    };

                lift_metas_expr.push_str(&format!(
                    "[{}, {lift_fn_js}, {case_size32}, {case_align32}, {case_flat_count}, {case_flat_types}],",
                    js_string_literal(name),
                ));
            }
            lift_metas_expr.push(']');

            format!(
                "{lift_fn}{{
                     caseMetas: {lift_metas_expr},
                     variantSize32: {variant_size32},
                     variantAlign32: {variant_align32},
                     variantPayloadOffset32: {variant_payload_offset32},
                     variantFlatCount: {variant_flat_count},
                     variantPayloadFlatTypes: {variant_payload_flat_types},
                 }} )"
            )
        }

        InterfaceType::List(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatList));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatList));
            let list_ty = &component_types[*ty_idx];
            let lift_fn_expr =
                gen_flat_lift_fn_js_expr(instantiator, &list_ty.element, extra_resource_map);
            let elem_cabi = component_types.canonical_abi(&list_ty.element);
            let elem_align32 = elem_cabi.align32;
            let elem_size32 = elem_cabi.size32;
            let typed_array = js_typed_array_ctor(&list_ty.element).unwrap_or("undefined");
            format!(
                "{f}{{
                     elemLiftFn: {lift_fn_expr},
                     elemAlign32: {elem_align32},
                     elemSize32: {elem_size32},
                     typedArray: {typed_array},
                  }})"
            )
        }

        InterfaceType::FixedLengthList(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatList));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatList));
            let list_ty = &component_types[*ty_idx];
            let list_size32 = list_ty.abi.size32;
            let list_align32 = list_ty.abi.align32;
            let lift_fn_expr =
                gen_flat_lift_fn_js_expr(instantiator, &list_ty.element, extra_resource_map);
            let list_len = list_ty.size;
            let elem_cabi = component_types.canonical_abi(&list_ty.element);
            let elem_align32 = elem_cabi.align32;
            let elem_size32 = elem_cabi.size32;
            format!(
                "{f}{{
                     elemLiftFn: {lift_fn_expr},
                     elemAlign32: {elem_align32},
                     elemSize32: {elem_size32},
                     listSize32: {list_size32},
                     listAlign32: {list_align32},
                     knownLen: {list_len},
                 }})"
            )
        }

        InterfaceType::Tuple(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatTuple));
            let tuple_ty = &component_types[*ty_idx];
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatTuple));
            let size_u32 = tuple_ty.abi.size32;
            let align_u32 = tuple_ty.abi.align32;

            let mut elem_lifts_expr = String::from("[");
            for ty in &tuple_ty.types {
                let lift_fn_js = gen_flat_lift_fn_js_expr(instantiator, ty, extra_resource_map);
                let elem_abi = component_types.canonical_abi(ty);
                let elem_size32 = elem_abi.size32;
                let elem_align32 = elem_abi.align32;
                elem_lifts_expr
                    .push_str(&format!("[{lift_fn_js}, {elem_size32}, {elem_align32}],"));
            }
            elem_lifts_expr.push(']');

            format!(
                "{f}{{ elemLiftFns: {elem_lifts_expr}, size32: {size_u32}, align32: {align_u32} }})"
            )
        }

        InterfaceType::Flags(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatFlags));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatFlags));
            let flags_ty = &component_types[*ty_idx];
            let size_u32 = flags_ty.abi.size32;
            let align_u32 = flags_ty.abi.align32;
            let names_expr = format!(
                "[{}]",
                flags_ty
                    .names
                    .iter()
                    .map(|s| format!("'{}'", s.to_lower_camel_case()))
                    .collect::<Vec<_>>()
                    .join(",")
            );
            let num_flags = flags_ty.names.len();
            let elem_size = if num_flags <= 8 {
                1
            } else if num_flags <= 16 {
                2
            } else {
                4
            };

            format!(
                "{f}{{ names: {names_expr}, size32: {size_u32}, align32: {align_u32}, intSizeBytes: {elem_size} }})"
            )
        }

        InterfaceType::Enum(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatEnum));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatEnum));
            let enum_ty = &component_types[*ty_idx];
            let enum_size32 = enum_ty.abi.size32;
            let enum_align32 = enum_ty.abi.align32;
            let enum_payload_offset32 = enum_ty.info.payload_offset32;
            let enum_flat_count = flat_count_js_expr(&enum_ty.abi.flat_count);

            let mut elem_lifts_expr = String::from("[");
            for name in &enum_ty.names {
                let name = crate::enum_case_name(
                    name,
                    instantiator.bindgen.opts.enum_values_screaming_snake_case,
                );
                elem_lifts_expr.push_str(&format!(
                    "[{}, null, {enum_size32}, {enum_align32}, {enum_payload_offset32}],",
                    js_string_literal(&name),
                ));
            }
            elem_lifts_expr.push(']');

            format!(
                r#"
                  {f}{{
                      caseMetas: {elem_lifts_expr},
                      variantSize32: {enum_size32},
                      variantAlign32: {enum_align32},
                      variantPayloadOffset32: {enum_payload_offset32},
                      variantFlatCount: {enum_flat_count},
                  }})
               "#
            )
        }

        InterfaceType::Option(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatOption));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatOption));
            let option_ty = &component_types[*ty_idx];
            let option_payload_offset32 = option_ty.info.payload_offset32;
            let option_align32 = option_ty.abi.align32;
            let option_size32 = option_ty.abi.size32;
            let option_flat_count = flat_count_js_expr(&option_ty.abi.flat_count);
            let option_payload_flat_types = flat_core_types_js_expr(
                &flat_core_types(component_types, ty).map(|flat| flat[1..].to_vec()),
            );

            let some_ty_abi = component_types.canonical_abi(&option_ty.ty);
            let some_ty_flat_count = flat_count_js_expr(&some_ty_abi.flat_count);
            let some_ty_size32 = some_ty_abi.size32;
            let some_ty_align32 = some_ty_abi.align32;
            let some_ty_flat_types =
                flat_core_types_js_expr(&flat_core_types(component_types, &option_ty.ty));
            let some_ty_lift_fn_js =
                gen_flat_lift_fn_js_expr(instantiator, &option_ty.ty, extra_resource_map);
            let payload_maybe_null = interface_type_maybe_null(component_types, &option_ty.ty);

            format!(
                r#"
                {f}{{
                    caseMetas: [
                        ['none', null, 0, 0, 0, [] ],
                        ['some', {some_ty_lift_fn_js}, {some_ty_size32}, {some_ty_align32}, {some_ty_flat_count}, {some_ty_flat_types} ],
                    ],
                    variantSize32: {option_size32},
                    variantAlign32: {option_align32},
                    variantPayloadOffset32: {option_payload_offset32},
                    variantFlatCount: {option_flat_count},
                    variantPayloadFlatTypes: {option_payload_flat_types},
                    payloadMaybeNull: {payload_maybe_null},
                }})
                "#
            )
        }

        InterfaceType::Result(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatResult));
            let lift_fn = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatResult));
            let result_ty = &component_types[*ty_idx];
            let result_size32 = result_ty.abi.size32;
            let result_align32 = result_ty.abi.align32;
            let result_payload_offset32 = result_ty.info.payload_offset32;
            let result_flat_count = flat_count_js_expr(&result_ty.abi.flat_count);
            let result_payload_flat_types = flat_core_types_js_expr(
                &flat_core_types(component_types, ty).map(|flat| flat[1..].to_vec()),
            );

            let mut cases_and_lifts_expr = String::from("[");
            if let Some(ok_ty) = result_ty.ok {
                let ok_ty_abi = component_types.canonical_abi(&ok_ty);
                let ok_ty_size32 = ok_ty_abi.size32;
                let ok_ty_align32 = ok_ty_abi.align32;
                let ok_flat_count = flat_count_js_expr(&ok_ty_abi.flat_count);
                let ok_ty_flat_types =
                    flat_core_types_js_expr(&flat_core_types(component_types, &ok_ty));
                let ok_ty_lift_fn =
                    gen_flat_lift_fn_js_expr(instantiator, &ok_ty, extra_resource_map);
                cases_and_lifts_expr.push_str(&format!(
                    "['ok', {ok_ty_lift_fn}, {ok_ty_size32}, {ok_ty_align32}, {ok_flat_count}, {ok_ty_flat_types}],",
                ))
            } else {
                cases_and_lifts_expr.push_str("['ok', null, 0, 0, 0, []],");
            }

            if let Some(err_ty) = &result_ty.err {
                let err_ty_abi = component_types.canonical_abi(err_ty);
                let err_ty_size32 = err_ty_abi.size32;
                let err_ty_align32 = err_ty_abi.align32;
                let err_ty_flat_count = flat_count_js_expr(&err_ty_abi.flat_count);
                let err_ty_flat_types =
                    flat_core_types_js_expr(&flat_core_types(component_types, err_ty));
                let err_ty_lift_fn =
                    gen_flat_lift_fn_js_expr(instantiator, err_ty, extra_resource_map);
                cases_and_lifts_expr.push_str(&format!(
                    "['err', {err_ty_lift_fn}, {err_ty_size32}, {err_ty_align32}, {err_ty_flat_count}, {err_ty_flat_types}],",
                ))
            } else {
                cases_and_lifts_expr.push_str("['err', null, 0, 0, 0, []],");
            }
            cases_and_lifts_expr.push(']');

            format!(
                r#"
                  {lift_fn}{{
                      caseMetas: {cases_and_lifts_expr},
                      variantSize32: {result_size32},
                      variantAlign32: {result_align32},
                      variantPayloadOffset32: {result_payload_offset32},
                      variantFlatCount: {result_flat_count},
                      variantPayloadFlatTypes: {result_payload_flat_types},
                  }})
                "#
            )
        }

        InterfaceType::Own(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatOwn));
            instantiator.add_intrinsic(Intrinsic::JsHelper(JsHelperIntrinsic::EmptyFunc));
            instantiator.add_intrinsic(Intrinsic::SymbolResourceHandle);
            instantiator.add_intrinsic(Intrinsic::SymbolResourceRep);
            instantiator.add_intrinsic(Intrinsic::SymbolDispose);
            instantiator.add_intrinsic(Intrinsic::Resource(ResourceIntrinsic::ResourceTableRemove));
            instantiator.add_intrinsic(Intrinsic::Resource(ResourceIntrinsic::ResourceTableGet));
            instantiator.add_intrinsic(Intrinsic::WebAssemblyRuntimeError);
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatOwn));
            let table_ty = &component_types[*ty_idx];
            let resource_component_idx = table_ty.unwrap_concrete_instance();
            let component_idx = resource_component_idx.as_u32();
            let table_idx = ty_idx.as_u32();
            if instantiator
                .context_components
                .borrow()
                .contains(&resource_component_idx)
            {
                instantiator.add_intrinsic(Intrinsic::Resource(
                    ResourceIntrinsic::ResourceDestructorCall,
                ));
            }
            let resource_idx = table_ty.unwrap_concrete_ty();

            // Attempt to find information about the owned resource
            match instantiator.exports_resource_index_types.get(&resource_idx) {
                // Type information not found for this resource index
                None => format!(
                    r#"{f}{{
                       componentIdx: {component_idx},
                       tableIdx: {table_idx},
                       classNameFn: () => null,
                       createResourceFn: () => {{ throw new Error('invalid/missing resource type data'); }},
                    }})
                "#,
                ),

                // If we have a resource type def, find more information about it to generate
                // the resource creation function
                Some(resource_typedef) => {
                    // Look in both the resource exports and the provided extra resource map for the resource
                    let (resource_class_name, create_resource_fn_js) = match (
                        instantiator.resource_exports.get(resource_typedef),
                        extra_resource_map
                            .as_ref()
                            .and_then(|v| v.get(resource_typedef)),
                    ) {
                        // Resource type information wasn't found
                        (None, None) => (
                            "null".into(),
                            "() => {{ throw new Error('missing resource information'); }}".into(),
                        ),

                        // Resource type was found in either resource_exports or extra provided resource map
                        (Some(ResourceTable { imported, data }), _)
                        | (_, Some(ResourceTable { imported, data })) => match data {
                            ResourceData::Guest { .. } => {
                                unimplemented!(
                                    "owned resources created by guests should must have host-side data"
                                )
                            }
                            ResourceData::Host {
                                tid,
                                rid,
                                component_idx,
                                needs_task_context,
                                local_name,
                                dtor_name,
                            } => {
                                let empty_func = JsHelperIntrinsic::EmptyFunc.name();
                                let symbol_resource_handle = Intrinsic::SymbolResourceHandle.name();
                                let symbol_dispose = Intrinsic::SymbolDispose.name();
                                // Imported resource metadata is shared by type and may
                                // describe another instance's table. Lift the handle
                                // from the table specified by this own<T> payload.
                                let tid = if *imported { table_idx } else { tid.as_u32() };
                                let rsc_table_remove = instantiator.bindgen.runtime().call(
                                    Intrinsic::Resource(ResourceIntrinsic::ResourceTableRemove),
                                    &format!("handleTable{tid}, handle"),
                                );
                                let get = instantiator.bindgen.runtime().call(
                                    Intrinsic::Resource(ResourceIntrinsic::ResourceTableGet),
                                    &format!("handleTable{tid}, handle"),
                                );
                                let error = instantiator
                                    .bindgen
                                    .intrinsic(Intrinsic::WebAssemblyRuntimeError);
                                let check =
                                    crate::intrinsics::resource::check_owned_entry("entry", &error);
                                let checked_entry = format!("const entry = {get}; {check}");
                                let component_idx = component_idx.as_u32();

                                // Mirrors `Instruction::HandleLift` in `function_bindgen.rs`:
                                let create_resource_fn_js = if *imported {
                                    let symbol_resource_rep = Intrinsic::SymbolResourceRep.name();
                                    let rid = rid.as_u32();
                                    format!(
                                        r#"
                                      (handle) => {{
                                          {checked_entry}
                                          const rep = entry.rep;
                                          let resourceObj = captureTable{rid}.get(rep);
                                          if (!resourceObj) {{
                                              resourceObj = Object.create({local_name}.prototype);
                                              Object.defineProperty(resourceObj, {symbol_resource_handle}, {{ writable: true, value: handle }});
                                              Object.defineProperty(resourceObj, {symbol_resource_rep}, {{ writable: true, value: rep }});
                                          }} else {{
                                              captureTable{rid}.delete(rep);
                                          }}
                                          {rsc_table_remove};
                                          return resourceObj;
                                      }}
                                     "#
                                    )
                                } else {
                                    let dtor_setup_js = dtor_name
                                        .as_ref()
                                        .map(|dtor| {
                                            let dtor_call = if *needs_task_context {
                                                instantiator.bindgen.runtime().call(Intrinsic::Resource(ResourceIntrinsic::ResourceDestructorCall), &format!("{{ componentIdx: {component_idx}, dtor: {dtor}, rep: handleEntry.rep }}")) + ";"
                                            } else {
                                                format!("{dtor}(handleEntry.rep);")
                                            };
                                            let store = instantiator.bindgen.intrinsic(Intrinsic::Component(ComponentIntrinsic::GlobalStoreTrap));
                                            let dtor_call = format!("if (!{store}.stopped) {{ {dtor_call} }}");
                                            format!(
                                             r#"
                                               Object.defineProperty(
                                                   resourceObj,
                                                   {symbol_dispose},
                                                   {{
                                                       writable: true,
                                                       value: function() {{
                                                           finalizationRegistry{tid}.unregister(resourceObj);
                                                           const handleEntry = {rsc_table_remove};
                                                           resourceObj[{symbol_dispose}] = {empty_func};
                                                           resourceObj[{symbol_resource_handle}] = undefined;
                                                           {dtor_call}
                                                       }}
                                                  }}
                                              );
                                        "#
                                            )
                                        })
                                        .unwrap_or_default();

                                    format!(
                                        r#"
                                      (handle) => {{
                                          {checked_entry}
                                          const resourceObj = Object.create({local_name}.prototype);
                                          Object.defineProperty(resourceObj, {symbol_resource_handle}, {{
                                              writable: true,
                                              value: handle,
                                          }});
                                          finalizationRegistry{tid}.register(resourceObj, handle, resourceObj);
                                          {dtor_setup_js}
                                          return resourceObj;
                                      }}
                                     "#
                                    )
                                };

                                (local_name.to_string(), create_resource_fn_js)
                            }
                        },
                    };

                    format!(
                        r#"{f}{{
                       componentIdx: {component_idx},
                       tableIdx: {table_idx},
                       classNameFn: () => {resource_class_name},
                       createResourceFn: {create_resource_fn_js},
                    }})
                "#,
                    )
                }
            }
        }

        InterfaceType::Borrow(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatBorrow));
            let table_idx = ty_idx.as_u32();
            instantiator.bindgen.intrinsic_bind_callback(
                Intrinsic::Lift(LiftIntrinsic::LiftFlatBorrow),
                &table_idx.to_string(),
            )
        }

        InterfaceType::Future(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatFuture));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatFuture));
            let table_idx = ty_idx.as_u32();
            let table_ty = &component_types[*ty_idx];
            let component_idx = table_ty.instance.as_u32();
            format!("{f}{{ futureTableIdx: {table_idx}, componentIdx: {component_idx} }})")
        }

        InterfaceType::Stream(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatStream));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatStream));
            let table_idx = ty_idx.as_u32();
            let table_ty = &component_types[*ty_idx];
            let component_idx = table_ty.instance.as_u32();
            format!("{f}{{ streamTableIdx: {table_idx}, componentIdx: {component_idx} }})")
        }

        InterfaceType::ErrorContext(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatErrorContext));
            let table_idx = ty_idx.as_u32();
            instantiator.bindgen.intrinsic_bind_callback(
                Intrinsic::Lift(LiftIntrinsic::LiftFlatErrorContext),
                &table_idx.to_string(),
            )
        }

        InterfaceType::Map(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lift(LiftIntrinsic::LiftFlatMap));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lift(LiftIntrinsic::LiftFlatMap));
            let map_ty = &component_types[*ty_idx];
            let key_lift = gen_flat_lift_fn_js_expr(instantiator, &map_ty.key, extra_resource_map);
            let value_lift =
                gen_flat_lift_fn_js_expr(instantiator, &map_ty.value, extra_resource_map);
            let entry_size32 = map_ty.entry_abi.size32;
            let entry_align32 = map_ty.entry_abi.align32;
            let value_offset32 = map_ty.value_offset32;
            format!(
                "{f}{{
                     keyLiftFn: {key_lift},
                     valueLiftFn: {value_lift},
                     entrySize32: {entry_size32},
                     entryAlign32: {entry_align32},
                     valueOffset32: {value_offset32},
                 }})"
            )
        }
    }
}

fn js_typed_array_ctor(ty: &InterfaceType) -> Option<&'static str> {
    match ty {
        InterfaceType::U8 => Some("Uint8Array"),
        InterfaceType::S8 => Some("Int8Array"),
        InterfaceType::U16 => Some("Uint16Array"),
        InterfaceType::S16 => Some("Int16Array"),
        InterfaceType::U32 => Some("Uint32Array"),
        InterfaceType::S32 => Some("Int32Array"),
        InterfaceType::U64 => Some("BigUint64Array"),
        InterfaceType::S64 => Some("BigInt64Array"),
        InterfaceType::Float32 => Some("Float32Array"),
        InterfaceType::Float64 => Some("Float64Array"),
        _ => None,
    }
}

/// Generate the javascript that corresponds to a list of lowering functions for a given list of types
///
/// # Arguments
///
/// * `instantiator`
/// * `types` - Types for which to generate lift functions
/// * `extra_resource_map` - Extra resource mapping that do not exist on the `instantiatior` that should be used ad-hoc
///
pub fn gen_flat_lower_fn_list_js_expr(
    instantiator: &mut Instantiator,
    types: &[InterfaceType],
    extra_import_map: &Option<&mut ResourceMap>,
) -> String {
    let mut lower_fns: Vec<String> = Vec::with_capacity(types.len());
    for ty in types.iter() {
        lower_fns.push(gen_flat_lower_fn_js_expr(
            instantiator,
            ty,
            extra_import_map,
        ));
    }
    format!("[{}]", lower_fns.join(","))
}

/// Generate the javascript lowering function for a given type
///
/// This function will a function object that can be executed with the right
/// context in order to perform the lower. For example, running this for bool
/// will produce the following:
///
/// ```js
/// _lowerFlatBool
/// ```
///
/// This is becasue all it takes to lower a flat boolean is to run the _lowerFlatBool function intrinsic.
///
/// The intrinsic it guaranteed to be in scope once execution time because it wlil be used in the relevant branch.
///
/// # Arguments
///
/// * `instantiator`
/// * `ty` - type for which to generate a lower function
/// * `extra_resource_map` - Extra resource mapping that do not exist on the `instantiatior` that should be used ad-hoc
///
pub fn gen_flat_lower_fn_js_expr(
    instantiator: &mut Instantiator,
    ty: &InterfaceType,
    extra_resource_map: &Option<&mut ResourceMap>,
) -> String {
    let expr = gen_flat_lower_fn_js_expr_uncached(instantiator, ty, extra_resource_map);
    instantiator.shared_lift_lower_fn("_jcoLowerFn", expr)
}

/// Generate the expression for [`gen_flat_lower_fn_js_expr`] without sharing it.
fn gen_flat_lower_fn_js_expr_uncached(
    instantiator: &mut Instantiator,
    ty: &InterfaceType,
    extra_resource_map: &Option<&mut ResourceMap>,
) -> String {
    let component_types = instantiator.types;
    match ty {
        InterfaceType::Bool => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatBool));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatBool))
        }

        InterfaceType::S8 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatS8));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatS8))
        }

        InterfaceType::U8 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatU8));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatU8))
        }

        InterfaceType::S16 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatS16));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatS16))
        }

        InterfaceType::U16 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatU16));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatU16))
        }

        InterfaceType::S32 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatS32));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatS32))
        }

        InterfaceType::U32 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatU32));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatU32))
        }

        InterfaceType::S64 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatS64));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatS64))
        }

        InterfaceType::U64 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatU64));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatU64))
        }

        InterfaceType::Float32 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatFloat32));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatFloat32))
        }

        InterfaceType::Float64 => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatFloat64));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatFloat64))
        }

        InterfaceType::Char => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatChar));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatChar))
        }

        InterfaceType::String => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatStringAny));
            instantiator
                .bindgen
                .intrinsic_callback_reference(Intrinsic::Lower(LowerIntrinsic::LowerFlatStringAny))
        }

        InterfaceType::Record(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatRecord));
            let lower_fn = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatRecord));
            let record_ty = &component_types[*ty_idx];
            let size32 = record_ty.abi.size32;
            let align32 = record_ty.abi.align32;
            let mut keys_and_lowers_expr = String::from("[");
            for f in &record_ty.fields {
                // For each field we build a list of [name, lowerFn, 32bit alignment]
                // so that the record lowering function (which is a higher level function)
                // can properly generate a function that lowers the fields.
                let field_abi = component_types.canonical_abi(&f.ty);
                let field_size32 = field_abi.size32;
                let field_align32 = field_abi.align32;
                keys_and_lowers_expr.push_str(&format!(
                    "['{}', {}, {}, {} ],",
                    f.name.to_lower_camel_case(),
                    gen_flat_lower_fn_js_expr(instantiator, &f.ty, &None),
                    field_size32,
                    field_align32,
                ));
            }
            keys_and_lowers_expr.push(']');
            format!(
                "{lower_fn}{{ fieldMetas: {keys_and_lowers_expr}, size32: {size32}, align32: {align32} }})"
            )
        }

        InterfaceType::Variant(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatVariant));
            let lower_fn = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatVariant));
            let variant_ty = &component_types[*ty_idx];
            let variant_flat_count = flat_count_js_expr(&variant_ty.abi.flat_count);
            let size32 = variant_ty.abi.size32;
            let align32 = variant_ty.abi.align32;
            let payload_offset32 = variant_ty.info.payload_offset32;

            let mut lower_metas_expr = String::from("[");
            for (name, maybe_ty) in variant_ty.cases.iter() {
                let (case_size32, case_align32, case_flat_count) = if let Some(iface_ty) = maybe_ty
                {
                    let cabi_info = component_types.canonical_abi(iface_ty);
                    (
                        cabi_info.size32.to_string(),
                        cabi_info.align32.to_string(),
                        cabi_info
                            .flat_count(MAX_FLAT_PARAMS)
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| "null".into()),
                    )
                } else {
                    ("0".into(), "0".into(), "0".into())
                };

                lower_metas_expr.push_str(&format!(
                    "[ {}, {}, {case_size32}, {case_align32}, {case_flat_count} ],",
                    js_string_literal(name),
                    maybe_ty
                        .map(|ty| gen_flat_lower_fn_js_expr(instantiator, &ty, &None))
                        .unwrap_or_else(|| "null".into()),
                ));
            }
            lower_metas_expr.push(']');

            format!(
                "{lower_fn}{{
                     caseMetas: {lower_metas_expr},
                     variantSize32: {size32},
                     variantAlign32: {align32},
                     variantPayloadOffset32: {payload_offset32},
                     variantFlatCount: {variant_flat_count},
                 }} )"
            )
        }

        InterfaceType::List(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatList));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatList));
            let list_ty = &component_types[*ty_idx];
            let elem_ty_lower_expr =
                gen_flat_lower_fn_js_expr(instantiator, &list_ty.element, extra_resource_map);
            let elem_cabi = component_types.canonical_abi(&list_ty.element);
            let elem_align32 = elem_cabi.align32;
            let elem_size32 = elem_cabi.size32;
            let typed_array = js_typed_array_ctor(&list_ty.element).unwrap_or("undefined");

            format!(
                "{f}{{
                elemLowerFn: {elem_ty_lower_expr},
                elemSize32: {elem_size32},
                elemAlign32: {elem_align32},
                typedArray: {typed_array},
            }})"
            )
        }

        InterfaceType::FixedLengthList(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatList));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatList));
            let list_ty = &component_types[*ty_idx];
            let elem_ty_lower_expr =
                gen_flat_lower_fn_js_expr(instantiator, &list_ty.element, extra_resource_map);
            let list_len = list_ty.size;
            let list_align32 = list_ty.abi.size32;
            let list_size32 = list_ty.abi.size32;
            let elem_cabi = component_types.canonical_abi(&list_ty.element);
            let elem_align32 = elem_cabi.align32;
            let elem_size32 = elem_cabi.size32;

            format!(
                r#"{f}{{
                       elemLowerFn: {elem_ty_lower_expr},
                       elemAlign32: {elem_align32},
                       elemSize32: {elem_size32},
                       align32: {list_align32},
                       size32: {list_size32},
                       knownLen: {list_len},
                   }})"#
            )
        }

        InterfaceType::Tuple(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatTuple));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatTuple));
            let tuple_ty = &component_types[*ty_idx];
            let size_u32 = tuple_ty.abi.size32;
            let align_u32 = tuple_ty.abi.align32;

            let mut elem_lowers_expr = String::from("[");
            for ty in &tuple_ty.types {
                let lower_fn_js = gen_flat_lower_fn_js_expr(instantiator, ty, extra_resource_map);
                let elem_abi = component_types.canonical_abi(ty);
                let elem_size32 = elem_abi.size32;
                let elem_align32 = elem_abi.align32;
                elem_lowers_expr
                    .push_str(&format!("[{lower_fn_js}, {elem_size32}, {elem_align32}],"));
            }
            elem_lowers_expr.push(']');

            format!(
                "{f}{{ elemLowerMetas: {elem_lowers_expr}, size32: {size_u32}, align32: {align_u32} }})"
            )
        }

        InterfaceType::Flags(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatFlags));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatFlags));
            let flags_ty = &component_types[*ty_idx];
            let size32 = flags_ty.abi.size32;
            let align32 = flags_ty.abi.align32;
            let names_list_js = format!(
                "[{}]",
                flags_ty
                    .names
                    .iter()
                    .map(|s| format!("'{}'", s.to_lower_camel_case()))
                    .collect::<Vec<_>>()
                    .join(",")
            );
            let num_flags = flags_ty.names.len();
            let elem_size = if num_flags <= 8 {
                1
            } else if num_flags <= 16 {
                2
            } else {
                4
            };

            format!(
                "{f}{{ names: {names_list_js}, size32: {size32}, align32: {align32}, intSizeBytes: {elem_size} }})"
            )
        }

        InterfaceType::Enum(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatEnum));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatEnum));
            let enum_ty = &component_types[*ty_idx];
            let enum_size32 = enum_ty.abi.size32;
            let enum_align32 = enum_ty.abi.align32;
            let enum_flat_count = flat_count_js_expr(&enum_ty.abi.flat_count);
            let enum_payload_offset32 = enum_ty.info.payload_offset32;

            let mut elem_lowers_expr = String::from("[");
            for name in &enum_ty.names {
                let name = crate::enum_case_name(
                    name,
                    instantiator.bindgen.opts.enum_values_screaming_snake_case,
                );
                elem_lowers_expr.push_str(&format!(
                    "[{}, null, {enum_size32}, {enum_align32}, {enum_payload_offset32}],",
                    js_string_literal(&name),
                ));
            }
            elem_lowers_expr.push(']');

            format!(
                r#"
                  {f}{{
                       caseMetas: {elem_lowers_expr},
                       variantSize32: {enum_size32},
                       variantAlign32: {enum_align32},
                       variantPayloadOffset32: {enum_payload_offset32},
                       variantFlatCount: {enum_flat_count},
                  }})
                "#
            )
        }

        InterfaceType::Option(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatOption));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatOption));
            let option_ty = &component_types[*ty_idx];
            let option_size32 = option_ty.abi.size32;
            let option_align32 = option_ty.abi.align32;
            let option_payload_offset32 = option_ty.info.payload_offset32;
            let option_flat_count = flat_count_js_expr(&option_ty.abi.flat_count);

            let some_ty_abi = component_types.canonical_abi(&option_ty.ty);
            let some_ty_flat_count = flat_count_js_expr(&some_ty_abi.flat_count);
            let some_ty_size32 = some_ty_abi.size32;
            let some_ty_align32 = some_ty_abi.align32;
            let some_ty_lower_fn_js =
                gen_flat_lower_fn_js_expr(instantiator, &option_ty.ty, extra_resource_map);
            let payload_maybe_null = interface_type_maybe_null(component_types, &option_ty.ty);

            format!(
                r#"
                  {f}{{
                       caseMetas: [
                           [ 'none', null, 0, 0, 0 ],
                           [ 'some', {some_ty_lower_fn_js}, {some_ty_size32}, {some_ty_align32}, {some_ty_flat_count}],
                       ],
                       variantSize32: {option_size32},
                       variantAlign32: {option_align32},
                       variantPayloadOffset32: {option_payload_offset32},
                       variantFlatCount: {option_flat_count},
                       payloadMaybeNull: {payload_maybe_null},
                   }})
                "#
            )
        }

        InterfaceType::Result(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatResult));
            let lower_fn = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatResult));
            let result_ty = &component_types[*ty_idx];
            let result_size32 = result_ty.abi.size32;
            let result_align32 = result_ty.abi.align32;
            let result_payload_offset32 = result_ty.info.payload_offset32;
            let result_flat_count = flat_count_js_expr(&result_ty.abi.flat_count);

            let ok_lower_fn_js = result_ty
                .ok
                .map(|ty| gen_flat_lower_fn_js_expr(instantiator, &ty, extra_resource_map))
                .unwrap_or_else(|| "null".into());
            let err_lower_fn_js = result_ty
                .err
                .map(|ty| gen_flat_lower_fn_js_expr(instantiator, &ty, extra_resource_map))
                .unwrap_or_else(|| "null".into());

            format!(
                r#"
                   {lower_fn}{{
                       caseMetas: [
                           [ 'ok', {ok_lower_fn_js}, {result_size32}, {result_align32}, {result_payload_offset32} ],
                           [ 'err', {err_lower_fn_js}, {result_size32}, {result_align32}, {result_payload_offset32} ],
                       ],
                       variantSize32: {result_size32},
                       variantAlign32: {result_align32},
                       variantPayloadOffset32: {result_payload_offset32},
                       variantFlatCount: {result_flat_count},
                   }})
                "#
            )
        }

        InterfaceType::Own(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatOwn));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatOwn));
            let resource_table_ty = &component_types[*ty_idx];
            let component_idx = resource_table_ty.unwrap_concrete_instance().as_u32();
            let table_idx = ty_idx.as_u32();
            let resource_idx = resource_table_ty.unwrap_concrete_ty();

            // Retrieve resource information for the given resource, looking
            // in both the extra resource map and the instantiator's dedicated resource-to-imports/
            // exports maps.
            let (_, ResourceTable { imported, data }) = match (
                instantiator.imports_resource_index_types.get(&resource_idx),
                instantiator.exports_resource_index_types.get(&resource_idx),
            ) {
                (Some(import_ty_id), _) => {
                    let ty = dealias(instantiator.resolve, *import_ty_id);
                    // A type-only import may be used exclusively by exports, so its
                    // table metadata is only populated while processing those exports.
                    let maybe_resource_table = instantiator
                        .resource_imports
                        .get(&ty)
                        .or_else(|| instantiator.resource_exports.get(&ty))
                        .or(extra_resource_map
                            .as_ref()
                            .and_then(|m| m.get(import_ty_id)));
                    (
                        ty,
                        maybe_resource_table.expect("missing imported resource table information"),
                    )
                }
                (_, Some(export_ty_id)) => {
                    let ty = dealias(instantiator.resolve, *export_ty_id);
                    let maybe_resource_table =
                        instantiator.resource_exports.get(&ty).or(extra_resource_map
                            .as_ref()
                            .and_then(|m| m.get(export_ty_id)));
                    (
                        ty,
                        maybe_resource_table.expect("missing exported resource table information"),
                    )
                }

                // If resource was not found in the index type map at all, we're missing resource metadata.
                (None, None) => {
                    return format!(
                        "{f}{{
                             componentIdx: {component_idx},
                             tableIdx: {table_idx},
                             lowerFn: () => {{ throw new Error('missing/invalid resource metadata'); }}
                         }})"
                    );
                }
            };

            // Build the function to create the resource, depending on how it was provided
            let lower_fn_js = match data {
                // If the resource was provided by the host, build the function to create it.
                ResourceData::Host {
                    tid,
                    rid,
                    local_name,
                    ..
                } => {
                    let tid = tid.as_u32();
                    let rid = rid.as_u32();
                    let symbol_resource_rep =
                        instantiator.bindgen.intrinsic(Intrinsic::SymbolResourceRep);
                    let symbol_resource_handle = instantiator
                        .bindgen
                        .intrinsic(Intrinsic::SymbolResourceHandle);
                    let symbol_dispose = instantiator.bindgen.intrinsic(Intrinsic::SymbolDispose);

                    if *imported {
                        // If imported (and from the host), we must ensure that the incoming object is of the right
                        // instance, then add it to the capture table w/ the right resource ID,
                        let create_own_fn = instantiator.bindgen.intrinsic_call(
                            Intrinsic::Resource(ResourceIntrinsic::ResourceTableCreateOwn),
                            &format!("handleTable{table_idx}, rep"),
                        );
                        format!(
                            r#"
                              function lowerImportedOwnedHost_{local_name}(obj) {{
                                  if (!(obj instanceof {local_name})) {{
                                      throw new TypeError('Resource error: Not a valid \"{local_name}\" resource.');
                                  }}
                                  let handle = obj[{symbol_resource_handle}];
                                  if (!handle) {{
                                    const rep = (obj[{symbol_resource_rep}] ?? ++captureCnt{rid}) >>> 0;
                                    captureTable{rid}.set(rep, obj);
                                    handle = {create_own_fn};
                                  }}
                                  return handle;
                              }}
                            "#
                        )
                    } else {
                        // If the resource was not imported (and came from the host), it comes from the component receiving it,
                        // and the object should already have a handle associated inside of it (the component must have created it).
                        //
                        // We disconnect the external connections for dispose and remove the external
                        // facing resource handle that was added when lifted out.
                        let empty_func = instantiator
                            .bindgen
                            .intrinsic(Intrinsic::JsHelper(JsHelperIntrinsic::EmptyFunc));
                        format!(
                            r#"
                               function lowerExportedOwnedHost_{local_name}(obj) {{
                                   let handle = obj[{symbol_resource_handle}];
                                   if (!handle) {{
                                       throw new TypeError('Resource error: Not a valid \"{local_name}\" resource.');
                                   }}
                                   finalizationRegistry{tid}.unregister(obj);
                                   obj[{symbol_dispose}] = {empty_func};
                                   obj[{symbol_resource_handle}] = undefined;
                                   return handle;
                               }}
                        "#
                        )
                    }
                }

                // If the resource was provided by the guest, build the function to create it.
                ResourceData::Guest {
                    resource_name,
                    prefix,
                    extra,
                } => {
                    assert!(
                        extra.is_none(),
                        "plain resource handles do not carry extra data"
                    );

                    let upper_camel = resource_name.to_upper_camel_case();
                    let lower_camel = resource_name.to_lower_camel_case();
                    let prefix = prefix.as_deref().unwrap_or("");

                    if *imported {
                        // If we get a resource that is provided by the host, then
                        // it should already have an external-facing resource handle on it.
                        let symbol_resource_handle = instantiator
                            .bindgen
                            .intrinsic(Intrinsic::SymbolResourceHandle);
                        format!(
                            r#"
                              function lowerImportedOwnedGuest_{upper_camel}(obj) {{
                                  const handle = obj[{symbol_resource_handle}];
                                  finalizationRegistry_import${prefix}{lower_camel}.unregister(obj);
                                  return handle;
                              }}
                            "#
                        )
                    } else {
                        // If we get a resource that was exported by the guest and is being lowered in,
                        // we can check that the object is of the right kidn of instance, and
                        // create rep for it if one does not already exist.
                        let symbol_resource_handle = instantiator
                            .bindgen
                            .intrinsic(Intrinsic::SymbolResourceHandle);
                        format!(
                            r#"
                              function lowerExportedOwnedGuest_{upper_camel}(obj) {{
                                  if (!(obj instanceof {upper_camel})) {{
                                    throw new TypeError('Resource error: Not a valid \"{upper_camel}\" resource.');
                                  }}
                                  let handle = obj[{symbol_resource_handle}];
                                  if (handle === undefined) {{
                                      const localRep = repCnt++;
                                      repTable.set(localRep, {{ rep: obj, own: true }});
                                      handle = $resource_{prefix}new${lower_camel}(localRep);
                                      obj[{symbol_resource_handle}] = handle;
                                      finalizationRegistry_export${prefix}{lower_camel}.register(obj, handle, obj);
                                  }}
                                  return handle;
                              }}
                            "#
                        )
                    }
                }
            };

            format!(
                "{f}{{
                     componentIdx: {component_idx},
                     tableIdx: {table_idx},
                     lowerFn: {lower_fn_js},
                 }})"
            )
        }

        InterfaceType::Borrow(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatBorrow));
            let table_idx = ty_idx.as_u32();
            instantiator.bindgen.intrinsic_bind_callback(
                Intrinsic::Lower(LowerIntrinsic::LowerFlatBorrow),
                &table_idx.to_string(),
            )
        }

        InterfaceType::Future(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatFuture));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatFuture));
            let table_idx = ty_idx.as_u32();
            let table_ty = &component_types[*ty_idx];
            let component_idx = table_ty.instance.as_u32();
            let future_ty_idx = table_ty.ty;
            let future_ty = &component_types[future_ty_idx];
            let payload = future_ty.payload;
            let payload_ty_name_js = future_ty
                .payload
                .map(|iface_ty| format!("'{iface_ty:?}'"))
                .unwrap_or_else(|| "null".into());

            // Gather element metadata
            let (
                payload_size32,
                payload_align32,
                payload_flat_count_js,
                payload_lift_fn_js,
                payload_lower_fn_js,
                is_borrowed,
                is_none_type,
                is_numeric_type,
                is_async_value,
            ) = match payload {
                None => (
                    0,
                    0,
                    "0".into(),
                    "() => {{ throw new Error('empty future payload'); }}".into(),
                    "() => {{ throw new Error('empty future payload'); }}".into(),
                    false,
                    true,
                    false,
                    false,
                ),
                Some(payload_ty) => {
                    let cabi = instantiator.types.canonical_abi(&payload_ty);
                    (
                        cabi.size32,
                        cabi.align32,
                        cabi.flat_count
                            .map(|v| format!("{v}"))
                            .unwrap_or_else(|| "null".into()),
                        gen_flat_lift_fn_js_expr(instantiator, &payload_ty, extra_resource_map),
                        gen_flat_lower_fn_js_expr(instantiator, &payload_ty, extra_resource_map),
                        matches!(payload_ty, InterfaceType::Borrow(_)),
                        false,
                        matches!(
                            payload_ty,
                            InterfaceType::U8
                                | InterfaceType::U16
                                | InterfaceType::U32
                                | InterfaceType::U64
                                | InterfaceType::S8
                                | InterfaceType::S16
                                | InterfaceType::S32
                                | InterfaceType::S64
                                | InterfaceType::Float32
                                | InterfaceType::Float64
                        ),
                        matches!(
                            payload_ty,
                            InterfaceType::Stream(_) | InterfaceType::Future(_)
                        ),
                    )
                }
            };

            // Determine the level of future nesting
            let mut future_nesting_level = 0;
            let mut payload_ty = future_ty.payload;
            while let Some(InterfaceType::Future(inner_ty)) = payload_ty {
                future_nesting_level += 1;
                payload_ty = component_types[component_types[inner_ty].ty].payload;
            }

            format!(
                r#"{f}{{
                       futureTableIdx: {table_idx},
                       futureNestingLevel: {future_nesting_level},
                       componentIdx: {component_idx},
                       elemMeta: {{
                           liftFn: {payload_lift_fn_js},
                           lowerFn: {payload_lower_fn_js},
                           payloadTypeName: {payload_ty_name_js},
                           isNone: {is_none_type},
                           isNumeric: {is_numeric_type},
                           isBorrowed: {is_borrowed},
                           isAsyncValue: {is_async_value},
                           flatCount: {payload_flat_count_js},
                           align32: {payload_align32},
                           size32: {payload_size32},
                       }},
                   }})
                "#
            )
        }

        InterfaceType::Stream(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatStream));
            let table_idx = ty_idx.as_u32();
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatStream));
            let table_ty = &component_types[*ty_idx];
            let component_idx = table_ty.instance.as_u32();
            let stream_ty_idx = table_ty.ty;
            let stream_ty = &component_types[stream_ty_idx];
            let payload = stream_ty.payload;
            let payload_ty_name_js = stream_ty
                .payload
                .map(|iface_ty| format!("'{iface_ty:?}'"))
                .unwrap_or_else(|| "null".into());

            // TODO(fix): payload u8 should be special cased here

            let (
                payload_size32,
                payload_align32,
                payload_flat_count_js,
                payload_lift_fn_js,
                payload_lower_fn_js,
                is_borrowed,
                is_none_type,
                is_numeric_type,
                is_async_value,
                typed_array_js,
            ) = match payload {
                None => (
                    0,
                    0,
                    "0".into(),
                    "() => {{ throw new Error('empty stream payload'); }}".into(),
                    "() => {{ throw new Error('empty stream payload'); }}".into(),
                    false,
                    true,
                    false,
                    false,
                    "undefined",
                ),
                Some(payload_ty) => {
                    let cabi = instantiator.types.canonical_abi(&payload_ty);
                    (
                        cabi.size32,
                        cabi.align32,
                        cabi.flat_count
                            .map(|v| format!("{v}"))
                            .unwrap_or_else(|| "null".into()),
                        gen_flat_lift_fn_js_expr(instantiator, &payload_ty, extra_resource_map),
                        gen_flat_lower_fn_js_expr(instantiator, &payload_ty, extra_resource_map),
                        matches!(payload_ty, InterfaceType::Borrow(_)),
                        false,
                        matches!(
                            payload_ty,
                            InterfaceType::U8
                                | InterfaceType::U16
                                | InterfaceType::U32
                                | InterfaceType::U64
                                | InterfaceType::S8
                                | InterfaceType::S16
                                | InterfaceType::S32
                                | InterfaceType::S64
                                | InterfaceType::Float32
                                | InterfaceType::Float64
                        ),
                        matches!(
                            payload_ty,
                            InterfaceType::Stream(_) | InterfaceType::Future(_)
                        ),
                        js_typed_array_ctor(&payload_ty).unwrap_or("undefined"),
                    )
                }
            };

            format!(
                r#"{f}{{
                       streamTableIdx: {table_idx},
                       componentIdx: {component_idx},
                       elemMeta: {{
                           liftFn: {payload_lift_fn_js},
                           lowerFn: {payload_lower_fn_js},
                           payloadTypeName: {payload_ty_name_js},
                           isNone: {is_none_type},
                           isNumeric: {is_numeric_type},
                           isBorrowed: {is_borrowed},
                           isAsyncValue: {is_async_value},
                           typedArray: {typed_array_js},
                           flatCount: {payload_flat_count_js},
                           align32: {payload_align32},
                           size32: {payload_size32},
                       }},
                   }})
                "#
            )
        }

        InterfaceType::ErrorContext(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatErrorContext));
            let table_idx = ty_idx.as_u32();
            instantiator.bindgen.intrinsic_bind_callback(
                Intrinsic::Lower(LowerIntrinsic::LowerFlatErrorContext),
                &table_idx.to_string(),
            )
        }

        InterfaceType::Map(ty_idx) => {
            instantiator.add_intrinsic(Intrinsic::Lower(LowerIntrinsic::LowerFlatMap));
            let f = instantiator
                .bindgen
                .intrinsic_call_prefix(Intrinsic::Lower(LowerIntrinsic::LowerFlatMap));
            let map_ty = &component_types[*ty_idx];
            let key_lower =
                gen_flat_lower_fn_js_expr(instantiator, &map_ty.key, extra_resource_map);
            let value_lower =
                gen_flat_lower_fn_js_expr(instantiator, &map_ty.value, extra_resource_map);
            let entry_size32 = map_ty.entry_abi.size32;
            let entry_align32 = map_ty.entry_abi.align32;
            let value_offset32 = map_ty.value_offset32;
            format!(
                "{f}{{
                     keyLowerFn: {key_lower},
                     valueLowerFn: {value_lower},
                     entrySize32: {entry_size32},
                     entryAlign32: {entry_align32},
                     valueOffset32: {value_offset32},
                 }})"
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Helper to extract just the compat key string for cleaner test assertions.
    fn compat_key(version_str: &str) -> Option<String> {
        semver_compat_key(version_str).map(|(key, _)| key)
    }

    #[test]
    fn test_semver_compat_key() {
        assert_eq!(compat_key("1.0.0"), Some("1".into()));
        assert_eq!(compat_key("1.2.3"), Some("1".into()));
        assert_eq!(compat_key("2.0.0"), Some("2".into()));
        assert_eq!(compat_key("0.2.0"), Some("0.2".into()));
        assert_eq!(compat_key("0.2.10"), Some("0.2".into()));
        assert_eq!(compat_key("0.1.0"), Some("0.1".into()));
        assert_eq!(compat_key("0.0.1"), None);
        assert_eq!(compat_key("1.0.0-rc.1"), None);
        assert_eq!(compat_key("0.2.0-pre"), None);
        assert_eq!(compat_key("not-a-version"), None);
    }

    #[test]
    fn test_semver_compat_key_returns_parsed_version() {
        let (key, ver) = semver_compat_key("1.2.3").unwrap();
        assert_eq!(key, "1");
        assert_eq!(ver, Version::new(1, 2, 3));
    }

    #[test]
    fn test_map_import_exact_match() {
        let mut map = HashMap::new();
        map.insert("wasi:http/types@0.2.0".into(), "./http.js#types".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.0"),
            ("./http.js".into(), Some("types".into()))
        );
    }

    #[test]
    fn test_map_import_sans_version_match() {
        let mut map = HashMap::new();
        map.insert("wasi:http/types".into(), "./http.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.10"),
            ("./http.js".into(), None)
        );
    }

    #[test]
    fn test_map_import_wildcard_sans_version() {
        // Unversioned wildcard key matches via version-stripped path (pre-existing logic)
        let mut map = HashMap::new();
        map.insert("wasi:http/*".into(), "./http.js#*".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.10"),
            ("./http.js".into(), Some("types".into()))
        );
    }

    #[test]
    fn test_map_import_semver_exact_key() {
        // Map has @0.2.0, import is @0.2.10 — should match via semver
        let mut map = HashMap::new();
        map.insert("wasi:http/types@0.2.0".into(), "./http.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.10"),
            ("./http.js".into(), None)
        );
    }

    #[test]
    fn test_map_import_semver_wildcard_key() {
        // Map has wasi:http/*@0.2.0, import is @0.2.10 — should match via semver
        let mut map = HashMap::new();
        map.insert("wasi:http/*@0.2.1".into(), "./http.js#*".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.10"),
            ("./http.js".into(), Some("types".into()))
        );
    }

    #[test]
    fn test_map_import_semver_lower_import_version() {
        // Import version (0.2.1) is lower than map entry (0.2.10) — same compat track
        let mut map = HashMap::new();
        map.insert("wasi:http/types@0.2.10".into(), "./http.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.1"),
            ("./http.js".into(), None)
        );
    }

    #[test]
    fn test_map_import_semver_no_cross_minor() {
        // 0.2.x should NOT match 0.3.x
        let mut map = HashMap::new();
        map.insert("wasi:http/types@0.3.0".into(), "./http.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.10"),
            ("wasi:http/types".into(), None)
        );
    }

    #[test]
    fn test_map_import_semver_prefers_highest() {
        // Multiple compatible versions — should prefer highest
        let mut map = HashMap::new();
        map.insert("wasi:http/types@0.2.1".into(), "./http-old.js".into());
        map.insert("wasi:http/types@0.2.5".into(), "./http-new.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.10"),
            ("./http-new.js".into(), None)
        );
    }

    #[test]
    fn test_map_import_no_match_prerelease() {
        let mut map = HashMap::new();
        map.insert("wasi:http/types@0.2.0-rc.1".into(), "./http.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.2.0"),
            ("wasi:http/types".into(), None)
        );
    }

    #[test]
    fn test_map_import_prerelease_versioned_wildcard_wins_over_unversioned_wildcard() {
        // p3 imports (pre-release version) must route to the
        // version-pinned wildcard, not the unversioned p2 fallback.
        let mut map = HashMap::new();
        map.insert(
            "wasi:cli/*".into(),
            "@bytecodealliance/preview2-shim/cli#*".into(),
        );
        map.insert(
            "wasi:cli/*@0.3.0".into(),
            "@bytecodealliance/preview3-shim/cli#*".into(),
        );
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:cli/stdout@0.3.0"),
            (
                "@bytecodealliance/preview3-shim/cli".into(),
                Some("stdout".into())
            )
        );
        // Same map, p2 import should still resolve to preview2-shim.
        assert_eq!(
            map_import(&map, "wasi:cli/stdout@0.2.6"),
            (
                "@bytecodealliance/preview2-shim/cli".into(),
                Some("stdout".into())
            )
        );
        // Unversioned import should also flow to p2.
        assert_eq!(
            map_import(&map, "wasi:cli/stdout"),
            (
                "@bytecodealliance/preview2-shim/cli".into(),
                Some("stdout".into())
            )
        );
    }

    #[test]
    fn test_map_import_compatible_version_wins_over_unversioned_wildcard() {
        let map = Some(HashMap::from([
            ("wasi:cli/*".into(), "p2#*".into()),
            ("wasi:cli/*@0.3.0".into(), "p3#*".into()),
        ]));
        for (import, expected) in [
            ("wasi:cli/stdout@0.3.1", "p3"),
            ("wasi:cli/stdout@0.3.99", "p3"),
            ("wasi:cli/stdout@0.2.99", "p2"),
            // Other tracks and release candidates are not known to be compatible.
            ("wasi:cli/stdout@0.4.0", "p2"),
            ("wasi:cli/stdout@0.3.1-rc-2030-01-01", "p2"),
        ] {
            assert_eq!(
                map_import(&map, import),
                (expected.into(), Some("stdout".into())),
                "{import}"
            );
        }
    }

    #[test]
    fn test_map_import_no_match_zero_zero() {
        let mut map = HashMap::new();
        map.insert("wasi:http/types@0.0.1".into(), "./http.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@0.0.2"),
            ("wasi:http/types".into(), None)
        );
    }

    #[test]
    fn test_map_import_semver_major_version() {
        // Major version compat: 1.0.0 and 1.2.3 share compat key "1"
        let mut map = HashMap::new();
        map.insert("wasi:http/types@1.0.0".into(), "./http.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@1.2.3"),
            ("./http.js".into(), None)
        );
    }

    #[test]
    fn test_map_import_semver_no_cross_major() {
        // 1.x.y should NOT match 2.x.y
        let mut map = HashMap::new();
        map.insert("wasi:http/types@1.0.0".into(), "./http.js".into());
        let map = Some(map);
        assert_eq!(
            map_import(&map, "wasi:http/types@2.0.0"),
            ("wasi:http/types".into(), None)
        );
    }

    #[test]
    fn test_map_import_no_map() {
        // No map provided — returns import sans version
        assert_eq!(
            map_import(&None, "wasi:http/types@0.2.0"),
            ("wasi:http/types".into(), None)
        );
    }

    #[test]
    fn test_map_import_no_map_unversioned() {
        // No map, no version — returns import as-is
        assert_eq!(
            map_import(&None, "wasi:http/types"),
            ("wasi:http/types".into(), None)
        );
    }

    #[test]
    fn test_parse_mapping_with_hash() {
        assert_eq!(
            parse_mapping("./http.js#types"),
            ("./http.js".into(), Some("types".into()))
        );
    }

    #[test]
    fn test_parse_mapping_without_hash() {
        assert_eq!(parse_mapping("./http.js"), ("./http.js".into(), None));
    }

    #[test]
    fn test_parse_mapping_leading_hash() {
        // Leading '#' should not be treated as a separator
        assert_eq!(parse_mapping("#foo"), ("#foo".into(), None));
    }

    #[test]
    fn sync_fast_path_blockers_give_their_reason() {
        assert_eq!(
            SyncFastPathBlocker::Builtin("ContextGet".into()).to_string(),
            "a core module uses the built-in ContextGet"
        );
        let reasons = [
            SyncFastPathBlocker::MultipleComponentInstances,
            SyncFastPathBlocker::AsyncMode,
            SyncFastPathBlocker::AsmJs,
            SyncFastPathBlocker::CallTracking,
            SyncFastPathBlocker::ImportBindings,
            SyncFastPathBlocker::ContextSlots,
            SyncFastPathBlocker::AsyncCanonicalOptions,
            SyncFastPathBlocker::AsyncFunctionType,
            SyncFastPathBlocker::AsyncValueType,
        ]
        .map(|blocker| blocker.to_string());
        let distinct: std::collections::BTreeSet<_> = reasons.iter().collect();
        assert_eq!(distinct.len(), reasons.len());
        assert!(reasons.iter().all(|reason| !reason.is_empty()));
    }

    #[test]
    fn test_parse_mapping_empty() {
        assert_eq!(parse_mapping(""), ("".into(), None));
    }
}
