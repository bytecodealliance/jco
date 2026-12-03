/**
 * Build a version 1 binding plan from a component's bytes.
 *
 * Only the component-level sections a plan can describe are read: core
 * modules, core instances, core export aliases, function types, `canon lift`
 * and function exports. Core modules are not validated here: the engine
 * validates them when it compiles them, before any plan runs. What is read of
 * them (types, imports and exports) checks that each lifted core function is
 * `() -> i32` and that function imports are given functions of their type.
 *
 * A component outside that subset has no plan: {@link decodePlan} returns
 * `undefined` and the caller generates bindings instead.
 *
 * This decoder follows the component binary format independently of the
 * bindgen and of the upstream Component Model implementations it tracks, so
 * it may fall behind them as the format and canonical ABI change. Anything it
 * does not recognize must decline (no plan), never guess.
 */
import type { BindingPlan } from '../../vendor/binding-plan.js';

type CoreExport = { instance: number; name: string };
type FuncType = { params: number[]; results: number[] };
interface CoreModule {
    /** Imports in binary order: namespace, name, kind and (for functions) type. */
    imports: { namespace: string; name: string; kind: number; type?: FuncType }[];
    /** Exports by name: kind and (for functions) type. */
    exports: Map<string, { kind: number; type?: FuncType }>;
}

/** Thrown for anything a version 1 plan cannot describe. */
class Unsupported extends Error {}

const CORE_SORT_FUNC = 0x00;
const CORE_SORT_INSTANCE = 0x12;
const SORT_CORE = 0x00;
const SORT_FUNC = 0x01;
const PRIMITIVE_S32 = 0x7a;
const I32 = 0x7f;

/** A plain WIT name: kebab-case words, each all lower case or all upper case. */
const LABEL = /^(?:[a-z][a-z0-9]*|[A-Z][A-Z0-9]*)(?:-(?:[a-z][a-z0-9]*|[A-Z][A-Z0-9]*))*$/;

/** A component's binding plan, with where the core modules it names are in the component. */
export interface DecodedPlan {
    /** The plan. */
    plan: BindingPlan;
    /** The byte range of each core module, in the order of `plan.modules`. */
    ranges: [start: number, end: number][];
}

/**
 * Decode the plan of a whole component.
 *
 * @param bytes - the component
 * @returns its plan, or undefined if it has none
 */
export function decodePlan(bytes: Uint8Array): BindingPlan | undefined {
    return decodePlanWithRanges(bytes)?.plan;
}

/**
 * Decode the plan of a whole component, along with where its core modules are.
 *
 * @param bytes - the component
 * @returns its plan and the byte ranges of its core modules, or undefined if it has none
 */
export function decodePlanWithRanges(bytes: Uint8Array): DecodedPlan | undefined {
    try {
        const component = new Decoder(bytes);
        const plan = component.decode();
        return { plan, ranges: component.ranges };
    } catch (error) {
        if (error instanceof Unsupported || error instanceof RangeError) {
            return undefined;
        }
        throw error;
    }
}

/** A cursor over a byte range. */
class Reader {
    constructor(
        private readonly bytes: Uint8Array,
        public at: number,
        public readonly end: number,
    ) {}

    get done(): boolean {
        return this.at >= this.end;
    }

    byte(): number {
        if (this.at >= this.end) {
            throw new RangeError('unexpected end of section');
        }
        return this.bytes[this.at++]!;
    }

    u32(): number {
        let result = 0;
        for (let shift = 0; shift < 35; shift += 7) {
            const byte = this.byte();
            result += (byte & 0x7f) * 2 ** shift;
            if ((byte & 0x80) === 0) {
                return result;
            }
        }
        throw new Unsupported('LEB128 value too long');
    }

    /** Skip a signed LEB128 value. */
    skipLeb(): void {
        while (this.byte() & 0x80) {}
    }

    name(): string {
        const length = this.u32();
        const start = this.at;
        this.at += length;
        if (this.at > this.end) {
            throw new RangeError('name runs past its section');
        }
        return decoder.decode(this.bytes.subarray(start, this.at));
    }

    sub(length: number): Reader {
        const end = this.at + length;
        if (end > this.end) {
            throw new RangeError('section runs past its parent');
        }
        const reader = new Reader(this.bytes, this.at, end);
        this.at = end;
        return reader;
    }
}

const decoder = new TextDecoder('utf-8', { fatal: true });

