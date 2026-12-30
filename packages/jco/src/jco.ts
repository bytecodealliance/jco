#!/usr/bin/env node

import { program, Option } from "commander";

import { styleText } from "./common.js";

/**
 * Loaders of the modules that implement the commands.
 *
 * Between them these modules import the transpiler, the bundler, the componentization
 * backends and the tool components, which takes several times as long as parsing the
 * arguments does. A module is therefore imported when one of its commands runs, so that
 * `--help`, `--version` and every other command start without it.
 */
const COMMAND_MODULES = {
    componentize: () => import("./cmd/componentize.js"),
    new: () => import("./cmd/new.js"),
    opt: () => import("./cmd/opt.js"),
    run: () => import("./cmd/run.js"),
    transpile: () => import("./cmd/transpile.js"),
    types: () => import("./cmd/types.js"),
    "wasm-tools": () => import("./cmd/wasm-tools.js"),
};
type CommandModules = typeof COMMAND_MODULES;

program
    .name("jco")
    .description(
        `${styleText("bold", "jco - WebAssembly JS Component Tools")}\n      JS Component Transpilation Bindgen & Wasm Tools for JS`,
    )
    .usage("<command> [options]")
    .enablePositionalOptions()
    .version("1.44.0");

function myParseInt(value: string): number {
    return parseInt(value, 10);
}

/**
 * Option parsing that allows for collecting repeated arguments
 *
 * @param {string} value - the new value that is added
 * @param {string[]} previous - the existing list of values
 */
function collectOptions(value: string, previous: string[]): string[] {
    return previous.concat([value]);
}

/** Choices for features (enabling/disabling) */
const FEATURE_CHOICES = ["clocks", "http", "random", "stdio", "fetch-event", "all"];

