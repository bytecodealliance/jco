//! Intrinsics that represent helpers that implement async tasks

use std::fmt::Write;

use crate::intrinsics::component::ComponentIntrinsic;
use crate::intrinsics::conversion::ConversionIntrinsic;
use crate::intrinsics::p3::WAITABLE_SYNC_IN_SET;
use crate::intrinsics::p3::async_future::AsyncFutureIntrinsic;
use crate::intrinsics::p3::waitable::WaitableIntrinsic;
use crate::intrinsics::resource::ResourceIntrinsic;
use crate::intrinsics::{Intrinsic, RenderIntrinsicsArgs};
use crate::source::Source;
use crate::uwriteln;

/// Trap for resolving a task twice, e.g. with a second `task.return` (Canonical ABI `Task.return_`).
const TASK_ALREADY_RESOLVED: &str = "task has already resolved";

/// Render the statements that bind `storage` to the context slots which `context.get` and
/// `context.set` act on, for a built-in called with `ctx`.
///
/// A register names a thread by identity; the thread table decides whether it still exists.
fn render_active_context_slots(render_args: &RenderIntrinsicsArgs<'_>, operation: &str) -> String {
    let registers = render_args.require_intrinsic(Intrinsic::GlobalCurrentThreadMeta);
    let get_current_thread_fn = render_args.require_intrinsic(AsyncTaskIntrinsic::GetCurrentThread);
    let frame_slots = format!(
        "{get_current_thread_fn}(frame.componentIdx, frame.threadID, frame.taskID)?.thread?.storage"
    );
    format!(
        r#"
                          // A guest function wrapped with fresh context slots uses those.
                          // Otherwise guest code uses the register of its own component. A FACT
                          // adapter has no component index, and a post-return may run after the
                          // thread its component's register names has exited; both use the
                          // executing thread.
                          let storage = {registers}.freshContextSlots;
                          if (!storage && ctx.componentIdx !== undefined && ctx.componentIdx !== null) {{
                              const frame = {registers}[ctx.componentIdx];
                              storage = frame ? {frame_slots} : undefined;
                          }}
                          if (!storage) {{
                              const frame = {registers}.current;
                              storage = frame ? {frame_slots} : undefined;
                          }}
                          if (!storage) {{
                              throw new Error(`missing/incomplete global current thread meta for component idx [${{ctx.componentIdx}}] during context {operation}`);
                          }}
"#
    )
}

/// This enum contains intrinsics that implement async tasks
#[derive(Debug, Copy, Clone, Ord, PartialOrd, Eq, PartialEq)]
pub enum AsyncTaskIntrinsic {
    /// Set the value of a context local storage for the current task/thread
    ///
    /// Implements `canon context.set`.
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// type i32 = number;
    /// type SlotIndex = 0 | 1;
    /// function contextSet(slot: SlotIndex, value: number);
    /// ```
    ///
    ContextSet,

    /// Gets the value stored in context local storage for the current task/thread
    ///
    /// Implements `canon context.get`.
    ///
    /// Guest code uses this to reference internally stored context local storage,
    /// whether that is task local or thread local.
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// type i32 = number;
    /// type SlotIndex = 0 | 1;
    /// function contextGet(slot: SlotIndex): i32;
    /// ```
    ///
    ContextGet,

    /// Wrap a guest function that the host calls while lifting or lowering (a realloc or a
    /// post-return) so that each call runs without leaving its component instance
    ///
    /// The Canonical ABI clears `may_leave` around both. A function that may not leave its
    /// component instance can neither call out of it nor suspend, so it has finished by the time
    /// the call returns, even where the call yields a promise.
    ///
    /// A realloc additionally runs as though on a fresh thread: the host may call it while one of
    /// the guest's tasks is suspended, so it reads zeroed context slots, and what it writes to
    /// them is discarded when it returns. No thread's own slots are involved, and the registers
    /// keep naming what was executing.
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// function guardCannotLeave<F extends Function>(componentIdx: number, fn: F, freshContextSlots?: boolean): F;
    /// ```
    ///
    GuardCannotLeave,

    /// Creates the function that a core module imports for `canon context.get`
    /// or `canon context.set` on one slot.
    ///
    /// A runtime may return a WebAssembly function here, so that a guest which
    /// accesses a context slot often (e.g. one that keeps its stack pointer
    /// there) does not call into JS to do so.
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// type i32 = number;
    /// type SlotIndex = 0 | 1;
    /// function contextSlotAccessor(
    ///     ctx: { componentIdx?: number, slot: SlotIndex },
    ///     operation: 'get' | 'set',
    /// ): (() => i32) | ((value: i32) => void);
    /// ```
    ///
    ContextSlotAccessor,

    /// Return a value to a caller of an lifted export.
    ///
    /// Implements `canon task.return`.
    ///
    /// Consider the following scenario:
    ///   - Some component A is created with a async lifted export
    ///   - A caller of component A (Host/other component) calls the lifted export
    ///   - During component A's execution, component A triggers `task.return` with a (possibly partial) result of computation
    ///   - While processing the `task.return` intrinsic:
    ///     - The host lifts the return values from the partial computation
    ///     - The host pauses execution (if necessary) of component A
    ///     - The host delivers return values to possibly waiting tasks
    ///     - The host continues executing the appropriate next task
    ///
    /// Note that it *is* possible for the lifted export to be sync.
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// type u32 = number;
    /// type usize = bigint;
    /// type ComponentIdx = number;
    /// type TypeIdx = number;
    /// type ValueWithTypeIdx = (ComponentIdx, TypeIdx, any);
    /// type LiftFn = function(ptr: u32, totalLen: usize): ValueWithTypeIndex[];
    ///
    /// function taskReturn(taskId: number, resultLiftFns: LiftFn[], storagePtr: u32, storageLen: usize);
    /// ```
    ///
    TaskReturn,

    /// Remove the subtask (waitable) at the given index, for a given component
    ///
    /// Implements `canon subtask.drop`.
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// type i32 = number;
    /// function subtaskDrop(componentIdx: number, taskId: i32);
    /// ```
    ///
    SubtaskDrop,

    /// Suspend the current thread while leaving it ready for another scheduler turn.
    ///
    /// Implements `canon thread.yield`.
    ThreadYield,
    /// Suspend the current thread until an operation explicitly makes it ready.
    ///
    /// Implements `canon thread.suspend`.
    ThreadSuspend,
    /// Resume a suspended target and suspend the current thread until it is resumed.
    ///
    /// Implements `canon thread.suspend-then-resume`.
    ThreadSuspendThenResume,
    /// Resume a ready target if possible, leaving the current thread suspended; otherwise suspend normally.
    ///
    /// Implements `canon thread.suspend-then-promote`.
    ThreadSuspendThenPromote,
    /// Resume a suspended target while yielding the current thread.
    ///
    /// Implements `canon thread.yield-then-resume`.
    ThreadYieldThenResume,
    /// Resume a ready target if possible, leaving the current thread ready; otherwise yield normally.
    ///
    /// Implements `canon thread.yield-then-promote`.
    ThreadYieldThenPromote,

    /// Return the component-instance-scoped index of the current thread.
    ///
    /// Implements `canon thread.index`.
    ThreadIndex,
    /// Create a suspended thread whose start function is selected from a table.
    ///
    /// Implements `canon thread.new-indirect`.
    ThreadNewIndirect,
    /// Make a suspended thread ready to run, starting it if it has not run before.
    ///
    /// Implements `canon thread.resume-later`.
    ThreadResumeLater,

    /// Cancel the current async subtask for a given component instance
    ///
    /// Implements `canon subtask.cancel`.
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// type i32 = number;
    /// function subtaskCancel(componentIdx: number, isAsync: boolean);
    /// ```
    SubtaskCancel,

    /// Cancel the current task
    ///
    /// Implements `canon task.cancel`.
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// type i32 = number;
    /// function taskCancel(componentIdx: i32);
    /// ```
    TaskCancel,

    /// Function that retrieves the current global async current task
    GetCurrentTask,

    /// Function that retrieves the current global async current thread
    GetCurrentThread,

    /// Function that resolves the thread named by a component instance's ambient
    /// thread-meta register, throwing if there is none (shared `thread.*` prologue)
    CurrentThreadOrThrow,

    /// Function that creates a new implicit thread, and marks it as the current executing thread
    CreateNewCurrentImplicitThread,

    /// Function that stops the current thread
    ClearCurrentThread,

    /// Global that stores the current task for a given invocation.
    ///
    /// This global variable is populated *only* when we are performing a call
    /// that was triggered by an async lifted export.
    ///
    /// You can consider the type of the global variable to be:
    ///
    /// ```ts
    /// type Task = {
    ///     componentIdx: number,
    ///     storage: [number]
    ///     returnCalls: number,
    ///     requested: boolean,
    ///     borrowedHandles: Record<number, boolean>,
    ///     cancelled: boolean,
    /// }
    ///
    /// type GlobalAsyncCurrentTaskMap = Map<number, Task>;
    /// ```
    GlobalAsyncCurrentTaskMap,

    /// Global that stores the current task ID
    ///
    /// This global variable is populated when a task is started, and cleared
    /// (reset to `null` in JS) when a task ends.
    ///
    /// This global is used only when *necessary* -- for canonical builtins that
    /// do not include/cannot access the current task any other way, often because
    /// they have no access to the current component instance index (e.g. `context.get`).
    ///
    /// ```ts
    /// type GlobalAsyncCurrentTaskIds = number[];
    /// ```
    GlobalAsyncCurrentTaskIds,

    /// Global that stores the current component ID (for the current task)
    ///
    /// This global variable is populated when a task is started, and cleared
    /// (reset to `null` in JS) when a task ends.
    ///
    /// ```ts
    /// type GlobalAsyncCurrentTaskIds = number[];
    /// ```
    GlobalAsyncCurrentComponentIdxs,

    /// The definition of the `AsyncTask` JS class
    AsyncTaskClass,

    /// The definition of the `AsyncThread` JS class
    AsyncThreadClass,

    /// The constant that represents that a async task is blocked
    AsyncBlockedConstant,

    /// The definition of the `AsyncSubtask` JS class
    AsyncSubtaskClass,

    /// A utility function used for unpacking results to callbck that mostly contain
    /// a callback code and possibly a waitable set index to be watied on or polled
    ///
    /// # Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// type i32 = number;
    /// function unpackCallbackResult(callbackResult: i32): [i32, i32];
    /// ```
    UnpackCallbackResult,

    /// JS that contains the loop which drives a given async task to completion.
    ///
    /// This intrinsic is not a canon function but instead a reusable JS snippet
    /// that controls
    ///
    /// The Canonical ABI pseudo-code equivalent is `thread_func(thread)` in `canon_lift`.
    ///
    /// Normally, the async driver loop returns a Promise that resolves to the result
    /// of the original async function that was called.
    ///
    /// See `Instruction::CallWasm` for example usage.
    ///
    /// ```ts
    /// interface DriverLoopArgs {
    ///     componentState: ComponentAsyncState,
    ///     task: AsyncTask,
    ///     fnName: string,
    ///     callbackFnName: string,
    ///     isAsync: boolean, // whether using JSPI *or* lifted async function
    ///     callbackResult: number, // initial wasm call result that contains callback code and more metadata
    ///     // Normally, the driver loop is run in a separately executing Promise,
    ///     // so we ensure that the enclosing promise itself can eventually be resolved
    ///     resolve: () => void,
    ///     reject: () => void,
    /// }
    ///
    /// function asyncDriverLoop(args: DriverLoopArgs): Promise<any>;
    /// ```
    DriverLoop,

    /// Intrinsic used when components lower imports to be used
    /// from other components or the host.
    ///
    /// # Component Intrinsic implementation function
    ///
    /// The function that implements this intrinsic has the following definition:
    ///
    /// ```ts
    /// ```
    ///
    LowerImport,

    /// Version of lower import written explicitly for backwards compatibility
    ///
    /// TODO(breaking): remove this when specifying async imports/exports is removed.
    LowerImportBackwardsCompat,

    /// Task setup for a checked synchronous import with no active caller.
    LowerSyncImport,
    /// Guard a realloc using the synchronous leaf instance's may-leave flag.
    GuardSyncRealloc,

    /// Global variable that represents whether the *current* task my block
    /// see `CoreDef::TaskMayBlock`
    CurrentTaskMayBlock,

    /// Global counter tracking how many blocking (synchronous, non-async) callee
    /// turns are currently executing on the JS stack. While it is non-zero, an
    /// async subtask started by the running callee originates from a blocking
    /// function and must enter synchronously (the caller cannot yield to observe
    /// or cancel it before it runs).
    AsyncBlockingCallDepth,

    /// Called before entering sync-to-sync guest-to-guest call
    EnterSymmetricSyncGuestCall,

    /// Function that creates the task of a call into a guest export from its
    /// static descriptor, before the task enters.
    ///
    /// Only the component model runtime package provides this function.
    StartExportTask,

    /// Function that creates and enters the task of a synchronous call into a
    /// guest export from its static descriptor, and installs it as the current task.
    ///
    /// Only the component model runtime package provides this function.
    EnterSyncExportTask,

    /// Function that restores the task registers replaced by [`Self::EnterSyncExportTask`].
    ///
    /// Only the component model runtime package provides this function.
    ExitExportTask,

    /// Function that settles and exits the task of a synchronous call into a guest
    /// export that threw.
    ///
    /// Only the component model runtime package provides this function.
    FailExportTask,

    /// Called when exiting a sync-to-sync guest-to-guest call
    ExitSymmetricSyncGuestCall,

    /// Component index that is saved across sync-to-sync guest calls
    SymmetricSyncGuestCallStack,
}