class Decoder {
    private readonly plan: {
        version: 1;
        modules: string[];
        instances: { module: number; args: CoreExport[] }[];
        liftS32: { name: string; source: CoreExport }[];
    } = {
        version: 1,
        modules: [],
        instances: [],
        liftS32: [],
    };
    private readonly modules: CoreModule[] = [];
    /** Export names, lower-cased. */
    private readonly exportNames = new Set<string>();
    /** The byte range of each core module in the component, in plan order. */
    readonly ranges: [start: number, end: number][] = [];
    /** Core instance index space: an instantiation's slot, or a bag of exports. */
    private readonly sources: (number | Map<string, CoreExport>)[] = [];
    /** Core index spaces introduced by aliases, by core sort. */
    private readonly aliases = new Map<number, CoreExport[]>();
    /** Component function types, by type index (undefined: not a function type). */
    private readonly types: (FuncType | 'func-s32' | 's32' | undefined)[] = [];
    /** Component function index space: the core function each lifts. */
    private readonly functions: CoreExport[] = [];

    constructor(private readonly bytes: Uint8Array) {}

    decode(): BindingPlan {
        const reader = new Reader(this.bytes, 0, this.bytes.length);
        const preamble = [0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00];
        for (const expected of preamble) {
            if (reader.byte() !== expected) {
                throw new Unsupported('not a component');
            }
        }
        while (!reader.done) {
            const id = reader.byte();
            const section = reader.sub(reader.u32());
            switch (id) {
                case 0: // custom
                case 3: // core type
                    break;
                case 1:
                    this.coreModule(section);
                    break;
                case 2:
                    this.coreInstances(section);
                    break;
                case 6:
                    this.aliasSection(section);
                    break;
                case 7:
                    this.typeSection(section);
                    break;
                case 8:
                    this.canonSection(section);
                    break;
                case 11:
                    this.exportSection(section);
                    break;
                default:
                    // Nested components, component instances, start, imports, values
                    throw new Unsupported(`component section ${id}`);
            }
            if (id !== 0 && id !== 3 && !section.done) {
                throw new Unsupported(`trailing bytes in component section ${id}`);
            }
        }
        return this.plan;
    }

    private resolve(instance: number, name: string): CoreExport {
        const source = this.sources[instance];
        if (typeof source === 'number') {
            return { instance: source, name };
        }
        const item = source?.get(name);
        if (!item) {
            throw new Unsupported(`missing core export ${name}`);
        }
        return item;
    }

    /** The kind and type of the core export a source names. */
    private exportOf({ instance, name }: CoreExport): { kind: number; type?: FuncType } {
        const module = this.modules[this.plan.instances[instance]!.module]!;
        const item = module.exports.get(name);
        if (!item) {
            throw new Unsupported(`core instance ${instance} has no export ${name}`);
        }
        return item;
    }

    private coreModule(reader: Reader): void {
        this.ranges.push([reader.at, reader.end]);
        this.plan.modules.push(`module-${this.plan.modules.length}.wasm`);
        this.modules.push(readCoreModule(reader));
    }

    private coreInstances(reader: Reader): void {
        for (let count = reader.u32(); count > 0; count--) {
            const tag = reader.byte();
            if (tag === 0x00) {
                const moduleIndex = reader.u32();
                const namespaces = new Map<string, number>();
                for (let args = reader.u32(); args > 0; args--) {
                    const name = reader.name();
                    if (reader.byte() !== CORE_SORT_INSTANCE) {
                        throw new Unsupported('core instantiation argument is not an instance');
                    }
                    if (namespaces.has(name)) {
                        throw new Unsupported(`duplicate core instantiation argument ${name}`);
                    }
                    namespaces.set(name, reader.u32());
                }
                const module = this.modules[moduleIndex];
                if (!module) {
                    throw new Unsupported('unknown core module');
                }
                const seen = new Set<string>();
                const args = module.imports.map((item) => {
                    const key = JSON.stringify([item.namespace, item.name]);
                    if (seen.has(key)) {
                        throw new Unsupported('duplicate core import name');
                    }
                    seen.add(key);
                    const instance = namespaces.get(item.namespace);
                    if (instance === undefined) {
                        throw new Unsupported('missing core import namespace');
                    }
                    const source = this.resolve(instance, item.name);
                    const provided = this.exportOf(source);
                    if (provided.kind !== item.kind || !sameType(provided.type, item.type)) {
                        throw new Unsupported(`core import ${item.namespace}.${item.name} has the wrong type`);
                    }
                    return source;
                });
                this.sources.push(this.plan.instances.length);
                this.plan.instances.push({ module: moduleIndex, args });
            } else if (tag === 0x01) {
                const items = new Map<string, CoreExport>();
                for (let exports = reader.u32(); exports > 0; exports--) {
                    const name = reader.name();
                    const sort = reader.byte();
                    const value = this.aliases.get(sort)?.[reader.u32()];
                    if (!value) {
                        throw new Unsupported('unsupported synthetic core export');
                    }
                    items.set(name, value);
                }
                this.sources.push(items);
            } else {
                throw new Unsupported('unknown core instance');
            }
        }
    }

