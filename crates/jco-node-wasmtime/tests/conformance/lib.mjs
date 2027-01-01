// Shared pieces of the conformance suite: build a Jco fixture into a component, and run it on
// the Rust host through the `test-jco-node-run` Cargo test target.
//
// Fixtures are Jco's own (packages/jco/test/fixtures/componentize) where it has one, and
// otherwise in ./fixtures. Both are componentized by a Jco checkout at test time, so the suite
// always exercises what that checkout's Node support produces.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const project = resolve(here, "../..");

/** A bytecodealliance/jco checkout with `packages/jco` built (`pnpm build` in that repo). */
const JCO_DIR = resolve(process.env.JCO_DIR ?? join(project, "../.."));
const JCO = join(JCO_DIR, "packages/jco/dist/jco.js");
const FIXTURES = join(JCO_DIR, "packages/jco/test/fixtures/componentize");

/** Locate the guest subprocess executable supplied by the Cargo test target. */
function testRunner() {
    const runner = process.env.JCO_NODE_TEST_RUNNER;
    if (!runner || !existsSync(runner)) {
        throw new Error("run cargo test --test test-jco-node-run to build and start the conformance harness");
    }
    return resolve(runner);
}

/** Built components are kept between runs; componentizing one takes about half a minute. */
const CACHE = resolve(process.env.JCO_NODE_COMPONENT_CACHE ?? join(project, "target/conformance"));

/** Check that the Jco CLI has been built. */
function requireToolchain() {
    if (!existsSync(JCO)) {
        throw new Error(`${JCO} not found: set JCO_DIR to a Jco checkout with packages/jco built`);
    }
}

/** Run a subprocess and collect its output and exit status. */
function run(command, args, options = {}) {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (status, signal) => resolvePromise({ status, signal, stdout, stderr }));
    });
}

/** A build killed part way leaves its lock behind; no build takes this long. */
const STALE_LOCK_MS = 15 * 60_000;

/**
 * How many components are built at once on this machine. Componentizing uses several cores and
 * a good deal of memory, and concurrent tests would otherwise start every build together.
 */
const BUILD_JOBS = Number(process.env.JCO_NODE_BUILD_JOBS) || Math.max(1, Math.floor(availableParallelism() / 3));

/**
 * Hold one of `paths` as a lock across processes, waiting until one is free; resolves to the
 * function that releases it.
 */
async function lock(...paths) {
    for (;;) {
        for (const path of paths) {
            try {
                await mkdir(path);
                return () => rm(path, { recursive: true, force: true });
            } catch (error) {
                if (error.code !== "EEXIST") {
                    throw error;
                }
            }
            const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: Date.now() }));
            if (Date.now() - mtimeMs > STALE_LOCK_MS) {
                await rm(path, { recursive: true, force: true });
            }
        }
        await delay(250);
    }
}

const building = new Map();

/**
 * The cached component `<name>.wasm`, built on first use. Tests run concurrently, in one process
 * and across Vitest's workers, so a component is built once per process (the `building` map) and
 * once per machine (the lock).
 *
 * @param {string} name - the component's name in the cache
 * @param {(scratch: string) => Promise<string>} build - builds the component in the temporary
 *   directory `scratch` and returns its path there
 * @param {string} [scratchRoot] - where to make `scratch` (default: the OS temp directory)
 */
function cached(name, build, scratchRoot = tmpdir()) {
    const output = join(CACHE, `${name}.wasm`);
    if (!building.has(output)) {
        building.set(
            output,
            (async () => {
                if (existsSync(output)) {
                    return output;
                }
                requireToolchain();
                await mkdir(CACHE, { recursive: true });
                const release = await lock(`${output}.lock`);
                try {
                    // Another process may have built it while this one waited for the lock.
                    if (!existsSync(output)) {
                        const slots = Array.from({ length: BUILD_JOBS }, (_, slot) => join(CACHE, `.build-${slot}.lock`));
                        const scratch = await mkdtemp(join(scratchRoot, `.jco-node-${name}-`));
                        let done = () => {};
                        try {
                            done = await lock(...slots);
                            const built = await build(scratch);
                            await rename(built, output).catch(() => cp(built, output));
                        } finally {
                            await rm(scratch, { recursive: true, force: true });
                            await done();
                        }
                    }
                } finally {
                    await release();
                }
                return output;
            })(),
        );
    }
    return building.get(output);
}

