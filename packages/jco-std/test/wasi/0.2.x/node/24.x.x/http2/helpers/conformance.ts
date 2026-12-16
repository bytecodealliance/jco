import { describe, expect, test } from "vitest";

import { createHttp2 } from "../../../../../../../src/wasi/0.2.x/node/24.x.x/http2/core.js";
import type {
  Http2Implementation,
  Http2IncomingStreamData,
  Http2OutgoingResponseData,
} from "../../../../../../../src/wasi/0.2.x/node/24.x.x/http2/types.js";

type Capability = { supported: true } | { supported: false; errorCode: string };

export interface Http2ConformanceHarness {
  implementation: Http2Implementation;
  dispatch?: (stream: Http2IncomingStreamData) => Promise<Http2OutgoingResponseData>;
}

export interface Http2ConformanceOptions {
  createHarness: () => Http2ConformanceHarness;
  client: Capability;
  server: Capability;
}

const encoder = new TextEncoder();
/** A small body, and one larger than a default 16 KiB frame and the 4096-byte `wasi:io` write. */
const BODY_LENGTHS = [8, 20_000];

export function http2ImplementationConformance(
  name: string,
  options: Http2ConformanceOptions,
): void {
  describe(`${name} node:http2 implementation conformance`, () => {
    test.runIf(options.server.supported).each(["", "body"])(
      "preserves response trailers after %j",
      async (body) => {
        const harness = options.createHarness();

        const http2 = createHttp2(harness.implementation);

        const server = http2.createServer((_request, response) => {
          response.addTrailers({ "grpc-status": "0", "x-result": "complete" });
          response.end(body);
        });

        server.listen(8080);
        try {
          const result = await harness.dispatch!({
            sessionId: 1,
            id: 1,
            headers: [{ name: ":method", value: encoder.encode("POST") }],
            body: new Uint8Array(),
          });

          expect(result.body).toEqual(encoder.encode(body));
          expect(result.trailers).toEqual([
            { name: "grpc-status", value: encoder.encode("0") },
            { name: "x-result", value: encoder.encode("complete") },
          ]);
        } finally {
          server.close();
        }
      },
    );

    test.each(BODY_LENGTHS)(
      "implements or explicitly rejects clients (%i-byte request)",
      async (length) => {
        const harness = options.createHarness();
        const http2 = createHttp2(harness.implementation);
        if (!options.client.supported) {
          expect(() => http2.connect("http://example.com")).toThrow(
            expect.objectContaining({ code: options.client.errorCode }),
          );
          return;
        }
        const session = http2.connect("http://example.com");
        const stream = session.request({ ":method": "POST", ":path": "/conformance" });
        const completed = new Promise<string>((resolve, reject) => {
          const chunks: Uint8Array[] = [];
          stream.on("data", (chunk: Uint8Array) => chunks.push(chunk));
          stream.once("error", reject);
          stream.once("end", () =>
            resolve(chunks.map((chunk) => new TextDecoder().decode(chunk)).join("")),
          );
        });
        stream.end("x".repeat(length));
        await expect(completed).resolves.toBe("response");
        session.close();
      },
    );

    test.each(BODY_LENGTHS)(
      "implements or explicitly rejects servers (%i-byte response)",
      async (length) => {
        const harness = options.createHarness();
        const http2 = createHttp2(harness.implementation);
        if (!options.server.supported) {
          expect(() => http2.createServer()).toThrow(
            expect.objectContaining({ code: options.server.errorCode }),
          );
          return;
        }
        if (!harness.dispatch) {
          throw new Error(`${name} did not provide a server dispatch harness`);
        }
        const server = http2.createServer();
        server.on(
          "stream",
          (stream: { respond(headers: object): void; end(body: string): void }) => {
            stream.respond({ ":status": 202 });
            stream.end("x".repeat(length));
          },
        );
        server.listen(8080);
        await expect(
          harness.dispatch({
            sessionId: 1,
            id: 1,
            headers: [
              { name: ":method", value: encoder.encode("POST") },
              { name: ":path", value: encoder.encode("/conformance") },
            ],
            body: encoder.encode("request"),
          }),
        ).resolves.toMatchObject({ body: encoder.encode("x".repeat(length)) });
        server.close();
      },
    );
  });
}
