import { expect, test } from 'vitest';
import { create as createTasks } from './async-task-helpers.js';

import * as operations from '../src/intrinsics/resource.js';
import { IndexedResourceCaptures } from '../src/intrinsics/resource-captures.js';
import { initializeTaskRegisters } from '../src/intrinsics/task-context.js';
import type {
    ResourceBorrowTask,
    ResourceDestructorTask,
    ResourceTable,
    ResourceDestructorContext,
    ResourceTransferBorrowContext,
    ResourceModule,
    RuntimeErrorConstructor,
    TaskRegisters,
    TaskIdentity,
    AsyncTaskMeta,
    AsyncTaskOptions,
} from '../src/runtime.js';

type TaskCapabilities = Partial<ResourceDestructorContext> & Partial<Pick<ResourceTransferBorrowContext, 'taskLookup'>>;
// Test-only assembly exercises independently selected state owners and operations.
function createResource(
    tasks: TaskCapabilities = {},
    RuntimeError: RuntimeErrorConstructor = WebAssembly.RuntimeError,
) {
    const indexSpaces = operations.initializeHandleIndexSpaces();
    const tables = operations.initializeHandleTables();
    const scopeTasks = operations.initializeResourceScopeTasks();
    const scope = operations.initializeScopeId();
    const counter = operations.initializeResourceScopeCounter();
    const callBorrows = operations.initializeCallBorrows();
    const currentBorrows = operations.initializeCurrentBorrows();
    const registers = tasks.registers ?? tasks.taskLookup?.registers ?? initializeTaskRegisters();
    const remove = { RuntimeError, indexSpaces, scopeTasks };
    const taskLookup = tasks.taskLookup ?? {
        registers,
        tasks: new Map<number, AsyncTaskMeta<ResourceBorrowTask & TaskIdentity>[]>(),
    };
    const transfer = { RuntimeError, indexSpaces, tables, scope, callBorrows, taskLookup };
    const transferBorrow = (handle: number, from: number, to: number) =>
        operations.transferBorrow(transfer, handle, from, to);
    return {
        state: {
            handleIndexSpaces: indexSpaces,
            handleTables: tables,
            scopeTasks,
            registers,
            get scopeId() {
                return scope.value;
            },
            set scopeId(value: number) {
                scope.value = value;
            },
            get scopeCounter() {
                return counter.value;
            },
            set scopeCounter(value: number) {
                counter.value = value;
            },
            get callBorrows() {
                return callBorrows.borrows;
            },
            set callBorrows(value) {
                callBorrows.borrows = value;
            },
            get currentBorrows() {
                return currentBorrows.borrows;
            },
            set currentBorrows(value) {
                currentBorrows.borrows = value;
            },
        },
        getHandleIndexSpace: (key: number | ResourceTable) => operations.getHandleIndexSpace(indexSpaces, key),
        tableCreateOwn: (table: ResourceTable, rep: number) => operations.tableCreateOwn(indexSpaces, table, rep),
        tableCreateBorrow: (table: ResourceTable, rep: number, scope: number) =>
            operations.tableCreateBorrow(indexSpaces, table, rep, scope),
        tableGet: (table: ResourceTable, handle: number) => operations.tableGet({ RuntimeError }, table, handle),
        tableRemove: (table: ResourceTable, handle: number) => operations.tableRemove(remove, table, handle),
        tableEnsureBorrowDrop: operations.tableEnsureBorrowDrop,
        transferBorrow,
        transferBorrowValidLifting: transferBorrow,
        transferOwn: (handle: number, from: number, to: number) =>
            operations.transferOwn({ ...remove, tables }, handle, from, to),
        callDestructor: <T>(args: Parameters<ResourceModule['callDestructor']>[1] & { dtor: (rep: number) => T }) =>
            operations.callDestructor(
                { storeTrap: { stopped: false }, ...tasks, registers } as ResourceDestructorContext,
                args,
            ),
    };
}

function table(componentIdx?: number): ResourceTable {
    return Object.assign([1 << 30, 0], { _componentIdx: componentIdx, _createdReps: new Set<number>() });
}

