/**
 * The one `wasi:cli/environment@0.3.0` function the runner uses, for type-checking until the
 * package's tsconfig maps that interface to its generated types.
 */
declare module "wasi:cli/environment@0.3.0" {
  /** The command-line arguments, starting with the program name. */
  export function getArguments(): string[];
}