program
    .command("componentize")
    .description("Create a component from a JavaScript or TypeScript module")
    .usage("<source> [--wit wit-world.wit] -o <component-path>")
    .argument("[sources...]", "JavaScript or TypeScript source file to build (several, or none, with --script-only)")
    .option(
        "-w, --wit <path>",
        "WIT path to build with (required except for Perry; repeatable with --script-only)",
        collectOptions,
        [],
    )
    .option("-n, --world-name <name>", "WIT world to build (repeatable with --script-only)", collectOptions, [])
    .option(
        "--script-only",
        "write an engine component for the union of the --wit worlds to --out, plus one script-only component per source",
    )
    .option("--aot", "Enable Weval AOT compilation of JS")
    .option("--aot-min-stack-size-bytes <number>", "Set the min stack size to be used during AOT")
    .option("--weval-bin <path>", "Specify a custom weval binary to use")
    .option("--wizer-bin <path>", "Specify a custom wizer binary to use")
    .addOption(new Option("-d, --disable <feature...>", "disable WASI features").choices(FEATURE_CHOICES))
    .addOption(new Option("--enable <feature...>", "enable WASI features").choices(FEATURE_CHOICES))
    .option("--debug", "configure jco for debug (e.g. disable all features except stdio, etc)")
    .option("--preview2-adapter <adapter>", "provide a custom preview2 adapter path")
    .addOption(
        new Option("--backend <backend>", "componentization backend")
            .choices(["starlingmonkey", "sm", "quickjs", "qjs", "perry"])
            .default("starlingmonkey"),
    )
    .option("--backend-perry-package <name>", "project-installed Perry CLI package (default: @perryts/perry)")
    .option("--backend-perry-cli-path <path>", "Perry CLI executable or JS launcher (relative to invocation directory)")
    .option(
        "--backend-qjs-disable-async",
        "disable async (enable the 'sync' option) when buliding with componentize-qjs",
    )
    .option("--backend-qjs-stub-wasi", "replace all WASI imports with trap stubs when building with componentize-qjs")
    .option("--debug-starlingmonkey-build", "use a debug build of StarlingMonkey")
    .option("--engine <path>", "use a specific StarlingMonkey build or QuickJS runtime module")
    .option(
        "--cwd <path>",
        "directory componentization runs from; also selects Perry package resolution (default: source directory)",
    )
    .option("--bundle", "bundle source and dependencies (automatic for TypeScript with StarlingMonkey/QuickJS)")
    .option("--bundle-config <path>", "merge a Rolldown configuration module into the component bundle")
    .option(
        "-M, --map <mappings...>",
        "specifier=./module custom mappings that bundle a module in place of a component import",
    )
    // Defaults live in the adapters so backend validation can distinguish explicit
    // Node compatibility flags from omitted options (Perry rejects these flags).
    .addOption(
        new Option(
            "--with-nodejs-wasi-version <version>",
            "default WASI version for bundled Node builtins (inferred from the WIT world)",
        ).choices(["0.2.x", "0.3.x"]),
    )
    .addOption(
        new Option(
            "--with-nodejs-http-via <implementation>",
            "implementation used by bundled node:http and node:https code (default: direct)",
        ).choices(["direct", "wasi-sockets", "wasi-http"]),
    )
    .addOption(
        new Option(
            "--with-nodejs-http2-via <implementation>",
            "implementation used by bundled node:http2 code (default: direct)",
        ).choices(["direct", "wasi-sockets", "wasi-http"]),
    )
    .addOption(
        new Option(
            "--with-nodejs-tls-via <implementation>",
            "implementation used by bundled node:tls code (default: direct)",
        ).choices(["direct", "wasi-tls"]),
    )
    .addOption(
        new Option(
            "--with-nodejs-crypto-via <implementation>",
            "key derivation implementation used by bundled node:crypto code (default: portable)",
        ).choices(["portable", "direct"]),
    )
    .addOption(
        new Option(
            "--with-nodejs-vfs-via <implementation>",
            "filesystem implementation used by bundled node:vfs, node:fs and node:fs/promises code (default: direct)",
        ).choices(["direct", "wasi-filesystem"]),
    )
    .option(
        "--with-nodejs-vfs-wasi-config <module>",
        "guest module exporting the WASI VFS storage resolveRoot function",
    )
    .requiredOption("-o, --out <out>", "output component file (output directory with --script-only)")
    .option("--debug-bindings", "Output debug bindings and metadata during componentization (by default to stderr)")
    .option("--debug-bindings-dir <dir>", "Directory to which to output generated bindings and metadata")
    .option(
        "--debug-binary",
        "Output binary (without component metadata) created during componentization (by default to tmp dir)",
    )
    .option("--debug-binary-path <path>", "Path to which to write the generated debug binary")
    .option("--debug-enable-wizer-logging", "Enable wizer call debugging")
    .action(commandAction("componentize", "componentizeCommand"));

