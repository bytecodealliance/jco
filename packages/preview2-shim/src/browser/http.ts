import { WasiResource } from "../common/resource.js";
import type {
    incomingHandler as IncomingHandlerNamespace,
    outgoingHandler as OutgoingHandlerNamespace,
    types as TypesNamespace,
} from "../../types/http.js";
import type { Error as IoError } from "../../types/interfaces/wasi-io-error.js";
import type { Pollable } from "../../types/interfaces/wasi-io-poll.js";
import type { StreamError } from "../../types/interfaces/wasi-io-streams.js";
import type { InputStreamHandler } from "./io.js";
import { inputStreamCreate, ioErrorCreate, outputStreamCreate, pollableCreate } from "./io.js";

export { InMemoryHttpClient } from "./in-memory-http.js";

type Result<T, E> = TypesNamespace.Result<T, E>;

const symbolDispose = Symbol.dispose || Symbol.for("dispose");
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const forbiddenHeaders = new Set(["connection", "keep-alive", "host"]);
const DEFAULT_HTTP_TIMEOUT_NS = 600_000_000_000n;

/** Largest delay `setTimeout` accepts; larger values fire immediately. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// RFC 9110 compliant header validation
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FIELD_VALUE_RE = /^[\t\x20-\x7E\x80-\xFF]*$/;
const BRACKETED_IPV6_AUTHORITY_RE = /^\[([0-9A-Fa-f:.]+)\](?::([0-9]+))?$/;
const DNS_OR_IPV4_AUTHORITY_RE = /^([a-zA-Z0-9.-]+)(?::([0-9]+))?$/;

function validateHeaderName(name: string): void {
    if (!TOKEN_RE.test(name)) {
        throw { tag: "invalid-syntax" };
    }
}

function validateHeaderValue(value: string | Uint8Array): void {
    const str = typeof value === "string" ? value : utf8Decoder.decode(value);
    if (!FIELD_VALUE_RE.test(str)) {
        throw { tag: "invalid-syntax" };
    }
}

type FieldName = TypesNamespace.FieldName;
type FieldValue = TypesNamespace.FieldValue;

class Fields extends WasiResource implements TypesNamespace.Fields {
    #immutable = false;
    #entries: [FieldName, FieldValue][] = [];
    #table = new Map<string, [FieldName, FieldValue][]>();

    static fromList(entries: [FieldName, FieldValue][]) {
        const fields = new Fields();
        for (const [key, value] of entries) {
            fields.append(key, value);
        }
        return fields;
    }

    get(name: FieldName) {
        const tableEntries = this.#table.get(name.toLowerCase());
        if (!tableEntries) {
            return [];
        }
        return tableEntries.map(([, v]) => v);
    }

    /**
     * WIT spec (https://github.com/WebAssembly/WASI/blob/91bb44c3c3a9b1e09187db23c85fa844d1fd6b15/proposals/http/wit/types.wit#L215-L223):
     *
     * > Set all of the values for a name. Clears any existing values for that
     * > name, if they have been set.
     * >
     * > Fails with `header-error.immutable` if the `fields` are immutable.
     * >
     * > Fails with `header-error.invalid-syntax` if the `field-name` or any of
     * > the `field-value`s are syntactically invalid.
     *
     * The existing-branch splice/reuse is an allocation optimization — values are cleared, not retained.
     */
    set(name: FieldName, values: FieldValue[]) {
        if (this.#immutable) {
            throw { tag: "immutable" };
        }
        validateHeaderName(name);
        for (const value of values) {
            validateHeaderValue(value);
        }
        const lowercased = name.toLowerCase();
        if (forbiddenHeaders.has(lowercased)) {
            throw { tag: "forbidden" };
        }
        const tableEntries = this.#table.get(lowercased);
        if (tableEntries) {
            this.#entries = this.#entries.filter((entry) => !tableEntries.includes(entry));
            tableEntries.splice(0, tableEntries.length);
        } else {
            this.#table.set(lowercased, []);
        }
        const newTableEntries = this.#table.get(lowercased)!;
        for (const value of values) {
            const entry: [FieldName, FieldValue] = [name, value];
            this.#entries.push(entry);
            newTableEntries.push(entry);
        }
    }

    has(name: string) {
        return this.#table.has(name.toLowerCase());
    }

    delete(name: string) {
        if (this.#immutable) {
            throw { tag: "immutable" };
        }
        const lowercased = name.toLowerCase();
        const tableEntries = this.#table.get(lowercased);
        if (tableEntries) {
            this.#entries = this.#entries.filter((entry) => !tableEntries.includes(entry));
            this.#table.delete(lowercased);
        }
    }

    append(name: string, value: Uint8Array) {
        if (this.#immutable) {
            throw { tag: "immutable" };
        }
        validateHeaderName(name);
        validateHeaderValue(value);
        const lowercased = name.toLowerCase();
        if (forbiddenHeaders.has(lowercased)) {
            throw { tag: "forbidden" };
        }
        const entry: [string, Uint8Array] = [name, value];
        this.#entries.push(entry);
        const tableEntries = this.#table.get(lowercased);
        if (tableEntries) {
            tableEntries.push(entry);
        } else {
            this.#table.set(lowercased, [entry]);
        }
    }

    entries() {
        return this.#entries;
    }

    clone() {
        return fieldsFromEntriesChecked(this.#entries);
    }

    static _lock(fields: Fields): Fields {
        fields.#immutable = true;
        return fields;
    }

    static _fromEntriesChecked(entries: [string, Uint8Array][]): Fields {
        const fields = new Fields();
        fields.#entries = entries;
        for (const entry of entries) {
            const lowercase = entry[0].toLowerCase();
            const existing = fields.#table.get(lowercase);
            if (existing) {
                existing.push(entry);
            } else {
                fields.#table.set(lowercase, [entry]);
            }
        }
        return fields;
    }
}
const fieldsLock = Fields._lock;
// @ts-expect-error - Deleting static method
delete Fields._lock;
const fieldsFromEntriesChecked = Fields._fromEntriesChecked;
// @ts-expect-error - Deleting static method
delete Fields._fromEntriesChecked;