impl AsyncTaskIntrinsic {
    /// Retrieve global names for this intrinsic
    pub fn get_global_names() -> impl IntoIterator<Item = &'static str> {
        [
            Self::CurrentTaskMayBlock.name(),
            Self::AsyncBlockingCallDepth.name(),
            Self::AsyncBlockedConstant.name(),
            Self::AsyncSubtaskClass.name(),
            Self::AsyncTaskClass.name(),
            Self::AsyncThreadClass.name(),
            Self::ContextGet.name(),
            Self::ContextSet.name(),
            Self::GuardCannotLeave.name(),
            Self::ContextSlotAccessor.name(),
            Self::GetCurrentTask.name(),
            Self::GetCurrentThread.name(),
            Self::CurrentThreadOrThrow.name(),
            Self::CreateNewCurrentImplicitThread.name(),
            Self::ClearCurrentThread.name(),
            Self::GlobalAsyncCurrentTaskMap.name(),
            Self::GlobalAsyncCurrentTaskIds.name(),
            Self::GlobalAsyncCurrentComponentIdxs.name(),
            Self::SubtaskCancel.name(),
            Self::SubtaskDrop.name(),
            Self::TaskCancel.name(),
            Self::TaskReturn.name(),
            Self::ThreadYield.name(),
            Self::ThreadSuspend.name(),
            Self::ThreadSuspendThenResume.name(),
            Self::ThreadSuspendThenPromote.name(),
            Self::ThreadYieldThenResume.name(),
            Self::ThreadYieldThenPromote.name(),
            Self::ThreadIndex.name(),
            Self::ThreadNewIndirect.name(),
            Self::ThreadResumeLater.name(),
            Self::UnpackCallbackResult.name(),
            Self::DriverLoop.name(),
            Self::LowerImport.name(),
            Self::LowerImportBackwardsCompat.name(),
            Self::LowerSyncImport.name(),
            Self::GuardSyncRealloc.name(),
            Self::EnterSymmetricSyncGuestCall.name(),
            Self::ExitSymmetricSyncGuestCall.name(),
            Self::SymmetricSyncGuestCallStack.name(),
            Self::StartExportTask.name(),
            Self::EnterSyncExportTask.name(),
            Self::ExitExportTask.name(),
            Self::FailExportTask.name(),
        ]
    }

    /// Get the name for the intrinsic
    pub fn name(&self) -> &'static str {
        match self {
            Self::CurrentTaskMayBlock => "CURRENT_TASK_MAY_BLOCK",
            Self::AsyncBlockingCallDepth => "ASYNC_BLOCKING_CALL_DEPTH",
            Self::AsyncBlockedConstant => "ASYNC_BLOCKED_CODE",
            Self::AsyncSubtaskClass => "AsyncSubtask",
            Self::AsyncTaskClass => "AsyncTask",
            Self::AsyncThreadClass => "AsyncThread",
            Self::ContextGet => "contextGet",
            Self::GuardCannotLeave => "guardCannotLeave",
            Self::ContextSlotAccessor => "contextSlotAccessor",
            Self::ContextSet => "contextSet",
            Self::GetCurrentTask => "getCurrentTask",
            Self::GetCurrentThread => "getCurrentThread",
            Self::CurrentThreadOrThrow => "currentThreadOrThrow",
            Self::CreateNewCurrentImplicitThread => "createNewCurrentImplicitThread",
            Self::ClearCurrentThread => "clearCurrentThread",
            Self::GlobalAsyncCurrentTaskMap => "ASYNC_TASKS_BY_COMPONENT_IDX",
            Self::GlobalAsyncCurrentTaskIds => "ASYNC_CURRENT_TASK_IDS",
            Self::GlobalAsyncCurrentComponentIdxs => "ASYNC_CURRENT_COMPONENT_IDXS",
            Self::SubtaskCancel => "subtaskCancel",
            Self::SubtaskDrop => "subtaskDrop",
            Self::TaskCancel => "taskCancel",
            Self::TaskReturn => "taskReturn",
            Self::ThreadYield => "asyncYield",
            Self::ThreadSuspend => "threadSuspend",
            Self::ThreadSuspendThenResume => "threadSuspendThenResume",
            Self::ThreadSuspendThenPromote => "threadSuspendThenPromote",
            Self::ThreadYieldThenResume => "threadYieldThenResume",
            Self::ThreadYieldThenPromote => "threadYieldThenPromote",
            Self::ThreadIndex => "threadIndex",
            Self::ThreadNewIndirect => "threadNewIndirect",
            Self::ThreadResumeLater => "threadResumeLater",
            Self::UnpackCallbackResult => "unpackCallbackResult",
            Self::DriverLoop => "_driverLoop",
            Self::LowerImport => "_lowerImport",
            Self::LowerImportBackwardsCompat => "_lowerImportBackwardsCompat",
            Self::LowerSyncImport => "_lowerSyncImport",
            Self::GuardSyncRealloc => "_guardSyncRealloc",
            Self::EnterSymmetricSyncGuestCall => "_symmetricSyncGuestCallEnter",
            Self::ExitSymmetricSyncGuestCall => "_symmetricSyncGuestCallExit",
            Self::SymmetricSyncGuestCallStack => "SYMMETRIC_SYNC_GUEST_CALL_STACK",
            Self::StartExportTask => "_startExportTask",
            Self::EnterSyncExportTask => "_enterSyncExportTask",
            Self::ExitExportTask => "_exitExportTask",
            Self::FailExportTask => "_failExportTask",
        }
    }

    /// Render an intrinsic to a string
    pub fn render(&self, output: &mut Source, render_args: &RenderIntrinsicsArgs<'_>) {
        match self {
            Self::CurrentTaskMayBlock => {
                let var_name = self.name();
                uwriteln!(
                    output,
                    r#"
                      const {var_name} = typeof WebAssembly !== 'undefined' ? new WebAssembly.Global({{ value: 'i32', mutable: true }}, 0) : false;
                    "#
                );
            }

            Self::AsyncBlockingCallDepth => {
                let var_name = self.name();
                uwriteln!(
                    output,
                    r#"
                      const {var_name} = typeof WebAssembly !== 'undefined' ? new WebAssembly.Global({{ value: 'i32', mutable: true }}, 0) : {{ value: 0 }};
                    "#
                );
            }

            Self::GlobalAsyncCurrentTaskMap => {
                let var_name = render_args.require_intrinsic(Self::GlobalAsyncCurrentTaskMap);
                output.push_str(&format!("const {var_name} = new Map();\n"));
            }

            Self::GlobalAsyncCurrentTaskIds => {
                output.push_str(&format!("const {var_name} = [];\n", var_name = self.name(),));
            }

            Self::GlobalAsyncCurrentComponentIdxs => {
                output.push_str(&format!("const {var_name} = [];\n", var_name = self.name(),));
            }

            Self::AsyncBlockedConstant => {
                let name = render_args.require_intrinsic(Self::AsyncBlockedConstant);
                output.push_str(&format!("const {name} = 0xFFFF_FFFF;"));
            }

            Self::ContextSlotAccessor => {
                let context_slot_accessor_fn =
                    render_args.require_intrinsic(Self::ContextSlotAccessor);
                let context_get_fn = render_args.require_intrinsic(Self::ContextGet);
                let context_set_fn = render_args.require_intrinsic(Self::ContextSet);

                uwriteln!(
                    output,
                    r#"
                      function {context_slot_accessor_fn}(ctx, operation) {{
                          return operation === 'get'
                              ? {context_get_fn}.bind(null, ctx)
                              : {context_set_fn}.bind(null, ctx);
                      }}
                    "#
                );
            }

            Self::GuardCannotLeave => {
                let guard_cannot_leave_fn = render_args.require_intrinsic(Self::GuardCannotLeave);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let registers = render_args.require_intrinsic(Intrinsic::GlobalCurrentThreadMeta);

                uwriteln!(
                    output,
                    r#"
                      function {guard_cannot_leave_fn}(componentIdx, fn, freshContextSlots = false) {{
                          return (...args) => {{
                              const state = {get_or_create_async_state_fn}componentIdx);
                              const previousMayLeave = state.mayLeave;

                              // A function which may not leave its component instance cannot
                              // suspend, so it has finished by the time the call returns, even
                              // where the call yields a promise.
                              state.mayLeave = false;
                              if (freshContextSlots) {{ {registers}.freshContextSlots = [0, 0]; }}
                              try {{
                                  return fn(...args);
                              }} finally {{
                                  if (freshContextSlots) {{ {registers}.freshContextSlots = undefined; }}
                                  state.mayLeave = previousMayLeave;
                              }}
                          }};
                      }}
                    "#
                );
            }

            Self::ContextSet => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let context_set_fn = render_args.require_intrinsic(Self::ContextSet);
                let type_check_i32 = render_args.require_intrinsic(Intrinsic::TypeCheckValidI32);
                let active_slots = render_active_context_slots(render_args, "set");

                uwriteln!(
                    output,
                    r#"
                      function {context_set_fn}(ctx, value) {{
                          const {{ slot }} = ctx;
                          if (slot === undefined) {{ throw new TypeError("missing slot"); }}
                          if (!({type_check_i32}(value))) {{ throw new Error('invalid value for context set (not valid i32)'); }}
                          {active_slots}
                          {debug_log_fn}('[{context_set_fn}()] args', {{ slot, value, storage, componentIdx: ctx.componentIdx }});

                          if (slot < 0 || slot >= storage.length) {{ throw new Error('invalid slot for current thread'); }}
                          storage[slot] = value;
                      }}
                    "#
                );
            }

            Self::ContextGet => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let context_get_fn = render_args.require_intrinsic(Self::ContextGet);
                let active_slots = render_active_context_slots(render_args, "get");

                uwriteln!(
                    output,
                    r#"
                      function {context_get_fn}(ctx) {{
                          const {{ slot }} = ctx;
                          if (slot === undefined) {{ throw new TypeError("missing slot"); }}
                          {active_slots}
                          {debug_log_fn}('[{context_get_fn}()] args', {{ slot, storage, componentIdx: ctx.componentIdx }});

                          if (slot < 0 || slot >= storage.length) {{ throw new Error('invalid slot for current thread'); }}
                          return storage[slot];
                      }}
                    "#
                );
            }

            // Equivalent of `task.return`
            Self::TaskReturn => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let task_return_fn = render_args.require_intrinsic(Self::TaskReturn);
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);
                let current_task_get_fn = render_args.require_intrinsic(Self::GetCurrentTask);
                let with_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::WithGlobalCurrentThreadMetaFn);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );

                output.push_str(&format!(r#"
                    function {task_return_fn}(ctx) {{
                        const {{
                            componentIdx,
                            getMemoryFn,
                            memoryIdx,
                            callbackFnIdx,
                            liftFns,
                            lowerFns,
                            stringEncoding,
                        }} = ctx;
                        const params = [...arguments].slice(1);
                        const memory = getMemoryFn();
                        let useDirectParams = ctx.useDirectParams;

                        const {{ taskID }} = {get_global_current_thread_meta_fn}componentIdx);

                        const taskMeta = {current_task_get_fn}(componentIdx, taskID);
                        if (!taskMeta) {{ throw new Error('failed to retrieve current task metadata'); }}

                        const task = taskMeta.task;
                        if (!task) {{ throw new Error('invalid/missing current task in metadata'); }}

                        // Canonical ABI `canon_task_return` and `Task.return_`: every check runs
                        // before any result is delivered to the caller.
                        if (!{get_or_create_async_state_fn}componentIdx).mayLeave) {{
                            throw new {runtime_error_class}('cannot leave component instance');
                        }}
                        // JSPI wrapping does not change the canonical lift option.
                        if (!task.calleeIsAsync()) {{
                            throw new {runtime_error_class}('task.return requires an async canonical lift');
                        }}
                        const expectedResultType = task.returnResultTypeIdx();
                        if (expectedResultType !== null && ctx.resultTypeIdx !== undefined && ctx.resultTypeIdx !== expectedResultType) {{
                            throw new {runtime_error_class}('task.return result type does not match the function type');
                        }}
                        // `LiftOptions.equal` compares memories as instances: different indices
                        // may name the same memory. A `task.return` naming no memory is accepted,
                        // as the component-model tests (`async/big-interleaving-test.wast`) expect.
                        const liftMemory = task.getLiftMemory();
                        if (memory != null && liftMemory !== undefined && memory !== liftMemory) {{
                            {debug_log_fn}("[{task_return_fn}()] mismatched memories", {{ memoryIdx, liftMemory }});
                            throw new {runtime_error_class}('task.return memory does not match the lift memory');
                        }}
                        const expectedStringEncoding = task.getReturnStringEncoding();
                        if (expectedStringEncoding && stringEncoding && expectedStringEncoding !== stringEncoding) {{
                            throw new {runtime_error_class}(
                                `task.return string encoding [${{stringEncoding}}] does not match task [${{expectedStringEncoding}}]`,
                            );
                        }}
                        if (task.isResolvedState()) {{
                            throw task.isErrored() ?? new {runtime_error_class}({TASK_ALREADY_RESOLVED:?});
                        }}
                        task.validateResourceBorrowScope();

                        {debug_log_fn}('[{task_return_fn}()] args', {{
                            componentIdx,
                            taskID: task.id(),
                            subtaskID: task.getParentSubtask()?.id(),
                            callbackFnIdx,
                            memoryIdx,
                            liftFns,
                            lowerFns,
                            params,
                        }});

                        // If we are in a subtask, and have a fused helper function provided to use
                        // via PrepareCall, we can use that function rather than performing lifting manually.
                        //
                        // See also documentation on `HostIntrinsic::PrepareCall`
                        const subtaskCallMetadata = task.getParentSubtask()?.getCallMetadata();
                        if (subtaskCallMetadata?.returnFn && !subtaskCallMetadata.returnFnCalled) {{
                            {debug_log_fn}('[{task_return_fn}()] calling return fn on subtask', {{
                                componentIdx,
                                taskID: task.id(),
                                subtaskID: task.getParentSubtask()?.id(),
                                returnFnParams: [...params, subtaskCallMetadata.resultPtr],
                            }});
                            const callerTask = task.getParentSubtask().getParentTask();
                            const res = {with_global_current_thread_meta_fn}{{
                                taskID: callerTask.id(),
                                threadID: subtaskCallMetadata.callerThreadID,
                                componentIdx: callerTask.componentIdx(),
                                fn: () => subtaskCallMetadata.returnFn.apply(null, [...params, subtaskCallMetadata.resultPtr]),
                            }});
                            // For sync-lowered calls the fused [return-call] helper returns
                            // the lowering's flat result directly; stash it for
                            // _syncStartCall to return to the blocked caller.
                            subtaskCallMetadata.returnFnResult = res;
                            subtaskCallMetadata.returnFnCalled = true;
                            task.resolve([]);
                            return;
                        }}

                        task.callbackFnIdx = callbackFnIdx;

                        if (!memory && liftFns.length > 4) {{
                            {debug_log_fn}("[{task_return_fn}()] memory not present for max async flat lifts");
                            throw new Error('memory must be present if more than max async flat lifts are performed');
                        }}

                        let liftCtx = {{ memory, useDirectParams, params, componentIdx, stringEncoding }};
                        if (!useDirectParams) {{
                            if (!memory) {{
                                {debug_log_fn}('missing memory despite indirect param usage', {{ useDirectParams, liftCtx, ctx }});
                                throw new Error('missing memory despite indirect param usage');
                            }}
                            liftCtx.storagePtr = params[0] >>> 0;
                            liftCtx.storageLen = params[1];
                        }}

                        const liftedResults = [];
                        {debug_log_fn}('[{task_return_fn}()] lifting results out of memory', {{ liftCtx }});
                        for (const liftFn of liftFns) {{
                            if (liftCtx.storageLen !== undefined && liftCtx.storageLen <= 0) {{
                                {debug_log_fn}(`[{task_return_fn}()] ran out of range while writing storageLen = [${{liftCtx.storageLen}}]`);
                                throw new Error('ran out of storage while writing');
                            }}
                            const [ val, newLiftCtx ] = liftFn(liftCtx);
                            liftCtx = newLiftCtx;
                            liftedResults.push(val);
                        }}

                        task.resolve(liftedResults);
                    }}
                "#));
            }

            Self::SubtaskDrop => {
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                let subtask_class = render_args.require_intrinsic(Self::AsyncSubtaskClass);
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let subtask_drop_fn = render_args.require_intrinsic(Self::SubtaskDrop);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                uwriteln!(
                    output,
                    r#"
                    function {subtask_drop_fn}(componentIdx, subtaskWaitableRep) {{
                        {debug_log_fn}('[{subtask_drop_fn}()] args', {{ componentIdx, subtaskWaitableRep }});

                        const cstate = {get_or_create_async_state_fn}componentIdx);
                        if (!cstate.mayLeave) {{ throw new {runtime_error_class}('component is not marked as may leave, cannot drop subtask'); }}

                        const subtask = cstate.handles.get(subtaskWaitableRep);
                        if (!(subtask instanceof {subtask_class})) {{
                            throw new {runtime_error_class}('invalid subtask handle for drop');
                        }}

                        cstate.handles.remove(subtaskWaitableRep);
                        subtask.drop();
                    }}
                "#
                );
            }

            // The suspend and yield built-ins never deliver cancellation and always
            // return 0 (Canonical ABI `canon_thread_suspend`, `canon_thread_yield` and
            // their `-then-resume` and `-then-promote` forms): cancellation reaches a
            // task only through its callback event loop.
            Self::ThreadYield => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let thread_yield_fn = self.name();
                let current_thread_or_throw_fn =
                    render_args.require_intrinsic(Self::CurrentThreadOrThrow);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                output.push_str(&format!(
                    "
                    function {thread_yield_fn}(ctx) {{
                        {debug_log_fn}('[{thread_yield_fn}()] args', {{ ctx }});
                        const {{ componentIdx }} = ctx;
                        const {{ thread, task }} = {current_thread_or_throw_fn}(componentIdx);

                        // A nonblocking task cannot suspend its Wasm stack. The
                        // Canonical ABI permits yield to complete without scheduling
                        // another thread, so take that synchronous fast path here.
                        if (!task.mayBlock()) {{
                            {get_or_create_async_state_fn}componentIdx).runTickLoop();
                            return 0;
                        }}

                        // A canonical thread.yield must give the scheduler a chance to
                        // run other work before reporting NOT_CANCELLED. Unlike an
                        // ordinary ready wait, it cannot take the immediate-completion
                        // shortcut.
                        return thread.suspend({{
                            // Cancellation is delivered only while an implicit
                            // callback thread is parked in its event loop.
                            cancellable: false,
                            readyFn: () => true,
                        }}).then(() => 0);
                    }}
                "
                ));
            }

            // Thread indices are scoped to the component instance. The ambient
            // thread-meta register already stores the current thread's index.
            Self::ThreadIndex => {
                let thread_index_fn = self.name();
                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);
                output.push_str(&format!(
                    "
                    function {thread_index_fn}(componentIdx) {{
                        const meta = {get_global_current_thread_meta_fn}componentIdx);
                        if (!meta) {{ throw new Error('missing/incomplete global current thread meta for component idx [' + componentIdx + ']'); }}
                        return meta.threadID;
                    }}
                    "
                ))
            }

            // Suspends the current thread until something else explicitly
            // targets it via `thread.resume-later` -- unlike `thread.yield`,
            // it is never spontaneously ready on its own.
            Self::ThreadSuspend => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let thread_suspend_fn = self.name();
                let current_thread_or_throw_fn =
                    render_args.require_intrinsic(Self::CurrentThreadOrThrow);
                output.push_str(&format!(
                    "
                    async function {thread_suspend_fn}(ctx) {{
                        {debug_log_fn}('[{thread_suspend_fn}()] args', {{ ctx }});
                        const {{ componentIdx }} = ctx;
                        const {{ thread }} = {current_thread_or_throw_fn}(componentIdx);

                        await thread.suspend({{
                            cancellable: false,
                            suspended: true,
                            readyFn: () => false,
                        }});
                        return 0;
                    }}
                "
                ));
            }

            // Implements `thread.new-indirect`: creates a new thread on the
            // *current* task whose body is the function at `startFuncIdx` in
            // the given table, and whose signature is always
            // `(context: i32) -> ()`.
            //
            // Per the canonical ABI, a freshly created thread starts out
            // *suspended* (not running) -- Core Wasm must separately call
            // `thread.resume-later` (or another `thread.*` builtin) to make
            // it actually run. So this registers the thread as suspended
            // immediately, with `onResume` wired to kick off its body; it
            // does not run anything itself.
            //
            // The returned id is allocated from the component instance's thread
            // table, so it can be targeted by another task in that instance.
            //
            // An out-of-range or uninitialized table index is a trap (the
            // trampoline is installed under `guardTrap`, so the trap is also
            // recorded against the instance).
            Self::ThreadNewIndirect => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let thread_new_indirect_fn = self.name();
                let current_thread_or_throw_fn =
                    render_args.require_intrinsic(Self::CurrentThreadOrThrow);
                let thread_class = render_args.require_intrinsic(Self::AsyncThreadClass);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                output.push_str(&format!(
                    "
                    // Component validation requires the start type to be (func (param i32)).
                    // Import matching checks a Wasm function's actual type without running it.
                    const {thread_new_indirect_fn}TypeCheck = new WebAssembly.Module(new Uint8Array([
                        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
                        0x01, 0x05, 0x01, 0x60, 0x01, 0x7f, 0x00,
                        0x02, 0x06, 0x01, 0x00, 0x01, 0x66, 0x00, 0x00,
                    ]));
                    const {thread_new_indirect_fn}Checked = new WeakSet();
                    function {thread_new_indirect_fn}(ctx, startFuncIdx, context) {{
                        const {{ componentIdx, getStartFuncTableFn }} = ctx;
                        {debug_log_fn}('[{thread_new_indirect_fn}()] args', {{ componentIdx, startFuncIdx, context }});

                        const table = getStartFuncTableFn();
                        if (!table) {{ throw new Error('missing start function table for thread.new-indirect'); }}

                        // (the index is a core i32; an out-of-range index traps like `call_indirect`)
                        const tableIdx = startFuncIdx >>> 0;
                        if (tableIdx >= table.length) {{
                            throw new {runtime_error_class}('thread.new-indirect: table index out of bounds');
                        }}
                        const startFuncRef = table.get(tableIdx);
                        if (typeof startFuncRef !== 'function') {{
                            throw new {runtime_error_class}('thread.new-indirect: uninitialized table element');
                        }}
                        if (!{thread_new_indirect_fn}Checked.has(startFuncRef)) {{
                            try {{
                                new WebAssembly.Instance({thread_new_indirect_fn}TypeCheck, {{ '': {{ f: startFuncRef }} }});
                            }} catch (err) {{
                                if (!(err instanceof WebAssembly.LinkError)) {{ throw err; }}
                                throw new {runtime_error_class}('thread.new-indirect: start function type mismatch');
                            }}
                            {thread_new_indirect_fn}Checked.add(startFuncRef);
                        }}
                        const promisingStartFuncRef = WebAssembly.promising(startFuncRef);

                        const {{ task }} = {current_thread_or_throw_fn}(componentIdx);

                        const newThread = task.addThread(new {thread_class}({{
                            componentIdx,
                            task,
                            startFn: () => promisingStartFuncRef(context),
                        }}));

                        // Suspended, not ready: only an explicit `thread.resume-later`
                        // (never the tick loop's own readiness polling) may wake it.
                        {get_or_create_async_state_fn}componentIdx).suspendThread({{
                            thread: newThread,
                            cancellable: false,
                            suspended: true,
                            readyFn: () => false,
                            onResume: () => newThread.start(),
                        }});

                        return newThread.id();
                    }}
                "
                ));
            }

            // Implements `thread.resume-later`: marks a suspended thread of this
            // component instance ready to run. An index that names no live thread,
            // or a thread that is not suspended, traps (the trampoline is installed
            // under `guardTrap`, so the trap is also recorded against the instance).
            Self::ThreadResumeLater => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let thread_resume_later_fn = self.name();
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                output.push_str(&format!(
                    "
                    function {thread_resume_later_fn}(ctx, threadHandle) {{
                        const {{ componentIdx }} = ctx;
                        {debug_log_fn}('[{thread_resume_later_fn}()] args', {{ componentIdx, threadHandle }});

                        const cstate = {get_or_create_async_state_fn}componentIdx);
                        if (!cstate) {{ throw new Error(`missing async state for component idx [${{componentIdx}}]`); }}
                        const thread = threadHandle === 0 ? undefined : cstate.threads.get(threadHandle >>> 0);
                        if (!thread) {{
                            throw new {runtime_error_class}(`unknown handle index ${{threadHandle >>> 0}}`);
                        }}

                        if (!cstate.markThreadReady(thread)) {{
                            throw new {runtime_error_class}(`thread [${{threadHandle >>> 0}}] is not suspended, cannot resume-later`);
                        }}
                    }}
                "
                ));
            }

            // Implements `thread.suspend-then-resume`/`thread.yield-then-resume`:
            // switches to `other` (which must already be suspended), leaving
            // the current thread suspended (resume variant) or ready (yield
            // variant). Register the current suspension before resuming the
            // target so its continuation cannot race ahead and observe this
            // thread as still running.
            Self::ThreadSuspendThenResume | Self::ThreadYieldThenResume => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let fn_name = self.name();
                let current_thread_or_throw_fn =
                    render_args.require_intrinsic(Self::CurrentThreadOrThrow);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                // The resume variant leaves self merely suspended (only an
                // explicit resume-later/suspend-then-resume/promote wakes it);
                // the yield variant leaves self ready, same as plain `thread.yield`.
                let (self_ready_fn, self_suspended) = match self {
                    Self::ThreadYieldThenResume => ("() => true", false),
                    Self::ThreadSuspendThenResume => ("() => false", true),
                    _ => unreachable!(),
                };
                output.push_str(&format!(
                    "
                    function {fn_name}(ctx, threadIdx) {{
                        const {{ componentIdx }} = ctx;
                        {debug_log_fn}('[{fn_name}()] args', {{ componentIdx, threadIdx }});
                        const {{ thread }} = {current_thread_or_throw_fn}(componentIdx);

                        const cstate = {get_or_create_async_state_fn}componentIdx);
                        const other = threadIdx === 0 ? undefined : cstate.threads.get(threadIdx >>> 0);
                        if (!other || other === thread || !cstate.isThreadSuspended(other)) {{
                            throw new {runtime_error_class}('cannot resume thread which is not suspended');
                        }}

                        const suspension = thread.suspend({{
                            cancellable: false,
                            suspended: {self_suspended},
                            readyFn: {self_ready_fn},
                            switching: true,
                        }});
                        cstate.resumeThread(other);

                        return suspension.then(() => 0);
                    }}
                "
                ));
            }

            // Implements `thread.suspend-then-promote`/`thread.yield-then-promote`:
            // if `other` is currently suspended *and* ready (its readiness
            // condition is already met, just not yet picked up by the tick
            // loop), switch to it exactly like the `*-then-resume` builtins
            // above; otherwise ignore `other` entirely and fall back to a
            // plain `thread.suspend`/`thread.yield`.
            Self::ThreadSuspendThenPromote | Self::ThreadYieldThenPromote => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let fn_name = self.name();
                let current_thread_or_throw_fn =
                    render_args.require_intrinsic(Self::CurrentThreadOrThrow);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                let fallback_fn = match self {
                    Self::ThreadSuspendThenPromote => {
                        render_args.require_intrinsic(Self::ThreadSuspend)
                    }
                    _ => render_args.require_intrinsic(Self::ThreadYield),
                };
                let self_ready_fn = match self {
                    Self::ThreadSuspendThenPromote => "() => false",
                    _ => "() => true",
                };
                let self_suspended = matches!(self, Self::ThreadSuspendThenPromote);
                output.push_str(&format!(
                    "
                    function {fn_name}(ctx, threadIdx) {{
                        const {{ componentIdx }} = ctx;
                        {debug_log_fn}('[{fn_name}()] args', {{ componentIdx, threadIdx }});
                        const {{ thread }} = {current_thread_or_throw_fn}(componentIdx);

                        const cstate = {get_or_create_async_state_fn}componentIdx);
                        const other = threadIdx === 0 ? undefined : cstate.threads.get(threadIdx >>> 0);
                        // An index that names no live thread traps; so does a self
                        // switch (the same check as the `*-then-resume` built-ins).
                        if (!other) {{
                            throw new {runtime_error_class}('invalid thread handle');
                        }}
                        if (other === thread) {{
                            throw new {runtime_error_class}('cannot resume thread which is not suspended');
                        }}

                        if (cstate.isThreadReady(other)) {{
                            const suspension = thread.suspend({{
                                cancellable: false,
                                suspended: {self_suspended},
                                readyFn: {self_ready_fn},
                                switching: true,
                            }});
                            cstate.resumeThread(other);
                            return suspension.then(() => 0);
                        }}

                        return {fallback_fn}(ctx);
                    }}
                "
                ));
            }
            Self::SubtaskCancel => {
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let subtask_cancel_fn = render_args.require_intrinsic(Self::SubtaskCancel);
                let subtask_class = render_args.require_intrinsic(Self::AsyncSubtaskClass);
                let current_task_get_fn = render_args.require_intrinsic(Self::GetCurrentTask);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);

                // Implements `canon subtask.cancel` -- the *supertask*-side request to
                // cancel a pending subtask (in contrast to `canon task.cancel`, which is
                // the *callee*-side acknowledgement that cancellation was delivered).
                //
                // See: https://github.com/WebAssembly/component-model/blob/main/design/mvp/CanonicalABI.md#-canon-subtaskcancel
                output.push_str(&format!("
                    function {subtask_cancel_fn}(componentIdx, isAsync, subtaskRep, slowOnly = false) {{
                        {debug_log_fn}('[{subtask_cancel_fn}()] args', {{ componentIdx, isAsync, subtaskRep }});

                        const state = {get_or_create_async_state_fn}componentIdx);
                        if (!state.mayLeave) {{ throw new {runtime_error_class}('component instance is not marked as may leave, cannot cancel subtask'); }}

                        const subtask = state.handles.get(subtaskRep);
                        if (!(subtask instanceof {subtask_class})) {{
                            throw new {runtime_error_class}('missing/invalid subtask [' + subtaskRep + '] specified for cancel in component instance');
                        }}
                        if (subtask.resolveDelivered()) {{
                            throw new {runtime_error_class}('`subtask.cancel` called after terminal status delivered');
                        }}
                        // Even an async cancel claims the resolution event, which a waitable set could otherwise take.
                        if (subtask.getWaitable().isInSet()) {{
                            throw new {runtime_error_class}({WAITABLE_SYNC_IN_SET:?});
                        }}

                        const finishCancel = () => {{
                            // Consume the subtask's pending resolution event (which also marks the
                            // resolution as delivered), then hand the final state back to core wasm.
                            // Legal states here: RETURNED, CANCELLED_BEFORE_STARTED, CANCELLED_BEFORE_RETURNED.
                            if (subtask.hasPendingEvent()) {{ subtask.getPendingEvent(); }}
                            if (!subtask.resolveDelivered()) {{ subtask.deliverResolve(); }}

                            return subtask.getStateNumber();
                        }};

                        // Block the current task until the subtask resolves, as its synchronous waiter.
                        const waitForResolve = (task) => {{
                            const waitable = subtask.getWaitable();
                            waitable.setSyncWaiter(true);
                            return task.waitUntil({{
                                cancellable: false,
                                readyFn: () => subtask.isResolved(),
                            }}).finally(() => waitable.setSyncWaiter(false)).then(finishCancel);
                        }};

                        if (subtask.cancellationRequested()) {{
                            if (!slowOnly) {{
                                throw new {runtime_error_class}('cancellation has already been requested for this subtask');
                            }}
                            if (subtask.isResolved()) {{ return finishCancel(); }}

                            if (subtask.cancelProgress) {{
                                const progress = subtask.cancelProgress;
                                subtask.cancelProgress = null;
                                return progress.then(() => {{
                                    if (subtask.isResolved()) {{ return finishCancel(); }}
                                    if (isAsync) {{ return 0xFFFFFFFF; }}
                                    const {{ taskID }} = {get_global_current_thread_meta_fn}componentIdx);
                                    const taskMeta = {current_task_get_fn}(componentIdx, taskID);
                                    if (!taskMeta || !taskMeta.task) {{ throw new Error('invalid/missing async task'); }}
                                    return waitForResolve(taskMeta.task);
                                }});
                            }}

                            const {{ taskID }} = {get_global_current_thread_meta_fn}componentIdx);
                            const taskMeta = {current_task_get_fn}(componentIdx, taskID);
                            if (!taskMeta || !taskMeta.task) {{ throw new Error('invalid/missing async task'); }}
                            return waitForResolve(taskMeta.task);
                        }}

                        let cancellationWillCompleteAsync = false;

                        if (!subtask.isResolved()) {{
                            const childTask = subtask.getChildTask();
                            subtask.requestCancellation();

                            if (!subtask.isResolved()) {{
                                // Cancellation may resume only the cancelled task's
                                // implicit callback thread, and only while that thread is
                                // parked cancellably in its event loop. No other ready
                                // thread in the component instance may run here.
                                if (childTask?.hasCallback()) {{
                                    const childState = {get_or_create_async_state_fn}childTask.componentIdx());
                                    if (childState.suspendedTaskCancellable(childTask.id()) &&
                                        childState.suspendedTaskReady(childTask.id())) {{
                                        const progress = childTask.waitForProgress();
                                        if (!childState.resumeTaskByID(childTask.id())) {{
                                            throw new Error('failed to resume cancelled callback task');
                                        }}
                                        cancellationWillCompleteAsync = true;
                                        subtask.cancelProgress = progress;
                                    }}
                                }}
                            }}

                            if (!subtask.isResolved()) {{
                                // The resumed callee blocked again: async-lowered cancels
                                // report BLOCKED (resolution will arrive via a later SUBTASK event),
                                // while sync-lowered cancels block the current task until the
                                // subtask resolves.
                                if (isAsync) {{
                                    // -1 is the canonical BLOCKED status. -2 is an
                                    // internal signal consumed by the conditional JSPI
                                    // trampoline when a cancellable child was resumed but
                                    // its suspended Wasm stack must finish in a microtask.
                                    return cancellationWillCompleteAsync ? 0xFFFFFFFE : 0xFFFFFFFF;
                                }}

                                // The fast half of the conditional JSPI trampoline
                                // cannot return a Promise. Signal that the slow,
                                // suspending half must finish the synchronous cancel.
                                if (!slowOnly) {{ return 0xFFFFFFFE; }}

                                const {{ taskID }} = {get_global_current_thread_meta_fn}componentIdx);
                                const taskMeta = {current_task_get_fn}(componentIdx, taskID);
                                if (!taskMeta || !taskMeta.task) {{ throw new Error('invalid/missing async task'); }}
                                return waitForResolve(taskMeta.task);
                            }}
                        }}

                        return finishCancel();
                    }}
                "));
            }

            Self::TaskCancel => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let task_cancel_fn = render_args.require_intrinsic(Self::TaskCancel);
                let current_task_get_fn = render_args.require_intrinsic(Self::GetCurrentTask);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);

                output.push_str(&format!("
                    function {task_cancel_fn}(componentIdx) {{
                        {debug_log_fn}('[{task_cancel_fn}()] args', {{ componentIdx }});

                        const state = {get_or_create_async_state_fn}componentIdx);
                        if (!state.mayLeave) {{
                            throw new {runtime_error_class}('component instance is not marked as may leave, cannot be cancelled');
                        }}

                        const {{ taskID }} = {get_global_current_thread_meta_fn}componentIdx);

                        const taskMeta = {current_task_get_fn}(componentIdx, taskID);
                        if (!taskMeta) {{ throw new Error('invalid/missing async task meta'); }}

                        const task = taskMeta.task;
                        if (!task) {{ throw new Error('invalid/missing async task'); }}

                        // Canonical ABI `canon_task_cancel`: only an async-lifted task can be cancelled.
                        if (!task.calleeIsAsync()) {{
                            throw new {runtime_error_class}('task.cancel requires an async canonical lift');
                        }}

                        task.cancel();
                    }}
                "));
            }

            Self::CreateNewCurrentImplicitThread => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let task_class = render_args.require_intrinsic(Self::AsyncTaskClass);
                let thread_class = render_args.require_intrinsic(Self::AsyncThreadClass);
                let global_task_map =
                    render_args.require_intrinsic(Self::GlobalAsyncCurrentTaskMap);
                let task_id_globals =
                    render_args.require_intrinsic(Self::GlobalAsyncCurrentTaskIds);
                let component_idx_globals =
                    render_args.require_intrinsic(Self::GlobalAsyncCurrentComponentIdxs);

                output.push_str(&format!(
                    r#"
                    function {fn_name}(args) {{
                        {debug_log_fn}('[{fn_name}()] args', args);
                        const {{
                            componentIdx,
                            isAsync,
                            isManualAsync,
                            preserveFutureResult,
                            entryFnName,
                            parentSubtaskID,
                            callbackFnName,
                            getCallbackFn,
                            getParamsFn,
                            stringEncoding,
                            errHandling,
                            getCalleeParamsFn,
                            resultPtr,
                            callingWasmExport,
                            indexOnEntry,
                        }} = args;
                        if (componentIdx === undefined || componentIdx === null) {{
                            throw new Error('missing/invalid component instance index while starting task');
                        }}
                        let taskMetas = {global_task_map}.get(componentIdx);
                        const callbackFn = getCallbackFn ? getCallbackFn() : null;

                        const newTask = new {task_class}({{
                            componentIdx,
                            isAsync,
                            isManualAsync,
                            preserveFutureResult,
                            entryFnName,
                            callbackFn,
                            callbackFnName,
                            stringEncoding,
                            getCalleeParamsFn,
                            resultPtr,
                            errHandling,
                            callingWasmExport,
                        }});

                        const newTaskID = newTask.id();
                        const newTaskMeta = {{ id: newTaskID, componentIdx, task: newTask }};

                        // Every task starts with a single implicit thread, registered
                        // the same way as explicitly spawned ones (`thread.new-indirect`):
                        // `addThread` assigns its real, instance-scoped id, unless the
                        // thread is to be indexed once the task enters.
                        const newThread = newTask.addThread(new {thread_class}({{
                            componentIdx,
                            task: newTask,
                        }}), {{ indexOnEntry }});
                        const newThreadID = newThread.id();

                        // NOTE: do not track host tasks
                        {task_id_globals}.push(newTaskID);
                        {component_idx_globals}.push(componentIdx);

                        if (!taskMetas) {{
                            taskMetas = [newTaskMeta];
                            {global_task_map}.set(componentIdx, [newTaskMeta]);
                        }} else {{
                            taskMetas.push(newTaskMeta);
                        }}

                        return {{ task: newTask, thread: newThread, taskID: newTaskID, threadID: newThreadID }};
                    }}
                "#,
                    fn_name = self.name(),
                ));
            }

            // Debug log for this is disabled since it is fairly noisy
            Self::GetCurrentTask => {
                let global_task_map =
                    render_args.require_intrinsic(Self::GlobalAsyncCurrentTaskMap);
                let current_component_idx_globals = render_args
                    .require_intrinsic(AsyncTaskIntrinsic::GlobalAsyncCurrentComponentIdxs);
                let global_current_thread_meta_obj =
                    render_args.require_intrinsic(Intrinsic::GlobalCurrentThreadMeta);
                output.push_str(&format!(
                    r#"
                    function {fn_name}(componentIdx, taskID) {{
                        let usedGlobal = false;
                        if (componentIdx === undefined || componentIdx === null) {{
                            throw new Error('missing component idx'); // TODO(fix)
                            // componentIdx = {current_component_idx_globals}.at(-1);
                            // usedGlobal = true;
                        }}

                        const taskMetas = {global_task_map}.get(componentIdx);
                        if (taskMetas === undefined || taskMetas.length === 0) {{ return undefined; }}

                        if (taskID) {{
                            return taskMetas.find(meta => meta.task.id() === taskID);
                        }}

                        // The task whose guest code is running is the one the metadata
                        // wrappers record for the component (and restore when a suspended
                        // stack resumes). The component's most recently created task may
                        // be another one, e.g. a prepared callee that has not entered yet
                        // while an earlier task of the component is suspended.
                        const current = {global_current_thread_meta_obj}[componentIdx];
                        if (current && current.taskID !== undefined) {{
                            const currentMeta = taskMetas.find(meta => meta.task.id() === current.taskID);
                            if (currentMeta) {{ return currentMeta; }}
                        }}

                        const taskMeta = taskMetas[taskMetas.length - 1];
                        if (!taskMeta || !taskMeta.task) {{ return undefined; }}

                        return taskMeta;
                    }}
                "#,
                    fn_name = self.name(),
                ));
            }

            // Looks up a thread by its component-instance-scoped id (the
            // canonical ABI's `inst.threads.get(i)`) -- *not* scoped through
            // any particular task, since threads are addressed instance-wide.
            Self::GetCurrentThread => {
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                output.push_str(&format!(
                    r#"
                    function {fn_name}(componentIdx, threadID, taskID) {{
                        // Host (-1) tasks have no component instance, and so no thread table.
                        if (componentIdx === -1) {{ return undefined; }}
                        if (threadID === undefined || threadID === null || threadID === 0) {{ return undefined; }}

                        const cstate = {get_or_create_async_state_fn}componentIdx);
                        const thread = cstate.threads.get(threadID);
                        if (!thread) {{ return undefined; }}

                        // Thread indices are recycled once a thread exits (the thread table
                        // reuses freed slots) but task ids never are. A register that still
                        // names an exited thread, e.g. during a post-return that runs after
                        // its task exited, must not resolve to whichever newer thread took
                        // the slot; callers then fall back as for a missing thread.
                        if (taskID !== undefined && thread.taskID() !== taskID) {{ return undefined; }}

                        return {{ id: threadID, componentIdx, taskID: thread.taskID(), task: thread.task(), thread }};
                    }}
                "#,
                    fn_name = self.name(),
                ));
            }

            // The prologue shared by every `thread.*` built-in: the thread whose
            // guest code is running is the one the component's ambient register
            // names. Missing or stale register contents are an internal error
            // here (the built-ins only run from guest code of a live thread).
            Self::CurrentThreadOrThrow => {
                let fn_name = self.name();
                let get_current_thread_fn = render_args.require_intrinsic(Self::GetCurrentThread);
                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);
                output.push_str(&format!(
                    r#"
                    function {fn_name}(componentIdx) {{
                        const meta = {get_global_current_thread_meta_fn}componentIdx);
                        if (!meta) {{
                            throw new Error(`missing/incomplete global current thread meta for component idx [${{componentIdx}}]`);
                        }}
                        const threadMeta = {get_current_thread_fn}(meta.componentIdx, meta.threadID, meta.taskID);
                        if (!threadMeta || !threadMeta.thread) {{
                            throw new Error(`invalid/missing async thread [${{meta.threadID}}] for component idx [${{componentIdx}}]`);
                        }}
                        return threadMeta;
                    }}
                "#
                ));
            }

            Self::ClearCurrentThread => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let fn_name = self.name();
                let global_task_map =
                    render_args.require_intrinsic(Self::GlobalAsyncCurrentTaskMap);
                let task_id_globals =
                    render_args.require_intrinsic(Self::GlobalAsyncCurrentTaskIds);
                let component_idx_globals =
                    render_args.require_intrinsic(Self::GlobalAsyncCurrentComponentIdxs);
                let check_idle_fn = render_args
                    .require_intrinsic(Intrinsic::Component(ComponentIntrinsic::CheckIdle));

                output.push_str(&format!(
                    r#"
                    function {fn_name}(componentIdx, taskID, opts = {{}}) {{
                        {debug_log_fn}('[{fn_name}()] args', {{ componentIdx, taskID }});

                        if (componentIdx === undefined || componentIdx === null) {{
                            throw new Error('missing/invalid component instance index while ending current task');
                        }}

                        const tasks = {global_task_map}.get(componentIdx);
                        if (!tasks || !Array.isArray(tasks)) {{
                            throw new Error('missing/invalid tasks for component instance while ending task');
                        }}
                        if (tasks.length == 0) {{
                            throw new Error(`no current tasks for component instance [${{componentIdx}}] while ending task`);
                        }}

                        const taskIdx = taskID === undefined
                            ? tasks.length - 1
                            : tasks.findIndex(meta => meta.id === taskID);
                        if (taskIdx === -1) {{ return; }}

                        const taskMeta = tasks[taskIdx];
                        if (!opts.preserveTask) {{
                            tasks.splice(taskIdx, 1);
                            {check_idle_fn}();
                        }}
                        const globalTaskIdx = {task_id_globals}.lastIndexOf(taskMeta.id);
                        if (globalTaskIdx !== -1) {{
                            {task_id_globals}.splice(globalTaskIdx, 1);
                            {component_idx_globals}.splice(globalTaskIdx, 1);
                        }}
                        return taskMeta.task;
                    }}
                "#,
                ));
            }

            Self::AsyncTaskClass => {
                let store = render_args
                    .require_intrinsic(Intrinsic::Component(ComponentIntrinsic::GlobalStoreTrap));
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let event_code_enum = render_args.require_intrinsic(Intrinsic::AsyncEventCodeEnum);
                let task_class = render_args.require_intrinsic(Self::AsyncTaskClass);
                let subtask_class = render_args.require_intrinsic(Self::AsyncSubtaskClass);
                let global_async_determinism =
                    render_args.require_intrinsic(Intrinsic::GlobalAsyncDeterminism);
                let coin_flip_fn = render_args.require_intrinsic(Intrinsic::CoinFlip);
                let waitable_class = render_args
                    .require_intrinsic(Intrinsic::Waitable(WaitableIntrinsic::WaitableClass));
                let clear_current_task_fn = render_args.require_intrinsic(Intrinsic::AsyncTask(
                    AsyncTaskIntrinsic::ClearCurrentThread,
                ));
                let with_global_current_thread_meta_async_fn = render_args
                    .intrinsic_call_prefix(Intrinsic::WithGlobalCurrentThreadMetaFnAsync);
                let with_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::WithGlobalCurrentThreadMetaFn);
                let promise_with_resolvers_fn =
                    render_args.require_intrinsic(Intrinsic::PromiseWithResolversPonyfill);
                let post_return_trap_fn = render_args.intrinsic_call_prefix(Intrinsic::Component(
                    ComponentIntrinsic::PostReturnTrap,
                ));
                let future_value_class = render_args.require_intrinsic(Intrinsic::AsyncFuture(
                    AsyncFutureIntrinsic::FutureValueClass,
                ));
                let resource_scope_counter = render_args.require_intrinsic(Intrinsic::Resource(
                    ResourceIntrinsic::ResourceScopeCounter,
                ));
                let resource_scope_tasks = render_args
                    .require_intrinsic(Intrinsic::Resource(ResourceIntrinsic::ResourceScopeTasks));
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);

                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);

                output.push_str(&format!(r#"
                    class {task_class} {{
                        static _ID = 0n;
                        // Ids for the implicit threads of host (-1) tasks, which have no
                        // component instance thread table (see `addThread`).
                        static _HOST_THREAD_ID = 0;

                        static State = {{
                            INITIAL: 'initial',
                            CANCELLED: 'cancelled',
                            CANCEL_PENDING: 'cancel-pending',
                            CANCEL_DELIVERED: 'cancel-delivered',
                            RESOLVED: 'resolved',
                        }}

                        static BlockResult = {{
                            CANCELLED: 'block.cancelled',
                            NOT_CANCELLED: 'block.not-cancelled',
                        }}

                        #id;
                        #componentIdx;
                        #state;
                        #isAsync;
                        #isManualAsync;
                        #callingWasmExport = true;
                        #lockFreeEntry = false;
                        #preserveFutureResult;
                        #entryFnName = null;

                        #onResolveHandlers = [];
                        #progressWaiters = [];
                        #completionPromise = null;
                        #completionValue;
                        #completionReady = false;
                        #settleCompletionPromise;
                        #rejected = false;

                        #exitPromise = null;
                        #onExitHandlers = [];

                        #memoryIdx = null;
                        #memory = null;
                        // The memory named by the task's lift, which a memory named by
                        // `task.return` must be: null if the lift names none, undefined if unknown.
                        #liftMemory = undefined;

                        #callbackFn = null;
                        #callbackFnName = null;

                        #postReturnFn = null;

                        #getCalleeParamsFn = null;
                        #calleeIsAsync = null;
                        #holdsEntrySlot = false;
                        #funcTypeIsAsync = false;
                        #syncCall = false;
                        #returnResultTypeIdx = null;

                        #stringEncoding = null;

                        #parentSubtask = null;

                        #errHandling;

                        #backpressurePromise;
                        #backpressureWaiters = 0n;

                        #returnLowerFns = null;

                        #resourceScopeId;
                        #resourceBorrowCount = 0;
                        #resourceLenders = [];
                        #resourceScopeExited = false;

                        #subtasks = [];

                        // Threads owned by this task, indexed by their task-scoped
                        // thread id (see AsyncThread -- index 0 is always the task's
                        // implicit thread, created alongside it).
                        #threads = [];

                        #entered = false;
                        #exited = false;
                        #errored = null;

                        cancelled = false;
                        cancelRequested = false;
                        alwaysTaskReturn = false;

                        returnCalls =  0;
                        tmpRetI64HighBits = 0|0;

                        constructor(opts) {{
                           this.#id = ++{task_class}._ID;
                           this.#resourceScopeId = ++{resource_scope_counter};
                           {resource_scope_tasks}.set(this.#resourceScopeId, this);

                           if (opts?.componentIdx === undefined) {{
                               throw new TypeError('missing component id during task creation');
                           }}
                           this.#componentIdx = opts.componentIdx;

                           this.#state = {task_class}.State.INITIAL;
                           this.#isAsync = opts?.isAsync ?? false;
                           this.#isManualAsync = opts?.isManualAsync ?? false;
                           this.#preserveFutureResult = opts?.preserveFutureResult ?? false;
                           this.#entryFnName = opts.entryFnName;
                           // Tasks that execute guest turns (export calls, fused
                           // callees) default to true; import-handler tasks pass false
                           // explicitly (they run host code nested inside the caller's
                           // already-locked turn).
                           this.#callingWasmExport = opts?.callingWasmExport !== false;

                           const {{
                               promise: completionPromise,
                               resolve: resolveCompletionPromise,
                               reject: rejectCompletionPromise,
                           }} = {promise_with_resolvers_fn}();
                           this.#completionPromise = completionPromise;
                           // A nested rejection can reach the root task while its Wasm
                           // entrypoint is still suspended, before the export wrapper awaits
                           // this promise. Mark it handled immediately while preserving the
                           // original rejected promise for the eventual caller. (`catch` would pass
                           // the result on, and passing on a returned future reads it.)
                           completionPromise.then(() => {{}}, () => {{}});

                           let completionSettled = false;
                           const settleCompletionPromise = () => {{
                               if (completionSettled || !this.#completionReady) {{ return; }}
                               completionSettled = true;
                               if (this.#errored !== null) {{
                                   rejectCompletionPromise(this.#errored);
                               }} else if (this.#rejected) {{
                                   rejectCompletionPromise(this.#completionValue);
                               }} else if (
                                   this.#preserveFutureResult
                                   && this.#completionValue instanceof {future_value_class}
                               ) {{
                                   this.#completionValue.resolveAsValue(resolveCompletionPromise);
                               }} else {{
                                   resolveCompletionPromise(this.#completionValue);
                               }}
                           }};

                           this.#settleCompletionPromise = settleCompletionPromise;
                           this.#onResolveHandlers.push((results) => {{
                               if (this.#parentSubtask !== null) {{ return; }}
                               if (!this.#isAsync && !this.#isManualAsync) {{ return; }}
                               this.#completionValue = results;
                               this.#completionReady = true;
                               // Publish after the current guest turn returns, so a trap
                               // in that turn can still reject the call. Do not wait for
                               // task exit: detached work may require further host calls
                               // or consumption of a returned resource's stream.
                           }});

                           const {{
                               promise: exitPromise,
                               resolve: resolveExitPromise,
                               reject: rejectExitPromise,
                           }} = {promise_with_resolvers_fn}();
                           this.#exitPromise = exitPromise;

                           this.#onExitHandlers.push(() => {{
                               if (this.#parentSubtask === null && (this.#isAsync || this.#isManualAsync)) {{
                                   settleCompletionPromise();
                               }}
                               resolveExitPromise();
                           }});

                           if (opts.callbackFn) {{ this.#callbackFn = opts.callbackFn; }}
                           if (opts.callbackFnName) {{ this.#callbackFnName = opts.callbackFnName; }}

                           if (opts.getCalleeParamsFn) {{ this.#getCalleeParamsFn = opts.getCalleeParamsFn; }}
                           if (opts.stringEncoding) {{ this.#stringEncoding = opts.stringEncoding; }}

                           if (opts.parentSubtask) {{ this.#parentSubtask = opts.parentSubtask; }}


                           if (opts.errHandling) {{ this.#errHandling = opts.errHandling; }}
                        }}

                        taskState() {{ return this.#state; }}
                        id() {{ return this.#id; }}
                        componentIdx() {{ return this.#componentIdx; }}
                        entryFnName() {{ return this.#entryFnName; }}

                        resourceScopeId() {{ return this.#resourceScopeId; }}

                        addBorrowedHandle() {{
                            if (this.#resourceScopeExited) {{
                                throw new Error('cannot add a borrow to an exited resource scope');
                            }}
                            this.#resourceBorrowCount++;
                        }}

                        removeBorrowedHandle() {{
                            if (this.#resourceBorrowCount === 0) {{
                                throw new Error('resource borrow count underflow');
                            }}
                            this.#resourceBorrowCount--;
                        }}

                        addResourceLender(table, handle) {{
                            if (this.#resourceScopeExited) {{
                                throw new Error('cannot add a lender to an exited resource scope');
                            }}
                            this.#resourceLenders.push({{ table, handle }});
                        }}

                        validateResourceBorrowScope() {{
                            if (this.#resourceScopeExited) {{ return; }}
                            // Stopping abandons guest stacks, including borrows they
                            // have not had a chance to drop. This is not a normal return.
                            if ({store}.stopped) {{
                                this.#resourceLenders = [];
                                this.#resourceScopeExited = true;
                                {resource_scope_tasks}.delete(this.#resourceScopeId);
                                return;
                            }}
                            if (this.#resourceBorrowCount !== 0) {{
                                throw new {runtime_error_class}('borrow handles still remain at the end of the call');
                            }}
                            for (const {{ table, handle }} of this.#resourceLenders) {{
                                const idx = handle * 2;
                                const lendCount = table[idx];
                                if (!Number.isInteger(lendCount) || lendCount <= 0 || lendCount >= 2**30) {{
                                    throw new Error('invalid resource lender state at scope exit');
                                }}
                                table[idx] = lendCount - 1;
                            }}
                            this.#resourceLenders = [];
                            this.#resourceScopeExited = true;
                            {resource_scope_tasks}.delete(this.#resourceScopeId);
                        }}

                        completionPromise() {{ return this.#completionPromise; }}
                        settleCompletion() {{ this.#settleCompletionPromise(); }}
                        exitPromise() {{ return this.#exitPromise; }}

                        waitForProgress() {{
                            const {{ promise, resolve }} = {promise_with_resolvers_fn}();
                            this.#progressWaiters.push(resolve);
                            return promise;
                        }}

                        notifyProgress() {{
                            const waiters = this.#progressWaiters;
                            this.#progressWaiters = [];
                            for (const resolve of waiters) {{ resolve(); }}
                        }}

                        isAsync() {{ return this.#isAsync; }}
                        isManualAsync() {{ return this.#isManualAsync; }}
                        isSync() {{ return !this.isAsync(); }}

                        getErrHandling() {{ return this.#errHandling; }}

                        hasCallback() {{ return this.#callbackFn !== null; }}

                        getReturnMemoryIdx() {{ return this.#memoryIdx; }}
                        setReturnMemoryIdx(idx) {{
                            if (idx === null) {{ return; }}
                            this.#memoryIdx = idx;
                        }}

                        getReturnMemory() {{ return this.#memory; }}
                        // The string encoding of the lift, which `task.return` must match (null if unknown).
                        getReturnStringEncoding() {{ return this.#stringEncoding ?? null; }}
                        setReturnMemory(m) {{
                            if (m === null) {{ return; }}
                            this.#memory = m;
                        }}

                        getLiftMemory() {{ return this.#liftMemory; }}
                        setLiftMemory(m) {{ this.#liftMemory = m; }}

                        setReturnLowerFns(fns) {{ this.#returnLowerFns = fns; }}
                        getReturnLowerFns() {{ return this.#returnLowerFns; }}

                        calleeIsAsync() {{ return this.#calleeIsAsync === true; }}

                        setCalleeIsAsync(value) {{
                            if (typeof value !== 'boolean') {{ throw new TypeError('callee async state must be a boolean'); }}
                            this.#calleeIsAsync = value;
                        }}

                        setParentSubtask(subtask) {{
                            if (!subtask || !(subtask instanceof {subtask_class})) {{ return }}
                            if (this.#parentSubtask) {{ throw new Error('parent subtask can only be set once'); }}
                            this.#parentSubtask = subtask;
                        }}

                        getParentSubtask() {{ return this.#parentSubtask; }}

                        // Registers a newly-created thread as belonging to this task
                        // and assigns it its real, *component-instance-scoped* id
                        // -- threads are addressed instance-wide (not per-task) so that a
                        // thread of one task can target a thread of another, e.g.
                        // via `thread.resume-later`.
                        addThread(thread, opts) {{
                            // Host (-1) tasks model host-side import handling: there is no
                            // component instance behind them, so no instance thread table to
                            // register with (and none may be materialised on their behalf).
                            if (this.#componentIdx === -1) {{
                                thread.setId(++{task_class}._HOST_THREAD_ID);
                                this.#threads.push(thread);
                                return thread;
                            }}
                            this.#threads.push(thread);
                            if (!opts?.indexOnEntry) {{
                                const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                                thread.setId(cstate.threads.insert(thread));
                            }}
                            return thread;
                        }}

                        // Canonical ABI `Task.enter_implicit_thread`: the implicit thread gets
                        // its index in the instance's thread table once the task enters,
                        // after any wait for backpressure or the exclusive lock, so a task
                        // that is still waiting holds no index.
                        #indexImplicitThread() {{
                            const thread = this.defaultThread();
                            if (this.#componentIdx === -1 || !thread || thread.hasIndex()) {{ return; }}
                            const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                            thread.setId(cstate.threads.insert(thread));
                        }}

                        // Unregisters a thread that has finished running, freeing its
                        // instance-scoped id.
                        removeThread(thread) {{
                            this.settleCompletion();
                            const cstate = this.#componentIdx === -1
                                ? null
                                : {get_or_create_async_state_fn}this.#componentIdx);
                            // A task that never entered holds no index to release.
                            if (cstate && thread.hasIndex()) {{ cstate.threads.remove(thread.id()); }}
                            this.#threads = this.#threads.filter(t => t !== thread);

                            // The last thread of a task may exit before the task resolves. That
                            // is not a trap (Canonical ABI `Task.exit_implicit_thread`,
                            // component-model#767): the task stays unresolved for good, and only
                            // a caller that waits on it is affected.
                            if (cstate && this.#threads.length === 0 && !this.isResolvedState() && !this.isRejected()) {{
                                cstate.noteUnresolvedExit(this);
                            }}
                            // A thread exiting returns control to a sync call in progress,
                            // which goes on only if it can (Canonical ABI `canon_lift`).
                            cstate?.checkSyncCallBlocked();

                            if (this.#exited && this.#threads.length === 0) {{
                                {clear_current_task_fn}(this.#componentIdx, this.#id);
                            }}
                        }}

                        // The thread created alongside this task (always the first
                        // one registered). Used by task-level callback dispatch and
                        // exit cleanup, which operate on the task rather than an
                        // explicitly identified thread.
                        defaultThread() {{ return this.#threads[0]; }}

                        // TODO(threads): this is very inefficient, we can pass along a root task,
                        // and ideally do not need this once thread support is in place
                        getRootTask() {{
                            let currentSubtask = this.getParentSubtask();
                            let task = this;
                            while (currentSubtask) {{
                                task = currentSubtask.getParentTask();
                                currentSubtask = task.getParentSubtask();
                            }}
                            return task;
                        }}

                        setPostReturnFn(f) {{
                            if (!f) {{ return; }}
                            if (this.#postReturnFn) {{ throw new Error('postReturn fn can only be set once'); }}
                            this.#postReturnFn = f;
                        }}

                        setCallbackFn(f, name) {{
                            if (!f) {{ return; }}
                            if (this.#callbackFn) {{ throw new Error('callback fn can only be set once'); }}
                            this.#callbackFn = f;
                            this.#callbackFnName = name;
                        }}

                        getCallbackFnName() {{
                            if (!this.#callbackFnName) {{ return undefined; }}
                            return this.#callbackFnName;
                        }}

                        runCallbackFn(...args) {{
                            if (!this.#callbackFn) {{ throw new Error('no callback function has been set for task'); }}
                            if (this.#callbackFn._jcoMaySuspend === false) {{
                                return {with_global_current_thread_meta_fn}{{
                                    taskID: this.#id,
                                    threadID: this.defaultThread().id(),
                                    componentIdx: this.#componentIdx,
                                    fn: () => this.#callbackFn.apply(null, args),
                                }});
                            }}
                            return {with_global_current_thread_meta_async_fn}{{
                                taskID: this.#id,
                                threadID: this.defaultThread().id(),
                                componentIdx: this.#componentIdx,
                                fn: () => {{ return this.#callbackFn.apply(null, args); }}
                            }});
                        }}

                        getCalleeParams() {{
                            if (!this.#getCalleeParamsFn) {{ throw new Error('missing/invalid getCalleeParamsFn'); }}
                            return this.#getCalleeParamsFn();
                        }}

                        // Whether this task's stack can suspend at all. Legacy manually-async
                        // exports are sync-typed in the component but use JSPI precisely so
                        // their guest stack may suspend. A sync-typed task whose stack can
                        // suspend decides whether it may block when it blocks: it traps only
                        // if none of its instance's threads is ready (see `beginSyncCall`).
                        mayBlock() {{ return this.isAsync() || this.isManualAsync() || this.isResolvedState() || this.#funcTypeIsAsync }}
                        // (an async-typed function may block however it was lifted)
                        setFuncTypeIsAsync(v) {{ this.#funcTypeIsAsync = v; }}

                        // Record that this task is a call of a non-async-typed guest function,
                        // in progress until the task resolves. Until then, only threads of its
                        // instance are scheduled, and a block with none of them ready traps
                        // (Canonical ABI `canon_lift`).
                        beginSyncCall() {{
                            if (this.#syncCall || this.#funcTypeIsAsync || this.#componentIdx === -1 || this.isResolvedState()) {{
                                return;
                            }}
                            this.#syncCall = true;
                            {get_or_create_async_state_fn}this.#componentIdx).beginSyncCall(this);
                        }}
                        // Tasks entered for host-side import handling are not guest calls.
                        #beginGuestSyncCall() {{
                            if (this.#callingWasmExport) {{ this.beginSyncCall(); }}
                        }}
                        #endSyncCall() {{
                            if (!this.#syncCall) {{ return; }}
                            this.#syncCall = false;
                            {get_or_create_async_state_fn}this.#componentIdx).endSyncCall(this);
                        }}
                        // The interned result type of the task's function (checked by `task.return`)
                        setReturnResultTypeIdx(v) {{ this.#returnResultTypeIdx = v; }}
                        returnResultTypeIdx() {{ return this.#returnResultTypeIdx; }}

                        mayEnter(task) {{
                            const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                            if (cstate.hasBackpressure()) {{
                                {debug_log_fn}('[{task_class}#mayEnter()] disallowed due to backpressure', {{ taskID: this.#id }});
                                return false;
                            }}
                            if (!cstate.callingSyncImport()) {{
                                {debug_log_fn}('[{task_class}#mayEnter()] disallowed due to sync import call', {{ taskID: this.#id }});
                                return false;
                            }}
                            const callingSyncExportWithSyncPending = cstate.callingSyncExport && !task.isAsync;
                            if (!callingSyncExportWithSyncPending) {{
                                {debug_log_fn}('[{task_class}#mayEnter()] disallowed due to sync export w/ sync pending', {{ taskID: this.#id }});
                                return false;
                            }}
                            return true;
                        }}

                        enterSync() {{
                            if (this.needsExclusiveLock()) {{
                                const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                                if (!cstate.isExclusivelyLocked()) {{
                                    cstate.exclusiveLock(this.#id);
                                }} else {{
                                    // A host-called sync export arriving while another
                                    // task's turn holds the lock: synchronous entry
                                    // cannot wait, and historically this entry silently
                                    // stole the hold. Run without the lock instead --
                                    // the holder's bookkeeping stays intact and its
                                    // release still pairs
                                    this.#lockFreeEntry = true;
                                    {debug_log_fn}('[{task_class}#enterSync()] entering without exclusive lock', {{
                                        taskID: this.#id,
                                        componentIdx: this.#componentIdx,
                                    }});
                                }}
                            }}
                            this.#indexImplicitThread();
                            this.#beginGuestSyncCall();
                            return true;
                        }}

                        tryEnter() {{
                            if (this.#entered) {{
                                throw new Error(`task with ID [${{this.#id}}] should not be entered twice`);
                            }}

                            if (this.deliverPendingCancel({{ cancellable: true }})) {{
                                this.cancel();
                                return false;
                            }}

                            const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                            if (!this.#isAsyncEntry()) {{
                                this.#entered = true;
                                this.#indexImplicitThread();
                                this.#beginGuestSyncCall();
                                return true;
                            }}
                            // Canonical ABI `Task.enter_implicit_thread`: while other tasks
                            // wait to enter, a new entry waits at least once as well.
                            if (cstate.numWaitingToEnter() > 0 || !this.#mayEnter(cstate)) {{ return null; }}
                            if (this.needsExclusiveLock()) {{ cstate.exclusiveLock(this.#id); }}

                            if (this.deliverPendingCancel({{ cancellable: true }})) {{
                                cstate.exclusiveRelease(this.#id);
                                this.cancel();
                                return false;
                            }}

                            this.#entered = true;
                            this.#indexImplicitThread();
                            this.#beginGuestSyncCall();
                            return true;
                        }}

                        enterHost() {{
                            if (this.#entered) {{
                                throw new Error(`task with ID [${{this.#id}}] should not be entered twice`);
                            }}

                            // If cancellation was requested before the task was entered, resolve
                            // as cancelled without ever running host code
                            if (this.deliverPendingCancel({{ cancellable: true }})) {{
                                this.cancel();
                                return false;
                            }}

                            {get_or_create_async_state_fn}this.#componentIdx);

                            this.#entered = true;
                            // A guest task may be synchronously blocked in this
                            // host entry. Propagate that boundary so an async
                            // cancellation driver can yield BLOCKED while the host
                            // operation is outstanding.
                            const parentTask = this.#parentSubtask?.getParentTask();
                            if (
                                parentTask?.taskState() === {task_class}.State.CANCEL_DELIVERED
                                || (parentTask && !parentTask.hasCallback())
                            ) {{
                                parentTask.notifyProgress();
                            }}
                            return this.#entered;
                        }}

                        async enter(opts) {{
                            {debug_log_fn}('[{task_class}#enter()] args', {{
                                taskID: this.#id,
                                componentIdx: this.#componentIdx,
                                subtaskID: this.getParentSubtask()?.id(),
                                args: opts,
                                entryFnName: this.#entryFnName,
                            }});

                            if (opts?.isHost) {{ return this.enterHost(); }}

                            if (this.#entered) {{
                                throw new Error(`task with ID [${{this.#id}}] should not be entered twice`);
                            }}

                            // If cancellation was requested before the task was entered, resolve
                            // as cancelled without ever running guest code
                            if (this.deliverPendingCancel({{ cancellable: true }})) {{
                                this.cancel();
                                return false;
                            }}

                            const cstate = {get_or_create_async_state_fn}this.#componentIdx);

                            // NOTE: concurrent task lifetimes within one component instance are
                            // permitted by the Component Model: entry is governed by the
                            // backpressure and exclusive-lock checks below (the lock is held per
                            // execution turn, not for the task's lifetime).
                            //
                            // Serializing entire task lifetimes here (the former "execution slot" queue)
                            // deadlocks pipelines where a parked long-lived task's progress depends on a
                            // later entry into the same component.

                            // Calls to sync-typed functions are not subject to backpressure or
                            // the exclusive lock, and enter immediately.
                            if (!this.#isAsyncEntry()) {{
                                this.#entered = true;
                                this.#indexImplicitThread();
                                this.#beginGuestSyncCall();
                                return this.#entered;
                            }}

                            let entered = false;
                            try {{
                                entered = await this.#enterImplicitThread(cstate);
                                return entered;
                            }} finally {{
                                if (!entered) {{ this.endInitialInvocation(); }}
                            }}
                        }}

                        // The initial invocation of this task ended (it returned, blocked or trapped):
                        // the next entry into the instance may be admitted (Canonical ABI
                        // `Store.invoke` runs a call until it first blocks or returns).
                        endInitialInvocation() {{
                            if (!this.#holdsEntrySlot) {{ return; }}
                            this.#holdsEntrySlot = false;
                            {get_or_create_async_state_fn}this.#componentIdx).endEntry(this.#id);
                        }}

                        // The task's thread blocked: its initial invocation is over, and so is the
                        // initial invocation of each caller that waits on it through a synchronous
                        // lowering, since that caller's thread blocks with it (Canonical ABI
                        // `canon_lower`, whose synchronous caller waits once the callee's
                        // thread has blocked).
                        endInitialInvocationOnBlock() {{
                            let task = this;
                            for (;;) {{
                                task.endInitialInvocation();
                                const subtask = task.getParentSubtask();
                                if (subtask === null || subtask === undefined || subtask.isAsync) {{ return; }}
                                task = subtask.getParentTask();
                            }}
                        }}

                        // Whether entry into this task's instance is subject to backpressure
                        // and, when the task needs it, the exclusive lock. In the Canonical ABI
                        // (`Task.enter_implicit_thread`) that is decided by the callee's
                        // function type alone, not by how the caller lowered the call.
                        #isAsyncEntry() {{
                            return this.#componentIdx !== -1 && this.#callingWasmExport && this.#funcTypeIsAsync;
                        }}

                        // The condition an entering task waits for (Canonical ABI
                        // `has_backpressure`), plus jco's entry slot (see `beginEntry`). A
                        // stackful task does not need the exclusive lock, so it does not wait
                        // for it.
                        #mayEnter(cstate) {{
                            if (cstate.entrySlotBusy(this.#id) || cstate.hasBackpressure()) {{ return false; }}
                            return !this.needsExclusiveLock() || !cstate.isExclusivelyLocked();
                        }}

                        // Canonical ABI `Task.enter_implicit_thread`. A task waits when it may
                        // not enter yet or other tasks are already waiting to; it then waits
                        // only for its own condition, so it is never held behind a waiting task
                        // that needs the exclusive lock when it does not need the lock itself.
                        async #enterImplicitThread(cstate) {{
                            // A task held back only by jco's entry slot is not waiting to
                            // enter in the Canonical ABI's sense: the slot stands for the
                            // initial invocation of an entry the Canonical ABI would have run to
                            // completion already. It waits until the slot is offered to it, then
                            // checks its own condition like any other entry.
                            if (cstate.numWaitingToEnter() === 0 && cstate.entrySlotBusy(this.#id)) {{
                                await cstate.waitForEntrySlot(this.#id);
                            }}
                            try {{
                                return await this.#enterImplicitThreadAfterSlotWait(cstate);
                            }} finally {{
                                // Entering takes up the offer; otherwise the slot passes on.
                                cstate.passEntrySlot(this.#id);
                            }}
                        }}
                        async #enterImplicitThreadAfterSlotWait(cstate) {{
                            // Cancelled before it started while it waited to be offered the
                            // entry slot: the task was retired already and must not run.
                            if (this.isResolvedState() || this.isCancelled()) {{ return false; }}
                            let keepGoing = true;
                            if (cstate.numWaitingToEnter() > 0 || !this.#mayEnter(cstate)) {{
                                // This task waits through the scheduler, so other entries
                                // may take the slot meanwhile.
                                cstate.passEntrySlot(this.#id);
                                cstate.addWaitingToEnter();
                                try {{
                                    // Another entry may run between this task becoming ready and
                                    // resuming, so the condition is checked again once resumed.
                                    do {{
                                        keepGoing = await this.waitUntil({{
                                            readyFn: () => this.#mayEnter(cstate),
                                            cancellable: true,
                                        }});
                                    }} while (keepGoing && !this.isResolvedState() && !this.isCancelled() && !this.#mayEnter(cstate));
                                }} finally {{
                                    cstate.removeWaitingToEnter();
                                }}
                                // Cancelled before it started while it waited: the task was
                                // retired already.
                                if (this.isResolvedState() || this.isCancelled()) {{ return false; }}
                                if (!keepGoing && this.#state === {task_class}.State.CANCEL_DELIVERED) {{
                                    this.cancel();
                                    return false;
                                }}
                            }}

                            // The store may have trapped (e.g. a deadlock was detected) while
                            // this task waited to enter: it must not run, and its call fails
                            // with that trap.
                            try {{
                                cstate.throwIfInterrupted();
                            }} catch (err) {{
                                this.setErrored(err);
                                return false;
                            }}
                            if (!keepGoing) {{ return false; }}

                            // Cancellation can be requested while entry is waiting. Do not
                            // execute the guest for a task that should no longer start.
                            if (this.deliverPendingCancel({{ cancellable: true }})) {{
                                this.cancel();
                                return false;
                            }}

                            // The initial invocation runs under this hold, and the driver loop
                            // releases and re-acquires it per turn thereafter.
                            if (this.needsExclusiveLock()) {{ cstate.exclusiveLock(this.#id); }}
                            cstate.beginEntry(this.#id);
                            this.#holdsEntrySlot = true;
                            this.#entered = true;
                            this.#indexImplicitThread();
                            this.#beginGuestSyncCall();
                            return this.#entered;
                        }}

                        isRunningState() {{ return this.#state !== {task_class}.State.RESOLVED; }}
                        isResolvedState() {{ return this.#state === {task_class}.State.RESOLVED; }}
                        isResolved() {{ return this.#state === {task_class}.State.RESOLVED; }}
                        isExited() {{ return this.#exited; }}
                        hasEntered() {{ return this.#entered; }}

                        async waitUntil(opts) {{
                            const {{ readyFn, cancellable }} = opts;
                            {debug_log_fn}('[{task_class}#waitUntil()] args', {{ taskID: this.#id, args: {{ cancellable }} }});

                            // TODO(fix): check for cancel
                            // TODO(fix): determinism

                            const keepGoing = await this.suspendUntil({{
                                readyFn,
                                cancellable,
                            }});

                            return keepGoing;
                        }}

                        async yieldUntil(opts) {{
                            const {{ readyFn, cancellable }} = opts;
                            {debug_log_fn}('[{task_class}#yieldUntil()]', {{
                                taskID: this.#id,
                                args: {{
                                    cancellable,
                                }},
                                componentIdx: this.#componentIdx,
                            }});

                            // A callback YIELD is an explicit request to let other work run.
                            // Unlike waits whose condition is already ready, it must always
                            // suspend for at least one scheduler turn.
                            const keepGoing = await this.immediateSuspend({{ readyFn, cancellable }});
                            if (keepGoing) {{
                                return {{
                                    code: {event_code_enum}.NONE,
                                    payload0: 0,
                                    payload1: 0,
                                }};
                            }}

                            return {{
                                code: {event_code_enum}.TASK_CANCELLED,
                                payload0: 0,
                                payload1: 0,
                            }};
                        }}

                        async suspendUntil(opts) {{
                            const {{ cancellable, readyFn }} = opts;
                            {debug_log_fn}('[{task_class}#suspendUntil()] args', {{
                                taskID: this.#id,
                                args: {{
                                    cancellable,
                                }},
                                componentIdx: this.#componentIdx,
                            }});

                            const pendingCancelled = this.deliverPendingCancel({{ cancellable }});
                            if (pendingCancelled) {{ return false; }}

                            const completed = await this.immediateSuspendUntil({{ readyFn, cancellable }});
                            return completed;
                        }}

                        suspendUntilCallback(opts, onResume) {{
                            const {{ cancellable, readyFn }} = opts;
                            if (this.deliverPendingCancel({{ cancellable }})) {{
                                onResume(false);
                                return;
                            }}

                            const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                            cstate.suspendTask({{
                                task: this,
                                cancellable,
                                readyFn: () => {{
                                    if (cancellable && this.#state === {task_class}.State.CANCEL_PENDING) {{
                                        return true;
                                    }}
                                    return readyFn();
                                }},
                                onResume: (keepGoing) => {{
                                    if (keepGoing && this.deliverPendingCancel({{ cancellable }})) {{
                                        keepGoing = false;
                                    }}
                                    onResume(keepGoing);
                                }},
                            }});
                        }}

                        // TODO(threads): equivalent to thread.suspend_until()
                        async immediateSuspendUntil(opts) {{
                            const {{ cancellable, readyFn }} = opts;
                            {debug_log_fn}('[{task_class}#immediateSuspendUntil()] args', {{
                                args: {{
                                    cancellable,
                                    readyFn,
                                }},
                                taskID: this.#id,
                                componentIdx: this.#componentIdx,
                            }});

                            const ready = readyFn();
                            if (ready && {global_async_determinism} === 'random') {{
                                const coinFlip = {coin_flip_fn}();
                                if (coinFlip) {{ return true }}
                            }}

                            const keepGoing = await this.immediateSuspend({{ cancellable, readyFn }});
                            return keepGoing;
                        }}

                        async immediateSuspend(opts) {{
                            // Entry can wait on backpressure before a guest register window exists.
                            const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                            const thread = this.#entered
                                ? cstate.threads.get({get_global_current_thread_meta_fn}this.#componentIdx).threadID)
                                : this.defaultThread();
                            if (!thread || thread.task() !== this) {{ throw new Error('invalid current thread for wait'); }}
                            // Suspending a core Wasm stack retains the task's exclusive
                            // lock. Only a callback return releases it between turns.
                            return thread.suspend({{ ...opts, releaseLock: false }});
                        }}

                        deliverPendingCancel(opts) {{
                            const {{ cancellable }} = opts;
                            {debug_log_fn}('[{task_class}#deliverPendingCancel()]', {{
                                args: {{ cancellable }},
                                taskID: this.#id,
                                componentIdx: this.#componentIdx,
                            }});

                            if (cancellable && this.#state === {task_class}.State.CANCEL_PENDING) {{
                                this.#state = {task_class}.State.CANCEL_DELIVERED;
                                return true;
                            }}

                            return false;
                        }}

                        isCancelled() {{ return this.cancelled }}
                        cancellationRequested() {{ return this.cancelRequested; }}
                        cancellationPending() {{ return this.#state === {task_class}.State.CANCEL_PENDING; }}

                        // Request cooperative cancellation of this task, called on behalf of a
                        // supertask performing `subtask.cancel` on the subtask this task backs.
                        //
                        // The request is delivered at this task's next cancellable wait
                        // (see suspendUntil/immediateSuspend), at which point the task is
                        // expected to acknowledge via `task.cancel` or still resolve via
                        // `task.return`.
                        requestCancellation() {{
                            {debug_log_fn}('[{task_class}#requestCancellation()] args', {{
                                taskID: this.#id,
                                componentIdx: this.#componentIdx,
                                state: this.#state,
                            }});
                            if (this.isResolvedState() || this.cancelRequested) {{ return; }}
                            this.cancelRequested = true;
                            if (this.#state === {task_class}.State.INITIAL) {{
                                this.#state = {task_class}.State.CANCEL_PENDING;
                                // A task still waiting for backpressure or its
                                // initial instance lock has no guest thread to
                                // resume. Cancellation is therefore delivered
                                // and acknowledged eagerly as
                                // CANCELLED_BEFORE_STARTED.
                                if (!this.#entered) {{
                                    this.deliverPendingCancel({{ cancellable: true }});
                                    this.cancel();

                                    const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                                    // `enter()` may already be parked either in the scheduler's
                                    // explicit-backpressure wait or in the exclusive-lock FIFO.
                                    // Wake/remove that entry work now so it cannot retain a timer,
                                    // waiter count, or lock-queue slot after cancellation.
                                    cstate.resumeTaskByID(this.#id);
                                    cstate.cancelExclusiveLockWaiter(this.#id);

                                    // No guest thread was registered, so no driver loop will call
                                    // `exit()`. Retire the task's JS bookkeeping explicitly.
                                    this.exit({{ skipExclusiveLockCheck: true }});
                                    return;
                                }}
                            }}
                            // Nudge the component's tick loop so that any suspended cancellable
                            // wait observes the pending cancellation promptly
                            {get_or_create_async_state_fn}this.#componentIdx).runTickLoop();
                        }}

                        cancel(args) {{
                            {debug_log_fn}('[{task_class}#cancel()] args', {{ }});
                            if (this.taskState() !== {task_class}.State.CANCEL_DELIVERED) {{
                                throw new {runtime_error_class}('`task.cancel` called by task which has not been cancelled');
                            }}
                            this.validateResourceBorrowScope();
                            this.cancelled = true;
                            // Cancelled tasks resolve with no value (spec: `Task.cancel` calls
                            // `on_resolve(None)`); an explicit error is only present on the
                            // host-driven rejection path (see `reject()`).
                            this.onResolve(args?.error ?? null);
                            this.#state = {task_class}.State.RESOLVED;
                            this.#endSyncCall();
                            // A task cancelled before entry has no driver loop that can
                            // report its exit. Entered tasks notify after releasing their
                            // component turn in `exit()`.
                            if (!this.#entered) {{ this.notifyProgress(); }}
                        }}

                        onResolve(taskValue) {{
                            const handlers = this.#onResolveHandlers;
                            this.#onResolveHandlers = [];
                            for (const f of handlers) {{
                                try {{
                                    f(taskValue);
                                }} catch (err) {{
                                    {debug_log_fn}("[{task_class}#onResolve] error during task resolve handler", err);
                                    throw err;
                                }}
                            }}

                            // Rejections are control-flow failures, not canonical ABI results.
                            // Propagate them through the subtask chain without running return
                            // lowering or post-return hooks for a successful result.
                            if (this.#rejected) {{
                                this.#parentSubtask?.reject(taskValue);
                                return;
                            }}

                            // NOTE: if the parent subtask has already been resolved (e.g. it was
                            // cancelled via `subtask.cancel` while this task was still pending),
                            // this task's resolution must be discarded rather than delivered.
                            const parentSubtaskPending = this.#parentSubtask && !this.#parentSubtask.isResolved();
                            const taskReturned = !this.isCancelled();

                            if (parentSubtaskPending && taskReturned) {{
                                const meta = this.#parentSubtask.getCallMetadata();
                                // Run the rturn fn if it has not already been called -- this *should* have happened in
                                // `task.return`, but some paths do not go through task.return (e.g. async lower of sync fn
                                // which goes through prepare + async-start-call)
                                if (meta.returnFn && !meta.returnFnCalled) {{
                                    {debug_log_fn}('[{task_class}#onResolve()] running returnFn', {{
                                        componentIdx: this.#componentIdx,
                                        taskID: this.#id,
                                        subtaskID: this.#parentSubtask.id(),
                                    }});
                                    const callerTask = this.#parentSubtask.getParentTask();
                                    meta.returnFnResult = {with_global_current_thread_meta_fn}{{
                                        taskID: callerTask.id(),
                                        threadID: meta.callerThreadID,
                                        componentIdx: callerTask.componentIdx(),
                                        fn: () => meta.returnFn.apply(null, [taskValue, meta.resultPtr]),
                                    }});
                                    meta.returnFnCalled = true;
                                }}
                            }}

                            if (this.#postReturnFn && taskReturned) {{
                                {debug_log_fn}('[{task_class}#onResolve()] running post return ', {{
                                    componentIdx: this.#componentIdx,
                                    taskID: this.#id,
                                }});
                                try {{
                                    {with_global_current_thread_meta_fn}{{
                                        taskID: this.#id,
                                        threadID: this.defaultThread().id(),
                                        componentIdx: this.#componentIdx,
                                        fn: () => this.#postReturnFn(taskValue),
                                    }});
                                }} catch (err) {{
                                    err = {post_return_trap_fn}this.#componentIdx, err);
                                    this.reject(err);
                                    throw err;
                                }}
                            }}

                            if (parentSubtaskPending) {{
                                this.#parentSubtask.onResolve(taskValue);
                            }}
                        }}

                        registerOnResolveHandler(f) {{
                            this.#onResolveHandlers.push(f);
                        }}

                        isRejected() {{ return this.#rejected; }}

                        isErrored() {{ return this.#errored; }}
                        setErrored(err) {{
                            // Preserve the originating trap when unwinding through
                            // additional guest frames produces secondary traps (often
                            // an `unreachable` after a call which was expected to trap).
                            if (this.#errored === null) {{ this.#errored = err; }}
                        }}

                        stop(err) {{
                            this.reject(err);
                            // A JSPI stack may still be awaiting a host import. Publish
                            // rejection now, including for nested host tasks whose normal
                            // completion is delivered through their parent subtask.
                            this.#completionReady = true;
                            this.#settleCompletionPromise();
                        }}

                        reject(taskErr) {{
                            {debug_log_fn}('[{task_class}#reject()] args', {{
                                componentIdx: this.#componentIdx,
                                taskID: this.#id,
                                parentSubtask: this.#parentSubtask,
                                parentSubtaskID: this.#parentSubtask?.id(),
                                entryFnName: this.entryFnName(),
                                callbackFnName: this.#callbackFnName,
                                errMsg: taskErr.message,
                            }});

                            this.setErrored(taskErr);
                            if (this.#rejected) {{ return; }}

                            // A task may call `task.return` before its callback exits.
                            // A trap in cleanup or spawned work must still reject the
                            // host call and poison the enclosing task chain.
                            if (this.isResolvedState()) {{
                                this.#rejected = true;
                                this.#errored = taskErr;
                                const parentTask = this.#parentSubtask?.getParentTask();
                                if (parentTask) {{ parentTask.reject(taskErr); }}
                                return;
                            }}

                            this.#rejected = true;
                            this.cancelRequested = true;
                            this.#state = {task_class}.State.CANCEL_PENDING;
                            const cancelled = this.deliverPendingCancel({{ cancellable: true }});

                            // TODO: do cleanup here to reset the machinery so we can run again?

                            this.cancel({{ error: taskErr }});

                            // A task whose threads all exited unresolved has no thread left to
                            // settle its completion on exit, so settle it here.
                            if (this.#exited && this.#threads.length === 0) {{
                                this.#settleCompletionPromise();
                            }}
                        }}

                        resolve(results) {{
                            {debug_log_fn}('[{task_class}#resolve()] args', {{
                                componentIdx: this.#componentIdx,
                                taskID: this.#id,
                                entryFnName: this.entryFnName(),
                                callbackFnName: this.#callbackFnName,
                            }});

                            if (this.#state === {task_class}.State.RESOLVED) {{
                                if (this.#errored !== null) {{ throw this.#errored; }}
                                throw new {runtime_error_class}({TASK_ALREADY_RESOLVED:?});
                            }}

                            this.validateResourceBorrowScope();

                            this.#state = {task_class}.State.RESOLVED;
                            this.#endSyncCall();

                            switch (results.length) {{
                                case 0:
                                    this.onResolve(undefined);
                                    break;
                                case 1:
                                    this.onResolve(results[0]);
                                    break;
                                default:
                                    {debug_log_fn}('[{task_class}#resolve()] unexpected number of results', {{
                                        componentIdx: this.#componentIdx,
                                        results,
                                        taskID: this.#id,
                                        subtaskID: this.#parentSubtask?.id(),
                                        entryFnName: this.#entryFnName,
                                        callbackFnName: this.#callbackFnName,
                                    }});
                                    throw new Error('unexpected number of results');
                            }}
                        }}

                        exit(args) {{
                            {debug_log_fn}('[{task_class}#exit()]', {{
                                componentIdx: this.#componentIdx,
                                taskID: this.#id,
                            }});

                            this.endInitialInvocation();
                            this.#endSyncCall();
                            if (this.#exited)  {{ throw new Error("task has already exited"); }}

                            // Validate before publishing exit or running its handlers.
                            // Otherwise a failed exit leaves #exited true, so the driver
                            // cannot finish rejection cleanup and settle the host call.
                            this.validateResourceBorrowScope();

                            // Host (-1) tasks have no component instance (and so no async
                            // state or exclusive lock); do not materialise one for them.
                            const state = this.#componentIdx === -1
                                ? null
                                : {get_or_create_async_state_fn}this.#componentIdx);
                            if (!state && this.#componentIdx !== -1) {{
                                throw new Error('missing async state for component [' + this.#componentIdx + ']');
                            }}

                            if (state && !args?.skipExclusiveLockCheck && !this.#lockFreeEntry) {{
                                if (this.needsExclusiveLock() && !state.exclusivelyLockedBy(this.#id)) {{
                                    throw new Error(`task [${{this.#id}}] exit: component [${{this.#componentIdx}}] should have been exclusively locked by it`);
                                }}
                            }}

                            // Ownership-checked: releases only this task's own hold (a
                            // task exiting while another task's turn holds the lock no
                            // longer clears the foreign hold).
                            if (state) {{ state.exclusiveRelease(this.#id); }}
                            this.notifyProgress();

                            for (const f of this.#onExitHandlers) {{
                                try {{
                                    f();
                                }} catch (err) {{
                                    console.error("error during task exit handler", err);
                                    throw err;
                                }}
                            }}

                            this.#exited = true;
                            this.removeThread(this.defaultThread());
                            if (this.#threads.length > 0) {{
                                {clear_current_task_fn}(this.#componentIdx, this.#id, {{ preserveTask: true }});
                            }}
                        }}

                        needsExclusiveLock() {{
                            // Host (-1) tasks model host-side import handling: there is no
                            // guest linear memory or executor state to protect, and host
                            // calls from unrelated guest components would contend spuriously.
                            if (this.#componentIdx === -1) {{ return false; }}
                            // Import-handler tasks (CallInterface) run host code nested
                            // inside the calling guest turn, which already holds the
                            // lock; only tasks that execute guest turns need it.
                            if (!this.#callingWasmExport) {{ return false; }}
                            // Automatic backpressure only applies to async function
                            // types. A sync-typed call may run ready callback threads
                            // before returning, so holding this lock would deadlock it.
                            if (!this.#funcTypeIsAsync) {{ return false; }}
                            // Canonical ABI `Task.needs_exclusive`: a sync-lifted or
                            // callback-lifted callee needs the lock, a stackful one does not.
                            // This depends on the callee's lift options, not on how the caller
                            // lowered the call.
                            return !this.#liftIsAsync() || this.hasCallback();
                        }}

                        // Whether the callee was lifted async. Tasks that are not told the
                        // lift options separately were created with them.
                        #liftIsAsync() {{ return this.#calleeIsAsync ?? this.#isAsync; }}

                        createSubtask(args) {{
                            {debug_log_fn}('[{task_class}#createSubtask()] args', args);
                            const {{ componentIdx, childTask, callMetadata, fnName, isAsync, isManualAsync }} = args;

                            const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                            if (!cstate) {{
                                throw new Error(`invalid/missing async state for component idx [${{componentIdx}}]`);
                            }}

                            const waitable = new {waitable_class}({{
                                componentIdx: this.#componentIdx,
                                target: `subtask (internal ID [${{this.#id}}])`,
                            }});

                            const newSubtask = new {subtask_class}({{
                                componentIdx,
                                childTask,
                                parentTask: this,
                                callMetadata,
                                isAsync,
                                isManualAsync,
                                fnName,
                                waitable,
                            }});
                            this.#subtasks.push(newSubtask);
                            newSubtask.setTarget(`subtask (internal ID [${{newSubtask.id()}}], waitable [${{waitable.idx()}}], component [${{componentIdx}}])`);
                            // The subtask gets a handle index in this task's table only once the
                            // guest is given it (see `AsyncSubtask#ensureHandle`).
                            return newSubtask;
                        }}

                        getLatestSubtask() {{
                            return this.#subtasks.at(-1);
                        }}

                        getSubtaskByWaitableRep(rep) {{
                            if (rep === undefined) {{ throw new TypeError('missing rep'); }}
                            return this.#subtasks.find(s => s.waitableRep() === rep);
                        }}

                        currentSubtask() {{
                            {debug_log_fn}('[{task_class}#currentSubtask()]');
                            if (this.#subtasks.length === 0) {{ return undefined; }}
                            return this.#subtasks.at(-1);
                        }}

                        removeSubtask(subtask) {{
                            if (this.#subtasks.length === 0) {{
                                throw new Error('cannot end current subtask: no current subtask');
                            }}
                            this.#subtasks = this.#subtasks.filter(t => t !== subtask);
                            return subtask;
                        }}
                    }}
                "#));
            }

            Self::AsyncThreadClass => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let thread_class = render_args.require_intrinsic(Self::AsyncThreadClass);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let with_global_current_thread_meta_async_fn = render_args
                    .intrinsic_call_prefix(Intrinsic::WithGlobalCurrentThreadMetaFnAsync);

                let record_trap_fn = render_args
                    .intrinsic_call_prefix(Intrinsic::Component(ComponentIntrinsic::RecordTrap));

                output.push_str(&format!(r#"
                    class {thread_class} {{
                        static State = {{
                            // Explicitly spawned (`thread.new-indirect`) threads start
                            // here; the implicit thread of a task skips straight to
                            // RUNNING since it is the task's own entry.
                            NOT_STARTED: 'not-started',
                            RUNNING: 'running',
                            COMPLETED: 'completed',
                        }}

                        // Component-instance-scoped id (the canonical ABI's
                        // `Thread.index`) -- globally unique within the instance,
                        // *not* per task, since a thread of one task may be
                        // targeted (e.g. by `thread.resume-later`) by code
                        // running in a different task of the same instance.
                        // Assigned post-construction by `Task#addThread()`, or for an
                        // implicit thread that waits to enter, once its task enters; the
                        // task is the only code allowed to insert into the instance's
                        // thread table.
                        #id = null;
                        #componentIdx;
                        #task;
                        #state;
                        #startFn = null;
                        #implicit;
                        #awaitedCallee = null;
                        storage = [0, 0];

                        constructor (opts) {{
                           if (opts?.componentIdx === undefined) {{
                               throw new TypeError('missing component id during thread creation');
                           }}
                           this.#componentIdx = opts.componentIdx;

                           if (!opts?.task) {{
                               throw new TypeError('missing task during thread creation');
                           }}
                           this.#task = opts.task;

                           // Explicitly spawned threads provide a `startFn` and begin
                           // NOT_STARTED; the task's own implicit thread has none and
                           // is already running by the time it's constructed.
                           if (opts.startFn) {{
                               this.#startFn = opts.startFn;
                               this.#state = {thread_class}.State.NOT_STARTED;
                           }} else {{
                               this.#state = {thread_class}.State.RUNNING;
                           }}
                           this.#implicit = !opts.startFn;
                        }}

                        // Whether this is its task's implicit thread (not made by `thread.new-indirect`).
                        isImplicit() {{ return this.#implicit; }}

                        // The callee task this thread waits on through a synchronous lowering.
                        // Until the callee settles, the thread is blocked on it (Canonical ABI
                        // `canon_lower`), even though its stack waits on the callee rather than
                        // in the scheduler.
                        awaitedCallee() {{ return this.#awaitedCallee; }}
                        setAwaitedCallee(task) {{ this.#awaitedCallee = task; }}

                        id() {{ return this.#id; }}
                        // Whether the thread has been given its index in the instance's thread table.
                        hasIndex() {{ return this.#id !== null; }}
                        setId(id) {{
                            if (this.#id !== null) {{ throw new Error('thread id can only be assigned once'); }}
                            this.#id = id;
                        }}
                        componentIdx() {{ return this.#componentIdx; }}
                        task() {{ return this.#task; }}
                        taskID() {{ return this.#task.id(); }}
                        state() {{ return this.#state; }}

                        // Delegate task-scoped bookkeeping that doesn't yet have a
                        // thread-specific notion (cancellation, progress waiters,
                        // the subtask this task is answering) to the owning task.
                        isCancelled() {{ return this.#task.isCancelled(); }}
                        isRejected() {{ return this.#task.isRejected(); }}
                        notifyProgress() {{ return this.#task.notifyProgress(); }}
                        entryFnName() {{ return this.#task.entryFnName(); }}
                        getParentSubtask() {{ return this.#task.getParentSubtask(); }}

                        async suspend(opts) {{
                            const cstate = {get_or_create_async_state_fn}this.#componentIdx);
                            const task = this.#task;
                            task.endInitialInvocationOnBlock();
                            task.settleCompletion();
                            const {{ cancellable, readyFn, releaseLock = false }} = opts;
                            if (task.deliverPendingCancel({{ cancellable }})) {{ return false; }}
                            const reacquireLock = releaseLock && task.needsExclusiveLock() && cstate.exclusivelyLockedBy(task.id());
                            if (reacquireLock) {{ cstate.exclusiveRelease(task.id()); }}
                            try {{
                                const keepGoing = await cstate.suspendThread({{
                                    ...opts,
                                    thread: this,
                                    readyFn: () => (cancellable && task.cancellationPending()) || readyFn(),
                                }});
                                cstate.throwIfInterrupted();
                                if (keepGoing && task.deliverPendingCancel({{ cancellable }})) {{ return false; }}
                                return !!keepGoing;
                            }} finally {{
                                if (reacquireLock && !cstate.exclusivelyLockedBy(task.id())) {{
                                    await cstate.acquireExclusiveLock(task.id());
                                }}
                            }}
                        }}

                        // Begins running a NOT_STARTED (explicitly spawned) thread's
                        // start function. Runs detached -- the caller (`thread.resume-later`)
                        // does not wait for the thread to finish or even reach its first
                        // suspension point.
                        start() {{
                            if (this.#state !== {thread_class}.State.NOT_STARTED) {{
                                throw new Error(`cannot start thread [${{this.#id}}] in state [${{this.#state}}]`);
                            }}
                            this.#state = {thread_class}.State.RUNNING;
                            const startFn = this.#startFn;
                            this.#startFn = null;

                            {with_global_current_thread_meta_async_fn}{{
                                threadID: this.#id,
                                taskID: this.#task.id(),
                                componentIdx: this.#componentIdx,
                                fn: async () => {{
                                    {get_or_create_async_state_fn}this.#componentIdx).throwIfInterrupted();
                                    return startFn();
                                }},
                            }}).then(() => {{
                                this.#state = {thread_class}.State.COMPLETED;
                                this.#task.removeThread(this);
                            }}).catch((err) => {{
                                err = {record_trap_fn}this.#componentIdx, err);
                                this.#state = {thread_class}.State.COMPLETED;
                                {debug_log_fn}('[{thread_class}#start()] spawned thread errored', {{
                                    threadID: this.#id,
                                    taskID: this.#task.id(),
                                    componentIdx: this.#componentIdx,
                                    err,
                                }});
                                this.#task.setErrored(err);
                                this.#task.reject(err);
                                this.#task.removeThread(this);
                            }});
                        }}
                    }}
                "#));
            }

            Self::AsyncSubtaskClass => {
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let subtask_class = render_args.require_intrinsic(Self::AsyncSubtaskClass);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let lookup_memories_for_component =
                    render_args.intrinsic_call_prefix(Intrinsic::LookupMemoriesForComponent);
                let dispose_host_value =
                    render_args.intrinsic_call_prefix(Intrinsic::DisposeHostValue);

                output.push_str(&format!(r#"
                    class {subtask_class} {{
                        static _ID = 0n;

                        static State = {{
                            STARTING: 0,
                            STARTED: 1,
                            RETURNED: 2,
                            CANCELLED_BEFORE_STARTED: 3,
                            CANCELLED_BEFORE_RETURNED: 4,
                        }};

                        #id;
                        #state = {subtask_class}.State.STARTING;
                        #componentIdx;

                        #parentTask;
                        #childTask = null;

                        #dropped = false;
                        #cancelRequested = false;

                        #memoryIdx = null;
                        #lenders = null;

                        #waitable = null;

                        #callbackFn = null;
                        #callbackFnName = null;

                        #postReturnFn = null;
                        #onProgressFn = null;
                        #pendingEventFn = null;

                        #callMetadata = {{}};

                        #resolved = false;

                        #onResolveHandlers = [];
                        #onStartHandlers = [];

                        #result = null;
                        #resultSet = false;

                        // Pending value returned by a host implementation of this (async import)
                        // subtask, held so it can be disposed if the guest discards the call
                        #hostPendingResult = null;

                        fnName;
                        target;
                        isAsync;
                        isManualAsync;
                        // One execution turn awaited by the conditional cancel trampoline.
                        cancelProgress = null;

                        constructor(args) {{
                            if (typeof args.componentIdx !== 'number') {{
                                throw new Error('invalid componentIdx for subtask creation');
                            }}
                            this.#componentIdx = args.componentIdx;

                            this.#id = ++{subtask_class}._ID;
                            this.fnName = args.fnName;

                            if (!args.parentTask) {{ throw new Error('missing parent task during subtask creation'); }}
                            this.#parentTask = args.parentTask;

                            if (args.childTask) {{ this.#childTask = args.childTask; }}

                            if (args.memoryIdx) {{ this.#memoryIdx = args.memoryIdx; }}

                            if (!args.waitable) {{ throw new Error("missing/invalid waitable"); }}
                            this.#waitable = args.waitable;

                            if (args.callMetadata) {{ this.#callMetadata = args.callMetadata; }}

                            this.#lenders = [];
                            this.target = args.target;
                            this.isAsync = args.isAsync;
                            this.isManualAsync = args.isManualAsync;
                        }}

                        id() {{ return this.#id; }}
                        parentTaskID() {{ return this.#parentTask?.id(); }}
                        childTaskID() {{ return this.#childTask?.id(); }}
                        state() {{ return this.#state; }}

                        getWaitable() {{ return this.#waitable; }}
                        waitableRep() {{ return this.#waitable.idx(); }}
                        // The handle index is allocated only when the guest gets to see the
                        // subtask (an async lower that did not complete at once), and after the
                        // lifted arguments have freed theirs (Canonical ABI `canon_lower`).
                        ensureHandle() {{
                            const existing = this.#waitable.idx();
                            if (existing !== null && existing !== undefined) {{ return existing; }}
                            const idx = this.#getComponentState().handles.insert(this);
                            this.#waitable.setIdx(idx);
                            this.#waitable.setTarget(`waitable for subtask (waitable id [${{idx}}], subtask internal ID [${{this.id()}}])`);
                            return idx;
                        }}

                        join() {{ return this.#waitable.join(...arguments); }}
                        getPendingEvent() {{ return this.#waitable.getPendingEvent(...arguments); }}
                        hasPendingEvent() {{ return this.#waitable.hasPendingEvent(...arguments); }}
                        setPendingEvent() {{ return this.#waitable.setPendingEvent(...arguments); }}

                        setTarget(tgt) {{ this.target = tgt; }}

                        getResult() {{
                            if (!this.#resultSet) {{ throw new Error("subtask result has not been set") }}
                            return this.#result;
                        }}
                        setResult(v) {{
                            if (this.#resultSet) {{ throw new Error("subtask result has already been set"); }}
                            this.#result = v;
                            this.#resultSet = true;
                        }}

                        componentIdx() {{ return this.#componentIdx; }}

                        setChildTask(t) {{
                            if (!t) {{ throw new Error('cannot set missing/invalid child task on subtask'); }}
                            if (this.#childTask) {{ throw new Error('child task is already set on subtask'); }}
                            if (this.#parentTask === t) {{ throw new Error("parent cannot be child"); }}
                            this.#childTask = t;
                        }}
                        getChildTask(t) {{ return this.#childTask; }}

                        getParentTask() {{ return this.#parentTask; }}

                        setCallbackFn(f, name) {{
                            if (!f) {{ return; }}
                            if (this.#callbackFn) {{ throw new Error('callback fn can only be set once'); }}
                            this.#callbackFn = f;
                            this.#callbackFnName = name;
                        }}

                        getCallbackFnName() {{
                            if (!this.#callbackFn) {{ return undefined; }}
                            return this.#callbackFn.name;
                        }}

                        setPostReturnFn(f) {{
                            if (!f) {{ return; }}
                            if (this.#postReturnFn) {{ throw new Error('postReturn fn can only be set once'); }}
                            this.#postReturnFn = f;
                        }}

                        setOnProgressFn(f) {{
                            if (this.#onProgressFn) {{ throw new Error('on progress fn can only be set once'); }}
                            this.#onProgressFn = f;
                        }}

                        isNotStarted() {{
                            return this.#state == {subtask_class}.State.STARTING;
                        }}

                        cancellationRequested() {{ return this.#cancelRequested; }}

                        // Request cooperative cancellation of this subtask, on behalf of the
                        // supertask (i.e. `canon subtask.cancel`).
                        //
                        // If the callee is another guest task, the request is delivered to it and
                        // the callee confirms via `task.cancel` (or still resolves via `task.return`).
                        //
                        // If the callee is a host function, the pending call is treated as
                        // immediately cancelled -- consistent with hosts being expected to resolve
                        // cancellation promptly -- and any later host resolution is discarded
                        // (see `AsyncTask#onResolve`). The host is notified of the discard by
                        // disposing the pending value it returned (see `setHostPendingResult`).
                        requestCancellation() {{
                            {debug_log_fn}('[{subtask_class}#requestCancellation()] args', {{
                                componentIdx: this.#componentIdx,
                                subtaskID: this.#id,
                                state: this.#state,
                                childTaskID: this.childTaskID(),
                                fnName: this.fnName,
                            }});
                            if (this.#cancelRequested) {{
                                throw new Error('cancellation has already been requested for this subtask');
                            }}
                            this.#cancelRequested = true;

                            if (this.#resolved) {{ return; }}

                            if (this.#childTask) {{
                                this.#childTask.requestCancellation();
                                return;
                            }}

                            this.onResolve(null);
                            this.#disposeHostPendingResult();
                        }}

                        // Record the value returned by the host implementation of this subtask.
                        //
                        // Host imports may return a thenable that implements `Symbol.asyncDispose`
                        // or `Symbol.dispose`. If the guest cancels the call before its result is
                        // delivered, the result is discarded and the thenable is disposed so the
                        // host can stop pending work and release anything it produced.
                        setHostPendingResult(v) {{
                            if (v === null || (typeof v !== 'object' && typeof v !== 'function') || typeof v.then !== 'function') {{
                                return;
                            }}
                            this.#hostPendingResult = v;
                            if (this.#resolved && this.#state !== {subtask_class}.State.RETURNED) {{
                                this.#disposeHostPendingResult();
                            }}
                        }}

                        #disposeHostPendingResult() {{
                            const pending = this.#hostPendingResult;
                            if (!pending) {{ return; }}
                            this.#hostPendingResult = null;
                            {dispose_host_value}pending);
                        }}

                        registerOnStartHandler(f) {{
                            this.#onStartHandlers.push(f);
                        }}

                        onStart(args) {{
                            {debug_log_fn}('[{subtask_class}#onStart()] args', {{
                                componentIdx: this.#componentIdx,
                                subtaskID: this.#id,
                                parentTaskID: this.parentTaskID(),
                                fnName: this.fnName,
                                args,
                            }});

                            if (this.#onProgressFn) {{ this.#onProgressFn(); }}

                            // Starting a nested operation is a task execution boundary.
                            // In particular, a cancellation handler may synchronously
                            // enter an import which then suspends in the host.  Wake a
                            // supertask that is driving one cancellation turn so an
                            // async `subtask.cancel` can report BLOCKED without waiting
                            // for that nested operation to finish.
                            this.#parentTask.notifyProgress();

                            this.#state = {subtask_class}.State.STARTED;

                            let result;

                            // If we have been provided a helper start function as a result of
                            // component fusion performed by wasmtime tooling, then we can call that helper and lifts/lowers will
                            // be performed for us.
                            //
                            // See also documentation on `HostIntrinsic::PrepareCall`
                            //
                            if (this.#callMetadata.startFn) {{
                                result = this.#callMetadata.startFn.apply(null, args?.startFnParams ?? []);
                            }}

                            return result;
                        }}


                        registerOnResolveHandler(f) {{
                            this.#onResolveHandlers.push(f);
                        }}

                        reject(subtaskErr) {{
                            if (this.#resolved) {{ return; }}

                            if (this.#onProgressFn) {{ this.#onProgressFn(); }}

                            if (this.#state === {subtask_class}.State.STARTING) {{
                                this.#state = {subtask_class}.State.CANCELLED_BEFORE_STARTED;
                            }} else if (this.#state === {subtask_class}.State.STARTED) {{
                                this.#state = {subtask_class}.State.CANCELLED_BEFORE_RETURNED;
                            }} else {{
                                throw new Error('cannot reject a completed subtask');
                            }}

                            this.#resolved = true;
                            this.#hostPendingResult = null;
                            this.#parentTask.removeSubtask(this);
                            this.#parentTask.reject(subtaskErr);
                        }}

                        onResolve(subtaskValue) {{
                            {debug_log_fn}('[{subtask_class}#onResolve()] args', {{
                                componentIdx: this.#componentIdx,
                                subtaskID: this.#id,
                                isAsync: this.isAsync,
                                childTaskID: this.childTaskID(),
                                parentTaskID: this.parentTaskID(),
                                parentTaskFnName: this.#parentTask?.entryFnName(),
                                fnName: this.fnName,
                            }});

                            if (this.#resolved) {{
                                throw new Error('subtask has already been resolved');
                            }}

                            if (this.#onProgressFn) {{ this.#onProgressFn(); }}

                            if (subtaskValue === null && this.#cancelRequested) {{
                                if (this.#state === {subtask_class}.State.STARTING) {{
                                    this.#state = {subtask_class}.State.CANCELLED_BEFORE_STARTED;
                                }} else {{
                                    if (this.#state !== {subtask_class}.State.STARTED) {{
                                        throw new Error('resolved subtask must have been started before cancellation');
                                    }}
                                    this.#state = {subtask_class}.State.CANCELLED_BEFORE_RETURNED;
                                }}
                            }} else {{
                                if (this.#state !== {subtask_class}.State.STARTED) {{
                                    throw new Error('resolved subtask must have been started before completion');
                                }}
                                this.#state = {subtask_class}.State.RETURNED;
                                // The host result is delivered to the guest, so it is no longer ours to dispose
                                this.#hostPendingResult = null;
                            }}

                            this.setResult(subtaskValue);

                            for (const f of this.#onResolveHandlers) {{
                                try {{
                                    f(subtaskValue);
                                }} catch (err) {{
                                    console.error("error during subtask resolve handler", err);
                                    throw err;
                                }}
                            }}

                            const callMetadata = this.getCallMetadata();

                            // TODO(fix): we should be able to easily have the caller's meomry
                            // to lower into here, but it's not present in PrepareCall
                            const memory = callMetadata.memory ?? this.#parentTask?.getReturnMemory() ?? {lookup_memories_for_component}{{ componentIdx: this.#parentTask?.componentIdx() }})[0]?.memory;
                            // NOTE: cancelled resolutions carry no value, so nothing is lowered
                            const returned = this.#state === {subtask_class}.State.RETURNED;
                            if (returned && callMetadata && !callMetadata.returnFn && (this.isAsync || callMetadata.funcTypeIsAsync) && callMetadata.resultPtr && memory) {{
                                const {{ resultPtr, realloc }} = callMetadata;
                                const lowers = callMetadata.lowers; // may have been updated in task.return of the child
                                if (lowers && lowers.length > 0) {{
                                    lowers[0]({{
                                        componentIdx: this.#componentIdx,
                                        memory,
                                        realloc,
                                        vals: [subtaskValue],
                                        storagePtr: resultPtr,
                                        stringEncoding: callMetadata.stringEncoding,
                                    }});
                                }}
                            }}

                            this.#resolved = true;
                            this.#parentTask.removeSubtask(this);

                            if (!this.isAsync) {{
                                this.deliverResolve();
                                const rep = this.waitableRep();
                                if (rep) {{
                                    try {{
                                        const removed = this.#getComponentState().handles.remove(rep);
                                        if (removed !== this) {{
                                            throw new Error("unexpectedly received non-self Subtask from handle removal");
                                        }}
                                        this.drop();
                                    }} catch (err) {{
                                        {debug_log_fn}('[{subtask_class}#onResolve()] failed to remove subtask after sync subtask completion', err);
                                    }}
                                }}
                            }}
                        }}

                        getStateNumber() {{ return this.#state; }}
                        isReturned() {{ return this.#state === {subtask_class}.State.RETURNED; }}

                        getCallMetadata() {{ return this.#callMetadata; }}

                        isResolved() {{
                            if (this.#state === {subtask_class}.State.STARTING
                                || this.#state === {subtask_class}.State.STARTED) {{
                                return false;
                            }}
                            if (this.#state === {subtask_class}.State.RETURNED
                                || this.#state === {subtask_class}.State.CANCELLED_BEFORE_STARTED
                                || this.#state === {subtask_class}.State.CANCELLED_BEFORE_RETURNED) {{
                                return true;
                            }}
                            throw new Error('unrecognized internal Subtask state [' + this.#state + ']');
                        }}

                        addLender(handle) {{
                            {debug_log_fn}('[{subtask_class}#addLender()] args', {{ handle }});
                            if (!handle || typeof handle.lends !== 'number') {{ throw new Error('missing/invalid lender handle [' + handle + ']'); }}

                            if (this.#lenders === null || this.isResolved()) {{
                                throw new Error('subtask has no lendors or has already been resolved');
                            }}

                            handle.lends++;
                            this.#lenders.push(handle);
                        }}

                        deliverResolve() {{
                            {debug_log_fn}('[{subtask_class}#deliverResolve()] args', {{
                                lenders: this.#lenders,
                                parentTaskID: this.parentTaskID(),
                                subtaskID: this.#id,
                                childTaskID: this.childTaskID(),
                                resolved: this.isResolved(),
                                resolveDelivered: this.resolveDelivered(),
                            }});

                            const cannotDeliverResolve = this.resolveDelivered() || !this.isResolved();
                            if (cannotDeliverResolve) {{
                                throw new Error('subtask cannot deliver resolution twice, and the subtask must be resolved');
                            }}

                            for (const lender of this.#lenders) {{
                                lender.lends--;
                            }}

                            this.#lenders = null;
                        }}

                        resolveDelivered() {{
                            {debug_log_fn}('[{subtask_class}#resolveDelivered()] args', {{ }});
                            if (this.#lenders === null && !this.isResolved()) {{
                                throw new Error('invalid subtask state, lenders missing and subtask has not been resolved');
                            }}
                            return this.#lenders === null;
                        }}

                        drop() {{
                            {debug_log_fn}('[{subtask_class}#drop()] args', {{
                                componentIdx: this.#componentIdx,
                                parentTaskID: this.#parentTask?.id(),
                                parentTaskFnName: this.#parentTask?.entryFnName(),
                                childTaskID: this.#childTask?.id(),
                                childTaskFnName: this.#childTask?.entryFnName(),
                                subtaskFnName: this.fnName,
                            }});
                            if (!this.#waitable) {{ throw new Error('missing/invalid inner waitable'); }}
                            if (!this.resolveDelivered()) {{
                                throw new {runtime_error_class}('cannot drop a subtask which has not yet resolved');
                            }}
                            if (this.#waitable) {{ this.#waitable.drop() }}
                            this.#dropped = true;
                        }}

                        #getComponentState() {{
                            const state = {get_or_create_async_state_fn}this.#componentIdx);
                            if (!state) {{
                                throw new Error('invalid/missing async state for component [' + this.#componentIdx + ']');
                            }}
                            return state;
                        }}

                        getWaitableHandleIdx() {{
                            {debug_log_fn}('[{subtask_class}#getWaitableHandleIdx()] args', {{ }});
                            if (!this.#waitable) {{ throw new Error('missing/invalid waitable'); }}
                            return this.waitableRep();
                        }}
                    }}
                "#));
            }

            Self::UnpackCallbackResult => {
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                let unpack_callback_result_fn =
                    render_args.require_intrinsic(Self::UnpackCallbackResult);
                let i32_typecheck_fn = render_args.require_intrinsic(Intrinsic::TypeCheckValidI32);
                output.push_str(&format!("
                    function {unpack_callback_result_fn}(result) {{
                        if (!({i32_typecheck_fn}(result))) {{ throw new Error('invalid callback return value [' + result + '], not a valid i32'); }}
                        const eventCode = result & 0xF;
                        // Canonical ABI `unpack_callback_result`: EXIT, YIELD and WAIT are the only codes.
                        if (eventCode > 2) {{
                            throw new {runtime_error_class}('unsupported callback code: ' + eventCode);
                        }}
                        if (result < 0 || result >= 2**32) {{ throw new {runtime_error_class}('invalid callback result'); }}
                        // TODO: table max length check?
                        const waitableSetRep = result >> 4;
                        return [eventCode, waitableSetRep];
                    }}
                ",
                ));
            }

            Self::DriverLoop => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let driver_loop_fn = render_args.require_intrinsic(Self::DriverLoop);
                let i32_typecheck = render_args.require_intrinsic(Intrinsic::TypeCheckValidI32);
                let to_int32 =
                    |operand| render_args.intrinsic_call(ConversionIntrinsic::ToInt32, operand);
                let event_code_i32 = to_int32("eventCode");
                let index_i32 = to_int32("index");
                let result_i32 = to_int32("result");
                let unpack_callback_result_fn =
                    render_args.require_intrinsic(Self::UnpackCallbackResult);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let waitable_set_class = render_args
                    .require_intrinsic(Intrinsic::Waitable(WaitableIntrinsic::WaitableSetClass));
                let async_event_code_enum =
                    render_args.require_intrinsic(Intrinsic::AsyncEventCodeEnum);
                let runtime_error_class =
                    render_args.require_intrinsic(Intrinsic::WebAssemblyRuntimeError);
                let report_trap_fn = render_args
                    .require_intrinsic(Intrinsic::Component(ComponentIntrinsic::ReportTrap));

                output.push_str(&format!(r#"
                    function {driver_loop_fn}(args) {{
                        {debug_log_fn}('[{driver_loop_fn}()] args', args);
                        const {{
                            componentState,
                            task,
                            fnName,
                            isAsync,
                        }} = args;
                        let callbackResult = args.callbackResult;

                        const callbackFnName = task.getCallbackFnName();
                        const componentIdx = task.componentIdx();

                        if (callbackResult instanceof Promise) {{
                            throw new Error("callbackResult should be a value, not a promise");
                        }}

                        if (callbackResult === undefined) {{
                            throw new Error("callback result should never be undefined");
                        }}

                        let callbackCode;
                        let waitableSetRep;
                        let unpacked;
                        const unpackCallback = (value) => {{
                            if (!({i32_typecheck}(value))) {{
                                throw new {runtime_error_class}('invalid callback result [' + value + '], not a number');
                            }}

                            unpacked = {unpack_callback_result_fn}(value);
                            callbackCode = unpacked[0];
                            waitableSetRep = unpacked[1];
                            if (callbackCode > 2) {{
                                throw new {runtime_error_class}('unsupported callback code: ' + callbackCode);
                            }}
                        }};

                        const cstate = {get_or_create_async_state_fn}componentIdx);

                        let eventCode;
                        let index;
                        let result;
                        let asyncRes;
                        let wset;

                        const handleError = (err) => {{
                            {debug_log_fn}('[{driver_loop_fn}()] error during async driver loop', {{
                                fnName,
                                callbackFnName,
                                componentIdx,
                                taskID: task.id(),
                                subtaskID: task.getParentSubtask()?.id(),
                                parentTaskID: task.getParentSubtask()?.getParentTask()?.id(),
                                event: {{
                                    eventCode,
                                    index,
                                    result,
                                }},
                                err,
                            }});
                            // A trap in the callback loop is a trap of the instance, like any other
                            // (Canonical ABI `canon_lift`, `unpack_callback_result`), so later calls
                            // into it trap too. Marking it trapped also reports the trap, which
                            // may fail no call of the host's.
                            if (!cstate.markTrapped(err)) {{
                                {report_trap_fn}(err);
                            }}
                            task.setErrored(err);
                            task.reject(err);
                            if (!task.isExited()) {{
                                task.exit({{ skipExclusiveLockCheck: true }});
                            }}
                        }};

                        const drive = () => {{
                            try {{
                                if (callbackCode !== 0) {{ componentState.exclusiveRelease(task.id()); }}

                                switch (callbackCode) {{
                                    case 0: // EXIT
                                        {debug_log_fn}('[{driver_loop_fn}()] async exit indicated', {{
                                            fnName,
                                            componentIdx,
                                            callbackFnName,
                                            taskID: task.id()
                                        }});
                                        task.exit({{ skipExclusiveLockCheck: true }});
                                        return;

                                    case 1: // YIELD
                                        {debug_log_fn}('[{driver_loop_fn}()] yield', {{
                                            fnName,
                                            componentIdx,
                                            callbackFnName,
                                            taskID: task.id()
                                        }});
                                        task.suspendUntilCallback({{
                                            cancellable: true,
                                            readyFn: () => true,
                                        }}, (keepGoing) => {{
                                            continueWithEvent(keepGoing
                                                ? {{
                                                    code: {async_event_code_enum}.NONE,
                                                    payload0: 0,
                                                    payload1: 0,
                                                }}
                                                : {{
                                                    code: {async_event_code_enum}.TASK_CANCELLED,
                                                    payload0: 0,
                                                    payload1: 0,
                                                }});
                                        }});
                                        task.settleCompletion();
                                        return;

                                    case 2: // WAIT for a given waitable set
                                        // (an invalid index traps, like `waitable-set.wait`)
                                        wset = waitableSetRep === 0 ? undefined : cstate.handles.get(waitableSetRep);
                                        if (!(wset instanceof {waitable_set_class})) {{
                                            throw new {runtime_error_class}(`unknown handle index ${{waitableSetRep >>> 0}}`);
                                        }}

                                        {debug_log_fn}('[{driver_loop_fn}()] waiting for event', {{
                                            fnName,
                                            componentIdx,
                                            callbackFnName,
                                            taskID: task.id(),
                                            waitableSetRep,
                                            waitableSetTargets: wset.targets(),
                                        }});

                                        wset.waitUntilCallback({{
                                            readyFn: () => true,
                                            task,
                                            cancellable: true,
                                        }}, continueWithEvent);
                                        task.settleCompletion();
                                        return;

                                    default:
                                        throw new {runtime_error_class}(`unsupported callback code: ${{callbackCode}}`);
                                }}
                            }} catch (err) {{
                                handleError(err);
                            }}
                        }};

                        const continueWithCallbackResult = (callbackRes) => {{
                            try {{
                                unpackCallback(callbackRes);

                                {debug_log_fn}('[{driver_loop_fn}()] callback result unpacked', {{
                                    fnName,
                                    componentIdx,
                                    callbackFnName,
                                    callbackRes,
                                    callbackCode,
                                    waitableSetRep,
                                }});
                                return drive();
                            }} catch (err) {{
                                handleError(err);
                            }}
                        }};

                        const runCallback = () => {{
                            try {{
                                // No callback runs once the component instance has trapped.
                                if (!task.isRejected()) {{
                                    try {{
                                        componentState.throwIfInterrupted();
                                    }} catch (err) {{
                                        task.setErrored(err);
                                        task.reject(err);
                                    }}
                                }}
                                if (task.isRejected()) {{
                                    {debug_log_fn}('[{driver_loop_fn}()] detected task rejection, leaving early');
                                    componentState.exclusiveRelease(task.id());
                                    if (!task.isExited()) {{
                                        task.exit({{ skipExclusiveLockCheck: true }});
                                    }}
                                    return;
                                }}
                                if (asyncRes.code === undefined) {{ throw new Error("missing event code from event"); }}
                                if (asyncRes.payload0 === undefined) {{ throw new Error("missing payload0 from event"); }}
                                if (asyncRes.payload1 === undefined) {{ throw new Error("missing payload1 from event"); }}

                                eventCode = asyncRes.code; // async event enum code
                                index = asyncRes.payload0; // varies (e.g. idx of related waitable set)
                                result = asyncRes.payload1; // varies (e.g. task state)
                                asyncRes = null;

                                {debug_log_fn}('[{driver_loop_fn}()] performing callback', {{
                                    fnName,
                                    componentIdx,
                                    taskID: task.id(),
                                    callbackFnName,
                                    eventCode,
                                    index,
                                    result
                                }});

                                const callbackRes = task.runCallbackFn(
                                    {event_code_i32},
                                    {index_i32},
                                    {result_i32},
                                );
                                if (callbackRes && typeof callbackRes.then === 'function') {{
                                    return callbackRes.then(continueWithCallbackResult, handleError);
                                }}
                                return continueWithCallbackResult(callbackRes);
                            }} catch (err) {{
                                handleError(err);
                            }}
                        }};

                        function continueWithEvent(event) {{
                            asyncRes = event;
                            const lock = componentState.acquireExclusiveLock(task.id());
                            if (lock && typeof lock.then === 'function') {{
                                return lock.then(runCallback, handleError);
                            }}
                            return runCallback();
                        }}

                        try {{
                            unpackCallback(callbackResult);
                            return drive();
                        }} catch (err) {{
                            handleError(err);
                        }}
                    }}
                "#,
                ));
            }

            // NOTE: the function that is output by this intrinsic also receives the
            // function that *should* be called (i.e. a trampoline to CallWasm, etc)
            //
            // LowerImport serves as the calling point of a lowered import that is *not*
            // a guest->guest async call.
            //
            // For example, consider a scenario where the host calls a guest that calls a host
            // import. The following entities are created:
            //
            // 1. A Task for the "entrypoint" exported guest fn
            // 2. A Subtask that wraps the component call to the imported host fn
            // 3. A Task for execution of the imported host fn
            //
            // Between (2) and (3), this LowerImport intrinsic should be called, serving a role
            // similar to PrepareCall/AsyncStartCall in guest->guest async lowered import calls.
            //
            Self::LowerImport => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let task_class = render_args.require_intrinsic(Self::AsyncTaskClass);
                let lower_import_fn = render_args.require_intrinsic(Self::LowerImport);
                let current_task_get_fn = render_args.require_intrinsic(Self::GetCurrentTask);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let async_event_code_enum =
                    render_args.require_intrinsic(Intrinsic::AsyncEventCodeEnum);
                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);
                let with_global_current_thread_meta_async_fn = render_args
                    .intrinsic_call_prefix(Intrinsic::WithGlobalCurrentThreadMetaFnAsync);
                let with_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::WithGlobalCurrentThreadMetaFn);
                let promise_with_resolvers_fn =
                    render_args.require_intrinsic(Intrinsic::PromiseWithResolversPonyfill);
                let check_may_leave_fn = render_args
                    .intrinsic_call_prefix(Intrinsic::Component(ComponentIntrinsic::CheckMayLeave));

                output.push_str(&format!(
                    r#"
                    function {lower_import_fn}(args) {{
                        const params = [...arguments].slice(1);
                        {debug_log_fn}('[{lower_import_fn}()] args', {{ args, params }});
                        const {{
                            functionIdx,
                            componentIdx,
                            isAsync,
                            isManualAsync,
                            paramLiftFns,
                            resultLowerFns,
                            hasResultPointer,
                            funcTypeIsAsync,
                            metadata,
                            memoryIdx,
                            getMemoryFn,
                            getReallocFn,
                            stringEncoding,
                            importFn,
                        }} = args;

                        {check_may_leave_fn}componentIdx);

                        const {{ taskID, threadID }} = {get_global_current_thread_meta_fn}componentIdx);

                        const taskMeta = {current_task_get_fn}(componentIdx, taskID);
                        if (!taskMeta) {{ throw new Error('invalid/missing async task meta'); }}

                        const task = taskMeta.task;
                        if (!task) {{ throw new Error('invalid/missing async task'); }}

                        const cstate = {get_or_create_async_state_fn}componentIdx);

                        if (!task.mayBlock() && funcTypeIsAsync && !isAsync) {{
                            throw new Error("non async exports cannot synchronously call async functions");
                        }}

                        // If there is an existing task, this should be part of a subtask
                        const memory = getMemoryFn();
                        // Canonical ABI lower appends result storage as a trailing
                        // param when async lower has any flat result, or sync lower
                        // has more than one flat result.
                        const resultPtr = hasResultPointer ? params[params.length - 1] >>> 0 : undefined;
                        const subtask = task.createSubtask({{
                           componentIdx,
                           parentTask: task,
                           fnName: importFn.fnName,
                           isAsync,
                           isManualAsync,
                           callMetadata: {{
                               memoryIdx,
                               memory,
                               realloc: getReallocFn?.(),
                               getReallocFn,
                               resultPtr,
                               lowers: resultLowerFns,
                               funcTypeIsAsync,
                               stringEncoding,
                           }}
                        }});
                        task.setReturnMemoryIdx(memoryIdx);
                        task.setReturnMemory(getMemoryFn());

                        subtask.onStart();

                        // If dealing with a sync lowered sync function, we can directly return results
                        //
                        // TODO(breaking): remove once we get rid of manual async import specification,
                        // as func types cannot be detected in that case only (and we don't need that w/ p3)
                        if (!isManualAsync && !isAsync && !funcTypeIsAsync) {{
                            const res = importFn(...params);
                            // TODO(breaking): remove once we get rid of manual async import specification,
                            // as func types cannot be detected in that case only (and we don't need that w/ p3)
                            if (!funcTypeIsAsync && !subtask.isReturned()) {{
                                throw new Error('post-execution subtasks must either be async or returned');
                            }}
                            return subtask.getResult();
                        }}

                        // Sync-lowered async functions requires async behavior because the callee *can* block,
                        // but this call must *act* synchronously and return immediately with the result
                        // (i.e. not returning until the work is done)
                        //
                        // TODO(breaking): remove checking for manual async specification here, once we can go p3-only
                        //
                        if (!isManualAsync && !isAsync && funcTypeIsAsync) {{
                            const {{ promise, resolve, reject }} = {promise_with_resolvers_fn}();
                            queueMicrotask(async () => {{
                                try {{
                                    const pending = {with_global_current_thread_meta_async_fn}{{
                                        taskID: task.id(),
                                        threadID,
                                        componentIdx: task.componentIdx(),
                                        fn: () => importFn(...params),
                                    }});
                                    // The calling thread blocks until the host settles the call.
                                    if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {{
                                        task.endInitialInvocationOnBlock();
                                    }}
                                    await pending;
                                    if (!subtask.isResolved()) {{
                                        await task.suspendUntil({{ readyFn: () => subtask.isResolved() }});
                                    }}
                                    resolve(subtask.getResult());
                                }} catch (err) {{
                                    reject(err);
                                }}
                            }});
                            return promise;
                        }}

                        // NOTE: at this point we know that we are working with an async lowered import

                        subtask.setOnProgressFn(() => {{
                            subtask.setPendingEvent(() => {{
                                if (subtask.isResolved()) {{ subtask.deliverResolve(); }}
                                const event = {{
                                    code: {async_event_code_enum}.SUBTASK,
                                    payload0: subtask.waitableRep(),
                                    payload1: subtask.getStateNumber(),
                                }}
                                return event;
                            }});
                        }});

                        // This is a hack to maintain backwards compatibility with
                        // manually-specified async imports, used in wasm exports that are
                        // not actually async (but are specified as so).
                        //
                        // This is not normal p3 sync behavior but instead anticipating that
                        // the caller that is doing manual async will be waiting for a promise that
                        // resolves to the *actual* result.
                        //
                        // TODO(breaking): remove once manually specified async is removed
                        //
                        // There are a few cases:
                        // 1. sync function with async types (e.g. `f: func() -> stream<u32>`)
                        // 2. async function with async types (e.g. `f: async func() -> stream<u32>`)
                        // 3. async function with sync types (e.g. `f: async func() -> list<u32>`)
                        // 4. sync function with non-async types (e.g. `f: func() -> list<u32>`)
                        //
                        // This hack *only* applies to 4 -- the case where an async JS host function
                        // is supplied to a Wasm export which does *not* need to do any async abi
                        // lifting/lowering (async ABI did not exist when JSPI integratiton was
                        // initially merged to enable asynchronously returning values from the host)
                        //
                        const requiresManualAsyncResult = !isAsync && !funcTypeIsAsync && isManualAsync;
                        let manualAsyncResult;
                        if (requiresManualAsyncResult) {{
                            manualAsyncResult = {promise_with_resolvers_fn}();
                        }}

                        const finishAsyncLower = () => {{
                            const subtaskState = subtask.getStateNumber();
                            if (subtaskState < 0 || subtaskState >= 2**4) {{
                                throw new Error('invalid subtask state, out of valid range');
                            }}
                            let res;
                            // An async-lowered import whose callee resolved synchronously returns
                            // [Subtask.State.RETURNED] only and no subtask handle is exposed.
                            if (subtask.isReturned()) {{
                                // The on-progress handler parked a pending SUBTASK event on the
                                // waitable when the import settled. The guest never learns this
                                // waitable's rep (we return a bare RETURNED state), so consume the
                                // event now -- otherwise a stale event is left parked forever (and
                                // the waitable can never be dropped).
                                if (subtask.hasPendingEvent()) {{
                                    subtask.getPendingEvent();
                                }}
                                if (!subtask.resolveDelivered()) {{
                                    subtask.deliverResolve();
                                }}
                                if (subtask.waitableRep() !== null) {{
                                    const removed = cstate.handles.remove(subtask.waitableRep());
                                    if (removed !== subtask) {{
                                        throw new Error('subtask handle cleanup removed unexpected entry');
                                    }}
                                }}
                                subtask.drop();
                                res = subtaskState;
                            }} else {{
                                res = Number(subtask.ensureHandle()) << 4 | subtaskState;
                            }}
                            {debug_log_fn}('[{lower_import_fn}()] async-lowered import return', {{
                                fnName: importFn.fnName,
                                componentIdx,
                                subtaskID: subtask.id(),
                                waitableRep: subtask.waitableRep(),
                                subtaskState,
                                eagerReturn: subtask.isReturned(),
                                packedResult: res,
                            }});
                            return res;
                        }};

                        // Canonical async lowering returns a status in the current guest
                        // turn. Start the trampoline now so it captures this subtask
                        // before another import is issued; only its host result is async.
                        if (isAsync) {{
                            try {{
                                if (!subtask.cancellationRequested() && task.taskState() !== {task_class}.State.CANCEL_PENDING) {{
                                    const pending = {with_global_current_thread_meta_fn}{{
                                        taskID: task.id(),
                                        threadID,
                                        componentIdx: task.componentIdx(),
                                        fn: () => importFn(...params),
                                    }});
                                    Promise.resolve(pending).catch((err) => {{
                                        task.setErrored(err);
                                        task.reject(err);
                                    }});
                                }}
                                return finishAsyncLower();
                            }} catch (err) {{
                                task.setErrored(err);
                                task.reject(err);
                                throw err;
                            }}
                        }}

                        // Build a response that *may* resolve quickly

                        queueMicrotask(async () => {{
                            try {{
                                // The async host call has not started yet. If the
                                // enclosing guest task has pending cancellation,
                                // leave this subtask for the guest cancellation callback
                                // to retire without invoking host code after cancellation.
                                // Imports issued by the cancellation callback itself
                                // must still run so the guest can finish its cleanup.
                                if (subtask.cancellationRequested() || task.taskState() === {task_class}.State.CANCEL_PENDING) {{ return; }}
                                {debug_log_fn}('[{lower_import_fn}()] calling lowered import', {{ importFn, params }});
                                await {with_global_current_thread_meta_async_fn}{{
                                    taskID: task.id(),
                                    threadID,
                                    componentIdx: task.componentIdx(),
                                    fn: () => importFn(...params),
                                }});
                                if (requiresManualAsyncResult) {{
                                    manualAsyncResult.resolve(subtask.getResult());
                                }}
                            }} catch (err) {{
                                {debug_log_fn}("[{lower_import_fn}()] import fn error:", err);
                                if (requiresManualAsyncResult) {{
                                    manualAsyncResult.reject(err);
                                    return;
                                }}
                                task.setErrored(err);
                                task.reject(err);
                            }}
                        }});

                        if (requiresManualAsyncResult) {{ return manualAsyncResult.promise; }}

                        return new Promise((resolve, reject) => {{
                            setTimeout(() => {{
                                // NOTE: whether the import settled before this timer fires is a race
                                // between the import's settlement (microtask + any host timers), this
                                // setTimeout(0), and JSPI resume scheduling -- engines order these
                                // differently (e.g. V8 13.6 vs 14.x). Either outcome is CABI-legal,
                                // but the invariants of each branch must hold independently, and this
                                // promise must *always* settle (an unhandled throw here would leave a
                                // JSPI-suspended guest suspended forever).
                                try {{
                                    resolve(finishAsyncLower());
                                }} catch (err) {{
                                    reject(err);
                                }}
                            }}, 0);
                        }});
                    }}
                    "#
                ));
            }

            // This version of lower import is sync, doing any requried work in the background,
            // explicitly for older P2 components targeted by jco transpile. We need this because
            // JSPI will not allow calling suspending imports from regular functions, which
            // means that a sync export will not be able to call a 'manually async' import.
            //
            // TODO(breaking): remove when manually specifying async imports/expors is removed.
            //
            Self::LowerSyncImport => {
                unreachable!("only selected with a sync-capable Component Model runtime")
            }
            Self::GuardSyncRealloc => {
                unreachable!("only selected with a sync-capable Component Model runtime")
            }
            Self::LowerImportBackwardsCompat => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let lower_import_backwards_compat_fn =
                    render_args.require_intrinsic(Self::LowerImportBackwardsCompat);
                let current_task_get_fn = render_args.require_intrinsic(Self::GetCurrentTask);
                let create_new_current_thread_fn =
                    render_args.require_intrinsic(Self::CreateNewCurrentImplicitThread);
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let async_event_code_enum =
                    render_args.require_intrinsic(Intrinsic::AsyncEventCodeEnum);
                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);
                let set_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::SetGlobalCurrentThreadMetaFn);
                let clear_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::ClearGlobalCurrentThreadMetaFn);
                let promise_with_resolvers_fn =
                    render_args.require_intrinsic(Intrinsic::PromiseWithResolversPonyfill);
                let check_may_leave_fn = render_args
                    .intrinsic_call_prefix(Intrinsic::Component(ComponentIntrinsic::CheckMayLeave));

                output.push_str(&format!(
                    r#"
                    function {lower_import_backwards_compat_fn}(args) {{
                        const params = [...arguments].slice(1);
                        {debug_log_fn}('[{lower_import_backwards_compat_fn}()] args', {{ args, params }});
                        const {{
                            functionIdx,
                            componentIdx,
                            isAsync,
                            isManualAsync,
                            paramLiftFns,
                            resultLowerFns,
                            hasResultPointer,
                            funcTypeIsAsync,
                            metadata,
                            memoryIdx,
                            getMemoryFn,
                            getReallocFn,
                            importFn,
                            stringEncoding,
                        }} = args;

                        {check_may_leave_fn}componentIdx);

                        const meta = {get_global_current_thread_meta_fn}componentIdx);
                        let taskMeta = meta && {current_task_get_fn}(componentIdx, meta.taskID);
                        let createdTask;

                        // Some components depend on initialization logic (i.e. `_initialize` or some such
                        // core wasm export) that is embedded in the component, but is not executed or wizer'd
                        // away before the transpiled component is attempted to be used.
                        //
                        // These components execut their initialization logic *when they are imported* in the
                        // transpiled context -- so we may get a call to an export that is lowered without going
                        // through `CallWasm` or `CallInterface`.
                        //
                        // A nested synchronous call can leave global metadata for a task
                        // that has already exited. Treat it like a call with no current task.
                        if (!taskMeta) {{
                           if (funcTypeIsAsync || (isAsync && !isManualAsync)) {{
                               throw new Error('p3 async wasm exports cannot use backwards compat auto-task init');
                           }}

                            const {{ task: newTask, taskID: newTaskID, threadID: newThreadID }} = {create_new_current_thread_fn}({{
                                componentIdx,
                                isAsync,
                                isManualAsync,
                                callingWasmExport: false,
                            }});
                            createdTask = newTask;

                            // Since we're managing the task creation ourselves we must clear ourselves
                            createdTask.registerOnResolveHandler(() => {{
                                {clear_global_current_thread_meta_fn}{{
                                    taskID: task.id(),
                                    threadID: newThreadID,
                                    componentIdx: task.componentIdx(),
                                }});
                            }});

                            {set_global_current_thread_meta_fn}{{
                                componentIdx,
                                taskID: newTaskID,
                                threadID: newThreadID,
                            }});

                            taskMeta = {current_task_get_fn}(componentIdx, newTaskID);
                        }}
                        if (!taskMeta) {{
                            throw new Error('invalid/missing async task meta');
                        }}

                        const task = taskMeta.task;
                        if (!task) {{ throw new Error('invalid/missing async task'); }}

                        const cstate = {get_or_create_async_state_fn}componentIdx);

                        if (!task.mayBlock() && funcTypeIsAsync && !isAsync) {{
                            throw new Error("non async exports cannot synchronously call async functions");
                        }}

                        // If there is an existing task, this should be part of a subtask
                        const memory = getMemoryFn();
                        // Canonical ABI lower appends result storage as a trailing
                        // param when async lower has any flat result, or sync lower
                        // has more than one flat result.
                        const resultPtr = hasResultPointer ? params[params.length - 1] >>> 0 : undefined;
                        const subtask = task.createSubtask({{
                           componentIdx,
                           parentTask: task,
                           fnName: importFn.fnName,
                           isAsync,
                           isManualAsync,
                           callMetadata: {{
                               memoryIdx,
                               memory,
                               realloc: getReallocFn?.(),
                               getReallocFn,
                               resultPtr,
                               lowers: resultLowerFns,
                               funcTypeIsAsync,
                               stringEncoding,
                           }}
                        }});
                        task.setReturnMemoryIdx(memoryIdx);
                        task.setReturnMemory(getMemoryFn());

                        subtask.onStart();

                        // If dealing with a sync lowered sync function, we can directly return results
                        //
                        // TODO(breaking): remove once we get rid of manual async import specification,
                        // as func types cannot be detected in that case only (and we don't need that w/ p3)
                        if (!isManualAsync && !isAsync && !funcTypeIsAsync) {{
                            if (createdTask) {{ createdTask.enterSync(); }}

                            const res = importFn(...params);

                            // TODO(breaking): remove once we get rid of manual async import specification,
                            // as func types cannot be detected in that case only (and we don't need that w/ p3)
                            if (!funcTypeIsAsync && !subtask.isReturned()) {{
                                throw new Error('post-execution subtasks must either be async or returned');
                            }}

                            const syncRes = subtask.getResult();
                            if (createdTask) {{
                                createdTask.resolve([syncRes]);
                                createdTask.exit();
                            }}

                            return syncRes;
                        }}

                        // Sync-lowered async functions requires async behavior because the callee *can* block,
                        // but this call must *act* synchronously and return immediately with the result
                        // (i.e. not returning until the work is done)
                        //
                        // TODO(breaking): remove checking for manual async specification here, once we can go p3-only
                        //
                        if (!isManualAsync && !isAsync && funcTypeIsAsync) {{
                            const {{ promise, resolve, reject }} = {promise_with_resolvers_fn}();
                            queueMicrotask(async () => {{
                                try {{
                                    await importFn(...params);
                                    if (!subtask.isResolved()) {{
                                        await task.suspendUntil({{ readyFn: () => subtask.isResolved() }});
                                    }}
                                    resolve(subtask.getResult());
                                }} catch (err) {{
                                    reject(err);
                                }}
                            }});
                            return promise;
                        }}

                        // NOTE: at this point we know that we are working with an async lowered import

                        const subtaskState = subtask.getStateNumber();
                        if (subtaskState < 0 || subtaskState >= 2**4) {{
                            throw new Error('invalid subtask state, out of valid range');
                        }}

                        subtask.setOnProgressFn(() => {{
                            subtask.setPendingEvent(() => {{
                                if (subtask.isResolved()) {{ subtask.deliverResolve(); }}
                                const event = {{
                                    code: {async_event_code_enum}.SUBTASK,
                                    payload0: subtask.waitableRep(),
                                    payload1: subtask.getStateNumber(),
                                }}
                                return event;
                            }});
                        }});

                        // This is a hack to maintain backwards compatibility with
                        // manually-specified async imports, used in wasm exports that are
                        // not actually async (but are specified as so).
                        //
                        // This is not normal p3 sync behavior but instead anticipating that
                        // the caller that is doing manual async will be given the *actual* result,
                        // or a promise that resolves to it.
                        //
                        // TODO(breaking): remove once manually specified async is removed
                        //
                        // There are a few cases:
                        // 1. sync function with async types (e.g. `f: func() -> stream<u32>`)
                        // 2. async function with async types (e.g. `f: async func() -> stream<u32>`)
                        // 3. async function with sync types (e.g. `f: async func() -> list<u32>`)
                        // 4. sync function with non-async types (e.g. `f: func() -> list<u32>`)
                        //
                        // This hack *only* applies to 4 -- the case where an async JS host function
                        // is supplied to a Wasm export which does *not* need to do any async abi
                        // lifting/lowering (async ABI did not exist when JSPI integratiton was
                        // initially merged to enable asynchronously returning values from the host)
                        //
                        // The host is called now rather than in a microtask, so that a host which
                        // answers synchronously is answered synchronously: a task that cannot block
                        // (e.g. a resource destructor) traps on a promise.
                        if (!isAsync && !funcTypeIsAsync && isManualAsync) {{
                            {debug_log_fn}('[{lower_import_backwards_compat_fn}()] calling lowered import', {{ importFn, params }});
                            if (createdTask) {{ createdTask.enterSync(); }}
                            try {{
                                const res = importFn(...params);
                                const isPromise = res !== null &&
                                    (typeof res === 'object' || typeof res === 'function') &&
                                    typeof res.then === 'function';
                                // Without a current task the call cannot block, and its caller
                                // traps on a promise, so a task created for it ends now.
                                if (createdTask) {{ createdTask.resolve([isPromise ? undefined : res]); }}
                                if (!isPromise) {{ return subtask.getResult(); }}
                                return Promise.resolve(res).then(() => subtask.getResult());
                            }} catch (err) {{
                                if (createdTask) {{ createdTask.reject(err); }}
                                throw err;
                            }} finally {{
                                // Resolution delivers the result; exit retires the implicit
                                // thread and removes the task from the component's registry.
                                if (createdTask) {{ createdTask.exit(); }}
                            }}
                        }}

                        queueMicrotask(async () => {{
                            try {{
                                {debug_log_fn}('[{lower_import_backwards_compat_fn}()] calling lowered import', {{ importFn, params }});
                                if (createdTask) {{ await createdTask.enter(); }}

                                const asyncRes = await importFn(...params);
                                if (createdTask) {{ createdTask.resolve([asyncRes]); }}
                            }} catch (err) {{
                                {debug_log_fn}("[{lower_import_backwards_compat_fn}()] import fn error:", err);
                                task.setErrored(err);
                                task.reject(err);
                            }}
                        }});

                        {debug_log_fn}('[{lower_import_backwards_compat_fn}()] async-lowered import return', {{
                            fnName: importFn.fnName,
                            componentIdx,
                            subtaskID: subtask.id(),
                            waitableRep: subtask.waitableRep(),
                            subtaskState,
                            packedResult: Number(subtask.waitableRep()) << 4 | subtaskState,
                        }});

                        return Number(subtask.ensureHandle()) << 4 | subtaskState;
                    }}
                    "#
                ));
            }

            // This call receives the following params:
            // - caller instance
            // - callee async (0 for sync)
            // - callee instance
            //
            // Note that symmetric guest calls are may be called before lowered import calls as well.
            //
            // Symmentric guest enters are marked as as async because they must possibly wait for
            // the availability (unlock) of component instances that they run on.
            //
            Self::EnterSymmetricSyncGuestCall => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let enter_symmetric_sync_guest_call_fn = self.name();
                let get_current_task_fn = render_args
                    .require_intrinsic(Intrinsic::AsyncTask(AsyncTaskIntrinsic::GetCurrentTask));
                let get_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::GetGlobalCurrentThreadMetaFn);
                let create_new_current_thread_fn = render_args.require_intrinsic(
                    Intrinsic::AsyncTask(AsyncTaskIntrinsic::CreateNewCurrentImplicitThread),
                );
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let set_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::SetGlobalCurrentThreadMetaFn);
                let symmetric_sync_guest_call_stack =
                    render_args.require_intrinsic(Self::SymmetricSyncGuestCallStack);
                let current_task_may_block =
                    render_args.require_intrinsic(Self::CurrentTaskMayBlock);

                // TODO: find a way to get the callee function/export name for the executing symmetric call,
                // at present we only have the current executing task which is far outside
                // (ex. 'run()' that was executing in the caller when the callee is 'set_value()' in the callee)
                output.push_str(&format!(
                    r#"
                    function {enter_symmetric_sync_guest_call_fn}(callerComponentIdx, calleeIsAsync, calleeComponentIdx, syncOnly = false) {{
                        {debug_log_fn}('[{enter_symmetric_sync_guest_call_fn}()] args', {{
                            callerComponentIdx,
                            calleeIsAsync,
                            calleeComponentIdx
                        }});

                        const cstate = {get_or_create_async_state_fn}calleeComponentIdx);

                        // The conditional JSPI trampoline probes this path before
                        // invoking its Suspending fallback. Avoid creating either
                        // task until the probe knows that entry can complete in the
                        // current Wasm turn.
                        if (syncOnly && calleeIsAsync && cstate.isExclusivelyLocked()) {{
                            return 0;
                        }}

                        const callerThreadMeta = {get_global_current_thread_meta_fn}callerComponentIdx);
                        if (!callerThreadMeta) {{ throw new Error('missing current caller thread metadata'); }}
                        const callerTaskMeta = {get_current_task_fn}(callerComponentIdx, callerThreadMeta.taskID);
                        if (!callerTaskMeta) {{ throw new Error('missing current caller task metadata'); }}
                        const callerTask = callerTaskMeta.task;
                        if (!callerTask) {{ throw new Error('missing current caller task'); }}
                        if (callerThreadMeta.taskID !== callerTask.id()) {{
                            throw new Error('missing current caller thread metadata');
                        }}
                        const callerThreadID = callerThreadMeta.threadID;

                        const subtask = callerTask.createSubtask({{
                           componentIdx: callerComponentIdx,
                           parentTask: callerTask,
                           // This adapter is a synchronous lowering even when
                           // the callee's component function is async. Its
                           // bookkeeping subtask is never exposed to the guest.
                           isAsync: false,
                        }});

                        const {{ task: newTask, taskID: newTaskID, threadID: newThreadID }} = {create_new_current_thread_fn}({{
                            componentIdx: calleeComponentIdx,
                            isAsync: !!calleeIsAsync,
                            // A manually-async root uses one JSPI stack through any
                            // sync-typed component adapters on the way to its configured
                            // async import, so preserve that compatibility mode here.
                            isManualAsync: callerTask.isManualAsync(),
                            entryFnName: [
                                'task',
                                callerTask.id(),
                                'subtask',
                                subtask.id(),
                                'task',
                                'new-sync-guest-task',
                            ].join("/"),
                            // Sync-typed functions do not participate in an
                            // instance's async exclusive-lock protocol. This is
                            // what permits ordinary synchronous reentrance.
                            callingWasmExport: !!calleeIsAsync,
                        }});
                        newTask.setFuncTypeIsAsync(!!calleeIsAsync);

                        // This symmetric adapter uses a synchronous canonical lift,
                        // even when the component function type itself is async.
                        newTask.setCalleeIsAsync(false);
                        subtask.setChildTask(newTask);
                        newTask.setParentSubtask(subtask);

                        subtask.onStart();

                        const finishEnter = () => {{
                            {set_global_current_thread_meta_fn}{{
                                threadID: newThreadID,
                                taskID: newTask.id(),
                                componentIdx: newTask.componentIdx(),
                            }});
                            {symmetric_sync_guest_call_stack}.push({{
                                componentIdx: newTask.componentIdx(),
                                threadID: newThreadID,
                                callerThreadID,
                                previousTaskMayBlock: {current_task_may_block}.value,
                            }});
                            {current_task_may_block}.value = newTask.mayBlock() ? 1 : 0;
                            newTask.beginSyncCall();

                            {debug_log_fn}('[{enter_symmetric_sync_guest_call_fn}()] finished preparing', {{
                                callerComponentIdx,
                                calleeComponentIdx,
                                subtaskID: subtask.id(),
                                newTaskID: newTask.id(),
                            }});
                        }};

                        // Take the callee's per-turn exclusive lock. Uncontended entry
                        // stays fully synchronous (returning a non-promise means the
                        // Suspending-wrapped trampoline does not suspend, so pure-sync
                        // compositions keep working without WebAssembly.promising).
                        // Contended entry queues FIFO on the holder instead of silently
                        // stealing the hold; the returned
                        // promise suspends the caller's (JSPI) stack until ownership.
                        if (!newTask.needsExclusiveLock()) {{
                            finishEnter();
                            return 1;
                        }}
                        if (!cstate.isExclusivelyLocked()) {{
                            cstate.exclusiveLock(newTask.id());
                            finishEnter();
                            return 1;
                        }}
                        return cstate.acquireExclusiveLock(newTask.id()).then(() => {{
                            finishEnter();
                            return 1;
                        }});
                    }}
                    "#,
                ));
            }

            Self::ExitSymmetricSyncGuestCall => {
                let debug_log_fn = render_args.require_intrinsic(Intrinsic::DebugLog);
                let exit_symmetric_sync_guest_call_fn = self.name();
                let get_or_create_async_state_fn = render_args.intrinsic_call_prefix(
                    Intrinsic::Component(ComponentIntrinsic::GetOrCreateAsyncState),
                );
                let get_current_task_fn = render_args
                    .require_intrinsic(Intrinsic::AsyncTask(AsyncTaskIntrinsic::GetCurrentTask));
                let set_global_current_thread_meta_fn =
                    render_args.intrinsic_call_prefix(Intrinsic::SetGlobalCurrentThreadMetaFn);
                let symmetric_sync_guest_call_stack =
                    render_args.require_intrinsic(Self::SymmetricSyncGuestCallStack);
                let current_task_may_block =
                    render_args.require_intrinsic(Self::CurrentTaskMayBlock);

                // NOTE: we need to end the task (and clear task machinery/set relevant state)
                // for sync->sync guest calls here because normal task machinery does not work
                // *at all* during the guest sync execution (i.e. there is no call to `CallWasm`).
                //
                output.push_str(&format!(
                    r#"
                    function {exit_symmetric_sync_guest_call_fn}() {{
                        const {{ componentIdx, threadID, callerThreadID, previousTaskMayBlock }} = {symmetric_sync_guest_call_stack}.pop();
                        const cstate = {get_or_create_async_state_fn}componentIdx);

                        const taskMeta = {get_current_task_fn}(componentIdx);
                        if (!taskMeta) {{ throw new Error('missing current caller task metadata'); }}
                        const task = taskMeta.task;
                        if (!task) {{ throw new Error('missing current caller task'); }}

                        {debug_log_fn}('[{exit_symmetric_sync_guest_call_fn}()] exiting', {{
                            componentIdx,
                            taskID: task.id(),
                            subtask: task.getParentSubtask(),
                            subtaskID: task.getParentSubtask()?.id(),
                            parent: task.getParentSubtask()?.getParentTask(),
                        }});

                        const callerTask = task.getParentSubtask().getParentTask();
                        task.resolve([]);
                        task.exit();

                        {current_task_may_block}.value = previousTaskMayBlock;

                        // Restoring the caller directly is important for recursive
                        // calls into the same component: an enclosing synchronous
                        // metadata wrapper may already have restored its task before
                        // this exit trampoline runs.
                        {set_global_current_thread_meta_fn}{{
                            taskID: callerTask.id(),
                            threadID: callerThreadID,
                            componentIdx: callerTask.componentIdx(),
                        }});
                    }}
                    "#,
                ));
            }

            Self::SymmetricSyncGuestCallStack => {
                let var_name = self.name();
                output.push_str(&format!("let {var_name} = [];\n"));
            }

            // Bindings request these only from the component model runtime package.
            Self::StartExportTask
            | Self::EnterSyncExportTask
            | Self::ExitExportTask
            | Self::FailExportTask => {
                unreachable!(
                    "{} is provided only by the component model runtime package",
                    self.name()
                )
            }
        }
    }
}
