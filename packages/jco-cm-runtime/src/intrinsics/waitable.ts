import { storeEventInComponentMemory } from './host.js';
import type {
    AsyncEventCodes,
    ComponentWaitable,
    ComponentWaitableSet,
    WaitableEvent,
    Waitable as WaitableType,
    WaitableWaitOptions,
    WaitableConstructor,
    WaitableSetConstructor,
    WaitableSetNewContext,
    WaitableSetWaitContext,
    WaitableSetPollContext,
    WaitableSetDropContext,
    WaitableJoinContext,
    WaitableMemoryContext,
    WaitableStoreEventOptions,
    WaitableSet as WaitableSetType,
    WaitableSetRemoveContext,
    ComponentAsyncState,
} from '../runtime.js';
import { debugLog } from './core/debug.js';
import { promiseWithResolvers } from './core/promises.js';
import { getOrCreateAsyncState } from './component.js';
import { getCurrentTask } from './async-task/task-operations.js';
import { isThenable } from './async-task/helpers.js';
import { WAITABLE_SYNC_IN_SET } from './sync-waiter.js';

function defineWaitable() {
    return class Waitable {
        #componentIdx: number | undefined;

        #pendingEventFn: (() => WaitableEvent) | null = null;

        #promise!: Promise<void>;
        #resolve!: () => void;
        #reject!: (error: unknown) => void;

        #waitableSet: ComponentWaitableSet | null = null;

        #hasSyncWaiter = false;

        #idx: number | null = null; // to component-global waitables

        target: unknown;

        constructor(args: { componentIdx?: number; target?: unknown }) {
            const { componentIdx } = args;
            this.#componentIdx = componentIdx;
            this.target = args.target;
            this.#resetPromise();
        }

        componentIdx() {
            return this.#componentIdx;
        }
        isInSet() {
            return this.#waitableSet !== null;
        }

        /** Whether a synchronous built-in is blocked waiting on this waitable. */
        hasSyncWaiter() {
            return this.#hasSyncWaiter;
        }
        setSyncWaiter(value: boolean) {
            this.#hasSyncWaiter = value;
        }

        idx() {
            return this.#idx;
        }
        setIdx(idx: number) {
            if (idx === 0) {
                throw new Error('waitable idx cannot be zero');
            }
            this.#idx = idx;
        }

        setTarget(tgt: unknown) {
            this.target = tgt;
        }

        #resetPromise() {
            const { promise, resolve, reject } = promiseWithResolvers<void>();
            this.#promise = promise;
            this.#resolve = resolve;
            this.#reject = reject;
        }

        resolve() {
            this.#resolve();
        }
        reject(err: unknown) {
            this.#reject(err);
        }
        promise() {
            return this.#promise;
        }

        hasPendingEvent() {
            // debugLog('[Waitable#hasPendingEvent()]', {
            //     componentIdx: this.#componentIdx,
            //     waitable: this,
            //     waitableSet: this.#waitableSet,
            //     hasPendingEvent: this.#pendingEventFn !== null,
            // });
            return this.#pendingEventFn !== null;
        }

        setPendingEvent(fn: () => WaitableEvent) {
            DEBUG: debugLog('[Waitable#setPendingEvent()] args', {
                waitable: this,
                inSet: this.#waitableSet,
            });
            this.#pendingEventFn = fn;
        }

        getPendingEvent() {
            DEBUG: debugLog('[Waitable#getPendingEvent()] args', {
                waitable: this,
                inSet: this.#waitableSet,
                hasPendingEvent: this.#pendingEventFn !== null,
            });
            if (this.#pendingEventFn === null) {
                return null;
            }
            const eventFn = this.#pendingEventFn;
            this.#pendingEventFn = null;
            const e = eventFn();
            this.#resetPromise();
            return e;
        }

        join(waitableSet: ComponentWaitableSet | null) {
            DEBUG: debugLog('[Waitable#join()] args', {
                waitable: this,
                waitableSet: waitableSet,
                isRemoval: waitableSet === null,
            });

            if (waitableSet === undefined) {
                throw new TypeError('waitable set must be not be undefined');
            }

            if (this.#waitableSet) {
                this.#waitableSet.removeWaitable(this);
            }

            this.#waitableSet = waitableSet;

            if (waitableSet) {
                waitableSet.addWaitable(this);
            }
        }

        drop() {
            DEBUG: debugLog('[Waitable#drop()] args', {
                componentIdx: this.#componentIdx,
                waitable: this,
            });
            this.join(null);
        }

        async waitForPendingEvent(args: Parameters<WaitableType['waitForPendingEvent']>[0]) {
            const { cstate } = args;
            if (!cstate) {
                throw new TypeError('missing component state');
            }

            if (this.#waitableSet !== null || this.#hasSyncWaiter) {
                throw new Error('waitable is already in a set/has a sync waiter');
            }
            this.#hasSyncWaiter = true;
            try {
                await cstate.waitUntil({
                    cancellable: false,
                    readyFn: () => this.hasPendingEvent(),
                });
            } finally {
                this.#hasSyncWaiter = false;
            }
        }
    };
}
let sharedWaitable: ReturnType<typeof defineWaitable>;

