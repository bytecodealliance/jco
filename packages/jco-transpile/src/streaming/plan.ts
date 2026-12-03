/**
 * Run components without generating bindings, from a binding plan.
 *
 * A binding plan describes how to instantiate a component's core modules and
 * which core functions its exports lift. It is built in JavaScript once the
 * component has arrived (see `plan-decoder.ts`); the executor from
 * `@bytecodealliance/jco-cm-runtime` then instantiates it from the core
 * modules compiled while streaming.
 *
 * Plans describe a subset of components (version 1: no imports, no nested
 * components, and exports that are synchronous `func() -> s32`). Anything else
 * is left to generated bindings. Building and executing plans happens
 * separately from the bindgen, so it may fall behind the upstream Component
 * Model as it changes.
 */

import type { DecodedPlan } from './plan-decoder.js';
import type { StreamedModule } from './stream.js';

let executor: Promise<typeof import('../../vendor/binding-plan.js')> | undefined;

/** Load the plan executor once; a failed load is retried by the next caller. */
function loadExecutor(): Promise<typeof import('../../vendor/binding-plan.js')> {
    executor ??= import('../../vendor/binding-plan.js').catch((error: unknown) => {
        executor = undefined;
        throw error;
    });
    return executor;
}

/**
 * Load the plan decoder, and the executor alongside it.
 *
 * @returns a function decoding a component's plan, or undefined if it has none
 */
export function loadPlanDecoder(): Promise<(bytes: Uint8Array) => DecodedPlan | undefined> {
    loadExecutor().catch(() => {});
    return import('./plan-decoder.js').then(({ decodePlanWithRanges }) => decodePlanWithRanges);
}

/** A component's exports, created from its plan. */
export type PlanExports = Record<string, () => number>;

/**
 * Prepare a plan for instantiation from the modules compiled while streaming.
 *
 * @param decoded - the component's plan, and where its core modules are
 * @param streamed - the core modules found in the component, in wire order
 * @returns a function creating an instance, or undefined if the plan does not match the modules
 */
export async function preparePlan(
    { plan, ranges }: DecodedPlan,
    streamed: readonly StreamedModule[],
): Promise<(() => Promise<PlanExports>) | undefined> {
    // Each module the plan names must be the very bytes streamed and compiled in its place
    const matches = (index: number) => {
        const [start, end] = ranges[index]!;
        return streamed[index]!.offset === start && streamed[index]!.length === end - start;
    };
    if (plan.modules.length !== streamed.length || !plan.modules.every((_, index) => matches(index))) {
        return undefined;
    }
    const positions = new Map(plan.modules.map((name, index) => [name, index]));
    const { prepareBindingPlan } = await loadExecutor();
    const create = await prepareBindingPlan(plan, (name) => streamed[positions.get(name)!]!.module);
    return async () => {
        const exports = await create();
        return Object.fromEntries(Object.entries(exports).map(([name, value]) => [jsName(name), value]));
    };
}

/**
 * The name generated bindings give a WIT function: lower camel case.
 *
 * @param name - a WIT name, such as `get-HTTP-status`
 * @returns the JavaScript name, such as `getHttpStatus`
 */
export function jsName(name: string): string {
    return name
        .split('-')
        .map((word, index) => {
            const lower = word.toLowerCase();
            return index === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1);
        })
        .join('');
}