    private aliasSection(reader: Reader): void {
        for (let count = reader.u32(); count > 0; count--) {
            if (reader.byte() !== SORT_CORE) {
                throw new Unsupported('unsupported component alias');
            }
            const sort = reader.byte();
            if (reader.byte() !== 0x01) {
                throw new Unsupported('unsupported component alias');
            }
            const source = this.resolve(reader.u32(), reader.name());
            // The aliased export must exist, and be of the aliased kind (core sorts
            // and core export kinds share their codes)
            if (this.exportOf(source).kind !== sort) {
                throw new Unsupported(`core export ${source.name} is not of the aliased kind`);
            }
            let items = this.aliases.get(sort);
            if (!items) {
                items = [];
                this.aliases.set(sort, items);
            }
            items.push(source);
        }
    }

    private typeSection(reader: Reader): void {
        for (let count = reader.u32(); count > 0; count--) {
            const tag = reader.byte();
            if (tag === PRIMITIVE_S32) {
                this.types.push('s32');
            } else if ((tag >= 0x73 && tag <= 0x7f) || tag === 0x64) {
                // Another primitive value type (0x65 to 0x72 are compound types)
                this.types.push(undefined);
            } else if (tag === 0x40) {
                this.types.push(this.funcType(reader));
            } else {
                // Records, variants, component and instance types, resources, async functions...
                throw new Unsupported(`component type ${tag}`);
            }
        }
    }

    /** Read a component function type; 'func-s32' when it is `func() -> s32`. */
    private funcType(reader: Reader): 'func-s32' | undefined {
        const params = reader.u32();
        for (let index = 0; index < params; index++) {
            reader.name();
            this.valType(reader);
        }
        const tag = reader.byte();
        let returnsS32 = false;
        if (tag === 0x00) {
            returnsS32 = this.valType(reader) === 's32';
        } else if (tag !== 0x01 || reader.byte() !== 0x00) {
            throw new Unsupported('unknown function result');
        }
        return params === 0 && returnsS32 ? 'func-s32' : undefined;
    }

    /** Read a value type; 's32' if it is (or names) s32. */
    private valType(reader: Reader): 's32' | undefined {
        const first = reader.byte();
        if (first >= 0x40 && first <= 0x7f) {
            // A negative s33: a primitive value type
            return first === PRIMITIVE_S32 ? 's32' : undefined;
        }
        reader.at--;
        return this.types[reader.u32()] === 's32' ? 's32' : undefined;
    }

    private canonSection(reader: Reader): void {
        for (let count = reader.u32(); count > 0; count--) {
            if (reader.byte() !== 0x00 || reader.byte() !== 0x00) {
                throw new Unsupported('unsupported canonical operation');
            }
            const coreFunc = reader.u32();
            let encodings = 0;
            for (let options = reader.u32(); options > 0; options--) {
                // Only a string encoding: no memory, realloc, post-return or async
                if (reader.byte() > 0x02 || ++encodings > 1) {
                    throw new Unsupported('unsupported canonical option');
                }
            }
            if (this.types[reader.u32()] !== 'func-s32') {
                throw new Unsupported('binding plan requires synchronous () -> s32 lifts');
            }
            const source = this.aliases.get(CORE_SORT_FUNC)?.[coreFunc];
            if (!source) {
                throw new Unsupported('unknown core function');
            }
            const core = this.exportOf(source);
            if (core.kind !== CORE_SORT_FUNC || !sameType(core.type, { params: [], results: [I32] })) {
                throw new Unsupported('lifted core function is not () -> i32');
            }
            this.functions.push(source);
        }
    }

