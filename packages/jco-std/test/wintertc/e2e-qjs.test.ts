/**
 * End-to-end tests of the componentize-qjs adapter: the fixtures in `e2e-qjs/` are bundled,
 * componentized with jco's QuickJS backend, composed with the WinterTC Rust components and run
 * under wasmtime as WASI 0.3 components.
 *
 * Skipped, with a message, when wasmtime 51+, `wac`, `wasm-tools`, a jco with the QuickJS backend
 * or the built Rust components (`node scripts/build-wintertc-components.mjs`) are missing.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

// @ts-expect-error -- plain JavaScript build script without declarations
import { WASM_DIR, buildFixture, findJco, hasCommand, prepareWit } from "./e2e-qjs/build.mjs";

/** What `buildFixture` returns. */
interface BuiltFixture {
  component: string;
  composed: string;
  bundleImports: string[];
  plugged: string[];
}

/** Flags that enable WASI 0.3 in wasmtime 51. */
const WASMTIME_P3 = ["-W", "component-model-async=y"];

/** Rust components the fixtures plug in. */
const COMPONENTS = ["url", "compression", "encoding", "crypto"];

/** stdout of `basic/app.ts`. */
const BASIC_STDOUT = [
  "encoding: 10 bytes, 32,226,130,172",
  "decoding: héllo € fatal=true",
  "search params: a=1&a=3&b=2&c=+x+y&d=%C3%A9%26%3D all(a)=1|3",
  "headers: content-type=text/plain; x-multi=one, two has=true",
  "blob: size=14 type=text/plain slice=bc text=abchéllo €!",
  "streams: STREAMS ARE HERE",
  "crypto: uuid v4=true distinct=true random nonzero=true",
  "timers: microtask, timeout 10, timeout 20; waited>=40ms=true waited<2s=true",
  "performance: timeOrigin plausible=true now>=0=true",
  "console: answer=42",
  "group",
  "  indented true null",
];

/** What `composed/app.ts` prints after the basic checks. */
const COMPOSED_STDOUT = [
  "url: https://user:pw@example.com/b/c?x=1&y=2+3#frag host=example.com origin=https://example.com",
  "url idna: xn--mnchen-3ya.de canParse(bad)=false",
  "compression: gzip magic=true smaller=true round trip=true",
  "subtle: sha-256(abc)=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
];

/**
 * Why the tests can't run here, or `null` if they can.
 *
 * @returns The reason, or `null`.
 */
function skipReason(): string | null {
  const missing: string[] = [];
  if (hasCommand("wasmtime")) {
    const version = /wasmtime (\d+)\./.exec(execFileText("wasmtime", ["--version"]));
    if (version === null || Number(version[1]) < 51) {
      missing.push("wasmtime 51 or later");
    }
  } else {
    missing.push("wasmtime");
  }
  for (const command of ["wac", "wasm-tools"]) {
    if (!hasCommand(command)) {
      missing.push(command);
    }
  }
  if (findJco() === null) {
    missing.push("jco 1.42+ (set JCO_BIN)");
  }
  const absent = COMPONENTS.filter((name) => !existsSync(join(WASM_DIR, `wintertc-${name}.wasm`)));
  if (absent.length > 0) {
    missing.push(
      `wasm/wintertc-{${absent.join(",")}}.wasm (run node scripts/build-wintertc-components.mjs)`,
    );
  }
  return missing.length === 0 ? null : `missing ${missing.join(", ")}`;
}

/**
 * Run a command synchronously for its stdout, or `""` if it fails.
 *
 * @param command - The command.
 * @param args - Its arguments.
 * @returns Its stdout.
 */
function execFileText(command: string, args: string[]): string {
  try {
    return execFileSync(command, args, { encoding: "utf8" });
  } catch {
    return "";
  }
}

/** The result of running a command. */
interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a command to completion.
 *
 * @param command - The command.
 * @param args - Its arguments.
 * @returns Its exit code and output.
 */
function runCommand(command: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Run a command component under `wasmtime run`.
 *
 * @param component - The component.
 * @returns Its exit code and output.
 */
function wasmtimeRun(component: string): Promise<RunResult> {
  return runCommand("wasmtime", ["run", "-S", "p3=y", ...WASMTIME_P3, component]);
}

/** A response read with node:http, with the time each body chunk arrived. */
interface TimedResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  chunkTimes: number[];
}

/**
 * Send a request with node:http and read the whole response.
 *
 * @param url - The URL.
 * @param method - The method.
 * @param headers - Request headers.
 * @param body - Request body, if any.
 * @returns The response.
 */
function send(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | null,
): Promise<TimedResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, { method, headers }, (response) => {
      const chunks: Buffer[] = [];
      const chunkTimes: number[] = [];
      response.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        chunkTimes.push(performance.now());
      });
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
          chunkTimes,
        }),
      );
      response.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end(body ?? undefined);
  });
}

