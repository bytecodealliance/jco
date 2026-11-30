import type { FsGlobEntry, FsGlobOptions } from "../../24.x.x/fs/types.js";
import { createMatcher } from "../../24.x.x/path/matcher.cjs";
import { path } from "./path.js";
import { directoryEntries } from "./wasi-directory.js";
import { text, wasiErrorCode } from "./wasi-errors.js";
import { fileType } from "./wasi-stats.js";
import type { ResolvePath } from "./wasi-types.js";

/** Walk the literal and wildcard segments of each pattern inside the guest namespace. */
export function wasiGlob(
  resolve: ResolvePath,
  patterns: string[],
  options: FsGlobOptions,
  initialCwd: string,
): FsGlobEntry[] {
  const cwd = options.cwd ? text(options.cwd) : ".";
  const results = new Map<string, FsGlobEntry>();
  const excludes =
    options.exclude?.tag === "pattern" ? [options.exclude.val] : (options.exclude?.val ?? []);
  const absoluteCwd = path.resolve(initialCwd, cwd);
  const excludePatterns = excludes.map((pattern) => path.resolve(absoluteCwd, pattern));
  function excluded(name: string, directory = false): boolean {
    const candidate = path.resolve(absoluteCwd, name) + (directory ? "/" : "");
    return excludePatterns.some((pattern) => path.matchesGlob(candidate, pattern));
  }
  for (const pattern of patterns) {
    const matcher = createMatcher(pattern, {
      nonegate: true,
      nocomment: true,
      platform: "linux",
      optimizationLevel: 2,
      windowsPathsNoEscape: true,
    });
    for (const parts of matcher.set) {
      const visited = new Set<string>();
      function visit(name: string, index: number) {
        const key = index + ":" + name;
        if (visited.has(key) || excluded(name)) {
          return;
        }
        visited.add(key);
        const base = path.isAbsolute(name) ? name : path.join(cwd, name);
        const part = parts[index];
        // Literal prefixes can lead directly to a preopen even if its parent isn't preopened.
        if (typeof part === "string" && part !== "") {
          visit(path.join(name, part), index + 1);
          return;
        }
        try {
          const { descriptor, local } = resolve({ tag: "text", val: base });
          const type = descriptor.statAt({}, local).type;
          if (type === "directory" && excluded(name, true)) {
            return;
          }
          if (index === parts.length || part === "") {
            if (
              part === "" &&
              descriptor.statAt({ symlinkFollow: true }, local).type !== "directory"
            ) {
              return;
            }
            results.set(
              name,
              options.withFileTypes
                ? {
                    tag: "dirent",
                    val: {
                      name: path.basename(base) || "/",
                      parentPath: path.dirname(base),
                      fileType: fileType(type),
                    },
                  }
                : { tag: "path", val: name },
            );
            return;
          }
          if (typeof part === "symbol") {
            visit(name, index + 1);
          }
          if (type !== "directory" && type !== "symbolic-link") {
            return;
          }
          for (const child of directoryEntries(descriptor, local)) {
            const childName = path.join(name, child.name);
            if (typeof part === "symbol") {
              if (child.name.startsWith(".")) {
                continue;
              }
              if (child.type === "directory") {
                visit(childName, index);
              } else {
                visit(childName, index + 1);
              }
            } else if (
              part.test(child.name) &&
              (index + 1 === parts.length || child.type === "directory")
            ) {
              visit(childName, index + 1);
            }
          }
        } catch (error) {
          const code = wasiErrorCode(error);
          if (
            !["no-entry", "not-directory", "access", "not-permitted", "loop"].includes(code ?? "")
          ) {
            throw error;
          }
        }
      }
      const absolute = parts[0] === "";
      visit(absolute ? "/" : ".", absolute ? 1 : 0);
    }
  }
  return [...results.values()];
}
