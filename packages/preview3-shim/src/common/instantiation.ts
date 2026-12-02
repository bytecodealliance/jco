/** CLI values and preopened directories supplied to one guest. */
export interface ShimConfig<Capability> {
  sandbox?: {
    args?: readonly string[];
    env?: Readonly<Record<string, string>>;
    preopens?: Readonly<Record<string, Capability>>;
  };
  arguments?: readonly string[];
  environment?: Readonly<Record<string, string>>;
  initialCwd?: string;
}

interface Output {
  _flush(): Promise<unknown>;
  _shutdown(): Promise<unknown>;
}

interface Filesystem {
  types: object;
  preopens: object;
  dispose(): void | Promise<void>;
}

type VersionedImports<Imports, Version extends string> = {
  [Key in keyof Imports & string as Version extends "" ? Key : `${Key}@${Version}`]: Imports[Key];
};

/** Own the CLI and filesystem resources for one set of Preview 3 imports. */
export class InstanceShim<Stdin, Stdout extends Output, FS extends Filesystem> {
  readonly #environment: typeof import("../../types/interfaces/wasi-cli-environment.js");
  #shuttingDown?: Promise<void>;

  protected constructor(
    config: ShimConfig<unknown>,
    private readonly stdin: Stdin,
    private readonly stdout: Stdout,
    private readonly stderr: Stdout,
    private readonly filesystem: FS,
  ) {
    const args = [...(config.sandbox?.args ?? config.arguments ?? [])];
    const env = { ...(config.sandbox?.env ?? config.environment) };
    const cwd = config.initialCwd;
    this.#environment = {
      getArguments: () => [...args],
      getEnvironment: () => Object.entries(env),
      getInitialCwd: () => cwd,
    };
  }

  /** Return fresh import namespaces bound to this instance, optionally with versioned keys. */
  getImportObject<const Version extends string = "">(options?: { asVersion?: Version }) {
    const imports = {
      "wasi:cli/environment": this.#environment,
      "wasi:cli/stdin": this.stdin,
      "wasi:cli/stdout": this.stdout,
      "wasi:cli/stderr": this.stderr,
      "wasi:filesystem/types": this.filesystem.types as FS["types"],
      "wasi:filesystem/preopens": this.filesystem.preopens as FS["preopens"],
    };
    const suffix = options?.asVersion ? `@${options.asVersion}` : "";
    const result = Object.create(null);
    for (const [name, namespace] of Object.entries(imports)) {
      result[name + suffix] = Object.create(null, Object.getOwnPropertyDescriptors(namespace));
    }
    return result as VersionedImports<typeof imports, Version>;
  }

  /** Drain writes queued on this instance's output destinations. */
  async flush() {
    await Promise.all([this.stdout._flush(), this.stderr._flush()]);
  }

  /** Release this instance's output readers and preopens after the guest stops. */
  shutdown() {
    return (this.#shuttingDown ??= Promise.allSettled([
      this.stdout._shutdown(),
      this.stderr._shutdown(),
    ]).then(async (results) => {
      await this.filesystem.dispose();
      for (const result of results) {
        if (result.status === "rejected") {
          throw result.reason;
        }
      }
    }));
  }
}
