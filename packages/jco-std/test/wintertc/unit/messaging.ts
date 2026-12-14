import { describe, expect, test } from "vitest";

import { DOMException } from "../../../src/wintertc/dom-exception.js";
import { MessageChannel, MessageEvent, MessagePort } from "../../../src/wintertc/messaging.js";

// componentize-qjs has no `structuredClone`, so `postMessage()` can't copy a message and throws
// a DataCloneError: no message is ever delivered inside a component.

describe("MessageChannel", () => {
  test("postMessage throws DataCloneError without the engine's structuredClone", () => {
    expect("structuredClone" in globalThis).toBe(false);
    const channel = new MessageChannel();
    let received = 0;
    channel.port2.onmessage = (): void => {
      received++;
    };
    for (const message of [{ n: 1 }, "text", undefined, null, 7n]) {
      expect(() => channel.port1.postMessage(message)).toThrow(
        expect.objectContaining({ name: "DataCloneError" }),
      );
    }
    const buffer = new ArrayBuffer(8);
    expect(() => channel.port1.postMessage(buffer, [buffer])).toThrow(DOMException);
    expect(buffer.byteLength).toBe(8);
    expect(received).toBe(0);
  });

  test("postMessage checks its arguments before cloning", () => {
    const channel = new MessageChannel();
    const post = channel.port1.postMessage as unknown as (this: MessagePort) => void;
    expect(() => post.call(channel.port1)).toThrow(TypeError);
    const notBuffer = [{}] as unknown as ArrayBuffer[];
    expect(() => channel.port1.postMessage(1, notBuffer)).toThrow(
      expect.objectContaining({
        name: "DataCloneError",
        message: "Only ArrayBuffers can be transferred",
      }),
    );
  });

  test("uncloneable messages throw DataCloneError", () => {
    const channel = new MessageChannel();
    expect(() => channel.port1.postMessage(() => {})).toThrow(DOMException);
  });

  test("an onmessage handler returning false cancels the event", () => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (): boolean => false;
    expect(channel.port1.dispatchEvent(new MessageEvent("message", { cancelable: true }))).toBe(
      false,
    );
    channel.port1.close();
  });

  test("ports can't be constructed directly", () => {
    const construct = MessagePort as unknown as new () => MessagePort;
    expect(() => new construct()).toThrow(TypeError);
  });

  test("MessageEvent ports are one frozen array of MessagePorts", () => {
    const channel = new MessageChannel();
    const event = new MessageEvent("message", { data: 1, ports: new Set([channel.port1]) });
    expect(event.ports).toBe(event.ports);
    expect(Object.isFrozen(event.ports)).toBe(true);
    expect(event.ports).toEqual([channel.port1]);
    expect(new MessageEvent("message").data).toBe(null);
    const typed = new MessageEvent<string>("message", { data: "text" });
    const text: string = typed.data;
    expect(text).toBe("text");
    const bad = { ports: [{}] } as unknown as { ports: MessagePort[] };
    expect(() => new MessageEvent("message", bad)).toThrow(TypeError);
    const init = event.initMessageEvent as unknown as (this: MessageEvent) => void;
    expect(() => init.call(event)).toThrow(TypeError);
  });

  test("Symbol.toStringTag", () => {
    const channel = new MessageChannel();
    const tag = (value: object): string => Object.prototype.toString.call(value);
    expect(tag(channel)).toBe("[object MessageChannel]");
    expect(tag(channel.port1)).toBe("[object MessagePort]");
    expect(tag(new MessageEvent("message"))).toBe("[object MessageEvent]");
  });
});