/**
 * Fresh class identity per store, with no state or platform capability required.
 *
 * Each store gets an empty subclass, so that `instanceof` tells its waitables from
 * those of other stores while every store shares the fields and methods of one
 * class body. Engines share inline caches between copies of a class body, and
 * copies with private names of their own would defeat those caches.
 */
export function initializeWaitableClass(): WaitableConstructor {
    const Waitable = (sharedWaitable ??= defineWaitable());
    return class StoreWaitable extends Waitable {};
}

function defineWaitableSet() {
    return class WaitableSet {
        #asyncEventCode: Pick<AsyncEventCodes, 'TASK_CANCELLED'>;
        #componentIdx: number;
        #waitables: ComponentWaitable[] = [];

        #waiting = 0;

        target: unknown;

        constructor(asyncEventCode: Pick<AsyncEventCodes, 'TASK_CANCELLED'>, componentIdx: number) {
            this.#asyncEventCode = asyncEventCode;
            if (componentIdx === undefined) {
                throw new TypeError('missing/invalid component idx');
            }
            this.#componentIdx = componentIdx;
            this.target = `component [${this.#componentIdx}] waitable set`;
        }

        componentIdx() {
            return this.#componentIdx;
        }

        numWaitables() {
            return this.#waitables.length;
        }
        numWaiting() {
            return this.#waiting;
        }

        incrementNumWaiting(n?: number) {
            this.#waiting += n ?? 1;
        }
        decrementNumWaiting(n?: number) {
            this.#waiting -= n ?? 1;
        }

        targets() {
            return this.#waitables.map((w) => w.target);
        }

        setTarget(tgt: unknown) {
            this.target = tgt;
        }

        shuffleWaitables() {
            this.#waitables = this.#waitables
                .map((value) => ({ value, sort: Math.random() }))
                .sort((a, b) => a.sort - b.sort)
                .map(({ value }) => value);
        }

        removeWaitable(waitable: ComponentWaitable) {
            const existing = this.#waitables.find((w) => w === waitable);
            if (!existing) {
                return undefined;
            }
            this.#waitables = this.#waitables.filter((w) => w !== waitable);
            return waitable;
        }

        addWaitable(waitable: ComponentWaitable) {
            this.removeWaitable(waitable);
            this.#waitables.push(waitable);
        }

        hasPendingEvent() {
            DEBUG: debugLog('[WaitableSet#hasPendingEvent()] args', {
                componentIdx: this.#componentIdx,
                waitableSet: this,
                waitableSetTargets: this.targets(),
            });
            return this.#waitables.some((waitable) => waitable.hasPendingEvent());
        }

        getPendingEvent() {
            DEBUG: debugLog('[WaitableSet#getPendingEvent()] args', {
                componentIdx: this.#componentIdx,
                waitableSet: this,
            });
            for (const waitable of this.#waitables) {
                if (!waitable.hasPendingEvent()) {
                    continue;
                }
                const event = waitable.getPendingEvent();
                DEBUG: debugLog('[WaitableSet#getPendingEvent()] found pending event', {
                    waitable,
                    event,
                });
                return event;
            }
            throw new Error('no waitables had a pending event');
        }

        /** Read the pending event or construct a fresh cancellation event after a wait. */
        #eventAfterWait(keepGoing: boolean): WaitableEvent | null {
            return keepGoing
                ? this.getPendingEvent()
                : { code: this.#asyncEventCode.TASK_CANCELLED, payload0: 0, payload1: 0 };
        }

        tryWait(opts: WaitableWaitOptions) {
            DEBUG: debugLog('[WaitableSet#tryWait()] args', { opts });
            // TODO(threads): this task should be the thread
            const { readyFn, task, cancellable } = opts;

            if (task.deliverPendingCancel({ cancellable })) {
                return this.#eventAfterWait(false);
            }
            const hasPendingEvent = this.hasPendingEvent();
            if (readyFn() && hasPendingEvent) {
                return this.getPendingEvent();
            }
            return null;
        }

        waitUntil(opts: WaitableWaitOptions) {
            DEBUG: debugLog('[WaitableSet#waitUntil()] args', { opts });
            const event = this.tryWait(opts);
            if (event !== null) {
                return event;
            }

            const { readyFn, task, cancellable } = opts;
            const isReady = () => readyFn() && this.hasPendingEvent();
            this.incrementNumWaiting();

            return task.suspendUntil({ readyFn: isReady, cancellable }).then(
                (keepGoing) => {
                    // Resumed without an event because the task was torn down
                    // (e.g. the store trapped): that is not a cancellation the
                    // guest may observe and act on.
                    if (!keepGoing && task.isErrored()) {
                        this.decrementNumWaiting();
                        throw task.isErrored();
                    }
                    const readyEvent = this.#eventAfterWait(keepGoing);
                    this.decrementNumWaiting();
                    return readyEvent;
                },
                (err) => {
                    this.decrementNumWaiting();
                    throw err;
                },
            );
        }

        waitUntilCallback(opts: WaitableWaitOptions, onEvent: (event: WaitableEvent | null) => void) {
            DEBUG: debugLog('[WaitableSet#waitUntilCallback()] args', { opts });
            const event = this.tryWait(opts);
            if (event !== null) {
                onEvent(event);
                return;
            }

            const { readyFn, task, cancellable } = opts;
            this.incrementNumWaiting();
            task.suspendUntilCallback(
                {
                    readyFn: () => readyFn() && this.hasPendingEvent(),
                    cancellable,
                },
                (keepGoing) => {
                    const resumedEvent = this.#eventAfterWait(keepGoing);
                    this.decrementNumWaiting();
                    onEvent(resumedEvent);
                },
            );
        }
    };
}
let sharedWaitableSet: ReturnType<typeof defineWaitableSet>;

