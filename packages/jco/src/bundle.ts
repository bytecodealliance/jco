import { dirname, resolve } from "node:path";
import type { ExternalOption, RolldownOptions, RolldownPluginOption } from "rolldown";

export interface BundleComponentSourceOptions {
    aliases?: Record<string, string | false | string[]>;
    external?: ExternalOption[];
    /** Selects imports that `plugins` supply although they would otherwise be external. */
    internal?: (specifier: string) => boolean;
    inject?: Record<string, string | [string, string]>;
    plugins?: RolldownPluginOption[];
    config?: RolldownOptions;
    typescript?: boolean;
}

/** A bundled entry chunk and what it imports and exports. */
export interface BundledComponentChunk {
    code: string;
    /** Names the chunk exports */
    exports: string[];
    /** External specifiers the chunk imports */
    imports: string[];
}

/** External imports that represent WebAssembly Component capabilities. */
const WASI_EXTERNAL = /^wasi:/;
const NODE_CAPABILITY_EXTERNAL = /^jco:node\//;
const TYPESCRIPT_ENTRY = /\.(?:[cm]?ts|tsx)$/i;
const TYPESCRIPT_DECLARATION_ENTRY = /\.d\.(?:[cm]?ts|tsx)$/i;

/**
 * Classify a component source path for source preparation.
 *
 * @param {string} sourcePath
 * @returns {"javascript" | "typescript" | "typescript-declaration"}
 */
export function classifyComponentSource(sourcePath: string): "javascript" | "typescript" | "typescript-declaration" {
    if (TYPESCRIPT_DECLARATION_ENTRY.test(sourcePath)) {
        return "typescript-declaration";
    }
    if (TYPESCRIPT_ENTRY.test(sourcePath)) {
        return "typescript";
    }
    return "javascript";
}

/**
 * Load one Rolldown configuration object using Rolldown's config loader.
 *
 * @param {string} configPath
 * @returns {Promise<import("rolldown").RolldownOptions>}
 */
export async function loadBundleConfig(configPath: string): Promise<RolldownOptions> {
    const { loadConfig } = await import("rolldown/config");
    let config = await loadConfig(resolve(configPath));
    if (typeof config === "function") {
        config = await config({ bundle: true });
    }
    if (Array.isArray(config)) {
        throw new TypeError("Jco bundle configuration must export a single configuration object");
    }
    if (!config || typeof config !== "object") {
        throw new TypeError("Jco bundle configuration must export a configuration object");
    }
    return config;
}

/**
 * Bundle a JavaScript or TypeScript component entry point into the single ES
 * module expected by ComponentizeJS.
 *
 * `aliases` and `plugins` let a caller add its own source adapters beside
 * Jco's, such as runtime compatibility modules. The output shape is fixed
 * because ComponentizeJS accepts exactly one ES module.
 *
 * @param {string} entryPath
 * @param {{
 *   aliases?: Record<string, string | false | string[]>,
 *   external?: Array<string | RegExp>,
 *   internal?: (specifier: string) => boolean,
 *   inject?: Record<string, string | [string, string]>,
 *   plugins?: Array<import("rolldown").RolldownPluginOption>,
 *   config?: import("rolldown").RolldownOptions,
 *   typescript?: boolean,
 * }} [options]
 * @returns {Promise<string>}
 */
export async function bundleComponentSource(
    entryPath: string,
    options: BundleComponentSourceOptions = {},
): Promise<string> {
    const { code } = await bundleComponentChunk(entryPath, options);
    return code;
}

/**
 * Bundle a component entry point, returning the chunk together with its external imports and
 * export names.
 *
 * @param {string} entryPath
 * @param {BundleComponentSourceOptions} [options]
 * @returns {Promise<BundledComponentChunk>}
 */
export async function bundleComponentChunk(
    entryPath: string,
    options: BundleComponentSourceOptions = {},
): Promise<BundledComponentChunk> {
    const { rolldown } = await import("rolldown");
    const absoluteEntryPath = resolve(entryPath);
    const config = options.config ?? {};
    if (Array.isArray(config.output)) {
        throw new TypeError("Jco bundle configuration must define at most one output");
    }
    const { output: configOutput, ...inputConfig } = config;
    const configAlias = config.resolve?.alias;
    const aliases = (
        Array.isArray(configAlias)
            ? [
                  ...configAlias,
                  ...Object.entries(options.aliases ?? {}).map(([find, replacement]) => ({ find, replacement })),
              ]
            : { ...(configAlias ?? {}), ...(options.aliases ?? {}) }
    ) as RolldownOptions["resolve"] extends {
        alias?: infer Alias;
    }
        ? Alias
        : never;
    const build = await rolldown({
        ...inputConfig,
        input: absoluteEntryPath,
        cwd: dirname(absoluteEntryPath),
        platform: "neutral",
        // Timing advice depends on machine load. Keep it opt-in so CLI diagnostics are predictable.
        checks: { pluginTimings: false, ...config.checks },
        tsconfig: options.typescript ? (inputConfig.tsconfig ?? true) : inputConfig.tsconfig,
        external: mergeExternal(config.external, options.external, options.internal),
        plugins: [config.plugins ?? [], options.plugins ?? []],
        resolve: {
            // The "neutral" platform resolves nothing by default, so a CommonJS dependency that
            // only declares `main` -- which most of npm still is -- would not resolve at all.
            // Listing them here restores that without adopting the rest of a platform preset.
            // A bundle configuration can still replace the list.
            mainFields: ["module", "main"],
            ...config.resolve,
            alias: aliases,
        },
        transform: {
            ...config.transform,
            // Jco supplies defaults, while an explicit bundle configuration
            // remains able to replace any individual injected global.
            inject: { ...options.inject, ...config.transform?.inject },
        },
    });

    try {
        const { output } = await build.generate({
            ...(configOutput ?? {}),
            format: "esm",
            codeSplitting: false,
        });
        const chunks = output.filter((item) => item.type === "chunk");
        const assets = output.filter((item) => item.type === "asset");

        if (assets.length > 0) {
            throw new Error(
                `Component bundling produced unsupported assets: ${assets.map((asset) => asset.fileName).join(", ")}`,
            );
        }
        if (chunks.length !== 1 || !chunks[0].isEntry) {
            throw new Error(
                `Component bundling must produce exactly one entry chunk; received ${chunks.length} chunk(s). Dynamic or split chunks are not supported.`,
            );
        }

        const [chunk] = chunks;
        return { code: chunk.code, exports: [...chunk.exports], imports: [...chunk.imports] };
    } finally {
        await build.close();
    }
}

function mergeExternal(
    configExternal: ExternalOption | undefined,
    jcoExternal: ExternalOption[] = [],
    internal: (specifier: string) => boolean = () => false,
) {
    const external = [WASI_EXTERNAL, NODE_CAPABILITY_EXTERNAL, configExternal, ...jcoExternal].filter(
        (option): option is Exclude<ExternalOption, undefined> => option !== undefined,
    );
    return (id: string, parentId: string | undefined, isResolved: boolean) =>
        !internal(id) && external.some((option) => matchesExternal(option, id, parentId, isResolved));
}

function matchesExternal(
    option: Exclude<ExternalOption, undefined>,
    id: string,
    parentId: string | undefined,
    isResolved: boolean,
): boolean {
    if (typeof option === "function") {
        return option(id, parentId, isResolved) === true;
    }
    if (Array.isArray(option)) {
        return option.some((item) => matchesExternal(item, id, parentId, isResolved));
    }
    if (typeof option === "string") {
        return option === id;
    }
    option.lastIndex = 0;
    return option.test(id);
}
