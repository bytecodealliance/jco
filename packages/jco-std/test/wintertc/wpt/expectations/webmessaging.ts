// WPT expectations for webmessaging.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "Channel_postMessage_Blob.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError while the file loads, and the harness then times out",
    expectedFailures: ["[harness status]", "Test Description: Messages can contain Blobs."],
  },
  "Channel_postMessage_DataCloneErr.any.js": {},
  "Channel_postMessage_clone_port.any.js": {
    comment: "transferring MessagePorts is not supported",
    expectedFailures: [
      "[harness status]",
      "Test Description: Test Description: When the user agent is to clone a port original port, with the clone being owned by owner, it must return a new MessagePort object",
    ],
  },
  "Channel_postMessage_clone_port_error.any.js": {},
  "Channel_postMessage_event_properties.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError while the file loads, and the harness then times out",
    expectedFailures: [
      "[harness status]",
      "Test Description: The postMessage() method - Create an event that uses the MessageEvent interface, with the name message, which does not bubble and is not cancelable.",
    ],
  },
  "Channel_postMessage_ports_readonly_array.any.js": {
    comment: "transferring MessagePorts is not supported",
    expectedFailures: [
      "[harness status]",
      "Test Description: The postMessage() method - Make new ports into a read only array.",
    ],
  },
  "Channel_postMessage_target_source.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError while the file loads, and the harness then times out",
    expectedFailures: [
      "[harness status]",
      "Test Description: The postMessage() method - Let target port be the port with which source port is entangled, if any.",
    ],
  },
  "Channel_postMessage_transfer_target_port.any.js": {
    comment: "transferring MessagePorts is not supported",
    expectedFailures: [
      "Transferring the entangled target port does not throw",
      "Transferring the entangled target port detaches it",
      "Transferring the entangled target port via StructuredSerializeOptions detaches it",
    ],
  },
  "Channel_postMessage_with_transfer_entangled.any.js": {
    comment: "transferring MessagePorts is not supported",
    expectedFailures: [
      "An entangled port transferred to the same origin receives messages in order",
    ],
  },
  "Channel_postMessage_with_transfer_incoming_messages.any.js": {
    comment: "transferring MessagePorts is not supported",
    expectedFailures: [
      "When transferring a non-enabled port mutiple times,\n    incoming messages sent at various transfer steps are received in order upon enablement.",
    ],
  },
  "Channel_postMessage_with_transfer_outgoing_messages.any.js": {
    comment: "transferring MessagePorts is not supported",
    expectedFailures: [
      "When transferring a port,\n    outgoing messages sent at each transfer step are received in order by the entangled port.",
    ],
  },
  "MessageEvent-trusted.any.js": {
    comment:
      "BroadcastChannel is not part of WinterTC; engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError",
    expectedFailures: ["With a MessageChannel and its MessagePorts", "With a BroadcastChannel"],
  },
  "MessageEvent.any.js": {},
  "MessagePort_initial_disabled.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError",
    expectedFailures: ["MessageChannel: port message queue is initially disabled"],
  },
  "MessagePort_onmessage_start.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError",
    expectedFailures: ["MessageChannel: port.onmessage enables message queue"],
  },
  "broadcastchannel/basics.any.js": {
    comment: "BroadcastChannel is not part of WinterTC",
    expectedFailures: [
      "BroadcastChannel constructor called as normal function",
      "postMessage results in correct event",
      "messages are delivered in port creation order",
      "messages aren't delivered to a closed port",
      "messages aren't delivered to a port closed after calling postMessage.",
      "closing and creating channels during message delivery works correctly",
      "Closing a channel in onmessage prevents already queued tasks from firing onmessage events",
    ],
  },
  "broadcastchannel/interface.any.js": {
    comment: "BroadcastChannel is not part of WinterTC",
    expectedFailures: [
      "Should throw if no name is provided",
      "Null name should not throw",
      "Undefined name should not throw",
      "Non-empty name should not throw",
      "Non-string name should not throw",
      "postMessage without parameters should throw",
      "postMessage with null should not throw",
      "close should not throw",
      "close should not throw when called multiple times",
      "postMessage after close should throw",
      "BroadcastChannel should have an onmessage event",
      "postMessage should throw with uncloneable data",
      "postMessage should throw InvalidStateError after close, even with uncloneable data",
    ],
  },
  "message-channels/basics.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError",
    expectedFailures: ["basic messagechannel test"],
  },
  "message-channels/close.any.js": {
    comment:
      "transferring MessagePorts is not supported; engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError",
    expectedFailures: [
      "Message sent to closed port should not arrive.",
      "Message sent from closed port should not arrive.",
      "Message sent to closed port from transferred port should not arrive.",
      "Inflight messages should be delivered even when sending port is closed afterwards.",
      "Close in onmessage should not cancel inflight messages.",
      "close() detaches a MessagePort (but not the one its entangled with)",
    ],
  },
  "message-channels/dictionary-transferrable.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError",
    expectedFailures: ["basic messagechannel with transfer"],
  },
  "message-channels/historical.any.js": {},
  "message-channels/implied-start.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError",
    expectedFailures: ["onmessage implied start()"],
  },
  "message-channels/no-start.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, so MessagePort.postMessage() throws DataCloneError",
    expectedFailures: ["without start()"],
  },
  "message-channels/transfer-from-closed-port.any.js": {
    comment: "transferring MessagePorts is not supported",
    expectedFailures: [
      "Transferring a port from a closed port detaches it (transfer sequence)",
      "Transferring a port from a closed port detaches it (StructuredSerializeOptions)",
      "Transferring both ports of a channel from a closed port detaches both",
      "Transferring a port and an ArrayBuffer from a closed port detaches both",
      "Transferring the formerly entangled port from a closed port detaches it",
    ],
  },
  "message-channels/user-activation.tentative.any.js": {
    comment: "user activation (navigator.userActivation) is not part of WinterTC",
    expectedFailures: ["user activation messagechannel test"],
  },
  "message-channels/worker-post-after-close.any.js": {
    comment: "needs Worker, which is not part of WinterTC",
    expectedFailures: ["MessageChannel/MessagePort should not work after a worker self.close()"],
  },
  "message-channels/worker.any.js": {
    comment: "needs Worker, which is not part of WinterTC",
    expectedFailures: ["MessageChannel/MessagePort created and used after a worker self.close()"],
  },
} satisfies AreaExpectations;