test('indexed captures recover live reps across sparse and recycled handles', () => {
    const resource = createResource();
    const handles = table(0);
    const captures = new IndexedResourceCaptures(handles);
    const first = {};
    const replaced = {};
    const last = {};
    const a = resource.tableCreateOwn(handles, 0xffffffff);
    captures.slots![a] = first;
    resource.getHandleIndexSpace(0).alloc();
    const b = resource.tableCreateOwn(handles, 10);
    captures.slots![b] = replaced;
    resource.tableRemove(handles, b);
    captures.slots![b] = undefined;
    const c = resource.tableCreateOwn(handles, 0);
    expect(c).toBe(b);
    captures.slots![c] = last;

    expect(captures.handles).toBe(handles);
    expect(captures.slots).toBeDefined();
    expect(captures.captures.get(0xffffffff)).toBe(first);
    expect(captures.get(10)).toBeUndefined();
    expect(captures.get(0)).toBe(last);
    expect(captures.slots).toBeUndefined();
    const migrated = captures.captures;
    captures.set(0xffffffff, last);
    captures.delete(0);
    expect(captures.byRep()).toBe(migrated);
    expect([...migrated]).toEqual([[0xffffffff, last]]);
});

test.concurrent('component handle kinds share an index space and reuse freed indices LIFO', () => {
    const resource = createResource();
    const a = table(0);
    const b = table(0);
    const other = table(1);
    const space = resource.getHandleIndexSpace(0);
    expect(resource.state.handleIndexSpaces.get(0)).toBe(space);
    expect(resource.tableCreateOwn(a, 42)).toBe(1);
    expect(space.alloc()).toBe(2); // An inline waitable/error context allocation.
    expect(resource.tableCreateBorrow(b, 24, 7)).toBe(3);
    expect(resource.tableCreateOwn(other, 5)).toBe(1);
    expect(a._createdReps.has(42)).toBe(true);
    expect(b._createdReps.has(24)).toBe(false);
    expect(() => resource.tableGet(a, 2)).toThrow('unknown handle index 2');
    resource.tableRemove(a, 1);
    resource.tableRemove(b, 3);
    expect(space.alloc()).toBe(3);
    expect(resource.tableCreateOwn(b, 99)).toBe(1);
    expect(resource.tableGet(b, 1)).toEqual({ own: true, scope: 0, rep: 99 });
});

test.concurrent('tables without a component have separate spaces, and stores isolate all state', () => {
    const a = createResource();
    const b = createResource();
    for (const key of Object.keys(a.state) as (keyof typeof a.state)[]) {
        if (typeof a.state[key] === 'object') {
            expect(a.state[key]).not.toBe(b.state[key]);
        }
    }
    const first = table();
    const second = table();
    expect(a.tableCreateOwn(first, 10)).toBe(1);
    expect(a.tableCreateOwn(second, 20)).toBe(1);
    expect(a.getHandleIndexSpace(first)).not.toBe(a.getHandleIndexSpace(second));
    expect(a.getHandleIndexSpace(0)).not.toBe(b.getHandleIndexSpace(0));
    a.state.scopeCounter++;
    expect(b.state.scopeCounter).toBe(0);
});

test.concurrent('borrow drop checks and missing scopes match inline behavior', () => {
    const resource = createResource();
    const t = table();
    // @ts-expect-error Generated JS may omit the required scope.
    expect(() => resource.tableCreateBorrow(t, 42)).toThrow('missing scopeId');
    const handle = resource.tableCreateBorrow(t, 42, 7);
    expect(() => resource.tableEnsureBorrowDrop(t, handle, 7)).toThrow(TypeError);
    resource.tableEnsureBorrowDrop(t, handle, 8);
    resource.tableRemove(t, handle);
    resource.tableEnsureBorrowDrop(t, handle, 7);
});

test.concurrent.each([0, 1, 4])('removal of an unknown handle %s traps without recycling it', (handle) => {
    const resource = createResource();
    const t = table(0);
    expect(() => resource.tableRemove(t, handle)).toThrow(WebAssembly.RuntimeError);
    expect(() => resource.tableRemove(t, handle)).toThrow(`unknown handle index ${handle}`);
    expect(resource.getHandleIndexSpace(0).free).toEqual([]);
});

