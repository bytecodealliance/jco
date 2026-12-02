/** Process values supplied to one Preview 3 guest. */
export interface HostEnvironment {
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  cwd?: string;
}

interface Output {
  _flush(): Promise<unknown>;
  _shutdown(): Promise<unknown>;
}

/** Build the factory imports and coordinate the host-owned output and filesystem lifetimes. */
export function createHost<Stdin, Stdout extends Output, Stderr extends Output, Types, Preopens>(
  config: HostEnvironment,
  stdin: Stdin,
  stdout: Stdout,
  stderr: Stderr,
  filesystem: { types: Types; preopens: Preopens; dispose(): void | Promise<void> },
) {
  const args = [...(config.args ?? [])];
  const env = { ...config.env };
  const cwd = config.cwd;
  const environment = {
    getArguments: () => [...args],
    getEnvironment: () => Object.entries(env),
    getInitialCwd: (): string | undefined => cwd,
  };
  let shuttingDown: Promise<void> | undefined;
  return {
    /** Use the import names from a component generated with WASI shimming disabled. */
    getImportObject() {
      return {
        "wasi:cli/environment": environment,
        "wasi:cli/stdin": stdin,
        "wasi:cli/stdout": stdout,
        "wasi:cli/stderr": stderr,
        "wasi:filesystem/types": filesystem.types,
        "wasi:filesystem/preopens": filesystem.preopens,
      };
    },
    async flush() {
      await Promise.all([stdout._flush(), stderr._flush()]);
    },
    /** Stop the component before releasing its host resources. */
    shutdown() {
      return (shuttingDown ??= Promise.allSettled([stdout._shutdown(), stderr._shutdown()]).then(
        async (results) => {
          await filesystem.dispose();
          for (const result of results) {
            if (result.status === "rejected") {
              throw result.reason;
            }
          }
        },
      ));
    },
  };
}
