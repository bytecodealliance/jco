import type { WASIImports } from '../common/imports.js';
import { WASI as NativeWASI, type WASIOptions as NativeOptions } from 'node:wasi';

export type { WASIImports } from '../common/imports.js';
export type WASIOptions = Omit<NativeOptions, 'version'>;

/** Run a Preview 1 command or reactor with Node's synchronous host descriptors. */
export class WASI extends NativeWASI {
    declare readonly wasiImport: WASIImports;

    constructor(options: WASIOptions = {}) {
        super({ returnOnExit: true, ...options, version: 'preview1' });
    }

    /** Matches the browser host. Native output goes straight to host descriptors, so nothing is held. */
    flush(): void {}

    /** Imports suitable for WebAssembly.instantiate, including alongside other host modules. */
    override getImportObject() {
        return { wasi_snapshot_preview1: this.wasiImport };
    }
}
