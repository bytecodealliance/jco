import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { matchingBrace, withoutComments, worldsIn } from "../node-wit.js";

/**
 * Copy a WIT package and its dependencies, leaving out some of the imports its worlds declare.
 *
 * An import of `jco:node/<name>` goes together with the `jco:node/<name>-callbacks` export through
 * which its host calls the guest. Every world is edited, so imports that the selected world
 * includes from another one are left out as well. The original files are not modified.
 *
 * @param {string} witPath - WIT file or directory to copy
 * @param {string} destination - existing directory that receives the package
 * @param {(name: string) => boolean} isRemoved - whether to leave out an import, given its name
 */
export async function copyWitWithoutImports(
    witPath: string,
    destination: string,
    isRemoved: (name: string) => boolean,
): Promise<void> {
    const path = resolve(witPath);
    const isFile = (await stat(path)).isFile();
    const root = isFile ? dirname(path) : path;

    await copyPackage(isFile ? [path] : await filesIn(root), destination, isRemoved);

    // Each dependency is a package of its own, held in a directory or in a single file.
    const dependencies = join(root, "deps");
    for (const entry of await readdir(dependencies).catch(emptyIfMissing)) {
        const dependency = join(dependencies, entry);
        if ((await stat(dependency)).isDirectory()) {
            await copyPackage(await filesIn(dependency), join(destination, "deps", entry), isRemoved);
        } else {
            await copyPackage([dependency], join(destination, "deps"), isRemoved);
        }
    }
}

function emptyIfMissing(error: NodeJS.ErrnoException): string[] {
    if (error.code === "ENOENT") {
        return [];
    }
    throw error;
}

/** List the files directly inside a directory, following symbolic links. */
async function filesIn(directory: string): Promise<string[]> {
    const paths = (await readdir(directory)).map((name) => join(directory, name));
    const isFile = await Promise.all(paths.map(async (path) => (await stat(path)).isFile()));
    return paths.filter((_, index) => isFile[index]);
}

/** Copy the files of one WIT package. */
async function copyPackage(files: string[], destination: string, isRemoved: (name: string) => boolean): Promise<void> {
    await mkdir(destination, { recursive: true });
    const sources = new Map<string, string>();
    for (const file of files) {
        if (file.endsWith(".wit")) {
            sources.set(file, await readFile(file, "utf8"));
        } else {
            await copyFile(file, join(destination, basename(file)));
        }
    }

    // Any one file of a package may declare its name.
    const packageName = [...sources.values()]
        .map((source) => /^\s*package\s+([^\s;{]+)\s*;/m.exec(withoutComments(source))?.[1])
        .find((name) => name !== undefined);
    for (const [file, source] of sources) {
        await writeFile(join(destination, basename(file)), withoutImports(file, source, packageName, isRemoved));
    }
}

/** Remove declarations from every world of one WIT file. */
function withoutImports(
    file: string,
    source: string,
    packageName: string | undefined,
    isRemoved: (name: string) => boolean,
): string {
    const visible = withoutComments(source);
    const removed: Array<[start: number, end: number]> = [];
    for (const world of worldsIn(file, source)) {
        // Feature gates such as `@since(version = 0.2.0)` belong to the declaration after them.
        const declaration = /(?<![%\w-])(?:@[a-z]+\s*\([^)]*\)\s*)*\b(import|export)\s+([^;{]+?)\s*([;{])/g;
        declaration.lastIndex = world.openBrace + 1;
        for (
            let match = declaration.exec(visible);
            match && match.index < world.closeBrace;
            match = declaration.exec(visible)
        ) {
            const [, kind, declared, terminator] = match;
            if (terminator === "{") {
                declaration.lastIndex = matchingBrace(visible, declaration.lastIndex - 1) + 1;
            }
            const names = declaredNames(declared, packageName);
            const capabilities = kind === "import" ? names : names.flatMap(callbackCapability);
            if (capabilities.some(isRemoved)) {
                removed.push([match.index, declaration.lastIndex]);
            }
        }
    }

    let result = "";
    let position = 0;
    for (const [start, end] of removed.sort(([left], [right]) => left - right)) {
        result += source.slice(position, start);
        position = end;
    }
    return result + source.slice(position);
}

/** Names a guest may import a declaration by: its label, its interface, or both. */
function declaredNames(declared: string, packageName: string | undefined): string[] {
    const text = declared.replaceAll("%", "");
    const reference = /^(?:([\w-]+)\s*:\s*)?([\w-]+:[\w-]+\/[\w-]+(?:@\S+)?)$/.exec(text);
    if (reference) {
        return reference.slice(1).filter((name) => name !== undefined);
    }
    if (/^[\w-]+$/.test(text)) {
        const [name, version] = (packageName ?? "").replaceAll("%", "").split("@");
        return [`${name}/${text}${version ? `@${version}` : ""}`];
    }
    const label = /^([\w-]+)\s*:/.exec(text);
    return label ? [label[1]] : [];
}

/** The `jco:node` capability whose host calls a guest-exported callback interface. */
function callbackCapability(name: string): string[] {
    const match = /^(jco:node\/[\w-]+)-callbacks(@\S+)?$/.exec(name);
    return match ? [`${match[1]}${match[2] ?? ""}`] : [];
}