program
    .command("transpile")
    .description("Transpile a WebAssembly Component to JS + core Wasm for JavaScript execution")
    .usage("<component-path> -o <out-dir>")
    .argument("<component-path>", "Wasm component binary filepath")
    .option("--name <name>", "custom output name")
    .requiredOption("-o, --out-dir <out-dir>", "output directory")
    .option("-m, --minify", "minify the JS output (--optimize / opt cmd still required)")
    .option("--eager-compile", "ask supporting browsers to compile the generated JavaScript functions on load")
    .option("-O, --optimize", `optimize the component first (use -- and arguments to wasm-opt)`)
    .option("--no-typescript", "do not output TypeScript .d.ts types")
    .option(
        "--valid-lifting-optimization",
        "optimize component binary validations assuming all lifted values are valid",
    )
    .addOption(
        new Option("--import-bindings [mode]", "bindings mode for imports")
            .choices(["js", "optimized", "hybrid", "direct-optimized"])
            .preset("js"),
    )
    .addOption(
        new Option("--async-mode [mode]", "EXPERIMENTAL: use async imports and exports")
            .choices(["sync", "jspi"])
            .preset("sync"),
    )
    .option("--async-wasi-imports", "EXPERIMENTAL: async component imports from WASI interfaces")
    .option("--async-wasi-exports", "EXPERIMENTAL: async component exports from WASI interfaces")
    .option(
        "--async-imports <imports...>",
        'EXPERIMENTAL: async component imports (examples: "wasi:io/poll@0.2.0#poll", "wasi:io/poll#[method]pollable.block")',
    )
    .option(
        "--async-exports <exports...>",
        'EXPERIMENTAL: async component exports (examples: "wasi:cli/run@#run", "handle")',
    )
    .option("--tracing", "emit `tracing` calls on function entry/exit")
    .option("--call-tracking", "emit optional per-invocation guest execution tracking")
    .option(
        "--no-component-error-wrapping",
        "throw top-level result error payloads directly instead of wrapping them in ComponentError",
    )
    .option(
        "-b, --base64-cutoff <bytes>",
        "set the byte size under which core Wasm binaries will be inlined as base64",
        myParseInt,
    )
    .option(
        "--core-compression-cutoff <bytes>",
        "gzip-compress core Wasm binaries at or above this size when fetched as separate files; " +
            "the loader also decodes zstd-compressed files " +
            "(0 disables; requires Node 18+ or browsers with DecompressionStream support)",
        myParseInt,
    )
    .option(
        "--tla-compat",
        "enables compatibility for JS environments without top-level await support via an async $init promise export",
    )
    .option("--no-nodejs-compat", "disables compatibility in Node.js without a fetch global")
    .option("-M, --map <mappings...>", "specifier=./output custom mappings for the component imports")
    .option("--no-wasi-shim", "disable automatic rewriting of WASI imports to use @bytecodealliance/preview2-shim")
    .option("--stub", "generate a stub implementation from a WIT file directly")
    .option("--js", "output JS instead of core WebAssembly")
    .addOption(
        new Option("-I, --instantiation [mode]", "output for custom module instantiation")
            .choices(["async", "sync"])
            .preset("async"),
    )
    .option("-q, --quiet", "disable output summary")
    .option("--no-namespaced-exports", "disable namespaced exports for typescript compatibility")
    .option(
        "--multi-memory",
        "use Wasm multi-memory for calls between composed components (faster, needs engine support)",
    )
    .option(
        "--perf-strings-skip-copy-utf8-validation",
        "skip validating utf8 strings copied between components that both use utf8 (validated by default)",
    )
    .option(
        "--perf-strings-skip-copy-utf16-validation",
        "skip validating utf16 strings copied between components that both use utf16 (validated by default)",
    )
    .option(
        "--perf-sync-fast-path",
        "call synchronous functions without a task per call, in components where that cannot be observed (default)",
    )
    .option("--no-perf-sync-fast-path", "create a task for every call of a synchronous function")
    .option("--bindgen-enable-wasm-exnref", "enable bindgen output that uses Wasm exception references (exnref)")
    .option("--strict", "generate bindings with strict type checking")
    .addOption(
        new Option(
            "--runtime-profile <profile>",
            "what the bundled Component Model runtime keeps: checked removes diagnostics, debug keeps them (logged with JCO_DEBUG)",
        )
            .choices(["checked", "debug"])
            .default("checked"),
    )
    .option(
        "--cm-runtime-es-module <base>",
        "Experimental Component Model runtime package or directory base (named runtime and intrinsics/* subpaths)",
    )
    .addOption(
        new Option("--cm-runtime-target <target>", "operation set provided by the selected runtime").choices([
            "current",
            "compatible",
        ]),
    )
    .option("--cm-runtime-sync-imports", "use intrinsics/sync from the selected external checked runtime")
    .option("--no-cm-runtime-sync-imports", "use the original external runtime API-v1 operations")
    .option("--flags-as-bigint", "represent WIT flags as bigint values")
    .option("--variants-inline-cases", "inline WIT variant cases in discriminated unions")
    .addOption(
        new Option("--use-namespace-objects", "generate namespace objects for WIT flags, enums, and variants")
            .conflicts("variantsInlineCases")
            .implies({ flagsAsBigint: true }),
    )
    .option("--enum-values-screaming-snake-case", "represent WIT enum values as SCREAMING_SNAKE_CASE strings")
    .option("--nominal-resources", "require nominal resource identities (implies --separate-interface-types)")
    .option(
        "--async-imports-may-return-sync",
        "allow synchronous host async returns (implies --separate-interface-types)",
    )
    .option("--typed-error-classes", "export named result error classes (implies --separate-interface-types)")
    .option("--separate-interface-types", "generate separate import-side and export-side interface declarations")
    .option("--optional-result-payloads", "make empty result payloads optional (changes generic Result narrowing)")
    .allowExcessArguments(true)
    .action(commandAction("transpile", "transpileCmd"));

