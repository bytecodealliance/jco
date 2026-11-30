import host from "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/fs/host-imports";

import { createFs } from "./callbacks.js";
import { createFsCore } from "./core.js";
import { createFsPromises } from "./promises.js";

export const filesystemCore = createFsCore(host);
export const promises = createFsPromises(filesystemCore);
export const filesystem = createFs(filesystemCore, promises);