test.concurrent('removing a borrowed owned handle traps in the selected realm without changing state', () => {
    class Trap extends Error {}
    const resource = createResource({}, Trap);
    const t = table(0);
    const handle = resource.tableCreateOwn(t, 42);
    t[handle << 1]++;
    expect(() => resource.tableRemove(t, handle)).toThrow(Trap);
    expect(() => resource.tableRemove(t, handle)).toThrow('cannot remove owned resource while borrowed');
    expect(resource.tableGet(t, handle)).toEqual({ own: true, scope: 1, rep: 42 });
    expect(resource.getHandleIndexSpace(0).free).toEqual([]);
    t[handle << 1]--;
    expect(resource.tableRemove(t, handle)).toEqual({ own: true, scope: 0, rep: 42 });
    expect(() => resource.tableRemove(t, handle)).toThrow(Trap);
    expect(resource.getHandleIndexSpace(0).free).toEqual([handle]);
});

test.concurrent('zero owned reps can be read and removed', () => {
    const resource = createResource();
    const t = table();
    const handle = resource.tableCreateOwn(t, 0);
    expect(resource.tableGet(t, handle)).toEqual({ rep: 0, scope: 0, own: true });
    expect(resource.tableRemove(t, handle)).toEqual({ rep: 0, scope: 0, own: true });
});

test.concurrent('owned transfer removes the old handle and creates missing target tables', () => {
    const resource = createResource();
    const from = table(0);
    resource.state.handleTables[0] = from;
    const handle = resource.tableCreateOwn(from, 42);
    const transferred = resource.transferOwn(handle, 0, 1);
    expect(() => resource.tableGet(from, handle)).toThrow('unknown handle index');
    const to = resource.state.handleTables[1];
    expect(resource.tableGet(to, transferred)).toEqual({ rep: 42, scope: 0, own: true });
    expect(to._createdReps.has(42)).toBe(true);
    expect(resource.state.callBorrows).toEqual([]);
});

// https://github.com/bytecodealliance/jco/issues/2691
test.concurrent('removing owned handles stops tracking their reps', () => {
    const resource = createResource();
    const from = table(0);
    const to = table(1);
    resource.state.handleTables[0] = from;
    resource.state.handleTables[1] = to;
    for (let rep = 0; rep < 10; rep++) {
        const transferred = resource.transferOwn(resource.tableCreateOwn(from, rep), 0, 1);
        expect([...from._createdReps]).toEqual([]);
        expect([...to._createdReps]).toEqual([rep]);
        resource.tableRemove(to, transferred);
        expect([...to._createdReps]).toEqual([]);
    }

    // Removing a borrow leaves the owned handle of the same rep tracked.
    resource.tableCreateOwn(to, 42);
    resource.tableRemove(to, resource.tableCreateBorrow(to, 42, 7));
    expect([...to._createdReps]).toEqual([42]);
});

test.concurrent('a recycled rep is borrowed through a handle after its previous owner drops it', () => {
    const resource = createResource();
    const from = table(0);
    const to = table(1);
    resource.state.handleTables[0] = from;
    resource.state.handleTables[1] = to;
    resource.tableRemove(to, resource.transferOwn(resource.tableCreateOwn(from, 42), 0, 1));
    const borrowed = resource.transferBorrow(resource.tableCreateOwn(from, 42), 0, 1);
    expect(borrowed).not.toBe(42);
    expect(resource.tableGet(to, borrowed)).toEqual({ rep: 42, own: false, scope: resource.state.scopeId });
    expect(resource.state.callBorrows).toEqual([{ rid: 1, handle: borrowed }]);
});

test.concurrent('borrow transfer observes replaced call lists and the live synchronous scope', () => {
    const resource = createResource();
    const from = table();
    resource.state.handleTables[0] = from;
    const handle = resource.tableCreateOwn(from, 42);
    const oldBorrows = resource.state.callBorrows;
    resource.state.callBorrows = [];
    resource.state.scopeId = 17;
    const transferred = resource.transferBorrow(handle, 0, 1);
    expect(resource.tableGet(resource.state.handleTables[1], transferred)).toEqual({ rep: 42, own: false, scope: 17 });
    expect(oldBorrows).toEqual([]);
    expect(resource.state.callBorrows).toEqual([{ rid: 1, handle: transferred }]);
    expect(resource.tableGet(from, handle)).toEqual({ rep: 42, own: true, scope: 0 });
    expect(resource.transferBorrowValidLifting).toBe(resource.transferBorrow);
});