program
    .command("types")
    .description("Generate types for the given WIT")
    .option("--call-tracking", "include optional host invocation tracking declarations")
    .usage("<wit-path> -o <out-dir>")
    .argument("[<wit-path>]", "path to a WIT file or directory")
    .option("--name <name>", "custom output name")
    .option("-n, --world-name <world>", "WIT world to generate types for")
    .option("-o, --out-dir <out-dir>", "output directory")
    .option("--tla-compat", "generates types for the TLA compat output with an async $init promise export")
    .addOption(
        new Option("-I, --instantiation [mode]", "type output for custom module instantiation")
            .choices(["async", "sync"])
            .preset("async"),
    )
    .addOption(
        new Option("--async-mode [mode]", "EXPERIMENTAL: use async imports and exports")
            .choices(["sync", "jspi"])
            .preset("sync"),
    )
    .option("--async-wasi-imports", "EXPERIMENTAL: async component imports from WASI interfaces")
    .option("--async-wasi-exports", "EXPERIMENTAL: async component exports from WASI interfaces")
    .option(
        "--async-imports <imports...>",
        'EXPERIMENTAL: async component imports (examples: "wasi:io/poll@0.2.0#poll", "wasi:io/poll#[method]pollable.block")',
    )
    .option(
        "--async-exports <exports...>",
        'EXPERIMENTAL: async component exports (examples: "ns:pkg/iface#func", "wasi:cli/run@0.2.3#run", "handle")',
    )
    .option("-q, --quiet", "disable output summary")
    .option("--feature <feature>", "enable one specific WIT feature (repeatable)", collectOptions, [])
    .option("--all-features", "enable all features")
    .option("--wasm-opt-bin <path-to-wasm-opt>', 'wasm-opt binary path (default: 'binaryen/bin/wasm-opt')")
    .option("--strict", "generate bindings with strict type checking")
    .option("--flags-as-bigint", "represent WIT flags as bigint values")
    .option("--variants-inline-cases", "inline WIT variant cases in discriminated unions")
    .addOption(
        new Option("--use-namespace-objects", "generate namespace objects for WIT flags, enums, and variants")
            .conflicts("variantsInlineCases")
            .implies({ flagsAsBigint: true }),
    )
    .option("--enum-values-screaming-snake-case", "represent WIT enum values as SCREAMING_SNAKE_CASE strings")
    .option("--nominal-resources", "require nominal resource identities (implies --separate-interface-types)")
    .option(
        "--async-imports-may-return-sync",
        "allow synchronous host async returns (implies --separate-interface-types)",
    )
    .option("--typed-error-classes", "export named result error classes (implies --separate-interface-types)")
    .option("--separate-interface-types", "generate separate import-side and export-side interface declarations")
    .option("--optional-result-payloads", "make empty result payloads optional (changes generic Result narrowing)")
    .action(commandAction("types", "types"));

program
    .command("guest-types")
    .description("(experimental) Generate guest types for the given WIT")
    .usage("<wit-path> -o <out-dir>")
    .argument("[<wit-path>]", "path to a WIT file or directory")
    .option("--name <name>", "custom output name")
    .option("-n, --world-name <world>", "WIT world to generate types for")
    .option("-o, --out-dir <out-dir>", "output directory")
    .option("-q, --quiet", "disable output summary")
    .option("--feature <feature>", "enable one specific WIT feature (repeatable)", collectOptions, [])
    .option("--all-features", "enable all features")
    .option(
        "--async-exports <exports...>",
        'EXPERIMENTAL: generate async exports (examples: "ns:pkg/iface#func", "wasi:cli/run@0.2.3#run", "handle")',
    )
    .addOption(
        new Option("--async-mode [mode]", "EXPERIMENTAL: use async imports and exports")
            .choices(["sync", "jspi"])
            .preset("sync"),
    )
    .option("--strict", "generate bindings with strict type checking")
    .option("--flags-as-bigint", "represent WIT flags as bigint values")
    .option("--variants-inline-cases", "inline WIT variant cases in discriminated unions")
    .addOption(
        new Option("--use-namespace-objects", "generate namespace objects for WIT flags, enums, and variants")
            .conflicts("variantsInlineCases")
            .implies({ flagsAsBigint: true }),
    )
    .option("--enum-values-screaming-snake-case", "represent WIT enum values as SCREAMING_SNAKE_CASE strings")
    .option("--nominal-resources", "require nominal resource identities (implies --separate-interface-types)")
    .option(
        "--async-imports-may-return-sync",
        "allow synchronous host async returns (implies --separate-interface-types)",
    )
    .option("--typed-error-classes", "export named result error classes (implies --separate-interface-types)")
    .option("--separate-interface-types", "generate separate import-side and export-side interface declarations")
    .option("--optional-result-payloads", "make empty result payloads optional (changes generic Result narrowing)")
    .action(commandAction("types", "guestTypes"));