const reason = skipReason();
if (reason !== null && process.env.WINTERTC_REQUIRE_TOOLS) {
  throw new Error(
    `componentize-qjs end-to-end tests can't run (WINTERTC_REQUIRE_TOOLS): ${reason}`,
  );
}
if (reason !== null) {
  process.stderr.write(`Skipping componentize-qjs end-to-end tests: ${reason}\n`);
}

describe.skipIf(reason !== null)(
  `componentize-qjs end to end${reason === null ? "" : ` (skipped: ${reason})`}`,
  () => {
    const built = new Map<string, BuiltFixture>();

    beforeAll(async () => {
      const jco = findJco();
      await prepareWit();
      for (const fixture of ["basic", "composed", "fail", "http"]) {
        built.set(fixture, (await buildFixture(fixture, jco)) as BuiltFixture);
      }
    }, 300_000);

    /**
     * A built fixture.
     *
     * @param name - The fixture.
     * @returns Its build result.
     */
    function fixture(name: string): BuiltFixture {
      const result = built.get(name);
      if (result === undefined) {
        throw new Error(`fixture ${name} was not built`);
      }
      return result;
    }

    test("a command imports only the Rust components its APIs need", () => {
      expect(fixture("basic").plugged).toEqual(["crypto", "encoding"]);
      expect(fixture("composed").plugged).toEqual(["compression", "crypto", "encoding", "url"]);
      expect(fixture("http").plugged).toEqual(["encoding", "url"]);
    });

    test("an unplugged component names the missing jco:wintertc import", async () => {
      const result = await wasmtimeRun(fixture("basic").component);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(
        /component imports instance `jco:wintertc\/(encoding|crypto)@0\.1\.0`/,
      );
    });

    test("wasi:cli/command: encoding, URLSearchParams, Headers, Blob, streams, crypto, timers, performance, console", async () => {
      const result = await wasmtimeRun(fixture("basic").composed);
      expect(result.stderr).toBe("to stderr\n");
      expect(result.stdout.split("\n")).toEqual([...BASIC_STDOUT, ""]);
      expect(result.code).toBe(0);
    });

    test("wasi:cli/command composed with the Rust components: URL, CompressionStream, crypto.subtle", async () => {
      const result = await wasmtimeRun(fixture("composed").composed);
      expect(result.stderr).toBe("to stderr\n");
      expect(result.stdout.split("\n")).toEqual([...BASIC_STDOUT, ...COMPOSED_STDOUT, ""]);
      expect(result.code).toBe(0);
    });

    test("wasi:cli/command: output from initialization and before a failure arrives, and the run fails", async () => {
      const result = await wasmtimeRun(fixture("fail").composed);
      const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
      expect(result.stdout.split("\n")).toEqual(["logged during initialization", ...lines, ""]);
      expect(result.stderr).toMatch(/^Uncaught TypeError: boom\n/);
      expect(result.code).toBe(1);
    });

    describe("wasi:http/service with fetch", () => {
      let upstream: Server;
      let upstreamUrl = "";
      let serve: ChildProcess | null = null;
      let serveOutput = "";
      let guestUrl = "";
      const seen: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] =
        [];

      beforeAll(async () => {
        // The upstream server the guest fetches from: echoes the body, streamed in two parts.
        upstream = createServer((request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            seen.push({
              method: request.method ?? "",
              url: request.url ?? "",
              headers: request.headers,
              body,
            });
            if (request.url === "/stall") {
              response.writeHead(200, { "content-type": "text/plain" });
              response.write("partial");
              setTimeout(() => response.end(), 3000).unref();
              return;
            }
            if (request.url === "/slow") {
              setTimeout(() => response.end("too late"), 3000).unref();
              return;
            }
            response.writeHead(200, { "content-type": "text/plain", "x-upstream-header": "hi" });
            response.write("echo:");
            setTimeout(() => response.end(body), 50);
          });
        });
        await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
        upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/echo?q=1`;

        // wasmtime serve on a free port; it reports the address on stderr.
        const child = spawn("wasmtime", [
          "serve",
          "-S",
          "p3=y,cli=y",
          ...WASMTIME_P3,
          "--addr",
          "127.0.0.1:0",
          fixture("http").composed,
        ]);
        serve = child;
        guestUrl = await new Promise<string>((resolve, reject) => {
          const onData = (data: Buffer): void => {
            serveOutput += data.toString("utf8");
            const match = /Serving HTTP on (http:\/\/[^\s]+?)\/?\s/.exec(serveOutput);
            if (match !== null && match[1] !== undefined) {
              resolve(match[1]);
            }
          };
          child.stdout.on("data", onData);
          child.stderr.on("data", onData);
          child.on("exit", (code) =>
            reject(new Error(`wasmtime serve exited with ${code}:\n${serveOutput}`)),
          );
        });
      }, 60_000);

      afterAll(async () => {
        serve?.kill("SIGKILL");
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      });

      test("reads the request body, fetches upstream with a streamed body, and streams the response", async () => {
        const response = await send(
          `${guestUrl}/path`,
          "POST",
          { "x-upstream": upstreamUrl, "content-type": "text/plain" },
          "hello from client",
        );
        expect(response.status).toBe(201);
        expect(response.headers["content-type"]).toBe("text/plain");
        expect(response.headers["x-upstream-header"]).toBe("hi");
        expect(response.body).toBe(
          [
            "method: POST",
            "upstream status: 200",
            "upstream says: echo:HELLO FROM CLIENT",
            "chunk 1",
            "chunk 2",
            "chunk 3",
            "",
          ].join("\n"),
        );

        // The chunks produced on timers arrived over time, after the handler returned.
        const first = response.chunkTimes[0] ?? 0;
        const last = response.chunkTimes[response.chunkTimes.length - 1] ?? 0;
        expect(last - first).toBeGreaterThanOrEqual(200);

        const upstreamRequest = seen.find((entry) => entry.url === "/echo?q=1");
        expect(upstreamRequest?.method).toBe("POST");
        expect(upstreamRequest?.body).toBe("HELLO FROM CLIENT");
        expect(upstreamRequest?.headers["x-from-guest"]).toBe("yes");
        expect(upstreamRequest?.headers["content-type"]).toBe("text/plain");
        expect(upstreamRequest?.headers["transfer-encoding"]).toBe("chunked");

        // console.log from the handler reached wasmtime's stdout.
        await expect.poll(() => serveOutput).toContain("guest: POST /path -> upstream 200");
      });

      test("reports a network error as a TypeError with the wasi:http error code", async () => {
        const response = await send(`${guestUrl}/fail`, "GET", {}, null);
        expect(response.status).toBe(502);
        expect(response.body).toBe(
          "fetch failed: TypeError; cause: HTTP request failed: connection-refused\n",
        );
      });

      test("cancels a response body that is still streaming", async () => {
        const response = await send(
          `${guestUrl}/cancel-body`,
          "GET",
          { "x-upstream": upstreamUrl },
          null,
        );
        expect(response.body).toBe("read 7 bytes, then canceled\n");
        expect(response.status).toBe(200);
      });

      test("aborts a fetch with AbortSignal.timeout", async () => {
        const response = await send(
          `${guestUrl}/abort`,
          "GET",
          { "x-upstream": upstreamUrl },
          null,
        );
        expect(response.status).toBe(504);
        expect(response.body).toBe("fetch aborted: TimeoutError\n");
        await expect.poll(() => seen.find((entry) => entry.url === "/slow")?.body).toBe("slow?");
        expect(seen.find((entry) => entry.url === "/slow")?.headers["content-length"]).toBe("5");
      });

      test("no guest trapped or panicked", () => {
        expect(serveOutput).not.toMatch(/panicked|trapped|wasm backtrace/);
      });
    });

    describe("wasi:http/service instance lifetime after the response", () => {
      let serve: ChildProcess | null = null;
      let serveOutput = "";
      let guestUrl = "";

      beforeAll(async () => {
        // Each request gets its own instance, which wasmtime drops (reporting "guest timed out")
        // if it is still running 500 ms after its response.
        const child = spawn("wasmtime", [
          "serve",
          "-S",
          "p3=y,cli=y",
          ...WASMTIME_P3,
          "--addr",
          "127.0.0.1:0",
          "--max-instance-reuse-count",
          "1",
          "--post-return-timeout",
          "500ms",
          fixture("http").composed,
        ]);
        serve = child;
        guestUrl = await new Promise<string>((resolve, reject) => {
          const onData = (data: Buffer): void => {
            serveOutput += data.toString("utf8");
            const match = /Serving HTTP on (http:\/\/[^\s]+?)\/?\s/.exec(serveOutput);
            if (match !== null && match[1] !== undefined) {
              resolve(match[1]);
            }
          };
          child.stdout.on("data", onData);
          child.stderr.on("data", onData);
          child.on("exit", (code) =>
            reject(new Error(`wasmtime serve exited with ${code}:\n${serveOutput}`)),
          );
        });
      }, 60_000);

      afterAll(() => {
        serve?.kill("SIGKILL");
      });

      test("cleared timers cancel their host wait, so the instance finishes with the response", async () => {
        const response = await send(`${guestUrl}/cleared-timers`, "GET", {}, null);
        expect(response.body).toBe("cleared\n");
        await new Promise<void>((resolve) => setTimeout(resolve, 1500));
        expect(serveOutput).not.toContain("guest timed out");
        expect(serveOutput).not.toContain("cleared");
      }, 10_000);

      test("an uncancelled host wait keeps the instance running past the response", async () => {
        const response = await send(`${guestUrl}/uncancelled-wait`, "GET", {}, null);
        expect(response.body).toBe("waiting\n");
        await expect.poll(() => serveOutput, { timeout: 3000 }).toContain("guest timed out");
      }, 10_000);
    });
  },
);