class RequestOptions extends WasiResource implements TypesNamespace.RequestOptions {
    #connectTimeout: bigint | undefined;
    #firstByteTimeout: bigint | undefined;
    #betweenBytesTimeout: bigint | undefined;

    connectTimeout() {
        return this.#connectTimeout;
    }

    setConnectTimeout(duration: bigint | undefined) {
        if (duration !== undefined && duration < 0n) {
            throw new Error("duration must not be negative");
        }
        this.#connectTimeout = duration;
    }

    firstByteTimeout() {
        return this.#firstByteTimeout;
    }

    setFirstByteTimeout(duration: bigint | undefined) {
        if (duration !== undefined && duration < 0n) {
            throw new Error("duration must not be negative");
        }
        this.#firstByteTimeout = duration;
    }

    betweenBytesTimeout() {
        return this.#betweenBytesTimeout;
    }

    setBetweenBytesTimeout(duration: bigint | undefined) {
        if (duration !== undefined && duration < 0n) {
            throw new Error("duration must not be negative");
        }
        this.#betweenBytesTimeout = duration;
    }
}

class OutgoingBody extends WasiResource implements TypesNamespace.OutgoingBody {
    #outputStream: any = null;
    #chunks: Uint8Array[] = [];
    #finished = false;
    #resolveFinished!: () => void;
    #finishedPromise = new Promise<void>((resolve) => (this.#resolveFinished = resolve));
    #requestStream: ReadableStream<Uint8Array> | null = null;
    #requestStreamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    #requestStreamCancelled = false;

    write() {
        const outputStream = this.#outputStream;
        if (outputStream === null) {
            throw undefined;
        }
        this.#outputStream = null;
        return outputStream;
    }

    static finish(body: OutgoingBody, trailers?: any) {
        if (trailers) {
            throw { tag: "internal-error", val: "trailers unsupported" };
        }
        if (body.#finished) {
            throw { tag: "internal-error", val: "body already finished" };
        }
        body.#finished = true;
        if (!body.#requestStreamCancelled) {
            body.#requestStreamController?.close();
        }
        body.#resolveFinished();
    }

    #bodyData(): Uint8Array | null {
        if (this.#chunks.length === 0) {
            return null;
        }
        let totalLen = 0;
        for (const chunk of this.#chunks) {
            totalLen += chunk.byteLength;
        }
        const result = new Uint8Array(totalLen);
        let offset = 0;
        for (const chunk of this.#chunks) {
            result.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return result;
    }

    static async _finishedBodyData(outgoingBody: OutgoingBody): Promise<Uint8Array | null> {
        await outgoingBody.#finishedPromise;
        return outgoingBody.#bodyData();
    }

