import { readFile, writeFile } from "node:fs/promises";

const manifest = new URL("../package.json", import.meta.url);
const pkg = JSON.parse(await readFile(manifest, "utf8"));

// These providers consume Preview 2 resources, including pollables and I/O streams.
const preview2Only = new Set([
  "net",
  "net/core",
  "http/impl/wasi-sockets",
  "http/impl/wasi-http",
  "http2/impl/wasi-sockets",
  "http2/impl/wasi-http",
  "tls/wasi",
  "tls/host",
  "tls/host/node",
  "vfs/impl/wasi-filesystem",
]);

const p2 = "./wasi/0.2.x/node/";
const p3 = "./wasi/0.3.x/node/";
const exports = Object.fromEntries(
  Object.entries(pkg.exports).filter(([key]) => !key.startsWith(p3)),
);

for (const [key, target] of Object.entries(exports)) {
  if (key.startsWith(p2)) {
    const versionedModule = key.slice(p2.length);
    const subpath = versionedModule.slice(versionedModule.indexOf("/") + 1);
    if (!preview2Only.has(subpath)) {
      exports[p3 + versionedModule] = target;
    }
  }
}

for (const major of ["24.x.x", "26.x.x"]) {
  exports[p3 + major + "/command"] = {
    types: "./dist/wasi/0.3.x/node/command.d.ts",
    default: "./dist/wasi/0.3.x/node/command.js",
  };
  // Like the rest of node:tls, its wasi:tls implementation targets Node 24 only.
  if (major === "24.x.x") {
    exports[p3 + major + "/tls/impl/wasi-tls"] = {
      types: "./dist/wasi/0.3.x/node/tls/impl/wasi-tls.d.ts",
      default: "./dist/wasi/0.3.x/node/tls/impl/wasi-tls.js",
    };
  }
}

const contents = JSON.stringify({ ...pkg, exports }, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (JSON.stringify(exports) !== JSON.stringify(pkg.exports)) {
    throw new Error("Run node scripts/sync-p3-node-exports.mjs to update the Node package exports");
  }
} else {
  await writeFile(manifest, contents);
}
