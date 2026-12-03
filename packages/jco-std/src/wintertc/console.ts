/**
 * The `console` namespace (Console standard), writing UTF-8 lines to `wasi:cli/stdout@0.3.0` and
 * `wasi:cli/stderr@0.3.0`.
 *
 * `log`, `info` and `debug` (and `count`, `group`, `time*`, `table`, `dir`, `dirxml`) write to
 * stdout; `warn`, `error`, `trace` and `assert` write to stderr. Nested groups indent by two spaces.
 * Output is queued and sent asynchronously, in order per stream (see `flushOutput()`).
 *
 * As a WebIDL namespace object, `console` has a [[Prototype]] that is an empty object inheriting
 * from `Object.prototype`, its members are writable, enumerable and configurable data properties,
 * and its own `Symbol.toStringTag` is `"console"`.
 *
 * Object formatting (`%o`, `%O`, values after the format string, `dir`, `table` cells) is
 * implementation-defined in the standard. It shows constructor names, own enumerable properties
 * (accessors as `[Getter]` without calling them), array, typed array, `Map` and `Set` contents (at
 * most 100 items each) and two levels of nesting, and marks cycles as `[Circular]`.
 *
 * Spec deviations:
 * - Without engine internals, a `Promise`'s state, a `WeakMap`'s or `WeakSet`'s entries and a
 *   proxy's target can't be shown; inspecting a proxy runs its traps.
 * - `trace` prints the engine's `Error().stack`, which some engines leave empty.
 *
 * Non-standard additions:
 * - `flushOutput()`, exported next to `console`; see its documentation for why it exists.
 */
import { monotonicNow } from "./internal/monotonic-clock.js";
import { flushOutput as flushOutputStreams } from "./internal/output.js";
import type { OutputTarget } from "./internal/output.js";
import {
  DEFAULT_INSPECT_DEPTH,
  describeError,
  getGroupDepth,
  inspect,
  setGroupDepth,
  writeLine,
} from "./internal/console-output.js";

/** The `console` namespace. */
export interface Console {
  /**
   * Log at "log" level.
   *
   * @param data - Values to print; a leading string may contain `%s`, `%d`, `%i`, `%f`, `%o`, `%O`
   *   and `%c` format specifiers.
   */
  log(...data: unknown[]): void;

  /**
   * Log at "info" level.
   *
   * @param data - Values to print.
   */
  info(...data: unknown[]): void;

  /**
   * Log at "debug" level.
   *
   * @param data - Values to print.
   */
  debug(...data: unknown[]): void;

  /**
   * Log at "warn" level (stderr).
   *
   * @param data - Values to print.
   */
  warn(...data: unknown[]): void;

  /**
   * Log at "error" level (stderr).
   *
   * @param data - Values to print.
   */
  error(...data: unknown[]): void;

  /**
   * Log "Assertion failed" and `data` at "error" level if `condition` is false.
   *
   * @param condition - The asserted condition.
   * @param data - Values to print on failure.
   */
  assert(condition?: boolean, ...data: unknown[]): void;

  /**
   * Log `data` followed by the current stack trace (stderr).
   *
   * @param data - Values to print.
   */
  trace(...data: unknown[]): void;

  /**
   * Log `tabularData` as a table with a row per property (or element) and a column per property
   * of the rows; values that aren't objects are logged as they are.
   *
   * @param tabularData - The data.
   * @param properties - The columns to show; all of them when absent.
   */
  table(tabularData?: unknown, properties?: Iterable<string>): void;

  /**
   * Log one value with its properties.
   *
   * @param item - The value.
   * @param options - `{ depth }`: how many levels of nested objects to expand (`null` for all).
   */
  dir(item?: unknown, options?: object | null): void;

  /**
   * Log values, as `log` does.
   *
   * @param data - Values to print.
   */
  dirxml(...data: unknown[]): void;

  /** Reset the group indentation. Output already written can't be cleared. */
  clear(): void;

  /**
   * Increment and log the counter for `label`.
   *
   * @param label - The counter name; defaults to `"default"`.
   */
  count(label?: string): void;