program
    .command("run")
    .description("Run a WASI Command component")
    .usage("<command.wasm> <args...>")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .argument("<command>", "WASI command binary to run")
    .option("--jco-dir <dir>", "Instead of using a temporary dir, set the output directory for the run command")
    .option("--jco-trace", "Enable call tracing")
    .option(
        "--jco-cm-runtime-es-module <base>",
        "Experimental Component Model runtime package or directory base imported by the transpiled code",
    )
    .addOption(
        new Option("--jco-cm-runtime-target <target>", "operation set provided by the selected runtime").choices([
            "current",
            "compatible",
        ]),
    )
    .option("--jco-cm-runtime-sync-imports", "use intrinsics/sync from the selected external checked runtime")
    .option("--no-jco-cm-runtime-sync-imports", "use the original external runtime API-v1 operations")
    .addOption(
        new Option(
            "--jco-runtime-profile <profile>",
            "what the bundled Component Model runtime keeps: checked removes diagnostics, debug keeps them (logged with JCO_DEBUG)",
        )
            .choices(["checked", "debug"])
            .default("checked"),
    )
    .option(
        "--jco-import <module>",
        "Custom module to import before the run executes to support custom environment setup",
    )
    .option("--jco-map <mappings...>", "specifier=./output custom mappings for the component imports")
    .option(
        "--perf-main-thread-filesystem",
        "Operate on regular files on the main thread instead of in the WASI I/O worker (WASI 0.2 only)",
    )
    .option("--perf-cache-directory-paths", "Resolve the host path of each preopened directory once (WASI 0.2 only)")
    .addOption(
        new Option("--jco-import-bindings [mode]", "bindings mode for imports")
            .choices(["js", "optimized", "hybrid", "direct-optimized"])
            .preset("js"),
    )
    .argument("[args...]", "Any CLI arguments for the component")
    .action(
        asyncAction(async function run(cmd: string, args: string[], opts: any, command: any) {
            // specially only allow help option in first position
            if (cmd === "--help" || cmd === "-h") {
                command.help();
            } else {
                const { run } = await COMMAND_MODULES.run();
                return run(cmd, args, opts);
            }
        }),
    );

