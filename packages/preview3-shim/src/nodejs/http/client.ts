import { MessageChannel } from "node:worker_threads";

import { ResourceWorker } from "../workers/resource-worker.js";
import { StreamReader, readableByteStreamFromReader } from "../stream.js";
import { FutureReader, future } from "../future.js";
import { HttpError } from "./error.js";
import { _schemeToString, Request } from "./request.js";
import { Response } from "./response.js";
import {
  _fieldsFromEntriesChecked,
  _readTrailersForTransport,
  _trailerResultFromEntries,
} from "./fields.js";

const symbolDispose = Symbol.dispose || Symbol.for("dispose");

let NEXT_REQUEST_ID = 0;
let WORKER = null;
function worker() {
  return (WORKER ??= new ResourceWorker(
    () => new Worker(new URL("../workers/http-worker.bundle.js", import.meta.url)),
  ));
}

/**
 * HTTP client interface.
 *
 * WIT:
 * ```
 * interface client {
 *   use types.{request, response, error-code};
 *   send: async func(request) -> result<response, error-code>;
 * }
 * ```
 */
export const client = {
  /**
   * Send an HTTP request and return a response.
   *
   * @param {Request} req
   * @returns {Promise<Response>}
   * @throws {HttpError}
   *
   * The promise is disposed when a guest cancels the call. The connection is then closed.
   */
  send(req) {
    const clientRequestId = NEXT_REQUEST_ID++;
    let contents = null;
    let isCancelled = false;
    const sent = send(req, clientRequestId, (body) => {
      contents = body;
      if (isCancelled) {
        contents.close();
      }
    });
    sent[symbolDispose] = () => {
      isCancelled = true;
      contents?.close();
      worker().run({ op: "client-cancel", clientRequestId });
    };
    return sent;
  },
};

async function send(req, clientRequestId, onResponse) {
  const scheme = _schemeToString(req.getScheme()) ?? "http";
  const authority = req.getAuthority();

  if (!authority) {
    const err = new HttpError("internal-error", "Request.authority must be set for client.send");
    req._resolve({ tag: "err", val: err.payload });
    throw err;
  }

  const path = req.getPathWithQuery();
  if (path == null) {
    const err = new HttpError("HTTP-request-URI-invalid", "Request.pathWithQuery must be set");
    req._resolve({ tag: "err", val: err.payload });
    throw err;
  }

  const url = `${scheme}://${authority}${path}`;

  const opts = req.getOptions();
  const connectTimeoutNs = opts?.getConnectTimeout() ?? null;
  const firstByteTimeoutNs = opts?.getFirstByteTimeout() ?? null;
  const betweenBytesTimeoutNs = opts?.getBetweenBytesTimeout() ?? null;

  const { rx: resRx } = future();
  const [body, trailers] = Request.consumeBody(req, resRx);
  const { port1: tx, port2: rx } = new MessageChannel();
  const { port1: transmitRx, port2: transmitTx } = new MessageChannel();

  const transfer = [rx, transmitTx] as any[];
  const stream = body ? readableByteStreamFromReader(body, { name: "request body" }) : undefined;
  if (stream) {
    transfer.unshift(stream);
  }

  let transmitSettled = false;
  const settleTransmit = (result) => {
    if (transmitSettled) {
      return;
    }
    transmitSettled = true;
    transmitRx.close();
    req._resolve(result);
  };

  transmitRx.once("message", ({ val, err }) => {
    if (err) {
      settleTransmit({ tag: "err", val: err });
    } else {
      settleTransmit({ tag: "ok", val });
    }
  });

  _readTrailersForTransport(trailers)
    .then((val) => tx.postMessage({ val }))
    .catch((err) => tx.postMessage({ err: HttpError.from(err).payload }))
    .finally(() => tx.close());

  try {
    const method = req.getMethod();
    const parts = await worker().run(
      {
        op: "client-request",
        url,
        method: method.tag === "other" ? method.val : method.tag,
        headers: req.getHeaders().copyAll(),
        timeouts: {
          connectTimeoutNs,
          firstByteTimeoutNs,
          betweenBytesTimeoutNs,
        },
        trailers: rx,
        transmit: transmitTx,
        body: stream,
        clientRequestId,
      },
      transfer,
    );

    return responseFromParts(parts, onResponse);
  } catch (e) {
    const err = HttpError.from(e);
    settleTransmit({ tag: "err", val: err.payload });
    throw err;
  }
}

const responseFromParts = (parts, onContents) => {
  const { headers, body, trailers, statusCode } = parts;

  // Create a promise that resolves when the worker sends a message with trailers
  let fail;
  const promise = new Promise((resolve, reject) => {
    fail = reject;
    trailers.once("message", ({ val, err }) => {
      trailers.close();
      if (err) {
        reject(HttpError.from(err));
      } else {
        resolve(val);
      }
    });
  });

  const future = new TrailerFutureReader(promise.then(_trailerResultFromEntries), trailers, fail);
  // A guest that drops the body, or the call before it got the response, ends the transfer.
  const contents = new StreamReader(body, { preventCancel: false });
  onContents(contents);
  const fields = _fieldsFromEntriesChecked(headers);

  const [res] = Response.new(fields, contents, future);
  res.setStatusCode(statusCode);
  return res;
};

class TrailerFutureReader extends FutureReader {
  #trailers;
  #fail;

  constructor(promise, trailers, fail) {
    super(promise);
    this.#trailers = trailers;
    this.#fail = fail;
  }

  // A body that is dropped before its end gets no trailers. Without an error the future would
  // never resolve, because nothing arrives on a closed port.
  close() {
    this.#trailers?.close();
    this.#trailers = null;
    this.#fail(new HttpError("connection-terminated"));
    super.close();
  }
}
import { Worker } from "node:worker_threads";