  /**
   * Reset the counter for `label` to zero.
   *
   * @param label - The counter name; defaults to `"default"`.
   */
  countReset(label?: string): void;

  /**
   * Log `data`, if any, and indent subsequent output.
   *
   * @param data - The group label.
   */
  group(...data: unknown[]): void;

  /**
   * Same as `group`.
   *
   * @param data - The group label.
   */
  groupCollapsed(...data: unknown[]): void;

  /** End the innermost group. */
  groupEnd(): void;

  /**
   * Start the timer `label`.
   *
   * @param label - The timer name; defaults to `"default"`.
   */
  time(label?: string): void;

  /**
   * Log the elapsed time of timer `label`, followed by `data`.
   *
   * @param label - The timer name; defaults to `"default"`.
   * @param data - Extra values to print.
   */
  timeLog(label?: string, ...data: unknown[]): void;

  /**
   * Log the elapsed time of timer `label` and stop it.
   *
   * @param label - The timer name; defaults to `"default"`.
   */
  timeEnd(label?: string): void;
}

/** Per-label state for `count` and `time`, created on first use. */
class ConsoleState {
  readonly counts: Map<string, number> = new Map();
  readonly timers: Map<string, number> = new Map();

  constructor() {}
}

let state: ConsoleState | null = null;

/**
 * The console's label state.
 *
 * @returns The state, created on first use.
 */
function consoleState(): ConsoleState {
  if (state === null) {
    state = new ConsoleState();
  }
  return state;
}

/**
 * Convert a value for `%s`: `String(value)`, except that bigints keep their `n` suffix, `-0` its
 * sign and errors print with their stack. An object whose conversion throws is inspected instead.
 *
 * @param value - The value.
 * @returns Its text.
 */
function display(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "bigint") {
    return String(value) + "n";
  }
  if (typeof value === "number") {
    return Object.is(value, -0) ? "-0" : String(value);
  }
  if (value instanceof Error) {
    return describeError(value);
  }
  try {
    return String(value);
  } catch {
    return inspect(value, DEFAULT_INSPECT_DEPTH, true);
  }
}

/**
 * Convert a value for `%d` and `%i`: `parseInt(value, 10)`, `NaN` for symbols.
 *
 * @param value - The value.
 * @returns Its integer text, or `NaN`.
 */
function integer(value: unknown): string {
  if (typeof value === "bigint") {
    return String(value) + "n";
  }
  if (typeof value === "number") {
    return String(Math.trunc(value));
  }
  if (typeof value === "symbol") {
    return "NaN";
  }
  try {
    return String(Number.parseInt(String(value), 10));
  } catch {
    return "NaN";
  }
}

/**
 * Convert a value for `%f`: `parseFloat(value)`, `NaN` for symbols.
 *
 * @param value - The value.
 * @returns Its floating-point text, or `NaN`.
 */
function float(value: unknown): string {
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "bigint") {
    return String(Number(value));
  }
  if (typeof value === "symbol") {
    return "NaN";
  }
  try {
    return String(Number.parseFloat(String(value)));
  } catch {
    return "NaN";
  }
}

/**
 * Format a value as the Printer does with the values left after format specifiers: strings as
 * they are, everything else inspected.
 *
 * @param value - The value.
 * @returns Its text.
 */
function printed(value: unknown): string {
  return inspect(value, DEFAULT_INSPECT_DEPTH, true);
}

/**
 * The Console standard's Formatter followed by the Printer's joining: substitute format specifiers
 * in a leading string, then join the remaining values with spaces.
 *
 * @param data - The logged values.
 * @returns The line to print.
 */