program
    .command("serve")
    .description("Serve a WASI HTTP component")
    .usage("<server.wasm> <args...>")
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .argument("<server>", "WASI server binary to run")
    .option("--port <number>")
    .option("--host <host>")
    .addOption(
        new Option("--isolate-requests [mode]", "Isolate every request in a fresh worker or component instance")
            .choices(["worker", "instance"])
            .preset("worker"),
    )
    .option("--isolate-worker-pool-size <number>", "Number of one-shot request workers to prewarm", myParseInt, 50)
    .option("--jco-dir <dir>", "Instead of using a temporary dir, set the output directory for the transpiled code")
    .option("--jco-trace", "Enable call tracing")
    .option(
        "--jco-cm-runtime-es-module <base>",
        "Experimental Component Model runtime package or directory base imported by the transpiled code",
    )
    .addOption(
        new Option("--jco-cm-runtime-target <target>", "operation set provided by the selected runtime").choices([
            "current",
            "compatible",
        ]),
    )
    .option("--jco-cm-runtime-sync-imports", "use intrinsics/sync from the selected external checked runtime")
    .option("--no-jco-cm-runtime-sync-imports", "use the original external runtime API-v1 operations")
    .addOption(
        new Option(
            "--jco-runtime-profile <profile>",
            "what the bundled Component Model runtime keeps: checked removes diagnostics, debug keeps them (logged with JCO_DEBUG)",
        )
            .choices(["checked", "debug"])
            .default("checked"),
    )
    .option(
        "--jco-import <module>",
        "Custom module to import before the server executes to support custom environment setup",
    )
    .addOption(
        new Option("--jco-import-bindings [mode]", "bindings mode for imports")
            .choices(["js", "optimized", "hybrid", "direct-optimized"])
            .preset("js"),
    )
    .option("--jco-map <mappings...>", "specifier=./output custom mappings for the component imports")
    .option(
        "--perf-main-thread-filesystem",
        "Operate on regular files on the main thread instead of in the WASI I/O worker (WASI 0.2 only)",
    )
    .option("--perf-cache-directory-paths", "Resolve the host path of each preopened directory once (WASI 0.2 only)")
    .argument("[args...]", "Any CLI arguments for the component")
    .action(
        asyncAction(async function serve(cmd: string, args: string[], opts: any, command: any) {
            // specially only allow help option in first position
            if (cmd === "--help" || cmd === "-h") {
                command.help();
            } else {
                const { serve } = await COMMAND_MODULES.run();
                return serve(cmd, args, opts);
            }
        }),
    );

program
    .command("opt")
    .description("optimizes a Wasm component, including running wasm-opt Binaryen optimizations")
    .usage("<component-file> -o <output-file> -- [wasm-opt arguments]")
    .argument("<component-file>", "Wasm component binary filepath")
    .requiredOption("-o, --output <output-file>", "optimized component output filepath")
    .option("--asyncify", "runs Asyncify pass in wasm-opt")
    .option("-q, --quiet")
    .option("--wasm-opt-bin <path-to-wasm-opt>', 'wasm-opt binary path (default: 'binaryen/bin/wasm-opt')")
    .allowExcessArguments(true)
    .action(commandAction("opt", "opt"));

program
    .command("wit")
    .description("extract the WIT from a WebAssembly Component [wasm-tools component wit]")
    .argument("<component-path>", "Wasm component binary filepath")
    .option("-d, --document <name>", "WIT document of a package to print")
    .option("-o, --output <output-file>", "WIT output file path")
    .action(commandAction("wasm-tools", "componentWit"));

program
    .command("print")
    .description("print the WebAssembly WAT text for a binary file [wasm-tools print]")
    .argument("<input>", "input file to process")
    .option("-o, --output <output-file>", "output file path")
    .action(commandAction("wasm-tools", "print"));

program
    .command("metadata-show")
    .description("extract the producer metadata for a Wasm binary [wasm-tools metadata show]")
    .argument("[module]", "Wasm component or core module filepath")
    .option("--json", "output component metadata as JSON")
    .action(commandAction("wasm-tools", "metadataShow"));

program
    .command("metadata-add")
    .description("add producer metadata for a Wasm binary [wasm-tools metadata add]")
    .argument("[module]", "Wasm component or core module filepath")
    .requiredOption("-m, --metadata <metadata...>", "field=name[@version] producer metadata to add with the embedding")
    .requiredOption("-o, --output <output-file>", "output binary path")
    .action(commandAction("wasm-tools", "metadataAdd"));

program
    .command("parse")
    .description("parses the Wasm text format into a binary file [wasm-tools parse]")
    .argument("<input>", "input file to process")
    .requiredOption("-o, --output <output-file>", "output binary file path")
    .action(commandAction("wasm-tools", "parse"));