/**
 * Fresh class identity per store, as for `initializeWaitableClass`.
 * Only the selected, live cancellation code is captured by this constructor.
 */
export function initializeWaitableSetClass(
    asyncEventCode: Pick<AsyncEventCodes, 'TASK_CANCELLED'>,
): WaitableSetConstructor {
    const WaitableSet = (sharedWaitableSet ??= defineWaitableSet());
    return class StoreWaitableSet extends WaitableSet {
        constructor(componentIdx: number) {
            super(asyncEventCode, componentIdx);
        }
    };
}

/** Implements `canon waitable-set.new`. */
export function waitableSetNew(context: WaitableSetNewContext, componentIdx: number) {
    const { WaitableSet } = context;
    DEBUG: debugLog('[waitableSetNew()] args', { componentIdx });

    const state = getOrCreateAsyncState(context.lookup, componentIdx);
    if (!state) {
        throw new Error(`missing async state for component idx [${componentIdx}]`);
    }

    const wset = new WaitableSet(componentIdx);
    const rep = state.handles.insert(wset);
    if (typeof rep !== 'number') {
        throw new Error(`invalid/missing waitable set rep [${rep}]`);
    }

    DEBUG: debugLog('[waitableSetNew()] created waitable set', { componentIdx, rep });
    return rep;
}