function format(data: unknown[]): string {
  if (data.length === 0) {
    return "";
  }
  const first = data[0];
  let rest = 1;
  let head: string;

  if (typeof first === "string" && data.length > 1) {
    head = "";
    let i = 0;
    while (i < first.length) {
      const unit = first.charAt(i);
      const next = first.charAt(i + 1);
      if (unit !== "%" || i + 1 >= first.length) {
        head += unit;
        i++;
        continue;
      }
      if (next === "%") {
        head += "%";
        i += 2;
        continue;
      }
      const isSpecifier =
        next === "s" ||
        next === "d" ||
        next === "i" ||
        next === "f" ||
        next === "o" ||
        next === "O" ||
        next === "c";
      if (!isSpecifier || rest >= data.length) {
        head += unit;
        i++;
        continue;
      }
      const value = data[rest];
      rest++;
      if (next === "s") {
        head += display(value);
      } else if (next === "d" || next === "i") {
        head += integer(value);
      } else if (next === "f") {
        head += float(value);
      } else if (next === "o" || next === "O") {
        head += inspect(value, DEFAULT_INSPECT_DEPTH, false);
      }
      i += 2;
    }
  } else {
    head = printed(first);
  }

  let line = head;
  for (let i = rest; i < data.length; i++) {
    line += " " + printed(data[i]);
  }
  return line;
}

/**
 * The Console standard's Logger: print `data` unless it is empty.
 *
 * @param target - Where to write.
 * @param data - The logged values.
 */
function logger(target: OutputTarget, data: unknown[]): void {
  if (data.length === 0) {
    return;
  }
  writeLine(target, format(data));
}

/**
 * Convert a label argument as WebIDL `DOMString` does for untyped callers.
 *
 * @param label - The label.
 * @returns The label text.
 * @throws `TypeError` for a symbol.
 */
function labelOf(label: unknown): string {
  if (typeof label === "symbol") {
    throw new TypeError("Cannot convert a Symbol value to a string");
  }
  return String(label);
}

/**
 * Format a duration for `timeLog` and `timeEnd`.
 *
 * @param label - The timer name.
 * @param start - The start time on the monotonic clock.
 * @returns `"<label>: <ms>ms"`.
 */
function elapsed(label: string, start: number): string {
  const ms = monotonicNow() - start;
  return `${label}: ${ms.toFixed(3)}ms`;
}

/**
 * The `depth` member of `console.dir`'s options.
 *
 * @param options - The options.
 * @returns The depth: a non-negative number, `Infinity` for `null` or `Infinity`.
 */
function dirDepth(options: object | null | undefined): number {
  if (options === null || options === undefined) {
    return DEFAULT_INSPECT_DEPTH;
  }
  const depth: unknown = Reflect.get(options, "depth");
  if (depth === null) {
    return Infinity;
  }
  if (typeof depth === "number" && depth >= 0) {
    return depth;
  }
  return DEFAULT_INSPECT_DEPTH;
}

/** A table being built by `console.table`: its columns and its rows of cells by column. */
class Table {
  readonly columns: string[] = [];
  readonly rows: Map<string, string>[] = [];
  hasValues: boolean = false;

  constructor() {}

  /**
   * Add a column unless it already exists.
   *
   * @param name - The column name.
   */
  column(name: string): void {
    if (this.columns.indexOf(name) < 0) {
      this.columns.push(name);
    }
  }
}

/** The name of the index column. */
const INDEX_COLUMN = "(index)";

/** The name of the column for rows that aren't objects. */
const VALUES_COLUMN = "Values";

/**
 * Add one row to a table.
 *
 * @param table - The table.
 * @param index - The row's index cell.
 * @param row - The row value.
 * @param properties - The columns to show, or `null` for all.
 */
function addRow(table: Table, index: string, row: unknown, properties: string[] | null): void {
  const cells = new Map<string, string>();
  cells.set(INDEX_COLUMN, index);
  if (typeof row === "object" && row !== null) {
    const keys = properties ?? Object.keys(row);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === undefined || !Object.prototype.hasOwnProperty.call(row, key)) {
        continue;
      }
      table.column(key);
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      const value: unknown = descriptor === undefined ? undefined : descriptor.value;
      cells.set(
        key,
        descriptor !== undefined && descriptor.get !== undefined
          ? "[Getter]"
          : inspect(value, 0, false),
      );
    }
  } else {
    table.hasValues = true;
    cells.set(VALUES_COLUMN, inspect(row, 0, false));
  }
  table.rows.push(cells);
}

/**
 * Pad `text` with spaces to `width`.
 *
 * @param text - The text.
 * @param width - The width.
 * @returns The padded text.
 */
