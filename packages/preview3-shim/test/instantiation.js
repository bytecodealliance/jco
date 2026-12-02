import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { expect, test } from "vitest";
import { createWasiHost } from "@bytecodealliance/preview3-shim/instantiation";

/** Capture the bytes acknowledged by one Node destination. */
function capture() {
  const chunks = [];
  const writable = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  return { writable, text: () => Buffer.concat(chunks).toString() };
}

test("concurrent hosts own their CLI values, file mappings and output lifetimes", async () => {
  const dirs = await Promise.all(
    ["first", "second"].map(() => mkdtemp(join(tmpdir(), "p3-host-"))),
  );
  const sinks = [capture(), capture()];
  const hosts = dirs.map((dir, i) =>
    createWasiHost({
      args: [String(i)],
      env: { KEY: String(i) },
      cwd: "/data",
      preopens: { "/data": dir },
      stdout: sinks[i].writable,
      stderr: sinks[i].writable,
    }),
  );
  try {
    const imports = hosts.map((host) => host.getImportObject());
    await Promise.all(
      imports.map(async (host, i) => {
        const environment = host["wasi:cli/environment"];
        expect(environment.getEnvironment()).toEqual([["KEY", String(i)]]);
        environment.getArguments().push("mutation");
        expect(environment.getArguments()).toEqual([String(i)]);
        expect(environment.getInitialCwd()).toBe("/data");
        await writeFile(join(dirs[i], "marker"), "x".repeat(i + 1));
        const [[root, path]] = host["wasi:filesystem/preopens"].getDirectories();
        expect(path).toBe("/data");
        const file = await root.openAt({}, "marker", {}, { read: true });
        try {
          expect((await file.stat()).size).toBe(BigInt(i + 1));
        } finally {
          file[Symbol.dispose]();
        }
        async function* bytes() {
          yield Buffer.from(String(i));
        }
        expect((await host["wasi:cli/stdout"].writeViaStream(bytes())).tag).toBe("ok");
      }),
    );
    await hosts[0].flush();
    await hosts[0].shutdown();
    expect(imports[0]["wasi:filesystem/preopens"].getDirectories()).toHaveLength(0);
    expect(imports[1]["wasi:filesystem/preopens"].getDirectories()).toHaveLength(1);
    await hosts[1].flush();
    expect(sinks.map((sink) => sink.text())).toEqual(["0", "1"]);
  } finally {
    await Promise.all(hosts.map((host) => host.shutdown()));
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  }
});