    static _requestBodyStream(outgoingBody: OutgoingBody): ReadableStream<Uint8Array> {
        if (outgoingBody.#requestStream === null) {
            outgoingBody.#requestStream = new ReadableStream<Uint8Array>({
                start(controller) {
                    outgoingBody.#requestStreamController = controller;
                    for (const chunk of outgoingBody.#chunks) {
                        controller.enqueue(chunk);
                    }
                    outgoingBody.#chunks.length = 0;
                    if (outgoingBody.#finished) {
                        controller.close();
                    }
                },
                cancel() {
                    outgoingBody.#requestStreamCancelled = true;
                },
            });
        }
        return outgoingBody.#requestStream;
    }

    static _create(): OutgoingBody {
        const outgoingBody = new OutgoingBody();
        const chunks = outgoingBody.#chunks;
        outgoingBody.#outputStream = outputStreamCreate({
            write(buf: Uint8Array): void {
                if (outgoingBody.#finished || outgoingBody.#requestStreamCancelled) {
                    throw { tag: "closed" };
                }
                const chunk = new Uint8Array(buf);
                if (outgoingBody.#requestStreamController) {
                    outgoingBody.#requestStreamController.enqueue(chunk);
                } else {
                    chunks.push(chunk);
                }
            },
            blockingFlush() {},
            subscribe(): any {
                return pollableCreate();
            },
        });
        return outgoingBody;
    }

    [symbolDispose]() {}
}
const outgoingBodyCreate = OutgoingBody._create;
// @ts-expect-error - Deleting static method
delete OutgoingBody._create;
const outgoingBodyFinishedData = OutgoingBody._finishedBodyData;
// @ts-expect-error - Deleting static method
delete OutgoingBody._finishedBodyData;
const outgoingBodyRequestStream = OutgoingBody._requestBodyStream;
// @ts-expect-error - Deleting static method
delete OutgoingBody._requestBodyStream;

interface BrowserHttpConfig {
    streamingRequestBodies?: boolean;
}

type Method = TypesNamespace.Method;
type Scheme = TypesNamespace.Scheme;

class OutgoingRequest extends WasiResource implements TypesNamespace.OutgoingRequest {
    #method: Method = { tag: "get" };
    #scheme: Scheme | undefined = undefined;
    #pathWithQuery: string | undefined = undefined;
    #authority: string | undefined = undefined;
    #headers: Fields;
    #body: OutgoingBody;
    #bodyRequested = false;

    constructor(headers: Fields) {
        super();
        fieldsLock(headers);
        this.#headers = headers;
        this.#body = outgoingBodyCreate();
    }

    body() {
        if (this.#bodyRequested) {
            throw new Error("Body already requested");
        }
        this.#bodyRequested = true;
        return this.#body;
    }

    method() {
        return this.#method;
    }

    setMethod(method: Method) {
        if (method.tag === "other" && method.val && !method.val.match(/^[a-zA-Z-]+$/)) {
            throw undefined;
        }
        this.#method = method;
    }

    pathWithQuery() {
        return this.#pathWithQuery;
    }