function pad(text: string, width: number): string {
  let out = text;
  while (out.length < width) {
    out += " ";
  }
  return out;
}

/**
 * Draw a table with box-drawing characters.
 *
 * @param table - The table.
 * @returns The lines of the table.
 */
function render(table: Table): string {
  const columns = [INDEX_COLUMN].concat(table.columns);
  if (table.hasValues) {
    columns.push(VALUES_COLUMN);
  }
  const widths = columns.map((column) => {
    let width = column.length;
    for (let i = 0; i < table.rows.length; i++) {
      width = Math.max(width, (table.rows[i]?.get(column) ?? "").length);
    }
    return width + 2;
  });
  const rule = (left: string, middle: string, right: string): string =>
    left + widths.map((width) => "─".repeat(width)).join(middle) + right;
  const line = (cells: string[]): string =>
    "│" + cells.map((cell, i) => " " + pad(cell, (widths[i] ?? 2) - 2) + " ").join("│") + "│";

  const lines = [rule("┌", "┬", "┐"), line(columns), rule("├", "┼", "┤")];
  for (let i = 0; i < table.rows.length; i++) {
    const row = table.rows[i];
    lines.push(line(columns.map((column) => row?.get(column) ?? "")));
  }
  lines.push(rule("└", "┴", "┘"));
  return lines.join("\n");
}

/**
 * Convert `console.table`'s `properties` argument, a WebIDL `sequence<DOMString>`.
 *
 * @param properties - The argument.
 * @returns The column names, or `null` when absent.
 * @throws `TypeError` if it is not iterable.
 */
function columnsOf(properties: Iterable<string> | undefined): string[] | null {
  if (properties === undefined) {
    return null;
  }
  if (
    typeof properties !== "object" ||
    properties === null ||
    typeof properties[Symbol.iterator] !== "function"
  ) {
    throw new TypeError("Failed to execute 'table': properties is not iterable");
  }
  return Array.from(properties, (property) => labelOf(property));
}

/**
 * The `table` operation.
 *
 * @param tabularData - The data.
 * @param properties - The columns to show.
 */
function table(tabularData: unknown, properties: Iterable<string> | undefined): void {
  const columns = columnsOf(properties);
  if (typeof tabularData !== "object" || tabularData === null) {
    logger("stdout", [tabularData]);
    return;
  }

  const built = new Table();
  if (tabularData instanceof Map) {
    for (const [key, row] of tabularData) {
      addRow(built, inspect(key, 0, false), row, columns);
    }
  } else if (tabularData instanceof Set) {
    let i = 0;
    for (const row of tabularData) {
      addRow(built, String(i++), row, columns);
    }
  } else {
    const keys = Object.keys(tabularData);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === undefined) {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(tabularData, key);
      addRow(built, key, descriptor === undefined ? undefined : descriptor.value, columns);
    }
  }
  if (columns !== null) {
    for (let i = 0; i < columns.length; i++) {
      const column = columns[i];
      if (column !== undefined) {
        built.column(column);
      }
    }
  }
  writeLine("stdout", render(built));
}

/**
 * Create the `console` namespace object: an object literal of operations whose [[Prototype]] is
 * an empty object, with an own `Symbol.toStringTag`.
 *
 * @returns The namespace object.
 */