    private exportSection(reader: Reader): void {
        for (let count = reader.u32(); count > 0; count--) {
            if (reader.byte() !== 0x00) {
                throw new Unsupported('unsupported export name');
            }
            const name = reader.name();
            if (!LABEL.test(name)) {
                throw new Unsupported(`export name ${name} is not a plain WIT name`);
            }
            // Names must be unique ignoring case, as their JavaScript names are
            const key = name.toLowerCase();
            // An exports object with a `then` member is a thenable, so awaiting it never settles
            if (key === 'then') {
                throw new Unsupported(`export ${name} would make the exports a thenable`);
            }
            if (this.exportNames.has(key)) {
                throw new Unsupported(`duplicate export ${name}`);
            }
            this.exportNames.add(key);
            if (reader.byte() !== SORT_FUNC) {
                throw new Unsupported('unsupported component export');
            }
            const source = this.functions[reader.u32()];
            if (!source) {
                throw new Unsupported('unknown component function');
            }
            const ascribed = reader.byte();
            if (ascribed === 0x01) {
                if (reader.byte() !== SORT_FUNC || this.types[reader.u32()] !== 'func-s32') {
                    throw new Unsupported('unsupported export type');
                }
            } else if (ascribed !== 0x00) {
                throw new Unsupported('unknown export type');
            }
            this.plan.liftS32.push({ name, source });
            // Exporting a function introduces another component function index
            this.functions.push(source);
        }
    }
}

function sameType(a: FuncType | undefined, b: FuncType | undefined): boolean {
    if (!a || !b) {
        return a === b;
    }
    return (
        a.params.length === b.params.length &&
        a.results.length === b.results.length &&
        a.params.every((type, index) => type === b.params[index]) &&
        a.results.every((type, index) => type === b.results[index])
    );
}

/** Read the types, imports and exports of a core module; skip everything else. */
function readCoreModule(reader: Reader): CoreModule {
    for (const expected of [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]) {
        if (reader.byte() !== expected) {
            throw new Unsupported('not a core module');
        }
    }
    const types: FuncType[] = [];
    const functions: FuncType[] = [];
    const module: CoreModule = { imports: [], exports: new Map() };
    while (!reader.done) {
        const id = reader.byte();
        const section = reader.sub(reader.u32());
        if (id === 1) {
            for (let count = section.u32(); count > 0; count--) {
                if (section.byte() !== 0x60) {
                    // Recursive groups and subtypes (GC)
                    throw new Unsupported('unsupported core type');
                }
                types.push({ params: valTypes(section), results: valTypes(section) });
            }
        } else if (id === 2) {
            for (let count = section.u32(); count > 0; count--) {
                const namespace = section.name();
                const name = section.name();
                const kind = section.byte();
                let type: FuncType | undefined;
                if (kind === 0x00) {
                    type = types[section.u32()];
                    functions.push(type!);
                } else if (kind === 0x01) {
                    if (valType(section) === 0x40) {
                        // A table with an initializer expression
                        throw new Unsupported('unsupported core table import');
                    }
                    limits(section);
                } else if (kind === 0x02) {
                    limits(section);
                } else if (kind === 0x03) {
                    valType(section);
                    section.byte();
                } else {
                    throw new Unsupported('unsupported core import');
                }
                module.imports.push({ namespace, name, kind, type });
            }
        } else if (id === 3) {
            for (let count = section.u32(); count > 0; count--) {
                functions.push(types[section.u32()]!);
            }
        } else if (id === 7) {
            for (let count = section.u32(); count > 0; count--) {
                const name = section.name();
                const kind = section.byte();
                const index = section.u32();
                module.exports.set(name, { kind, type: kind === 0x00 ? functions[index] : undefined });
            }
        }
        if (id >= 1 && id <= 3 && !section.done) {
            throw new Unsupported(`trailing bytes in core section ${id}`);
        }
        if (id === 7 && !section.done) {
            throw new Unsupported('trailing bytes in core export section');
        }
    }
    return module;
}

function valTypes(reader: Reader): number[] {
    const types: number[] = [];
    for (let count = reader.u32(); count > 0; count--) {
        types.push(valType(reader));
    }
    return types;
}

/** Read a core value type; reference types with a heap type are read whole. */
function valType(reader: Reader): number {
    const code = reader.byte();
    if (code === 0x63 || code === 0x64) {
        reader.skipLeb();
    }
    return code;
}

function limits(reader: Reader): void {
    const flags = reader.byte();
    if (flags > 0x0f) {
        throw new Unsupported('unknown limits');
    }
    reader.skipLeb();
    if (flags & 0x01) {
        reader.skipLeb();
    }
    if (flags & 0x08) {
        reader.u32();
    }
}