/** Implements `canon waitable-set.wait`. */
export function waitableSetWait(
    context: WaitableSetWaitContext,
    ctx: WaitableMemoryContext,
    waitableSetRep: number,
    resultPtr: number,
    syncOnly = false,
) {
    const { RuntimeError, WaitableSet } = context;
    DEBUG: debugLog('[waitableSetWait()] args', { ctx, waitableSetRep, resultPtr });
    const { componentIdx, memoryIdx, getMemoryFn } = ctx;

    const taskMeta = getCurrentTask(context.taskLookup, componentIdx);
    if (!taskMeta) {
        throw Error('invalid/missing async task meta');
    }

    const task = taskMeta.task;
    if (!task) {
        throw Error('invalid/missing async task');
    }

    if (task.componentIdx() !== componentIdx) {
        throw Error(`task component [${task.componentIdx()}] !== executing component [${componentIdx}]`);
    }

    const memory = getMemoryFn();

    const cstate = getOrCreateAsyncState(context.lookup, componentIdx);
    const wset = cstate.handles.get(waitableSetRep);
    if (!(wset instanceof WaitableSet)) {
        throw new RuntimeError(`non-waitable set returned from component state handles @ [${waitableSetRep >>> 0}]`);
    }

    const storeEvent = (event: WaitableEvent | null) => {
        // Canonical ABI `unpack_event`: the event result must be 4-byte aligned
        if (resultPtr % 4 !== 0) {
            throw new RuntimeError('wasm trap: unaligned pointer');
        }
        const options: WaitableStoreEventOptions = {
            memory,
            ptr: resultPtr,
            event,
            componentIdx,
            task,
            memoryIdx,
        };
        return storeEventInComponentMemory(options);
    };
    // Built-in waits never deliver cancellation. Only the
    // callback event loop's wait is cancellable.
    const waitOpts = { readyFn: () => true, task, cancellable: false };
    const event = syncOnly ? wset.tryWait(waitOpts) : wset.waitUntil(waitOpts);
    if (event === null) {
        return -1;
    }
    if (isThenable(event)) {
        return event.then(storeEvent);
    }
    return storeEvent(event);
}

/** Implements `canon waitable-set.poll`. */
export function waitableSetPoll(
    context: WaitableSetPollContext,
    ctx: WaitableMemoryContext,
    waitableSetRep: number,
    resultPtr: number,
) {
    const { RuntimeError, WaitableSet, events: asyncEventCode } = context;
    const { componentIdx, memoryIdx, getMemoryFn } = ctx;
    DEBUG: debugLog('[waitableSetPoll()] args', {
        componentIdx,
        memoryIdx,
        waitableSetRep,
        resultPtr,
    });

    const taskMeta = getCurrentTask(context.taskLookup, componentIdx);
    if (!taskMeta) {
        throw Error('invalid/missing current task meta');
    }
    if (taskMeta.componentIdx !== componentIdx) {
        throw Error(
            'task component idx [' + taskMeta.componentIdx + '] != component instance ID [' + componentIdx + ']',
        );
    }

    const task = taskMeta.task;
    if (!task) {
        throw Error('invalid/missing async task in task meta');
    }

    if (task.componentIdx() !== componentIdx) {
        throw Error(`task component idx [${task.componentIdx()}] does not match generated [${componentIdx}]`);
    }

    const cstate = getOrCreateAsyncState(context.lookup, task.componentIdx());
    // (the index must name a waitable set, as for `waitable-set.wait`)
    const wset = waitableSetRep === 0 ? undefined : cstate.handles.get(waitableSetRep);
    if (!(wset instanceof WaitableSet)) {
        throw new RuntimeError(`unknown handle index ${waitableSetRep >>> 0}`);
    }

    let event;
    if (!wset.hasPendingEvent()) {
        DEBUG: debugLog('[waitableSetPoll()] no pending event', {
            componentIdx,
            waitableSetRep,
        });
        event = { code: asyncEventCode.NONE, payload0: 0, payload1: 0 };
    } else {
        DEBUG: debugLog('[waitableSetPoll()] retrieving waiting pending event', {
            componentIdx,
            waitableSetRep,
        });
        event = wset.getPendingEvent();
    }

    // Canonical ABI `unpack_event`: the event result must be 4-byte aligned
    if (resultPtr % 4 !== 0) {
        throw new RuntimeError('wasm trap: unaligned pointer');
    }

    const options: WaitableStoreEventOptions = {
        event,
        ptr: resultPtr,
        memory: getMemoryFn(),
        componentIdx,
        task,
        memoryIdx,
    };

    return storeEventInComponentMemory(options);
}