    setPathWithQuery(pathWithQuery: string | undefined) {
        if (pathWithQuery && !pathWithQuery.match(/^[/?][a-zA-Z0-9.\-_~!$&'()*+,;=:@%?/]*$/)) {
            throw undefined;
        }
        this.#pathWithQuery = pathWithQuery;
    }

    scheme() {
        return this.#scheme;
    }

    setScheme(scheme: Scheme | undefined) {
        if (scheme?.tag === "other" && scheme.val && !scheme.val.match(/^[a-zA-Z]+$/)) {
            throw undefined;
        }
        this.#scheme = scheme;
    }

    authority() {
        return this.#authority;
    }

    setAuthority(authority: string | undefined) {
        if (authority !== undefined) {
            const match = authority.startsWith("[")
                ? authority.match(BRACKETED_IPV6_AUTHORITY_RE)
                : authority.match(DNS_OR_IPV4_AUTHORITY_RE);
            if (!match || (match[2] !== undefined && Number(match[2]) > 65535)) {
                throw undefined;
            }
            try {
                const parsed = new URL(`http://${authority}/`);
                if (parsed.username || parsed.password || !parsed.hostname) {
                    throw undefined;
                }
            } catch {
                throw undefined;
            }
        }
        this.#authority = authority;
    }

    headers() {
        return this.#headers;
    }

    [symbolDispose]() {}

    static _handle(
        request: OutgoingRequest,
        options?: RequestOptions,
        config: BrowserHttpConfig = {},
    ): FutureIncomingResponse {
        const scheme = schemeString(request.#scheme);
        const method = "val" in request.#method ? request.#method.val : request.#method.tag;

        if (!request.#pathWithQuery) {
            throw { tag: "HTTP-request-URI-invalid" };
        }

        const url = `${scheme}//${request.#authority || ""}${request.#pathWithQuery}`;

        const headers = new Headers();
        for (const [key, value] of request.#headers.entries()) {
            const lowerKey = key.toLowerCase();
            if (!forbiddenHeaders.has(lowerKey)) {
                headers.append(key, utf8Decoder.decode(value));
            }
        }

        // Request streams are opt-in because Firefox and Safari do not yet support them.
        // The portable default buffers until the guest explicitly finishes the body.
        const bodyData = request.#bodyRequested
            ? config.streamingRequestBodies
                ? outgoingBodyRequestStream(request.#body)
                : outgoingBodyFinishedData(request.#body)
            : null;

        let timeoutMs = Number(DEFAULT_HTTP_TIMEOUT_NS / 1_000_000n);
        let betweenBytesTimeoutMs = Number(DEFAULT_HTTP_TIMEOUT_NS / 1_000_000n);
        if (options) {
            const ct = options.connectTimeout?.() ?? DEFAULT_HTTP_TIMEOUT_NS;
            const fbt = options.firstByteTimeout?.() ?? DEFAULT_HTTP_TIMEOUT_NS;
            const minTimeout = ct < fbt ? ct : fbt;
            timeoutMs = Number(minTimeout / 1_000_000n);
            const bbt = options.betweenBytesTimeout?.() ?? DEFAULT_HTTP_TIMEOUT_NS;
            betweenBytesTimeoutMs = Math.min(Number(bbt / 1_000_000n), MAX_TIMER_DELAY_MS);
        }
        return futureIncomingResponseCreate(
            url,
            method.toUpperCase(),
            headers,
            bodyData,
            timeoutMs,
            betweenBytesTimeoutMs,
        );
    }
}
const outgoingRequestHandle = OutgoingRequest._handle;
// @ts-expect-error - Deleting static method
delete OutgoingRequest._handle;

class IncomingBody extends WasiResource implements TypesNamespace.IncomingBody {
    #finished = false;
    #stream: ReturnType<typeof inputStreamCreate> | null = null;

    stream() {
        if (!this.#stream) {
            throw undefined;
        }
        const stream = this.#stream;
        this.#stream = null;
        return stream;
    }

    static finish(incomingBody: IncomingBody) {
        if (incomingBody.#finished) {
            throw new Error("incoming body already finished");
        }
        incomingBody.#finished = true;
        return futureTrailersCreate();
    }

    [symbolDispose]() {}

    static _create(
        fetchResponse: Response,
        bufferedBody?: Uint8Array,
        betweenBytesTimeoutMs?: number,
    ): IncomingBody {
        const incomingBody = new IncomingBody();
        let buffer: Uint8Array | null = bufferedBody ?? null;
        let bufferOffset = 0;
        let done = bufferedBody !== undefined;
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let readPromise: Promise<void> | null = null;
        let readError: IoError | null = null;
        let disposed = false;

        function ready(): boolean {
            return done || (buffer !== null && bufferOffset < buffer.byteLength);
        }

        function startRead(): void {
            if (readPromise || ready()) {
                return;
            }
            if (!fetchResponse.body) {
                done = true;
                return;
            }
            reader ??= fetchResponse.body.getReader();
            const activeReader = reader;
            readPromise = (async (): Promise<void> => {
                try {
                    // Empty Fetch chunks do not make a WASI input stream readable.
                    // Keep a single read in flight and buffer at most one nonempty chunk.
                    while (!done) {
                        // Fail the read when no bytes arrive within the between-bytes timeout.
                        let timer: ReturnType<typeof setTimeout> | undefined;
                        const readOnePromise = activeReader.read();
                        let result: ReadableStreamReadResult<Uint8Array>;
                        try {
                            result = await (betweenBytesTimeoutMs !== undefined
                                ? Promise.race([
                                      readOnePromise,
                                      new Promise<never>((_, reject) => {
                                          timer = setTimeout(
                                              () => reject(new Error("between-bytes-timeout")),
                                              betweenBytesTimeoutMs,
                                          );
                                      }),
                                  ])
                                : readOnePromise);
                        } finally {
                            clearTimeout(timer);
                        }
                        if (disposed) {
                            return;
                        }
                        if (result.done) {
                            done = true;
                        } else if (result.value.byteLength > 0) {
                            buffer = result.value;
                            bufferOffset = 0;
                            return;
                        }
                    }
                } catch (cause: unknown) {
                    done = true;
                    if (!disposed) {
                        readError = ioErrorCreate(
                            cause instanceof Error ? cause.message : String(cause),
                        );
                    }
                    // Cancel the stream to close a stalled connection.
                    try {
                        activeReader.cancel(cause).catch(() => {});
                    } catch {
                        // The stream is already cancelled.
                    }
                } finally {
                    readPromise = null;
                    if (done) {
                        activeReader.releaseLock();
                    }
                }
            })();
        }

        async function waitForReadable(): Promise<void> {
            while (!ready()) {
                startRead();
                await readPromise;
            }
        }

        function read(len: bigint): Uint8Array {
            if (readError) {
                const error = readError;
                readError = null;
                throw { tag: "last-operation-failed", val: error } satisfies StreamError;
            }
            if (done && (buffer === null || bufferOffset >= buffer.byteLength)) {
                throw { tag: "closed" } satisfies StreamError;
            }
            if (buffer === null || bufferOffset >= buffer.byteLength) {
                startRead();
                return new Uint8Array(0);
            }
            const toRead = Math.min(Number(len), buffer.byteLength - bufferOffset);
            const chunk = buffer.slice(bufferOffset, bufferOffset + toRead);
            bufferOffset += toRead;
            if (bufferOffset >= buffer.byteLength) {
                buffer = null;
                bufferOffset = 0;
                startRead();
            }
            return chunk;
        }

        function blockingRead(len: bigint): Uint8Array | Promise<Uint8Array> {
            if (len === 0n || ready()) {
                return read(len);
            }
            return waitForReadable().then(() => read(len));
        }

        function blockingSkip(len: bigint): bigint | Promise<bigint> {
            const result = blockingRead(len);
            return result instanceof Promise
                ? result.then((bytes) => BigInt(bytes.byteLength))
                : BigInt(result.byteLength);
        }

        incomingBody.#stream = inputStreamCreate({
            read,
            // WIT declares synchronous signatures; JSPI awaits these host results
            // for blocking imports. Preserve synchronous results for buffered bodies.
            blockingRead: blockingRead as InputStreamHandler["blockingRead"],
            blockingSkip: blockingSkip as InputStreamHandler["blockingSkip"],
            subscribe() {
                return pollableCreate({ ready, wait: waitForReadable });
            },
            drop() {
                disposed = true;
                done = true;
                buffer = null;
                readError = null;
                if (reader) {
                    const activeReader = reader;
                    void activeReader
                        .cancel()
                        .catch(() => {})
                        .finally(() => {
                            activeReader.releaseLock();
                        });
                }
            },
        });

        if (bufferedBody === undefined) {
            startRead();
        }
        return incomingBody;
    }
}
const incomingBodyCreate = IncomingBody._create;
// @ts-expect-error - Deleting static method
delete IncomingBody._create;

class IncomingResponse extends WasiResource implements TypesNamespace.IncomingResponse {
    #headers!: Fields;
    #status = 0;
    #body: IncomingBody | undefined;

    status() {
        return this.#status;
    }

    headers() {
        return this.#headers;
    }

    consume() {
        if (this.#body === undefined) {
            throw undefined;
        }
        const body = this.#body;
        this.#body = undefined;
        return body;
    }

    [symbolDispose]() {}

    static _create(fetchResponse: Response, betweenBytesTimeoutMs?: number): IncomingResponse {
        const res = new IncomingResponse();
        res.#status = fetchResponse.status;

        const headerEntries: [string, Uint8Array][] = [];
        const encoder = new TextEncoder();
        fetchResponse.headers.forEach((value, key) => {
            headerEntries.push([key, encoder.encode(value)]);
        });
        res.#headers = fieldsLock(fieldsFromEntriesChecked(headerEntries));
        res.#body = incomingBodyCreate(fetchResponse, undefined, betweenBytesTimeoutMs);
        return res;
    }
}
const incomingResponseCreate = IncomingResponse._create;
// @ts-expect-error - Deleting static method
delete IncomingResponse._create;

class IncomingRequest extends WasiResource implements TypesNamespace.IncomingRequest {
    #request!: Request;
    #headers!: Fields;
    #body: IncomingBody | undefined;

    method(): TypesNamespace.Method {
        const method = this.#request.method.toLowerCase();
        return { tag: method } as TypesNamespace.Method;
    }
    pathWithQuery() {
        const url = new URL(this.#request.url);
        return `${url.pathname}${url.search}`;
    }
    scheme(): TypesNamespace.Scheme {
        const protocol = new URL(this.#request.url).protocol;
        if (protocol === "http:") {
            return { tag: "HTTP" };
        }
        if (protocol === "https:") {
            return { tag: "HTTPS" };
        }
        return { tag: "other", val: protocol.slice(0, -1) };
    }
    authority() {
        return new URL(this.#request.url).host;
    }
    headers() {
        return this.#headers;
    }
    consume() {
        if (!this.#body) {
            throw new Error("incoming request body already consumed");
        }
        const body = this.#body;
        this.#body = undefined;
        return body;
    }
    static _create(request: Request, bufferedBody?: Uint8Array) {
        const incoming = new IncomingRequest();
        incoming.#request = request.clone();
        const encoder = new TextEncoder();
        incoming.#headers = fieldsLock(
            fieldsFromEntriesChecked(
                [...request.headers.entries()].map(([name, value]) => [
                    name,
                    encoder.encode(value),
                ]),
            ),
        );
        incoming.#body = incomingBodyCreate(new Response(request.body), bufferedBody);
        return incoming;
    }

    static _toRequest(request: IncomingRequest) {
        return request.#request;
    }
}
const incomingRequestCreate = IncomingRequest._create;
// @ts-expect-error - Deleting static method
delete IncomingRequest._create;
const incomingRequestToRequest = IncomingRequest._toRequest;
// @ts-expect-error - Deleting static method
delete IncomingRequest._toRequest;

class OutgoingResponse extends WasiResource implements TypesNamespace.OutgoingResponse {
    #headers: Fields;
    #status = 200;
    #body = outgoingBodyCreate();
    #bodyRequested = false;

    constructor(headers: Fields) {
        super();
        fieldsLock(headers);
        this.#headers = headers;
    }
    statusCode() {
        return this.#status;
    }
    setStatusCode(statusCode: number) {
        if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 999) {
            throw new TypeError("invalid HTTP status code");
        }
        this.#status = statusCode;
    }
    headers() {
        return this.#headers;
    }
    body() {
        if (this.#bodyRequested) {
            throw new Error("outgoing response body already requested");
        }
        this.#bodyRequested = true;
        return this.#body;
    }
    static async _toResponse(response: OutgoingResponse) {
        const headers = new Headers();
        for (const [name, value] of response.#headers.entries()) {
            headers.append(name, utf8Decoder.decode(value));
        }
        const body = response.#bodyRequested
            ? await outgoingBodyFinishedData(response.#body)
            : null;
        return new Response(body as BodyInit | null, {
            status: response.#status,
            headers,
        });
    }
}
const outgoingResponseToResponse = OutgoingResponse._toResponse;
// @ts-expect-error - Deleting static method
delete OutgoingResponse._toResponse;

class ResponseOutparam extends WasiResource implements TypesNamespace.ResponseOutparam {
    #used = false;
    #resolve!: (response: Response) => void;
    #reject!: (cause: unknown) => void;

    static set(
        param: ResponseOutparam,
        response: Result<TypesNamespace.OutgoingResponse, TypesNamespace.ErrorCode>,
    ) {
        if (param.#used) {
            throw new Error("response outparam already set");
        }
        param.#used = true;
        if (response.tag === "ok") {
            void outgoingResponseToResponse(response.val as OutgoingResponse).then(
                param.#resolve,
                param.#reject,
            );
        } else {
            param.#resolve(
                new Response(`WASI HTTP handler error: ${JSON.stringify(response.val)}`, {
                    status: 500,
                }),
            );
        }
    }

    static _isUsed(param: ResponseOutparam): boolean {
        return param.#used;
    }

    static _create(): [ResponseOutparam, Promise<Response>] {
        const param = new ResponseOutparam();
        const response = new Promise<Response>((resolve, reject) => {
            param.#resolve = resolve;
            param.#reject = reject;
        });
        return [param, response];
    }
}
const responseOutparamCreate = ResponseOutparam._create;
// @ts-expect-error - Deleting static method
delete ResponseOutparam._create;
const responseOutparamIsUsed = ResponseOutparam._isUsed;
// @ts-expect-error - Deleting static method
delete ResponseOutparam._isUsed;

class FutureTrailers extends WasiResource implements TypesNamespace.FutureTrailers {
    #requested = false;

    subscribe(): any {
        return pollableCreate();
    }

    get():
        | Result<Result<TypesNamespace.Trailers | undefined, TypesNamespace.ErrorCode>, void>
        | undefined {
        if (this.#requested) {
            return { tag: "err", val: undefined };
        }
        this.#requested = true;
        return {
            tag: "ok",
            val: {
                tag: "ok",
                val: fieldsLock(fieldsFromEntriesChecked([])),
            },
        };
    }

    static _create(): FutureTrailers {
        return new FutureTrailers();
    }
}
const futureTrailersCreate = FutureTrailers._create;
// @ts-expect-error - Deleting static method
delete FutureTrailers._create;

function mapFetchError(err: Error) {
    if (err.name === "AbortError") {
        return { tag: "connection-timeout" };
    }
    return { tag: "internal-error", val: err.message };
}

class FutureIncomingResponse extends WasiResource implements TypesNamespace.FutureIncomingResponse {
    #result: any = undefined;
    #promise: Promise<void> | null = null;
    #controller: AbortController | null = null;
    #settled = false;

    subscribe(): Pollable {
        return pollableCreate(this.#promise!);
    }

    get() {
        if (this.#result === undefined) {
            return undefined;
        }
        const result = this.#result;
        this.#result = { tag: "err" };
        // The returned response now owns the body. Dropping this consumed future
        // must not abort a Fetch body that the guest is still streaming.
        if (result.tag === "ok" && result.val.tag === "ok") {
            this.#controller = null;
        }
        return result;
    }

    [symbolDispose]() {
        // Only abort if the request never settled. If fetch already
        // resolved (even with an ok response whose body is still being
        // streamed elsewhere), aborting here kills the underlying
        // connection and body stream out from under whoever is still
        // reading it, surfacing as a bogus "BodyStreamBuffer was aborted"
        // error on a request that actually succeeded.
        if (!this.#settled) {
            this.#controller?.abort();
        }
        this.#controller = null;
        this.#promise = null;
    }

    static _create(
        url: string,
        method: string,
        headers: Headers,
        bodyData: Promise<Uint8Array | null> | ReadableStream<Uint8Array> | null,
        timeoutMs: number,
        betweenBytesTimeoutMs?: number,
    ): FutureIncomingResponse {
        const future = new FutureIncomingResponse();

        const controller = new AbortController();
        future.#controller = controller;
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs < Infinity) {
            timer = setTimeout(() => controller.abort(), timeoutMs);
        }

        future.#promise = Promise.resolve(bodyData)
            .then((bodyData) => {
                const init: RequestInit & { duplex?: "half" } = {
                    method,
                    headers,
                    signal: controller.signal,
                };
                if (bodyData && method !== "GET" && method !== "HEAD") {
                    init.body = bodyData as BodyInit;
                    if (bodyData instanceof ReadableStream) {
                        init.duplex = "half";
                    }
                }
                return globalThis.fetch(url, init);
            })
            .then(
                (response) => {
                    if (timer) {
                        clearTimeout(timer);
                    }
                    future.#settled = true;
                    future.#result = {
                        tag: "ok",
                        val: {
                            tag: "ok",
                            val: incomingResponseCreate(response, betweenBytesTimeoutMs),
                        },
                    };
                },
                (err) => {
                    if (timer) {
                        clearTimeout(timer);
                    }
                    future.#settled = true;
                    future.#result = {
                        tag: "ok",
                        val: {
                            tag: "err",
                            val: mapFetchError(err),
                        },
                    };
                },
            );

        return future;
    }
}
const futureIncomingResponseCreate = FutureIncomingResponse._create;
// @ts-expect-error - Deleting static method
delete FutureIncomingResponse._create;

function schemeString(scheme: Scheme | undefined): string {
    if (!scheme) {
        return "https:";
    }
    switch (scheme.tag) {
        case "HTTP":
            return "http:";
        case "HTTPS":
            return "https:";
        case "other":
            return scheme.val!.toLowerCase() + ":";
    }
    return "https:";
}

function httpErrorCode(err: IoError): TypesNamespace.ErrorCode | undefined {
    if ("payload" in err) {
        return err.payload as TypesNamespace.ErrorCode;
    }
    return {
        tag: "internal-error",
        val: "message" in err ? (err.message as string) : err.toDebugString(),
    };
}

let requestStreamingEnabled = false;

/** Enable or disable Fetch `ReadableStream` request bodies. Disabled by default. */
export function _setRequestStreaming(enabled: boolean): void {
    if (typeof enabled !== "boolean") {
        throw new TypeError("request streaming setting must be a boolean");
    }
    requestStreamingEnabled = enabled;
}

export const outgoingHandler: typeof OutgoingHandlerNamespace = {
    handle(request, options) {
        return outgoingRequestHandle(request as OutgoingRequest, options as RequestOptions, {
            streamingRequestBodies: requestStreamingEnabled,
        });
    },
};

export const incomingHandler: typeof IncomingHandlerNamespace = {
    handle() {
        throw "not-supported";
    },
};

export type WasiIncomingHandler = (
    request: TypesNamespace.IncomingRequest,
    responseOut: TypesNamespace.ResponseOutparam,
) => void | Promise<void>;

export type WebIncomingHandler = (request: Request) => Response | Promise<Response>;

/** Create a `wasi:http/incoming-handler` namespace backed by a Web Request handler. */
export function createIncomingHandler(
    handler: WebIncomingHandler,
): typeof IncomingHandlerNamespace {
    return {
        async handle(request, responseOut) {
            try {
                const response = await handler(
                    incomingRequestToRequest(request as IncomingRequest),
                );
                if (!(response instanceof Response)) {
                    throw new TypeError("incoming HTTP handler must return a Response");
                }
                ResponseOutparam.set(responseOut as ResponseOutparam, {
                    tag: "ok",
                    val: await responseToOutgoingResponse(response),
                });
            } catch (error) {
                ResponseOutparam.set(responseOut as ResponseOutparam, {
                    tag: "err",
                    val: {
                        tag: "internal-error",
                        val: error instanceof Error ? error.message : String(error),
                    },
                });
            }
        },
    } as typeof IncomingHandlerNamespace;
}

async function responseToOutgoingResponse(response: Response): Promise<OutgoingResponse> {
    const headers: [string, Uint8Array][] = [];
    response.headers.forEach((value, name) => headers.push([name, utf8Encoder.encode(value)]));
    const outgoing = new OutgoingResponse(fieldsFromEntriesChecked(headers));
    outgoing.setStatusCode(response.status);
    if (response.body) {
        const body = outgoing.body();
        const stream = body.write();
        const reader = response.body.getReader();
        for (let result = await reader.read(); !result.done; result = await reader.read()) {
            let offset = 0;
            while (offset < result.value.byteLength) {
                const permit = stream.checkWrite();
                if (permit === 0n) {
                    await stream.subscribe().block();
                    continue;
                }
                const length = Math.min(Number(permit), result.value.byteLength - offset);
                stream.write(result.value.subarray(offset, offset + length));
                offset += length;
            }
        }
        OutgoingBody.finish(body, undefined);
    }
    return outgoing;
}

/** Translate a browser Request through a WASI handler with a synchronously readable body. */
export async function handleIncomingRequest(
    request: Request,
    handler: WasiIncomingHandler,
): Promise<Response> {
    const [responseOut, response] = responseOutparamCreate();
    const body = request.body
        ? new Uint8Array(await request.clone().arrayBuffer())
        : new Uint8Array();
    await handler(incomingRequestCreate(request, body), responseOut);
    if (!responseOutparamIsUsed(responseOut)) {
        throw new Error("WASI HTTP handler returned without setting its response outparam");
    }
    return response;
}

export const types: typeof TypesNamespace = {
    Fields,
    FutureIncomingResponse,
    FutureTrailers,
    IncomingBody,
    IncomingRequest,
    IncomingResponse,
    OutgoingBody,
    OutgoingRequest,
    OutgoingResponse,
    ResponseOutparam,
    RequestOptions,
    httpErrorCode,
};