test.concurrent.each([false, true])('task borrow accounting and lender tracking (already borrowed=%s)', (borrowed) => {
    const lenders: { table: ResourceTable; handle: number }[] = [];
    let borrows = 0;
    const task: ResourceBorrowTask & TaskIdentity = {
        id: () => 7n,
        resourceScopeId: () => 17,
        addResourceLender: (table, handle) => {
            lenders.push({ table, handle });
        },
        addBorrowedHandle: () => {
            borrows++;
        },
        removeBorrowedHandle: () => {
            borrows--;
        },
    };
    const resource = createResource({
        taskLookup: { registers: {}, tasks: new Map([[2, [{ id: 7n, componentIdx: 2, task }]]]) },
    });
    const from = table(1);
    const to = table(2);
    resource.state.handleTables[0] = from;
    resource.state.handleTables[1] = to;
    resource.state.registers[2] = { taskID: 7n, threadID: 7, componentIdx: 2 };
    resource.state.scopeTasks.set(17, task);
    const handle = borrowed ? resource.tableCreateBorrow(from, 42, 3) : resource.tableCreateOwn(from, 42);
    const transferred = resource.transferBorrow(handle, 0, 1);
    expect(resource.tableGet(to, transferred)).toEqual({ rep: 42, scope: 17, own: false });
    expect(borrows).toBe(1);
    expect(lenders).toEqual([{ table: from, handle }]);
    // A borrow handle counts its lends above its own task scope.
    const unit = borrowed ? 2 ** 32 : 1;
    expect(from[handle * 2]).toBe(borrowed ? 3 + unit : unit);
    expect(resource.state.callBorrows).toEqual([]);
    resource.tableRemove(to, transferred);
    expect(borrows).toBe(0);
    // The task's scope exit releases lenders after validating borrow count.
    expect(() => resource.tableRemove(from, handle)).toThrow(borrowed ? 'while lent' : 'while borrowed');
    for (const { table, handle } of lenders) {
        table[handle * 2] -= unit;
    }
    resource.tableRemove(from, handle);
});

test.concurrent('a borrow returning to its defining table yields the rep and retains its lender', () => {
    let lends = 0;
    let borrows = 0;
    const returningTask = {
        id: () => 7n,
        resourceScopeId: () => 7,
        addResourceLender: () => {
            lends++;
        },
        addBorrowedHandle: () => {
            borrows++;
        },
        removeBorrowedHandle: () => {
            borrows--;
        },
    };
    const resource = createResource({
        taskLookup: { registers: {}, tasks: new Map([[2, [{ id: 7n, componentIdx: 2, task: returningTask }]]]) },
    });
    const from = table(1);
    const to = table(2);
    resource.state.handleTables[0] = from;
    resource.state.handleTables[1] = to;
    resource.state.registers[2] = { taskID: 7n, threadID: 7, componentIdx: 2 };
    const handle = resource.tableCreateOwn(from, 42);
    to._createdReps.add(42);
    expect(resource.transferBorrowValidLifting(handle, 0, 1)).toBe(42);
    expect(to).toHaveLength(2);
    expect(lends).toBe(1);
    expect(borrows).toBe(0);
});