function createConsole(): Console {
  const namespace: Console = {
    log: (...data: unknown[]): void => logger("stdout", data),
    info: (...data: unknown[]): void => logger("stdout", data),
    debug: (...data: unknown[]): void => logger("stdout", data),
    warn: (...data: unknown[]): void => logger("stderr", data),
    error: (...data: unknown[]): void => logger("stderr", data),
    dirxml: (...data: unknown[]): void => logger("stdout", data),

    assert: (condition: boolean = false, ...data: unknown[]): void => {
      if (condition) {
        return;
      }
      const message = "Assertion failed";
      if (data.length === 0) {
        logger("stderr", [message]);
        return;
      }
      const first = data[0];
      const head: unknown[] = [typeof first === "string" ? message + ": " + first : message];
      logger("stderr", head.concat(typeof first === "string" ? data.slice(1) : data));
    },

    trace: (...data: unknown[]): void => {
      let line = data.length === 0 ? "Trace" : "Trace: " + format(data);
      const stack = new Error().stack;
      if (typeof stack === "string") {
        // Drop the `Error` header line V8 puts first and the frame for this function.
        const frames = stack.split("\n").filter((frame) => frame.trim().startsWith("at "));
        if (frames.length > 1) {
          line += "\n" + frames.slice(1).join("\n");
        }
      }
      writeLine("stderr", line);
    },

    table: (
      tabularData: unknown = undefined,
      properties: Iterable<string> | undefined = undefined,
    ): void => table(tabularData, properties),

    dir: (item: unknown = undefined, options: object | null = null): void =>
      writeLine("stdout", inspect(item, dirDepth(options), false)),

    clear: (): void => setGroupDepth(0),

    count: (label: string = "default"): void => {
      const name = labelOf(label);
      const counts = consoleState().counts;
      const count = (counts.get(name) ?? 0) + 1;
      counts.set(name, count);
      logger("stdout", [`${name}: ${count}`]);
    },

    countReset: (label: string = "default"): void => {
      const name = labelOf(label);
      const counts = consoleState().counts;
      if (counts.has(name)) {
        counts.set(name, 0);
      } else {
        logger("stderr", [`Count for '${name}' does not exist`]);
      }
    },

    group: (...data: unknown[]): void => {
      logger("stdout", data);
      setGroupDepth(getGroupDepth() + 1);
    },

    groupCollapsed: (...data: unknown[]): void => {
      logger("stdout", data);
      setGroupDepth(getGroupDepth() + 1);
    },

    groupEnd: (): void => setGroupDepth(getGroupDepth() - 1),

    time: (label: string = "default"): void => {
      const name = labelOf(label);
      const timers = consoleState().timers;
      if (timers.has(name)) {
        logger("stderr", [`Timer '${name}' already exists`]);
        return;
      }
      timers.set(name, monotonicNow());
    },

    timeLog: (label: string = "default", ...data: unknown[]): void => {
      const name = labelOf(label);
      const start = consoleState().timers.get(name);
      if (start === undefined) {
        logger("stderr", [`Timer '${name}' does not exist`]);
        return;
      }
      // The Printer, not the Logger: the label is not a format string.
      writeLine("stdout", [elapsed(name, start)].concat(data.map(printed)).join(" "));
    },

    timeEnd: (label: string = "default"): void => {
      const name = labelOf(label);
      const timers = consoleState().timers;
      const start = timers.get(name);
      if (start === undefined) {
        logger("stderr", [`Timer '${name}' does not exist`]);
        return;
      }
      timers.delete(name);
      logger("stdout", [elapsed(name, start)]);
    },
  };

  Object.setPrototypeOf(namespace, {});
  Object.defineProperty(namespace, Symbol.toStringTag, {
    value: "console",
    writable: false,
    enumerable: false,
    configurable: true,
  });
  return namespace;
}

/** The `console` namespace object. */
// Creating the namespace object only allocates it: no WASI function is called until a method runs.
export const console: Console = /* @__PURE__ */ createConsole();

/**
 * Wait until all `console` output written so far has reached the host.
 *
 * Non-standard: neither the Console standard nor WinterTC has it. It exists because WASI 0.3 has no
 * synchronous write: `wasi:cli/stdout` and `wasi:cli/stderr` only offer `write-via-stream`, which
 * the host reads from asynchronously. `console` methods are synchronous, so they can only queue
 * output. A host may stop running a component as soon as its `wasi:cli/run` export returns
 * (`wasmtime run` does), dropping output the host hasn't read yet. A command therefore awaits
 * `flushOutput()` before `run` returns. Hosts that keep running a component's pending work after an
 * export returns (such as `wasmtime serve` for `wasi:http/handler`) don't need it.
 *
 * @returns A promise that settles once stdout and stderr are flushed.
 */
export function flushOutput(): Promise<void> {
  return flushOutputStreams();
}