/**
 * Componentize a Jco fixture and return the path to the cached component.
 * @param {string} fixture - directory under `fixtures`, unique across all of them
 * @param {object} [options]
 * @param {string} [options.fixtures] - where to find it (default: Jco's componentize fixtures)
 * @param {string[]} [options.args] - more arguments for `jco componentize`
 * @param {Record<string, string>} [options.deps] - WIT packages the fixture's world uses: the
 *   directory of each, by its name under `wit/deps`
 */
export function component(fixture, { fixtures = FIXTURES, args = [], deps = {} } = {}) {
    return cached(fixture, async (scratch) => {
        // Componentizing can augment the fixture's WIT with Node imports.
        const app = join(scratch, "app");
        await cp(join(fixtures, fixture), app, { recursive: true });
        for (const [name, directory] of Object.entries(deps)) {
            await cp(directory, join(app, "wit/deps", name), { recursive: true });
        }
        const built = join(scratch, "component.wasm");
        const result = await run(
            process.execPath,
            [JCO, "componentize", join(app, "component.js"), "--bundle", "-w", join(app, "wit"), "-o", built, ...args],
            { cwd: app },
        );
        if (result.status !== 0) {
            throw new Error(`componentizing ${fixture} failed:\n${result.stdout}\n${result.stderr}`);
        }
        return built;
    });
}

/** Convert grants and environment settings to command-line arguments. */
function runnerArgs(wasm, options) {
    const args = [wasm];
    if (options.grant?.length) {
        args.push("--grant", [options.grant].flat().join(","));
    }
    for (const [key, value] of Object.entries(options.env ?? {})) {
        args.push("--env", `${key}=${value}`);
    }
    if (options.inheritEnv) {
        args.push("--inherit-env");
    }
    for (const [name, value] of Object.entries(options.limits ?? {})) {
        args.push("--limit", `${name}=${value}`);
    }
    return args;
}

/** Make JSON calls to a component instance in the host runner. */
class Session {
    #child;
    #replies;
    stdout = "";
    stderr = "";

    constructor(wasm, options = {}) {
        this.#child = spawn(testRunner(), ["--run-component", ...runnerArgs(wasm, options), "--reply-fd", "3"], {
            stdio: ["pipe", "pipe", "pipe", "pipe"],
        });
        this.#child.stdout.on("data", (chunk) => (this.stdout += chunk));
        this.#child.stderr.on("data", (chunk) => (this.stderr += chunk));
        this.#replies = createInterface({ input: this.#child.stdio[3] })[Symbol.asyncIterator]();
        this.closed = once(this.#child, "close").then(([status, signal]) => ({ status, signal }));
    }

    /**
     * Call an export. Resolves to its result; rejects if the guest trapped. If the guest exited
     * instead of returning, resolves to `{ exit: code }`.
     */
    async call(name, ...args) {
        this.#child.stdin.write(`${JSON.stringify({ call: name, args })}\n`);
        const { value, done } = await this.#replies.next();
        if (done) {
            const { status } = await this.closed;
            throw new Error(`the host exited with status ${status} during ${name}:\n${this.stderr}`);
        }
        const reply = JSON.parse(value);
        if ("trap" in reply) {
            throw Object.assign(new Error(reply.trap), { trap: true });
        }
        return "exit" in reply ? { exit: reply.exit } : reply.ok;
    }

    /** End the session and wait for the host to exit. */
    async close() {
        this.#child.stdin.end();
        const timer = setTimeout(() => this.#child.kill(), 10_000);
        const result = await this.closed;
        clearTimeout(timer);
        return { ...result, stdout: this.stdout, stderr: this.stderr };
    }
}

/** Call one export of a fresh instance and return its result with everything the guest wrote. */
export async function invoke(wasm, name, args = [], options = {}) {
    const session = new Session(wasm, options);
    let result;
    let error;
    try {
        result = await session.call(name, ...args);
    } catch (caught) {
        error = caught;
    }
    const { status, stdout, stderr } = await session.close();
    if (error) {
        throw Object.assign(error, { status, stdout, stderr });
    }
    return { result, status, stdout, stderr };
}