program
    .command("scaffold")
    .description("Create a TypeScript or JavaScript WebAssembly component or host-plugin project")
    .argument("<project-directory>", "directory to create")
    .option("--wit <source>", "WIT path, builtin, wasi:package@version, or oci://registry/repository:tag")
    .option("--world <world>", "WIT world to implement")
    .option("--host", "scaffold a host plugin that provides the world's imports")
    .addOption(
        new Option("--language <language>", "component source language")
            .choices(["typescript", "javascript", "ts", "js"])
            .default("typescript"),
    )
    .addOption(
        new Option("--package-manager <manager>", "package manager used by generated instructions")
            .choices(["pnpm", "npm", "yarn"])
            .default("pnpm"),
    )
    .addOption(
        new Option("--target <target>", "target platform; repeat for multiple targets")
            .choices(["nodejs", "web"])
            .argParser(collectOptions)
            .default([]),
    )
    .action(
        asyncAction(async (projectDirectory: string, opts: any) => {
            if (!opts.wit) {
                throw new Error("required option '--wit <path|builtin>' not specified");
            }
            const { createProject } = await COMMAND_MODULES.new();
            await createProject(projectDirectory, {
                wit: opts.wit,
                world: opts.world,
                language: opts.language,
                packageManager: opts.packageManager,
                targets: opts.target,
                host: opts.host,
            });
        }),
    );

program
    .command("new")
    .description("create a WebAssembly component adapted from a component core Wasm [wasm-tools component new]")
    .argument("<core-module>", "Wasm core module filepath")
    .requiredOption("-o, --output <output-file>", "Wasm component output filepath")
    .option("--name <name>", "custom output name")
    .option("--adapt <[NAME=]adapter...>", "component adapters to apply")
    .option("--wasi-reactor", "build with the WASI Reactor adapter")
    .option("--wasi-command", "build with the WASI Command adapter")
    .action(commandAction("wasm-tools", "componentNew"));

const tool = program.command("tool").description("Low-level WebAssembly conversion utilities");

tool.command("core-to-component")
    .description("convert a core WebAssembly module into a WebAssembly component")
    .argument("<core-module>", "Wasm core module filepath")
    .requiredOption("-o, --output <output-file>", "Wasm component output filepath")
    .option("--name <name>", "custom output name")
    .option("--adapt <[NAME=]adapter...>", "component adapters to apply")
    .option("--wasi-reactor", "build with the WASI Reactor adapter")
    .option("--wasi-command", "build with the WASI Command adapter")
    .action(commandAction("wasm-tools", "componentNew"));

program
    .command("embed")
    .description("embed the component typing section into a core Wasm module [wasm-tools component embed]")
    .argument("[core-module]", "Wasm core module filepath")
    .requiredOption("-o, --output <output-file>", "Wasm component output filepath")
    .requiredOption("--wit <wit-world>", "WIT world path")
    .option("--dummy", "generate a dummy component")
    .option("--string-encoding <utf8|utf16|compact-utf16>", "set the component string encoding")
    .option("-n, --world-name <world-name>", "world name to embed")
    .option("-m, --metadata <metadata...>", "field=name[@version] producer metadata to add with the embedding")
    .action(commandAction("wasm-tools", "componentEmbed"));

program.showHelpAfterError();

program.parse();

/**
 * Build the action of a command, importing the module that implements it when the action runs.
 *
 * @param module - key of the module in `COMMAND_MODULES`
 * @param name - export of that module that implements the command
 * @returns the action to register with the command
 */
function commandAction<Module extends keyof CommandModules>(
    module: Module,
    name: string & keyof Awaited<ReturnType<CommandModules[Module]>>,
) {
    const action = async (...args: any[]) => {
        const exports: Record<string, unknown> = await COMMAND_MODULES[module]();
        const command = exports[name] as (...args: any[]) => unknown;
        return command(...args);
    };

    // A reported error names the function that implements the command.
    Object.defineProperty(action, "name", { value: name });

    return asyncAction(action);
}

function asyncAction(cmd: (...args: any[]) => unknown) {
    return function (...actionArgs: any[]) {
        const args = actionArgs;
        (async () => {
            try {
                await cmd.apply(null, args);
            } catch (e) {
                process.stdout.write(`(jco ${cmd.name}) `);
                if (typeof e === "string") {
                    console.error(`${styleText(["red", "bold"], "Error")}: ${e}\n`);
                } else {
                    console.error(e);
                }
                process.exit(1);
            }
        })();
    };
}