test.concurrent.each(['success', 'throw', 'exit-throw', 'already-exited'] as const)(
    'destructor lifecycle restores the enclosing task on %s',
    (mode) => {
        const events: unknown[] = [];
        const failure = new Error('destructor failed');
        let resolved = false;
        let exited = false;
        const registers: TaskRegisters = {
            current: { taskID: 99n, threadID: 41, componentIdx: 2 },
            2: { taskID: 99n, threadID: 41, componentIdx: 2 },
        };
        const task: ResourceDestructorTask = {
            id: () => 7n,
            enterSync: () => {
                events.push('enter');
            },
            resolve(results) {
                events.push(['resolve', results]);
                resolved = true;
            },
            exit(options) {
                events.push(['exit', options]);
                if (mode === 'exit-throw' && !options) {
                    throw failure;
                }
                exited = true;
            },
            isResolvedState: () => resolved,
            setErrored: (error) => {
                events.push(['error', error]);
            },
            reject: (error) => {
                events.push(['reject', error]);
            },
            isExited: () => exited,
        };
        const selected = createTasks();
        class SelectedTask extends selected.asyncTask.AsyncTask {
            readonly id = task.id;
            readonly enterSync = () => {
                task.enterSync();
                return true;
            };
            readonly resolve = task.resolve;
            readonly exit = (options?: { skipExclusiveLockCheck?: boolean }) =>
                task.exit(options ? { skipExclusiveLockCheck: !!options.skipExclusiveLockCheck } : undefined);
            readonly isResolvedState = task.isResolvedState;
            readonly setErrored = task.setErrored;
            readonly reject = task.reject;
            readonly isExited = task.isExited;
            constructor(args: AsyncTaskOptions) {
                super(args);
                expect(args).toEqual({
                    componentIdx: 2,
                    isAsync: false,
                    callingWasmExport: true,
                    entryFnName: '<resource-drop>',
                    isManualAsync: undefined,
                    preserveFutureResult: undefined,
                    callbackFn: null,
                    callbackFnName: undefined,
                    stringEncoding: undefined,
                    getCalleeParamsFn: undefined,
                    resultPtr: undefined,
                    errHandling: undefined,
                });
                events.push('create');
            }
        }
        const resource = createResource({ creation: { ...selected.creation, AsyncTask: SelectedTask }, registers });
        expect(events).toEqual([]); // Selecting state must not construct a task.
        const call = () =>
            resource.callDestructor({
                componentIdx: 2,
                rep: 42,
                dtor(rep) {
                    expect(rep).toBe(42);
                    expect(registers.current?.taskID).toBe(7n);
                    expect(registers.current?.threadID).toBe(1);
                    expect(registers[2]?.taskID).toBe(7n);
                    events.push('dtor');
                    if (mode === 'already-exited') {
                        exited = true;
                    }
                    if (mode === 'throw' || mode === 'already-exited') {
                        throw failure;
                    }
                    return 24;
                },
            });
        if (mode === 'success') {
            expect(call()).toBe(24);
            expect(events).toEqual(['create', 'enter', 'dtor', ['resolve', []], ['exit', undefined]]);
        } else {
            expect(call).toThrow(failure);
            if (mode === 'exit-throw') {
                expect(events).toEqual([
                    'create',
                    'enter',
                    'dtor',
                    ['resolve', []],
                    ['exit', undefined],
                    ['exit', { skipExclusiveLockCheck: true }],
                ]);
            } else {
                expect(events).toEqual([
                    'create',
                    'enter',
                    'dtor',
                    ['error', failure],
                    ['reject', failure],
                    ...(mode === 'throw' ? [['exit', { skipExclusiveLockCheck: true }]] : []),
                ]);
            }
        }
        expect(registers.current?.taskID).toBe(99n);
        expect(registers.current?.threadID).toBe(41);
        expect(registers[2]?.taskID).toBe(99n);
    },
);

test.concurrent('stopped stores skip guest destructors and task creation', () => {
    const resource = createResource({ storeTrap: { stopped: true } });
    expect(
        resource.callDestructor({
            componentIdx: 0,
            rep: 1,
            dtor: () => {
                throw new Error('must not enter stopped guest');
            },
        }),
    ).toBeUndefined();
});

test.concurrent.each([0, 0x40000000, 0x7ffffff0, 0x80000010, 0xc0000010, 0xffffffff, -1])(
    'creates, reads, and removes full-u32 owned and borrowed rep %i',
    (input) => {
        const resource = createResource();
        const owned = table();
        const borrowed = table();
        const rep = input >>> 0;
        const ownHandle = resource.tableCreateOwn(owned, input);
        const borrowHandle = resource.tableCreateBorrow(borrowed, input, 3);
        expect(owned._createdReps.has(rep)).toBe(true);
        expect(resource.tableGet(owned, ownHandle)).toEqual({ rep, scope: 0, own: true });
        expect(resource.tableGet(borrowed, borrowHandle)).toEqual({ rep, scope: 3, own: false });
        expect(resource.tableRemove(owned, ownHandle)).toEqual({ rep, scope: 0, own: true });
        expect(resource.tableRemove(borrowed, borrowHandle)).toEqual({ rep, scope: 3, own: false });
        expect(() => resource.tableGet(owned, ownHandle)).toThrow('unknown handle index');
        expect(() => resource.tableGet(borrowed, borrowHandle)).toThrow('unknown handle index');
    },
);
