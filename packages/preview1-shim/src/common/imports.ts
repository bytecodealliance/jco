/** Lowered wasm32 signatures for the wasi_snapshot_preview1 import module. */
export type WASIImports = {
    args_get: (table: number, data: number) => number;
    args_sizes_get: (count: number, size: number) => number;
    clock_res_get: (id: number, out: number) => number;
    clock_time_get: (id: number, precision: bigint, out: number) => number;
    environ_get: (table: number, data: number) => number;
    environ_sizes_get: (count: number, size: number) => number;
    fd_advise: (fd: number, offset: bigint, len: bigint, advice: number) => number;
    fd_allocate: (fd: number, offset: bigint, length: bigint) => number;
    fd_close: (fd: number) => number;
    fd_datasync: (fd: number) => number;
    fd_fdstat_get: (fd: number, out: number) => number;
    fd_fdstat_set_flags: (fd: number, flags: number) => number;
    fd_fdstat_set_rights: (fd: number, base: bigint, inheriting: bigint) => number;
    fd_filestat_get: (fd: number, out: number) => number;
    fd_filestat_set_size: (fd: number, size: bigint) => number;
    fd_filestat_set_times: (fd: number, atime: bigint, mtime: bigint, flags: number) => number;
    fd_pread: (fd: number, iovs: number, count: number, offset: bigint, out: number) => number;
    fd_prestat_dir_name: (fd: number, ptr: number, len: number) => number;
    fd_prestat_get: (fd: number, out: number) => number;
    fd_pwrite: (fd: number, iovs: number, count: number, offset: bigint, out: number) => number;
    fd_read: (fd: number, iovs: number, count: number, out: number) => number;
    fd_readdir: (fd: number, buf: number, len: number, cookie: bigint, out: number) => number;
    fd_renumber: (from: number, to: number) => number;
    fd_seek: (fd: number, delta: bigint, whence: number, out: number) => number;
    fd_sync: (fd: number) => number;
    fd_tell: (fd: number, out: number) => number;
    fd_write: (fd: number, iovs: number, count: number, out: number) => number;
    path_create_directory: (fd: number, ptr: number, len: number) => number;
    path_filestat_get: (fd: number, flags: number, ptr: number, len: number, out: number) => number;
    path_filestat_set_times: (
        fd: number,
        flags: number,
        ptr: number,
        len: number,
        atime: bigint,
        mtime: bigint,
        times: number,
    ) => number;
    path_link: (
        fd: number,
        flags: number,
        src: number,
        srcLen: number,
        to: number,
        dst: number,
        dstLen: number,
    ) => number;
    path_open: (
        fd: number,
        lookupFlags: number,
        ptr: number,
        len: number,
        openFlags: number,
        base: bigint,
        inheriting: bigint,
        flags: number,
        out: number,
    ) => number;
    path_readlink: (
        fd: number,
        ptr: number,
        len: number,
        buf: number,
        bufLen: number,
        out: number,
    ) => number;
    path_remove_directory: (fd: number, ptr: number, len: number) => number;
    path_rename: (
        fd: number,
        src: number,
        srcLen: number,
        to: number,
        dst: number,
        dstLen: number,
    ) => number;
    path_symlink: (
        target: number,
        targetLen: number,
        fd: number,
        ptr: number,
        len: number,
    ) => number;
    path_unlink_file: (fd: number, ptr: number, len: number) => number;
    poll_oneoff: (input: number, out: number, count: number, used: number) => number;
    proc_exit: (code: number) => never;
    proc_raise: (signal: number) => number;
    random_get: (ptr: number, len: number) => number;
    sched_yield: () => number;
    sock_accept: (fd: number, flags: number, out: number) => number;
    sock_recv: (
        fd: number,
        iovs: number,
        count: number,
        flags: number,
        used: number,
        outFlags: number,
    ) => number;
    sock_send: (fd: number, iovs: number, count: number, flags: number, used: number) => number;
    sock_shutdown: (fd: number, how: number) => number;
};
