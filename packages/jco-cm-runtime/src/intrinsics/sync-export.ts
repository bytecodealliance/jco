import type { SyncExportModule } from '../runtime.js';

/** Bind a store's task operations once. Each invocation owns its borrow scope and registers. */
export const createSyncExportRunner: SyncExportModule['createSyncExportRunner'] = (context) =>
    function runSyncExport(options, body) {
        const { componentIdx, entryFnName, stringEncoding, errHandling, resultType, memoryIdx, getMemory } = options;
        const state = context.lookup(componentIdx);
        state.throwIfTrapped();
        const { task } = context.createTask({
            componentIdx,
            entryFnName,
            stringEncoding,
            errHandling,
            isAsync: false,
            isManualAsync: false,
            preserveFutureResult: false,
            callbackFnName: null,
            callingWasmExport: true,
            indexOnEntry: true,
        });
        if (context.mayBlock) {
            task.setCalleeIsAsync(false);
            task.setFuncTypeIsAsync(false);
            if (resultType !== undefined) {
                task.setReturnResultTypeIdx(resultType);
            }
        }
        task.enterSync();
        const threadID = task.defaultThread().id();
        if (context.mayBlock) {
            context.mayBlock.value = task.mayBlock() ? 1 : 0;
            if (memoryIdx !== undefined && getMemory) {
                task.setReturnMemoryIdx(memoryIdx);
                task.setReturnMemory(getMemory());
            }
            task.setLiftMemory(getMemory?.() ?? null);
        }

        // Only a failure at the core call boundary poisons the instance here.
        // Lowering, lifting and post-return have their own canonical trap rules.
        function invoke<R>(call: () => R): R {
            let result: R;
            try {
                result = call();
            } catch (cause) {
                const error =
                    typeof context.Exception === 'function' && cause instanceof context.Exception
                        ? new context.RuntimeError(context.uncaughtException, { cause })
                        : cause;
                state.markTrapped(error);
                task.setErrored(error);
                task.reject(error);
                task.exit();
                throw error;
            }
            task.endInitialInvocation();
            return result;
        }

        return context.withTask({
            taskID: task.id(),
            componentIdx,
            threadID,
            fn() {
                try {
                    return body(task, invoke);
                } catch (error) {
                    if (!task.isResolvedState()) {
                        task.setErrored(error);
                        task.reject(error);
                    }
                    if (!task.isExited()) {
                        task.exit({ skipExclusiveLockCheck: true });
                    }
                    throw error;
                }
            },
        });
    };
