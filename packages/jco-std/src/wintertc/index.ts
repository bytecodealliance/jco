/**
 * Every WinterTC API. Each line re-exports one module; append new modules at the end.
 */
export { DOMException, QuotaExceededError } from "./dom-exception.js";
export type { QuotaExceededErrorOptions } from "./dom-exception.js";
export { TextDecoder, TextEncoder } from "./encoding.js";
export type {
  TextDecodeOptions,
  TextDecoderOptions,
  TextEncoderEncodeIntoResult,
} from "./encoding.js";
export { atob, btoa } from "./base64.js";
export { Navigator, navigator } from "./navigator.js";