/** Implements `canon waitable-set.drop`. */
export function waitableSetDrop(context: WaitableSetDropContext, componentIdx: number, waitableSetRep: number) {
    DEBUG: debugLog('[waitableSetDrop()] args', { componentIdx, waitableSetRep });
    const task = getCurrentTask(context.taskLookup, componentIdx);

    if (!task) {
        throw new Error('invalid/missing async task');
    }
    if (task.componentIdx !== componentIdx) {
        throw Error('task component idx [' + task.componentIdx + '] != component instance ID [' + componentIdx + ']');
    }

    const state = getOrCreateAsyncState(context.lookup, componentIdx);
    if (!state.mayLeave) {
        throw new context.RuntimeError('component instance is not marked as may leave, cannot drop waitable set');
    }

    removeWaitableSet(context, { state, waitableSetRep });
}

export function removeWaitableSet(
    context: WaitableSetRemoveContext,
    args: { state: Pick<ComponentAsyncState, 'handles'>; waitableSetRep: number },
) {
    const { RuntimeError, WaitableSet } = context;
    DEBUG: debugLog('[_removeWaitableSet()] args', args);
    const { state, waitableSetRep } = args;
    if (!state) {
        throw new TypeError('missing component state');
    }

    const ws = state.handles.get(waitableSetRep) as WaitableSetType | undefined;
    if (!(ws instanceof WaitableSet)) {
        throw new RuntimeError('cannot remove waitable set: no set present with rep [' + (waitableSetRep >>> 0) + ']');
    }
    if (ws.hasPendingEvent()) {
        throw new RuntimeError('waitable set cannot be removed with pending items remaining');
    }

    if (ws.numWaitables() > 0) {
        throw new RuntimeError('waitable set still contains waitables');
    }
    if (ws.numWaiting() > 0) {
        throw new RuntimeError('cannot drop waitable set with waiters');
    }

    state.handles.remove(waitableSetRep);
}

/** Implements `canon waitable.join`. */
export function waitableJoin(
    context: WaitableJoinContext,
    componentIdx: number,
    waitableRep: number,
    waitableSetRep: number,
) {
    const { RuntimeError, Waitable, WaitableSet } = context;
    DEBUG: debugLog('[waitableJoin()] args', {
        componentIdx,
        waitableSetRep,
        isRemoval: waitableSetRep === 0,
        waitableRep,
    });

    const state = getOrCreateAsyncState(context.lookup, componentIdx);
    if (!state) {
        throw new Error(`invalid/missing async state for component instance [${componentIdx}]`);
    }

    if (!state.mayLeave) {
        throw new RuntimeError('component instance is not marked as may leave, cannot join waitable');
    }

    const waitableObj = state.handles.get(waitableRep) as
        | (Partial<ComponentWaitable> & { getWaitable?(): Partial<ComponentWaitable> })
        | undefined;
    if (!waitableObj) {
        throw new RuntimeError(`missing waitable obj (rep [${waitableRep >>> 0}]), component idx [${componentIdx}])`);
    }
    const waitable = waitableObj.getWaitable ? waitableObj.getWaitable() : waitableObj;
    if (!(waitable instanceof Waitable)) {
        throw new RuntimeError('handle does not name a waitable');
    }
    // A waitable set must not take the event a synchronous built-in is waiting for.
    if (waitable.hasSyncWaiter()) {
        throw new RuntimeError(WAITABLE_SYNC_IN_SET);
    }

    const waitableSet =
        waitableSetRep === 0 ? null : (state.handles.get(waitableSetRep) as WaitableSetType | undefined);
    if (waitableSetRep !== 0 && !(waitableSet instanceof WaitableSet)) {
        throw new RuntimeError(`missing waitable set [${waitableSetRep >>> 0}] in component idx [${componentIdx}]`);
    }

    waitable.join(waitableSet ?? null);
}
