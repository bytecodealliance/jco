import type { ResourceTable, ResourceTableGetContext } from '../runtime.js';

export const RESOURCE_TABLE_FLAG = 1 << 30;
// An owned entry stores its u32 rep plus this offset.
export const RESOURCE_TABLE_OWN = 2 ** 32;
// One lend of a borrow entry. Its scope slot holds the task scope in the low 32 bits,
// and counts lends above them. An owned entry has no scope, and counts lends from 1.
export const BORROW_LEND = 2 ** 32;

/**
 * Get what one lend of a live entry adds to its scope slot.
 *
 * @param value - the value slot of the entry, which tells owned and borrowed handles apart
 */
export function lendUnit(value: number): number {
    return value < RESOURCE_TABLE_OWN ? BORROW_LEND : 1;
}

/** Read a live entry from this table. A hole can belong to another handle kind. */
export function checkedEntryValue(
    context: ResourceTableGetContext,
    table: ArrayLike<number> & Pick<ResourceTable, '_resourcePeers' | '_resourceKind'>,
    handle: number,
    scope: number,
): number {
    const value = table[handle * 2 + 1];
    if (value === undefined || (scope & RESOURCE_TABLE_FLAG) !== 0) {
        const owner = table._resourcePeers?.find(
            (peer) => peer[handle * 2 + 1] !== undefined && (peer[handle * 2] & RESOURCE_TABLE_FLAG) === 0,
        );
        if (owner) {
            throw new context.RuntimeError(
                `handle index ${handle} used with the wrong type, expected ${table._resourceKind} but found a different ${owner._resourceKind}`,
            );
        }
        throw new context.RuntimeError(`unknown handle index ${handle >>> 0}`);
    }
    return value;
}

/** The lower 32 bits hold the complete rep for both owned and borrowed handles. */
export function tableRep(context: ResourceTableGetContext, table: ArrayLike<number>, handle: number): number {
    return checkedEntryValue(context, table, handle, table[handle * 2]) >>> 0;
}
