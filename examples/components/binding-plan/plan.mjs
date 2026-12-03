/**
 * Write a component's binding plan and core modules ahead of time.
 *
 * Usage, from the repository root, once `jco-transpile` is built:
 *
 *     node examples/components/binding-plan/plan.mjs <component.wasm|component.wat> <output directory>
 *
 * Writes `plan.json` and one `module-N.wasm` per core module, ready for
 * `prepareBindingPlan` from `@bytecodealliance/jco-cm-runtime/experimental/binding-plan`.
 * Outside this repository, import `generateBindingPlan` from
 * `@bytecodealliance/jco-transpile/streaming` instead.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const dist = new URL('../../../packages/jco-transpile/dist/', import.meta.url);
const { generateBindingPlan } = await import(new URL('streaming/index.js', dist).href);

const [input, output] = process.argv.slice(2);
if (!input || !output) {
    console.error('usage: plan.mjs <component.wasm|component.wat> <output directory>');
    process.exit(2);
}

// Text components are parsed with the wasm-tools component that jco-transpile ships
let bytes = await readFile(input);
if (input.endsWith('.wat')) {
    const { parse } = await import(new URL('wasm-tools.js', dist).href);
    bytes = await parse(bytes.toString('utf8'));
}

const generated = await generateBindingPlan(bytes);
if (!generated) {
    console.error(`${input}: no binding plan describes this component; use generated bindings instead`);
    process.exit(1);
}

// The plan names each core module's file
const { plan, modules } = generated;
await mkdir(output, { recursive: true });
await writeFile(join(output, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
for (const [index, module] of modules.entries()) {
    await writeFile(join(output, plan.modules[index]), module);
}
