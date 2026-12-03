/**
 * What the Node driver (`run.ts`) and the in-component runner (`runner.ts`) exchange: the test
 * manifest and embedded files baked into each area's component, and the result lines the
 * component prints on stdout.
 */
import type { FileResult } from "../types.js";

/** Every line the runner prints for the driver starts with this; other lines are test output. */
export const LINE_PREFIX = "##wpt## ";

/** One test file (or `?variant` of it) as the component knows it. */
export interface ManifestEntry {
  /** Expectation key. */
  key: string;
  /** Test path relative to the WPT root. */
  path: string;
  /** `?…` variant, or `""`. */
  variant: string;
  /** `META: title`, if any. */
  title?: string;
  /** Scripts to evaluate in order (includes, then the test), relative to the WPT root. */
  scripts: string[];
  /** Whether the test file itself (the last script) starts with a `"use strict"` directive. */
  strict: boolean;
  /** Harness timeout. */
  timeoutMs: number;
}

/** Files embedded in a component, by path relative to the WPT root. */
export interface EmbeddedFiles {
  /** Scripts to evaluate, as source text. */
  scripts: Record<string, string>;
  /**
   * Names each script declares at top level with `function` or `var`, which a browser would make
   * properties of the global object.
   */
  declarations: Record<string, string[]>;
  /** Files a test may `fetch` by relative URL, as base64. */
  resources: Record<string, string>;
}

/** The component started and installed these WinterTC globals. */
export interface HelloEvent {
  event: "hello";
  provided: string[];
}

/** The component is about to run manifest entry `index`. */
export interface StartEvent {
  event: "start";
  index: number;
}

/** Manifest entry `index` finished. */
export interface ResultEvent {
  event: "result";
  index: number;
  result: Omit<FileResult, "key">;
}

/**
 * A file left changes the runner could not undo, so the component stops after it; the driver
 * continues with the remaining files in a fresh instance.
 */
export interface LeakEvent {
  event: "leak";
  index: number;
  leaks: string[];
}

/** Every event the component prints. */
export type RunnerEvent = HelloEvent | StartEvent | ResultEvent | LeakEvent;
